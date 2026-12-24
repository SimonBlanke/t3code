import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  CheckpointScopeId,
  CheckpointId,
  MessageId,
  ProjectId,
  RunAttemptId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { DiscussionRequest } from "@t3tools/contracts/discussion";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import { PROVIDER_STOP_REASON_SIGNAL } from "@t3tools/provider-core/server/subagentProjection";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { runEvent, turnItemUpdatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as Calls from "../../testkit/story/Calls.ts";
import { ProviderEvents, type ProviderEventBuilder } from "../../testkit/story/ProviderEvents.ts";
import * as StubAdapter from "../../testkit/story/StubAdapter.ts";
import { OrchestrationEffectWorkerV2 } from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ServerActivation } from "../serverActivation.ts";
import * as DiscussionComparison from "./DiscussionComparison.ts";
import * as Store from "./comparisonStore.ts";

const decodeRequest = Schema.decodeEffect(DiscussionRequest);
const parentThreadId = ThreadId.make("parent");
const threadId = ThreadId.make("side");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "source-model",
  options: [{ id: "effort", value: "high" }],
};
const start = {
  action: "start",
  threadId,
  parentThreadId,
  modelSelection,
  commandId: CommandId.make("first"),
  messageId: MessageId.make("initial-question"),
  text: "neutral problem",
  passage: "Nimm Ansatz B. Behalte das bestehende Schema.",
} as const;
const provenance = { createdBy: "user", creationSource: "web" } as const;

const fixture = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const started = yield* Queue.unbounded<string>();
  const turns = new Map<ThreadId, StubAdapter.StubTurn>();
  const calls = Calls.make(Quiescence.makeController().tracker);
  const adapter = StubAdapter.make({
    key: "codex",
    config: { driver: "codex" },
    turns,
    calls: { ...calls, suspend: () => Effect.undefined },
  });
  const registry = ProviderAdapterRegistry.layerFromAdapters([
    {
      ...adapter,
      openSession: (input) =>
        adapter.openSession(input).pipe(
          Effect.map((session) => ({
            ...session,
            startTurn: (turn) =>
              session
                .startTurn(turn)
                .pipe(Effect.tap(() => Queue.offer(started, turn.message.text))),
          })),
        ),
    },
  ]);
  const runtime = (runEffectWorker = true, recoverOnStartup = false) =>
    ProviderReplayHarness.layerWithRegistry({ name: "discussion" }, registry, {
      databaseLayer: Layer.succeed(SqlClient.SqlClient, sql),
      scratchWorkspace: true,
      runEffectWorker,
      recoverOnStartup,
      settings: {
        providerInstances: { [adapter.instanceId]: { driver: adapter.driver, enabled: true } },
      },
    });
  return { runtime, turns, started, sql };
});

const createChat = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const service = yield* DiscussionComparison.DiscussionComparison;
  yield* orchestrator.dispatch({
    ...provenance,
    type: "thread.create",
    threadId: parentThreadId,
    commandId: CommandId.make("parent-create"),
    projectId: ProjectId.make("scratch"),
    title: "Parent",
    modelSelection: { ...modelSelection, model: "new-parent-pick" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
  });
  yield* orchestrator.dispatch({
    ...provenance,
    type: "thread.fork",
    commandId: CommandId.make("fork"),
    sourceThreadId: parentThreadId,
    targetThreadId: threadId,
    sourcePoint: { type: "latest_stable" },
    sideChat: true,
  });
  return { orchestrator, service };
});

const independent = Effect.gen(function* () {
  const { orchestrator, service } = yield* createChat;
  expect((yield* Effect.flip(service.request({ ...start, text: "Nimm Ansatz B." }))).reason).toBe(
    "disclosure",
  );
  expect(yield* service.request(start)).toBe("waiting");
  expect(yield* service.request(start)).toBe("waiting");
  const projection = yield* orchestrator.getThreadProjection(threadId);
  expect(projection.runs).toHaveLength(1);
  expect(projection.runs[0]?.modelSelection).toEqual(modelSelection);
  expect(projection.runs[0]?.freshContext).toBe(true);
  expect(projection.messages.map((m) => m.text)).toEqual([start.text]);
  expect(projection.visibleTurnItems.some((row) => row.sourceThreadId === parentThreadId)).toBe(
    false,
  );
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const effects = yield* outbox.listByCommandId(start.commandId);
  expect(JSON.stringify([effects, projection])).not.toContain(start.passage);
  const sink = yield* EventSink.EventSinkV2;
  const stored = yield* sink
    .readByCommandId({ commandId: start.commandId })
    .pipe(Stream.runCollect);
  expect(JSON.stringify(stored)).not.toContain(start.passage);
  return { orchestrator, service, sink, outbox };
});

const emit = Effect.fn("DiscussionTest.emit")(function* (
  turn: StubAdapter.StubTurn,
  builder: ProviderEventBuilder,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const built = yield* builder.build(turn, {
    orchestrator,
    nextMessageId: () => MessageId.make("answer"),
  });
  const afterSequence = yield* sink.latestSequence();
  yield* Queue.offerAll(turn.session, built.events);
  yield* sink.stream({ threadId, afterSequence }).pipe(
    Stream.filter(({ event }) => built.ingested?.(event) === true),
    Stream.runHead,
  );
});

it.effect("checks the live permission mode when committing even the initial turn", () =>
  Effect.gen(function* () {
    const { runtime, sql } = yield* fixture;
    yield* Effect.gen(function* () {
      const { orchestrator, service } = yield* createChat;
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("higher-permissions"),
        threadId,
        runtimeMode: "full-access",
      });
      expect((yield* Effect.flip(service.request(start))).reason).toBe("dispatch");
      expect((yield* orchestrator.getThreadProjection(threadId)).runs).toHaveLength(0);
      expect(yield* Store.status(sql, threadId)).toBe("none");
    }).pipe(Effect.provide(runtime()));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory), Effect.scoped),
);

it.effect("does not start a committed discussion after permissions change", () =>
  Effect.gen(function* () {
    const { runtime, started } = yield* fixture;
    yield* Effect.gen(function* () {
      const { orchestrator, service } = yield* createChat;
      const { passage: _, ...initial } = start;
      yield* service.request(initial);
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("raise"),
        threadId,
        runtimeMode: "full-access",
      });
      const worker = yield* OrchestrationEffectWorkerV2;
      yield* worker.drain();
      expect(yield* Queue.size(started)).toBe(0);
      expect((yield* orchestrator.getThreadProjection(threadId)).runs[0]?.status).toBe("failed");
    }).pipe(Effect.provide(runtime(false)));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory), Effect.scoped),
);

it.effect("keeps the composer's attachment and context without leaking reply references", () =>
  Effect.gen(function* () {
    const { runtime } = yield* fixture;
    yield* Effect.gen(function* () {
      const { orchestrator, service } = yield* createChat;
      const reference = {
        version: 1,
        kind: "thread",
        contextId: "parent",
        label: "Parent",
        threadId: parentThreadId,
        environmentId: "local",
        title: "Parent",
      };
      const withReference = yield* decodeRequest({
        ...start,
        context: { version: 1, records: [reference] },
      });
      const rejected = yield* Effect.flip(service.request(withReference));
      expect(rejected.reason).toBe("disclosure");
      const file = { name: "notes.md", mimeType: "text/markdown", sizeBytes: 4 };
      const attachments = [{ type: "file", id: "upload-1", ...file }] as const;
      const context = {
        version: 1,
        records: [
          {
            version: 1,
            kind: "file",
            contextId: "notes",
            label: file.name,
            attachmentId: "upload-1",
            ...file,
          },
        ],
      } as const;
      const request = yield* decodeRequest({ ...start, attachments, context });
      expect(yield* service.request(request)).toBe("waiting");
      const projection = yield* orchestrator.getThreadProjection(threadId);
      expect(projection.messages).toMatchObject([{ text: start.text, attachments, context }]);
      expect(JSON.stringify(projection)).not.toContain(start.passage);
    }).pipe(Effect.provide(runtime(false)));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory), Effect.scoped),
);

it.effect.each(["immediate", "independent"])(
  "delivers the full long passage in the %s discussion flow",
  (flow) =>
    Effect.gen(function* () {
      const { runtime, started, turns } = yield* fixture;
      const passage = 'A long paragraph with "quotes".\n'.repeat(5000) + "Final line.";
      yield* Effect.gen(function* () {
        const { service } = yield* createChat;
        const { passage: _, ...initial } = start;
        const request = yield* decodeRequest(
          flow === "immediate"
            ? { ...initial, text: "Selected passage:\n" + JSON.stringify(passage) }
            : { ...initial, passage },
        );
        yield* service.request(request);
        if (flow === "independent") {
          expect(yield* Queue.take(started)).toBe(start.text);
          const turn = turns.get(threadId)!;
          yield* emit(turn, ProviderEvents.turnRunning(threadId));
          yield* emit(turn, ProviderEvents.assistantMessage(threadId, "Independent assessment"));
          yield* emit(turn, ProviderEvents.turnCompleted(threadId));
        }
        expect(yield* Queue.take(started)).toContain(JSON.stringify(passage));
      }).pipe(Effect.provide(runtime()));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory), Effect.scoped),
);

it.effect("releases once after the completed assessment without a browser", () =>
  Effect.gen(function* () {
    const { runtime, turns, started, sql } = yield* fixture;
    yield* Effect.gen(function* () {
      const { service, orchestrator } = yield* independent;
      expect(yield* Queue.take(started)).toBe(start.text);
      const turn = turns.get(threadId)!;
      yield* emit(turn, ProviderEvents.turnRunning(threadId));
      yield* emit(turn, ProviderEvents.assistantMessage(threadId, "Independent assessment"));
      yield* service.recover;
      expect(yield* service.request({ action: "status", threadId })).toBe("waiting");
      expect((yield* orchestrator.getThreadProjection(threadId)).runs).toHaveLength(1);
      const job = yield* Store.readJob(sql, threadId);
      yield* emit(turn, ProviderEvents.turnCompleted(threadId));
      const completed = yield* orchestrator.getThreadProjection(threadId);
      if (completed.runs.length === 1) expect(Store.assessment(job!, completed)).toBe("ready");
      expect(yield* Queue.take(started)).toContain(start.passage);
      yield* service.recover;
      expect(yield* service.request({ action: "retry", threadId })).toBe("sent");
      expect(yield* Store.readJob(sql, threadId)).toBeNull();
      expect((yield* orchestrator.getThreadProjection(threadId)).runs).toHaveLength(2);
      expect((yield* orchestrator.getThreadProjection(parentThreadId)).runs).toHaveLength(0);
    }).pipe(Effect.provide(runtime()));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory), Effect.scoped),
);

it.effect("recovers automatically after closing and reopening the SQLite database", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-discussion-" });
    const database = () => SqlitePersistence.layerFromPath(`${directory}/statev2.sqlite`);
    yield* Effect.gen(function* () {
      const { runtime, turns, started, sql } = yield* fixture;
      yield* Effect.gen(function* () {
        const { outbox } = yield* independent;
        expect(yield* Queue.take(started)).toBe(start.text);
        const turn = turns.get(threadId)!;
        yield* emit(turn, ProviderEvents.turnRunning(threadId));
        yield* emit(turn, ProviderEvents.assistantMessage(threadId, "Independent assessment"));
        yield* emit(turn, ProviderEvents.turnCompleted(threadId));
        yield* outbox.awaitSettled(`effect:checkpoint.capture:${turn.runId}`);
        expect(yield* Store.status(sql, threadId)).toBe("waiting");
      }).pipe(Effect.provide(runtime()), Effect.provideService(ServerActivation, Effect.never));
    }).pipe(Effect.provide(database()));
    yield* Effect.gen(function* () {
      const { runtime, sql } = yield* fixture;
      yield* Effect.gen(function* () {
        const service = yield* DiscussionComparison.DiscussionComparison;
        yield* service.recover;
        expect(yield* Store.status(sql, threadId)).toBe("sent");
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projection = yield* orchestrator.getThreadProjection(threadId);
        expect(projection.messages.filter((m) => m.text.includes(start.passage))).toHaveLength(1);
        expect(projection.runs).toHaveLength(2);
        expect(projection.runs[1]?.discussionPhase).toBe("comparison");
      }).pipe(
        Effect.provide(runtime(false)),
        Effect.provideService(ServerActivation, Effect.never),
      );
    }).pipe(Effect.provide(database()));
    // Another crash after commit, before any worker has claimed the second turn.
    yield* Effect.gen(function* () {
      const { runtime, started } = yield* fixture;
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projection = yield* orchestrator.getThreadProjection(threadId);
        expect(projection.runs[1]?.queueHeld).not.toBe(true);
        expect(yield* Queue.take(started)).toContain(start.passage);
        expect((yield* orchestrator.getThreadProjection(threadId)).runs).toHaveLength(2);
      }).pipe(Effect.provide(runtime(true, true)));
    }).pipe(Effect.provide(database()));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("deduplicates competing workers after the assessment finishes", () =>
  Effect.gen(function* () {
    const { runtime, turns, started, sql } = yield* fixture;
    yield* Effect.gen(function* () {
      const { outbox, service, orchestrator } = yield* independent;
      expect(yield* Queue.take(started)).toBe(start.text);
      const turn = turns.get(threadId)!;
      yield* emit(turn, ProviderEvents.turnRunning(threadId));
      yield* emit(turn, ProviderEvents.assistantMessage(threadId, "Independent assessment"));
      yield* emit(turn, ProviderEvents.turnCompleted(threadId));
      yield* outbox.awaitSettled(`effect:checkpoint.capture:${turn.runId}`);
      expect(yield* Store.status(sql, threadId)).toBe("waiting");
      yield* Effect.all([service.recover, service.recover], { concurrency: "unbounded" });
      expect(yield* Store.status(sql, threadId)).toBe("sent");
      const projection = yield* orchestrator.getThreadProjection(threadId);
      expect(projection.messages.filter((m) => m.text.includes(start.passage))).toHaveLength(1);
      expect(projection.runs).toHaveLength(2);
    }).pipe(Effect.provide(runtime()), Effect.provideService(ServerActivation, Effect.never));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory), Effect.scoped),
);

it.effect.each([
  "cancel",
  "changed mode",
  "changed model",
  "archive",
  "intervening run",
  "interrupted",
  "no answer",
  "rollback requested",
  "provider stop",
  "replaced prompt",
  "restarted attempt",
  "steer",
  "cancelled answer",
  "partial answer",
  "changed permissions",
  "cancel just before commit",
] as const)("withholds a pending passage across recovery after %s", (scenario) =>
  Effect.gen(function* () {
    const { runtime, turns, started, sql } = yield* fixture;
    yield* Effect.gen(function* () {
      const { service, orchestrator, sink, outbox } = yield* independent;
      expect(yield* Queue.take(started)).toBe(start.text);
      const turn = turns.get(threadId)!;
      yield* emit(turn, ProviderEvents.turnRunning(threadId));
      if (scenario !== "no answer")
        yield* emit(turn, ProviderEvents.assistantMessage(threadId, "Independent assessment"));
      if (scenario === "cancel")
        expect(yield* service.request({ action: "cancel", threadId })).toBe("cancelled");
      yield* emit(
        turn,
        scenario === "interrupted"
          ? ProviderEvents.turnInterrupted(threadId)
          : ProviderEvents.turnCompleted(threadId),
      );
      yield* outbox.awaitSettled(`effect:checkpoint.capture:${turn.runId}`);
      const commandId = CommandId.make("change");
      switch (scenario) {
        case "cancel just before commit": {
          const job = (yield* Store.readJob(sql, threadId))!;
          expect(Store.assessment(job, yield* orchestrator.getThreadProjection(threadId))).toBe(
            "ready",
          );
          expect(yield* service.request({ action: "cancel", threadId })).toBe("cancelled");
          const guard = {
            action: "release",
            commandId: job.commandId,
            messageId: job.messageId,
            modelSelection,
            threadId,
          } as const;
          const result = yield* orchestrator
            .dispatch({
              ...provenance,
              type: "message.dispatch",
              commandId: job.commandId,
              threadId,
              messageId: job.messageId,
              modelSelection,
              text: job.passage,
              attachments: [],
              dispatchMode: { type: "start_immediately" },
            })
            .pipe(Effect.provideService(Store.DiscussionCommit, guard), Effect.exit);
          expect(result._tag).toBe("Failure");
          expect(yield* outbox.listByCommandId(job.commandId)).toHaveLength(0);
          break;
        }
        case "rollback requested": {
          const now = yield* DateTime.now;
          yield* sink.write({
            events: [
              {
                id: EventId.make("rollback"),
                type: "checkpoint.rollback-requested",
                threadId,
                occurredAt: now,
                providerInstanceId: modelSelection.instanceId,
                payload: {
                  scopeId: CheckpointScopeId.make("scope"),
                  checkpointId: CheckpointId.make("checkpoint"),
                  requestedAt: now,
                },
              },
            ],
          });
          expect(yield* Store.status(sql, threadId)).toBe("withheld");
          break;
        }
        case "provider stop": {
          const { turnItems } = yield* orchestrator.getThreadProjection(threadId);
          const answer = turnItems.find((item) => item.type === "assistant_message")!;
          yield* sink.write({
            events: [
              turnItemUpdatedEvent("stop", {
                ...answer,
                id: derive.runSignalTurnItem({
                  runId: turn.runId,
                  signal: PROVIDER_STOP_REASON_SIGNAL,
                }),
                type: "system_notice",
                level: "warning",
                message: "Stopped by hook",
              }),
            ],
          });
          break;
        }
        case "changed permissions":
          yield* orchestrator.dispatch({
            type: "thread.runtime-mode.set",
            commandId,
            threadId,
            runtimeMode: "full-access",
          });
          break;
        case "steer": {
          const { turnItems } = yield* orchestrator.getThreadProjection(threadId);
          const prompt = turnItems.find((item) => item.type === "user_message")!;
          yield* sink.write({
            events: [turnItemUpdatedEvent("steer", { ...prompt, inputIntent: "steer" })],
          });
          expect(yield* Store.status(sql, threadId)).toBe("withheld");
          break;
        }
        case "cancelled answer":
        case "partial answer": {
          const { turnItems } = yield* orchestrator.getThreadProjection(threadId);
          const answer = turnItems.find((item) => item.type === "assistant_message")!;
          yield* sink.write({
            events: [
              turnItemUpdatedEvent(
                "discard",
                scenario === "cancelled answer"
                  ? { ...answer, status: "cancelled" }
                  : { ...answer, phase: "partial_answer" },
              ),
            ],
          });
          break;
        }
        case "changed mode":
          yield* orchestrator.dispatch({
            type: "thread.interaction-mode.set",
            commandId,
            threadId,
            interactionMode: "plan",
          });
          yield* orchestrator.dispatch({
            type: "thread.interaction-mode.set",
            commandId: CommandId.make("restore"),
            threadId,
            interactionMode: "default",
          });
          break;
        case "changed model":
          yield* orchestrator.dispatch({
            type: "thread.model-selection.set",
            commandId,
            threadId,
            modelSelection: { ...modelSelection, options: [] },
          });
          break;
        case "archive":
          yield* orchestrator.dispatch({ type: "thread.archive", commandId, threadId });
          break;
        case "intervening run":
          yield* orchestrator.dispatch({
            ...provenance,
            type: "message.dispatch",
            commandId,
            threadId,
            messageId: MessageId.make("other"),
            text: "Different task",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          break;
        case "restarted attempt":
        case "replaced prompt": {
          const [run] = (yield* orchestrator.getThreadProjection(threadId)).runs;
          yield* sink.write({
            events: [
              runEvent("replacement", "run.updated", {
                ...run!,
                ...(scenario === "restarted attempt"
                  ? { activeAttemptId: RunAttemptId.make("new-attempt") }
                  : { userMessageId: MessageId.make("new-prompt") }),
              }),
            ],
          });
          expect(yield* Store.status(sql, threadId)).toBe("withheld");
          break;
        }
      }
      yield* service.recover;
      expect(yield* service.request({ action: "retry", threadId })).toBe(
        scenario.startsWith("cancel ") || scenario === "cancel" ? "cancelled" : "withheld",
      );
      expect(yield* Store.readJob(sql, threadId)).toBeNull();
      const p = yield* orchestrator.getThreadProjection(threadId);
      expect(p.runs).toHaveLength(scenario === "intervening run" ? 2 : 1);
      expect(p.messages.some((m) => m.text.includes(start.passage))).toBe(false);
    }).pipe(Effect.provide(runtime()), Effect.provideService(ServerActivation, Effect.never));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory), Effect.scoped),
);

it.effect.each(["rejected", "unknown"] as const)(
  "retries a %s dispatch with the correct receipt identity",
  (outcome) =>
    Effect.gen(function* () {
      const { runtime, turns, started, sql } = yield* fixture;
      yield* Effect.gen(function* () {
        const { service, sink, outbox, orchestrator } = yield* independent;
        yield* Queue.take(started);
        const turn = turns.get(threadId)!;
        yield* emit(turn, ProviderEvents.turnRunning(threadId));
        yield* emit(turn, ProviderEvents.assistantMessage(threadId, "Independent assessment"));
        yield* emit(turn, ProviderEvents.turnCompleted(threadId));
        yield* outbox.awaitSettled(`effect:checkpoint.capture:${turn.runId}`);
        const job = (yield* Store.readJob(sql, threadId))!;
        if (outcome === "rejected") {
          yield* sink.commitRejectedCommand({
            threadId,
            commandType: "message.dispatch",
            commandId: job.commandId,
            rejectedAt: yield* DateTime.now,
            error: "test rejection",
          });
          yield* service.recover;
        } else {
          yield* sql`UPDATE discussion_comparisons SET status='failed' WHERE thread_id=${threadId}`;
        }
        expect(yield* Store.status(sql, threadId)).toBe("failed");
        expect(yield* service.request({ action: "retry", threadId })).toBe("sent");
        const [row] = yield* sql<{
          command_id: string;
        }>`SELECT command_id FROM discussion_comparisons WHERE thread_id=${threadId}`;
        expect(row?.command_id === job.commandId).toBe(outcome === "unknown");
        yield* service.recover;
        const p = yield* orchestrator.getThreadProjection(threadId);
        expect(p.messages.filter((m) => m.text.includes(start.passage))).toHaveLength(1);
      }).pipe(Effect.provide(runtime()), Effect.provideService(ServerActivation, Effect.never));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory), Effect.scoped),
);
