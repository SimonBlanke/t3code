import * as SecureRandom from "effect/crypto/SecureRandom";
import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DISCUSSION_ONLY,
  DiscussionError,
  assessmentRepeatsPassage,
  type DiscussionRequest,
  type DiscussionStatus,
} from "@t3tools/contracts/discussion";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";
import * as Store from "./comparisonStore.ts";

export class DiscussionComparison extends Context.Service<
  DiscussionComparison,
  {
    readonly request: (
      input: DiscussionRequest,
    ) => Effect.Effect<DiscussionStatus, DiscussionError>;
    readonly recover: Effect.Effect<void, SqlError.SqlError>;
  }
>()("t3/discussion/DiscussionComparison") {}

const encodePassage = Schema.encodeEffect(Schema.fromJsonString(Schema.String));

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sink = yield* EventSink.EventSinkV2;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;

  const start = Effect.fn("DiscussionComparison.start")(function* (
    input: Extract<DiscussionRequest, { action: "start" }>,
  ) {
    if (
      input.passage !== undefined &&
      assessmentRepeatsPassage(input.text, input.passage, input.context)
    ) {
      return yield* new DiscussionError({ reason: "disclosure" });
    }
    const { commandId, messageId, modelSelection, threadId, text } = input;
    yield* threads
      .dispatch({
        type: "message.dispatch",
        commandId,
        messageId,
        modelSelection,
        threadId,
        text,
        attachments: input.attachments ?? [],
        ...(input.context ? { context: input.context } : {}),
        createdBy: "user",
        creationSource: "web",
        freshContext: true,
        dispatchMode: { type: "start_immediately" },
      })
      .pipe(
        Effect.provideService(Store.DiscussionCommit, input),
        Effect.catch((error) =>
          Effect.gen(function* () {
            yield* Effect.logWarning("Discussion start failed", { threadId, error: error._tag });
            const receipt = yield* receipts.getByCommandId(commandId).pipe(
              Effect.tapError((cause) =>
                Effect.logWarning("Discussion receipt unavailable", {
                  threadId,
                  error: cause._tag,
                }),
              ),
              Effect.mapError(() => new DiscussionError({ reason: "unknown" })),
            );
            if (Option.exists(receipt, (r) => r.status === "accepted" && r.threadId === threadId))
              return;
            return yield* new DiscussionError({ reason: "dispatch" });
          }),
        ),
      );
    return input.passage === undefined ? ("none" as const) : ("waiting" as const);
  });

  const release = Effect.fn("DiscussionComparison.release")(function* (
    threadId: ThreadId,
    job: Store.Pending,
  ) {
    const state = yield* Store.readAssessment(projections, threadId, job);
    if (state === "waiting") return;
    if (state === "withheld") {
      yield* Store.withhold(sql, threadId);
      return;
    }
    // A turn is completed before checkpoint capture. The orchestrator queues starts until it settles.
    const capture = `effect:checkpoint.capture:${job.runId}`;
    yield* outbox.awaitSettled(capture);
    if (
      Option.exists(
        yield* outbox.get(capture),
        (effect) => effect.status === "failed" || effect.status === "cancelled",
      )
    ) {
      yield* Store.withhold(sql, threadId);
      return;
    }
    // A user can cancel while the checkpoint is being captured. The commit guard checks again under lock.
    if ((yield* Store.status(sql, threadId)) !== "waiting") return;
    const { commandId, messageId, modelSelection } = job;
    const guard = { action: "release", commandId, messageId, modelSelection, threadId } as const;
    const text = [
      DISCUSSION_ONLY,
      "Compare your independent assessment with this original assistant passage. Explain agreements, disagreements and any changes to your conclusion, with reasons.",
      yield* encodePassage(job.passage),
    ].join("\n\n");
    yield* threads
      .dispatch({
        type: "message.dispatch",
        commandId,
        messageId,
        modelSelection,
        threadId,
        text,
        createdBy: "user",
        creationSource: "web",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      })
      .pipe(Effect.provideService(Store.DiscussionCommit, guard));
  });

  const process = Effect.fn("DiscussionComparison.process")(function* (threadId: ThreadId) {
    const job = yield* Store.readJob(sql, threadId).pipe(
      Effect.catchIf(Schema.isSchemaError, () =>
        Effect.gen(function* () {
          yield* Effect.logError("Invalid saved discussion comparison", { threadId });
          yield* Store.withhold(sql, threadId);
          return null;
        }),
      ),
    );
    if (!job || job.status !== "waiting") return;
    yield* release(threadId, job).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          yield* Effect.logWarning("Could not release discussion comparison", {
            threadId,
            error: error._tag,
          });
          // The sent transition and command receipt commit together. Never undo either on a lost reply.
          yield* sql`UPDATE discussion_comparisons SET status = 'failed'
            WHERE thread_id = ${threadId} AND command_id = ${job.commandId} AND status = 'waiting'`;
        }),
      ),
    );
  });

  const recover = Effect.gen(function* () {
    const pending = yield* sql<{
      thread_id: ThreadId;
    }>`SELECT thread_id FROM discussion_comparisons WHERE status = 'waiting'`;
    yield* Effect.forEach(pending, ({ thread_id }) => process(thread_id), {
      discard: true,
      concurrency: 4,
    });
  });

  const request = Effect.fn("DiscussionComparison.request")(
    function* (input: DiscussionRequest) {
      const { threadId } = input;
      switch (input.action) {
        case "start":
          return yield* start(input);
        case "cancel":
          yield* Store.withhold(sql, threadId, "cancelled");
          break;
        case "retry": {
          const previous = yield* Store.readJob(sql, threadId);
          if (previous?.status !== "failed") break;
          const receipt = yield* receipts.getByCommandId(previous.commandId);
          const commandId = Option.exists(receipt, (row) => row.status === "rejected")
            ? CommandId.make(SecureRandom.uuidV4Unsafe())
            : previous.commandId;
          const claimed =
            yield* sql`UPDATE discussion_comparisons SET command_id = ${commandId}, status = 'waiting'
          WHERE thread_id = ${threadId} AND status = 'failed' AND command_id = ${previous.commandId} RETURNING thread_id`;
          if (claimed.length) yield* process(threadId);
          break;
        }
        case "status":
          break;
      }
      return yield* Store.status(sql, threadId);
    },
    Effect.mapError((error) =>
      error._tag === "DiscussionError" ? error : new DiscussionError({ reason: "storage" }),
    ),
  );

  // Take the cursor before the sweep, so a completion racing startup is never missed.
  yield* forkParked(
    Effect.gen(function* () {
      const afterSequence = yield* sink.latestSequence();
      yield* recover;
      yield* sink.stream({ afterSequence, eventType: "run.updated" }).pipe(
        Stream.filter(
          ({ event }) =>
            event.type === "run.updated" &&
            event.payload.ordinal === 1 &&
            event.payload.freshContext === true &&
            event.payload.status === "completed",
        ),
        Stream.mapEffect(({ event }) => process(event.threadId), { concurrency: 4 }),
        Stream.runDrain,
      );
    }).pipe(
      Effect.tapError((error) =>
        Effect.logError("Discussion comparison stream failed", { error: error._tag }),
      ),
      // oxlint-disable-next-line t3code/no-unbounded-retry -- this scoped server worker must resume after storage outages and rescans only unclaimed jobs
      Effect.retry({ schedule: Schedule.spaced("5 seconds") }),
    ),
  );
  return DiscussionComparison.of({ request, recover });
});

export const layer = Layer.effect(DiscussionComparison, make);
