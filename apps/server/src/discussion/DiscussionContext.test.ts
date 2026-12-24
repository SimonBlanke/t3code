import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { PrepareDiscussionInput } from "@t3tools/contracts/discussion";
import type {
  OrchestrationV2TurnItem,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import {
  makeRun,
  makeThread,
  makeTurnItem,
  makeDynamicToolItem,
} from "../../testkit/PersistenceFixtures.ts";
import * as Calls from "../../testkit/story/Calls.ts";
import * as StubAdapter from "../../testkit/story/StubAdapter.ts";
import {
  BUNDLED_CLAUDE_MODEL_CATALOG,
  capClaudeCatalogEffort,
  resolveClaudeModelsForVersion,
} from "../provider/ClaudeModelCatalog.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DiscussionContext from "./DiscussionContext.ts";
import { readDiscussionHistory } from "./discussionHistory.ts";
import { discussionPrompt } from "./discussionPrompt.ts";

const decodePreparation = Schema.decodeEffect(PrepareDiscussionInput);
const environmentId = EnvironmentId.make("local");
const threadId = ThreadId.make("scratch");
const now = DateTime.makeUnsafe("2026-03-01T00:00:00Z");
const shell: OrchestrationV2ThreadShell = {
  ...makeThread(threadId, now, { projectId: ProjectId.make("scratch-project") }),
  latestRunId: null,
  activeRunId: null,
  status: "idle",
  pendingRuntimeRequest: null,
  latestVisibleMessage: null,
  latestUserMessageAt: null,
  hasActionableProposedPlan: false,
  itemCount: 3,
  visibleItemCount: 3,
};
const input: PrepareDiscussionInput = {
  mode: "second-opinion",
  citation: {
    version: 1,
    environmentId,
    threadId,
    messageId: MessageId.make("selection"),
    start: 4,
    end: 21,
    text: "the blue approach",
    prefix: "Use ",
    suffix: ".",
  },
};
const sourceRun = makeRun(threadId, RunId.make("selected-run"), now, {
  modelSelection: {
    ...shell.modelSelection,
    model: "previous-model",
    options: [{ id: "effort", value: "high" }],
  },
});
const question = (id: string, text: string) =>
  makeTurnItem(threadId, TurnItemId.make(id), now, {
    type: "user_message",
    runId: sourceRun.id,
    createdBy: "user",
    creationSource: "web",
    messageId: MessageId.make(id),
    text,
    attachments: [],
    inputIntent: "turn_start",
  });
const reply = makeTurnItem(threadId, TurnItemId.make("answer"), now, {
  type: "assistant_message",
  runId: sourceRun.id,
  messageId: input.citation.messageId,
  text: "Use **the blue** [approach](https://example.test).",
  streaming: false,
});
const row = (item: OrchestrationV2TurnItem, position: number) => ({
  position,
  visibility: "local" as const,
  sourceThreadId: threadId,
  sourceItemId: item.id,
  item,
});
const history = [
  question("first", "Initial user goal"),
  question("next", "Refined constraints"),
  reply,
].map(row);
const instanceId = ProviderInstanceId.make("claudeAgent");
const driver = ProviderDriverKind.make("claudeAgent");
const snapshot: ServerProvider = {
  instanceId,
  driver,
  enabled: true,
  installed: true,
  status: "ready",
  auth: { status: "authenticated" },
  version: null,
  checkedAt: "2026-03-01T00:00:00Z",
  models: resolveClaudeModelsForVersion(BUNDLED_CLAUDE_MODEL_CATALOG, "99.0.0"),
  slashCommands: [],
  skills: [],
};
const layer = (
  generateDiscussionContext: NonNullable<
    ProviderInstance["textGeneration"]["generateDiscussionContext"]
  >,
  enabled = true,
  models = snapshot.models,
  rows = history,
) => {
  const instance: ProviderInstance = {
    instanceId,
    driverKind: driver,
    enabled,
    displayName: undefined,
    continuationIdentity: { driverKind: driver, continuationKey: instanceId },
    snapshot: {
      resolveMaintenance: () =>
        Effect.succeed({ provider: driver, packageName: null, update: null }),
      getSnapshot: Effect.succeed({ ...snapshot, models }),
      refresh: Effect.succeed(snapshot),
      streamChanges: Stream.empty,
      applyUsageLimits: () => Effect.void,
    },
    orchestrationAdapter: StubAdapter.make({
      key: instanceId,
      config: { driver },
      calls: Calls.make(Quiescence.makeController().tracker),
      turns: new Map(),
    }),
    textGeneration: {
      ...TextGenerationOperations.fromRunner("unexpected", () =>
        Effect.die("unexpected text generation"),
      ),
      generateDiscussionContext,
    },
  };
  return Layer.effect(
    DiscussionContext.DiscussionContext,
    DiscussionContext.make(
      environmentId,
      {
        homeDirectory: "/home/user",
        projectRoot: () => Effect.succeed("/work/project"),
        getThreadShell: () => Effect.succeed(shell),
        throughRun: () => Effect.succeed({ runs: [sourceRun], turnItems: [] }),
        getTimelinePage: (_id, { view, beforePosition }) => {
          expect(view).toBe("messages");
          const initial = beforePosition === undefined;
          return Effect.succeed({
            items: initial ? rows.slice(0, 1) : rows,
            totalItems: rows.length,
            hasMore: initial,
            hasEarlier: false,
          });
        },
      },
      { listInstances: Effect.succeed([instance]), getInstance: () => Effect.succeed(instance) },
    ),
  ).pipe(
    Layer.provide(
      ServerSettings.layerTest({ providerInstances: { [instanceId]: { driver, enabled } } }),
    ),
    Layer.provide(ProviderInstallationGate.layer),
  );
};

it.effect(
  "uses the bundled Sonnet alias at medium effort and preserves the Scratch discussion model",
  () =>
    Effect.gen(function* () {
      const service = yield* DiscussionContext.DiscussionContext;
      expect(yield* service.prepare(input)).toEqual({
        context: "Neutral task",
        partialHistory: false,
        modelSelection: sourceRun.modelSelection,
      });
    }).pipe(
      Effect.provide(
        layer(({ prompt, modelSelection }) => {
          const model = snapshot.models.find((m) => m.aliases?.includes("sonnet"));
          expect(modelSelection).toEqual({
            instanceId,
            model: model?.slug,
            options: [{ id: "effort", value: "medium" }],
          });
          for (const text of [
            "Initial user goal",
            "Refined constraints",
            "neutral",
            '"position":1',
          ])
            expect(prompt).toContain(text);
          expect(prompt).toContain('"topicReference":"the blue approach"');
          expect(prompt).not.toContain("example.test");
          expect(prompt).not.toContain('"assistant"');
          return Effect.succeed({ context: " Neutral task " });
        }),
      ),
    ),
);
it.effect("rejects foreign, fabricated and stale selections before using a provider", () =>
  Effect.gen(function* () {
    const service = yield* DiscussionContext.DiscussionContext;
    for (const patch of [
      { environmentId: EnvironmentId.make("other") },
      { text: "missing" },
      { messageId: MessageId.make("wrong") },
    ]) {
      const error = yield* Effect.flip(
        service.prepare({ ...input, citation: { ...input.citation, ...patch } }),
      );
      expect(error.reason).toBe("source");
    }
  }).pipe(Effect.provide(layer(() => Effect.die("unexpected summary")))),
);
it.effect("verifies the entire displayed passage before shortening history", () => {
  const code = "const value = 2;\n\n\n  console.log(value);";
  const paragraph = "Änderungen an der Architektur. ".repeat(2800);
  const markdown = [
    "## 2. Komponenten",
    "1. Erste Idee\n2. Zweite Idee",
    "Prüfe [src/alpha.ts](/work/project/src/alpha.ts:42) und `/work/project/lib/bar.ts`.",
    "```ts\n" + code + "\n```",
    paragraph + "Ende.",
  ].join("\n\n");
  const text = [
    "2. Komponenten",
    "Erste Idee\nZweite Idee",
    "Prüfe alpha.ts · L42 und bar.ts.",
    code,
    paragraph + "Ende.",
  ].join("\n\n");
  const rows = [question("first", "Welche Änderungen?"), { ...reply, text: markdown }].map(row);
  return Effect.gen(function* () {
    const service = yield* DiscussionContext.DiscussionContext;
    for (const mode of ["deep-dive", "alternatives", "second-opinion"] as const) {
      const request = yield* decodePreparation({
        mode,
        citation: { ...input.citation, text, start: 0, end: text.length },
      });
      expect((yield* service.prepare(request)).context).toBe("Scope");
    }
    const forged = { ...input.citation, text: text.replace("= 2", "< 2") };
    const failure = yield* Effect.flip(service.prepare({ ...input, citation: forged }));
    expect(failure.sourceIssue).toBe("mismatch");
    expect(failure.message).toMatch(/match/i);
  }).pipe(
    Effect.provide(
      layer(
        ({ prompt }) => {
          expect(prompt).toContain(JSON.stringify(text));
          return Effect.succeed({ context: "Scope" });
        },
        true,
        snapshot.models,
        rows,
      ),
    ),
  );
});
it.effect(
  "distinguishes unfinished, interrupted and missing replies before requesting a summary",
  () =>
    Effect.gen(function* () {
      const service = yield* DiscussionContext.DiscussionContext;
      const unfinished = yield* Effect.flip(service.prepare(input));
      const interrupted = yield* Effect.flip(
        service.prepare({
          ...input,
          citation: { ...input.citation, messageId: MessageId.make("stopped") },
        }),
      );
      const missing = yield* Effect.flip(
        service.prepare({
          ...input,
          citation: { ...input.citation, messageId: MessageId.make("unknown") },
        }),
      );
      expect(unfinished.sourceIssue).toBe("unfinished");
      expect(interrupted.sourceIssue).toBe("interrupted");
      expect(missing.sourceIssue).toBe("missing");
      expect(unfinished.message).toMatch(/finish/i);
      expect(interrupted.message).toMatch(/ended/i);
      expect(missing.message).toMatch(/find|found/i);
    }).pipe(
      Effect.provide(
        layer(() => Effect.die("unexpected summary"), true, snapshot.models, [
          row({ ...reply, streaming: true }, 0),
          row({ ...reply, messageId: MessageId.make("stopped"), status: "interrupted" }, 1),
        ]),
      ),
    ),
);
it.effect("never sends history to a disabled provider", () =>
  Effect.gen(function* () {
    const service = yield* DiscussionContext.DiscussionContext;
    expect((yield* Effect.flip(service.prepare(input))).reason).toBe("provider");
  }).pipe(Effect.provide(layer(() => Effect.die("unexpected summary"), false))),
);
it.effect("rejects a neutral brief that repeats the solution", () =>
  Effect.gen(function* () {
    const service = yield* DiscussionContext.DiscussionContext;
    expect((yield* Effect.flip(service.prepare(input))).reason).toBe("disclosure");
  }).pipe(Effect.provide(layer(() => Effect.succeed({ context: "THE **BLUE**\napproach." })))),
);
it.effect("times out active work, rejects excess work and frees capacity on cancellation", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    let count = 0;
    yield* Effect.gen(function* () {
      const service = yield* DiscussionContext.DiscussionContext;
      const first = yield* service.prepare(input).pipe(Effect.forkChild);
      const second = yield* Effect.flip(service.prepare(input)).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      expect((yield* Effect.flip(service.prepare(input))).reason).toBe("busy");
      yield* Fiber.interrupt(first);
      expect((yield* service.prepare(input)).context).toBe("retry");
      yield* TestClock.adjust("91 seconds");
      expect((yield* Fiber.join(second)).reason).toBe("timeout");
    }).pipe(
      Effect.provide(
        layer(() =>
          Effect.gen(function* () {
            const attempt = ++count;
            if (attempt === 2) yield* Deferred.succeed(started, undefined);
            if (attempt <= 2) return yield* Effect.never;
            return { context: "retry" };
          }),
        ),
      ),
    );
  }),
);
it("preserves the prompt and selected exchange within bounded history, without tool output", () => {
  const items = [
    question("first", "Initial user goal"),
    question("next", "Refined constraints"),
    reply,
    makeDynamicToolItem(threadId, TurnItemId.make("tool"), now, {
      output: "sensitive tool results",
    }),
    ...Array.from({ length: 10 }, (_, i) => question(String(i), "x".repeat(20000))),
  ].map(row);
  const dive = discussionPrompt({ ...input, mode: "deep-dive" }, items, false);
  expect(dive?.partialHistory).toBe(true);
  for (const text of ["Initial user goal", "Refined constraints", "the blue approach", "decisions"])
    expect(dive?.prompt).toContain(text);
  expect(dive?.prompt).not.toContain("sensitive tool results");
  expect(dive?.prompt.length).toBeLessThan(84000);
  expect(discussionPrompt({ ...input, mode: "alternatives" }, history, false)?.prompt).toContain(
    "Leave the choice open",
  );
  expect(discussionPrompt(input, [row({ ...reply, streaming: true }, 0)], false)).toBeNull();
});

it.effect("refuses a known Sonnet medium-to-low effort cap before sending any history", () =>
  Effect.gen(function* () {
    const service = yield* DiscussionContext.DiscussionContext;
    expect((yield* Effect.flip(service.prepare(input))).reason).toBe("effort");
  }).pipe(
    Effect.provide(
      layer(
        () => Effect.die("unexpected prompt"),
        true,
        capClaudeCatalogEffort(BUNDLED_CLAUDE_MODEL_CATALOG, snapshot.models, [
          { maxEffortLevel: "low" },
        ]),
      ),
    ),
  ),
);

it.effect("keeps the initial task and the question just across a 64-message page boundary", () =>
  Effect.gen(function* () {
    const rows = Array.from({ length: 90 }, (_, i) =>
      row(
        i === 26
          ? reply
          : question(
              String(i),
              i === 0
                ? "initial problem"
                : i === 25
                  ? "question at page boundary"
                  : i > 26
                    ? "later material"
                    : "x".repeat(12_000),
            ),
        i,
      ),
    );
    const result = yield* readDiscussionHistory(
      {
        getThreadShell: () => Effect.succeed(shell),
        getTimelinePage: (_id, { beforePosition, limit }) => {
          const end = Math.min(beforePosition ?? rows.length, rows.length);
          return Effect.succeed({
            items: rows.slice(Math.max(0, end - limit), end),
            totalItems: 90,
            hasMore: end < 90,
            hasEarlier: end > limit,
          });
        },
        throughRun: () => Effect.succeed({ runs: [sourceRun], turnItems: [] }),
      },
      input,
    );
    expect(result?.prompt).toContain("initial problem");
    expect(result?.prompt).toContain("question at page boundary");
    expect(result?.prompt).not.toContain("later material");
    expect(result?.partialHistory).toBe(true);
  }),
);

it.effect(
  "uses the selected fork ancestor's model and separates clears, schedules and rewinds",
  () =>
    Effect.gen(function* () {
      const ancestor = ThreadId.make("ancestor");
      const runs = ["old", "clear", "scheduled", "rewound", "main", "later"].map((name, index) =>
        makeRun(ancestor, RunId.make(name), now, {
          ordinal: index + 1,
          freshContext: [1, 2, 3, 5].includes(index),
          status: index === 3 || index === 1 ? "rolled_back" : "completed",
          completedAt: DateTime.add(now, { seconds: index === 3 ? -1 : 1 }),
          modelSelection: sourceRun.modelSelection,
        }),
      );
      const items = runs.flatMap((run, i) => [
        {
          ...question(run.id, "question-" + run.id),
          runId: run.id,
          threadId: ancestor,
          ...(i === 2 ? { scheduledTaskId: ScheduledTaskId.make("task") } : {}),
        },
        {
          ...reply,
          threadId: ancestor,
          runId: run.id,
          messageId: MessageId.make("reply-" + run.id),
        },
      ]);
      const visible = items.map((item, i) => ({ ...row(item, i), sourceThreadId: ancestor }));
      const read = (name: string) =>
        readDiscussionHistory(
          {
            getThreadShell: () =>
              Effect.succeed({
                ...shell,
                forkedFrom: { type: "run" as const, threadId: ancestor, runId: runs[5]!.id },
              }),
            getTimelinePage: () =>
              Effect.succeed({
                items: visible,
                hasEarlier: false,
                hasMore: false,
                totalItems: visible.length,
              }),
            throughRun: (id, through) => {
              expect(id).toBe(ancestor);
              expect(through).toBe(name);
              return Effect.succeed({
                runs: runs.slice(0, runs.findIndex((run) => run.id === through) + 1),
                turnItems: items,
              });
            },
          },
          { ...input, citation: { ...input.citation, messageId: MessageId.make("reply-" + name) } },
        );
      const result = yield* read("main");
      expect(result?.modelSelection).toEqual(sourceRun.modelSelection);
      expect(result?.prompt).toContain("question-clear");
      expect(result?.prompt).toContain("question-main");
      for (const id of ["old", "scheduled", "rewound", "later"])
        expect(result?.prompt).not.toContain("question-" + id);
      const scheduled = yield* read("scheduled");
      expect(scheduled?.prompt).toContain("question-scheduled");
      expect(scheduled?.prompt).not.toContain("question-clear");
      expect(yield* read("rewound")).toBeNull();
      expect((yield* read("old"))?.prompt).not.toContain("question-clear");
    }),
);
it("keeps the displayed list text in the selection even when the history includes Markdown numbers", () => {
  const marked = {
    ...input,
    mode: "deep-dive" as const,
    citation: { ...input.citation, text: "Erster Punkt.\nZweiter Punkt." },
  };
  const rows = [row({ ...reply, text: "1. Erster Punkt.\n2. Zweiter Punkt." }, 0)];
  expect(discussionPrompt(marked, rows, false)?.prompt).toContain(
    JSON.stringify(marked.citation.text),
  );
});

it("uses the selection only to focus the neutral task and strips other quoted suggestions", () => {
  const link = serializeAssistantCitation({
    ...input.citation,
    text: "Other proposed solution",
    comment: "Compare long-term cost.",
  });
  const rows = [question("citing", "Check cost. " + link), reply].map(row);
  const prompt = discussionPrompt(input, rows, false)?.prompt;
  expect(prompt).toContain("Check cost. Compare long-term cost.");
  expect(prompt).not.toContain("t3-citation:");
  expect(prompt).not.toContain("Other proposed solution");
  expect(prompt).toContain('"topicReference":"the blue approach"');
  const other = discussionPrompt(
    { ...input, citation: { ...input.citation, text: "approach" } },
    rows,
    false,
  );
  expect(other?.prompt).toContain('"topicReference":"approach"');
  expect(other?.prompt).not.toContain("blue");
});

it.effect("uses the first visible question after a clear even in a gap at the page limit", () =>
  Effect.gen(function* () {
    const old = makeRun(threadId, RunId.make("old"), now, { ordinal: 1, status: "completed" });
    const fresh = makeRun(threadId, RunId.make("fresh"), now, {
      ordinal: 2,
      freshContext: true,
      status: "completed",
    });
    const selected = { ...sourceRun, ordinal: 3 };
    const initial = { ...question("clear", "Current initial question"), runId: fresh.id };
    const rows = Array.from({ length: 1300 }, (_, position) => {
      const item =
        position < 100
          ? { ...question(String(position), "PREVIOUS SESSION"), runId: old.id }
          : position === 100
            ? initial
            : position === 275
              ? question("selected-question", "Immediately preceding question")
              : position === 276
                ? { ...reply, messageId: MessageId.make("intermediate"), text: "Progress" }
                : position === 277
                  ? reply
                  : question(String(position), position > 277 ? "FUTURE" : "detail");
      return row(item, position);
    });
    const result = yield* readDiscussionHistory(
      {
        getThreadShell: () => Effect.succeed(shell),
        getTimelinePage: (_id, { itemId, beforePosition, limit }) => {
          const end = Math.min(beforePosition ?? limit, rows.length);
          return Effect.succeed({
            items: itemId
              ? rows.filter((row) => row.sourceItemId === itemId)
              : rows.slice(Math.max(0, end - limit), end),
            totalItems: rows.length,
            hasMore: end < rows.length,
            hasEarlier: end > limit,
          });
        },
        throughRun: () => Effect.succeed({ runs: [old, fresh, selected], turnItems: [initial] }),
      },
      input,
    );
    expect(result?.prompt).toContain("Current initial question");
    expect(result?.prompt).toContain("Immediately preceding question");
    expect(result?.prompt).not.toContain("PREVIOUS SESSION");
    expect(result?.prompt).not.toContain("FUTURE");
    expect(result?.partialHistory).toBe(true);
  }),
);
