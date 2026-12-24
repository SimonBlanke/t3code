import * as SecureRandom from "effect/crypto/SecureRandom";
import {
  CommandId,
  MessageId,
  RunAttemptId,
  RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  DiscussionError,
  type DiscussionRequest,
  type DiscussionStatus,
} from "@t3tools/contracts/discussion";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { latestProviderTurnForAttempt } from "@t3tools/contracts/orchestrationV2";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2StoredEvent,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { subagentStopNotice } from "@t3tools/provider-core/server/subagentProjection";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";

const Job = Schema.fromJsonString(
  Schema.Struct({
    runId: RunId,
    attemptId: RunAttemptId,
    promptId: MessageId,
    modelSelection: ModelSelection,
    messageId: MessageId,
    passage: Schema.String,
  }),
);
type Job = typeof Job.Type;
export type Pending = Job & { readonly commandId: CommandId };
const encodeJob = Schema.encodeEffect(Job);
const decodeJob = Schema.decodeEffect(Job);

type Start = Extract<DiscussionRequest, { action: "start" }>;
type Release = {
  action: "release";
  threadId: ThreadId;
  commandId: CommandId;
  messageId: MessageId;
  modelSelection: ModelSelection;
};

// The passage must never be serialized into the first command, its events or provider outbox.
export class DiscussionCommit extends Context.Reference<Start | Release | undefined>(
  "t3/discussion/DiscussionCommit",
  { defaultValue: () => undefined },
) {}

export const discussionRunFields = Effect.fnUntraced(function* (commandId: CommandId) {
  const request = yield* DiscussionCommit;
  if (request?.commandId !== commandId) return {};
  return {
    discussionPhase: request.action === "release" ? ("comparison" as const) : ("initial" as const),
  };
});

type Sql = SqlClient.SqlClient;

// A fork-local table leaves upstream migration numbers untouched.
export const initialize = (sql: Sql) => sql`
  CREATE TABLE IF NOT EXISTS discussion_comparisons (
    thread_id TEXT PRIMARY KEY,
    first_command_id TEXT NOT NULL,
    command_id TEXT NOT NULL,
    status TEXT NOT NULL,
    job TEXT,
    CHECK ((status IN ('waiting','failed')) = (job IS NOT NULL))
  )`;

export const readJob = Effect.fn("DiscussionComparison.readJob")(function* (
  sql: Sql,
  threadId: ThreadId,
) {
  const [row] = yield* sql<{ command_id: CommandId; job: string; status: "waiting" | "failed" }>`
    SELECT command_id, job, status FROM discussion_comparisons WHERE thread_id = ${threadId} AND job IS NOT NULL`;
  return row
    ? { ...(yield* decodeJob(row.job)), commandId: row.command_id, status: row.status }
    : null;
});

export const status = Effect.fn("DiscussionComparison.status")(function* (
  sql: Sql,
  threadId: ThreadId,
) {
  const [row] = yield* sql<{ status: DiscussionStatus }>`
    SELECT status FROM discussion_comparisons WHERE thread_id = ${threadId}`;
  return row?.status ?? "none";
});

export const withhold = (
  sql: Sql,
  threadId: ThreadId,
  state: "withheld" | "cancelled" = "withheld",
  except?: CommandId,
) =>
  sql`UPDATE discussion_comparisons SET status = ${state}, job = NULL WHERE thread_id = ${threadId} AND job IS NOT NULL AND first_command_id <> ${except ?? ""}`;

const supervised = (thread: OrchestrationV2AppThread) =>
  thread.lineage.sideChat === true &&
  thread.archivedAt === null &&
  thread.deletedAt === null &&
  thread.runtimeMode === "approval-required" &&
  thread.interactionMode === "default";

// Only the approved comparison can cross a crash without a shutdown resend.
// A speculative provider start rewound during recovery does not qualify.
export function isUnstartedComparison(
  stored: ProjectionStore.ProjectionRuntimeRecoveryState,
  run: OrchestrationV2ThreadProjection["runs"][number],
) {
  return (
    run.discussionPhase === "comparison" &&
    run.ordinal === 2 &&
    run.queueHeld !== true &&
    supervised(stored.thread) &&
    stored.runs.every((other) => other.id === run.id || other.ordinal === 1) &&
    stored.runs.some(
      (original) =>
        original.id === run.id && original.status === "starting" && original.startedAt === null,
    )
  );
}

export function assessment(
  job: Job,
  records: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "attempts" | "messages" | "turnItems" | "providerTurns"
  >,
) {
  const { thread, runs, attempts, messages, turnItems, providerTurns } = records;
  const [run] = runs;
  const [attempt] = attempts;
  if (
    !supervised(thread) ||
    !modelSelectionsEqual(thread.modelSelection, job.modelSelection) ||
    !run ||
    runs.length !== 1 ||
    run.id !== job.runId ||
    !run.freshContext ||
    run.ordinal !== 1 ||
    run.userMessageId !== job.promptId ||
    run.activeAttemptId !== job.attemptId ||
    !modelSelectionsEqual(run.modelSelection, job.modelSelection) ||
    run.providerInstanceId !== job.modelSelection.instanceId ||
    !attempt ||
    attempts.length !== 1 ||
    attempt.id !== job.attemptId ||
    attempt.runId !== run.id ||
    attempt.reason !== "initial" ||
    attempt.attemptOrdinal !== 1 ||
    attempt.providerInstanceId !== job.modelSelection.instanceId ||
    attempt.providerThreadId !== run.providerThreadId ||
    attempt.rootNodeId !== run.rootNodeId ||
    !messages.some(
      (message) =>
        message.role === "user" && message.id === job.promptId && message.runId === run.id,
    ) ||
    !turnItems.some(
      (item) =>
        item.type === "user_message" &&
        item.messageId === job.promptId &&
        item.runId === run.id &&
        item.status === "completed" &&
        item.freshContext,
    ) ||
    messages.some((message) => message.role === "user" && message.id !== job.promptId) ||
    turnItems.some(
      (item) =>
        item.type === "user_message" &&
        (item.messageId !== job.promptId || item.inputIntent !== "turn_start"),
    )
  )
    return "withheld";
  if (run.status === "starting" || run.status === "running" || run.status === "waiting")
    return "waiting";
  const turn = latestProviderTurnForAttempt(providerTurns, attempt.id);
  if (
    run.status !== "completed" ||
    attempt.status !== "completed" ||
    attempt.startedModes?.runtimeMode !== "approval-required" ||
    attempt.startedModes.interactionMode !== "default" ||
    !turn ||
    (attempt.providerTurnId !== null && attempt.providerTurnId !== turn.id) ||
    turn.providerThreadId !== run.providerThreadId ||
    turn.status !== "completed" ||
    subagentStopNotice(records, run) !== undefined ||
    turn.promptDropped
  )
    return "withheld";
  // An earlier unlabelled block cannot stand in for a cancelled or incomplete final answer.
  const answer = turnItems.findLast(
    (item) =>
      item.type === "assistant_message" &&
      item.runId === run.id &&
      item.providerTurnId === turn.id &&
      item.providerThreadId === run.providerThreadId &&
      item.delivery !== "async",
  );
  if (
    answer?.type !== "assistant_message" ||
    answer.status !== "completed" ||
    answer.streaming ||
    (answer.phase !== undefined && answer.phase !== "final_answer") ||
    !answer.text.trim()
  )
    return "withheld";
  return messages.some(
    (message) =>
      message.runId === run.id &&
      message.id === answer.messageId &&
      message.role === "assistant" &&
      !message.streaming &&
      message.text.trim(),
  )
    ? "ready"
    : "withheld";
}

export const readAssessment = Effect.fn("DiscussionComparison.readAssessment")(function* (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: ThreadId,
  job: Job,
) {
  const records = yield* projections.getThreadRecords(
    threadId,
    ["runs", "attempts", "messages", "turnItems", "providerTurns"],
    {
      turnItemTypes: ["user_message", "assistant_message", "system_notice", "run_interrupt_result"],
    },
  );
  return assessment(job, records);
});

// These changes disqualify an assessment even if the user later restores the old settings.
// This runs inside the existing EventSink write span, including on streaming updates.
export const observe = Effect.fnUntraced(function* (
  sql: Sql,
  events: ReadonlyArray<OrchestrationV2StoredEvent>,
) {
  let ids: Set<ThreadId> | undefined;
  const invalidate = (threadId: ThreadId) => (ids ??= new Set()).add(threadId);
  for (const { event } of events) {
    switch (event.type) {
      case "checkpoint.rollback-requested":
      case "thread.archived":
      case "thread.deleted":
      case "thread.settled":
      case "thread.runtime-mode-updated":
      case "thread.interaction-mode-updated":
      case "thread.model-selection-updated":
      case "thread.provider-switched":
      case "thread.tool-overrides-updated":
        invalidate(event.threadId);
        break;
      case "run.created":
        if (event.payload.ordinal !== 1) invalidate(event.threadId);
        break;
      case "runtime-request.updated":
        if (event.payload.status === "resolved") invalidate(event.threadId);
        break;
      case "run-attempt.created":
        if (event.payload.reason !== "initial") invalidate(event.threadId);
        break;
      case "turn-item.updated":
        if (event.payload.type === "user_message" && event.payload.inputIntent !== "turn_start")
          invalidate(event.threadId);
        break;
      case "run.updated": {
        const run = event.payload;
        if (run.ordinal !== 1) break;
        if (
          !run.freshContext ||
          !run.activeAttemptId ||
          ["failed", "cancelled", "interrupted", "rolled_back"].includes(run.status)
        ) {
          invalidate(event.threadId);
        } else {
          yield* sql`UPDATE discussion_comparisons SET status='withheld', job=NULL
            WHERE thread_id=${event.threadId} AND job IS NOT NULL AND (
              json_extract(job,'$.runId') <> ${run.id} OR
              json_extract(job,'$.promptId') <> ${run.userMessageId} OR
              json_extract(job,'$.attemptId') <> ${run.activeAttemptId})`;
        }
        break;
      }
    }
  }
  if (ids)
    for (const id of ids) yield* withhold(sql, id, "withheld", events[0]?.commandId ?? undefined);
});

// EventSink calls this under the thread command lock inside the receipt/outbox transaction.
// A guard failure rolls back the entire planned turn, including any attempted queue insertion.
export const commit = Effect.fn("DiscussionComparison.commit")(function* (
  sql: Sql,
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  input: Start | Release,
  events: ReadonlyArray<OrchestrationV2DomainEvent>,
) {
  const { threadId, modelSelection } = input;
  const created = events.find((event) => event.type === "run.created");
  const run = created?.payload;
  const { thread, runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
  if (
    !supervised(thread) ||
    !run ||
    run.threadId !== threadId ||
    run.status !== "starting" ||
    run.discussionPhase !== (input.action === "start" ? "initial" : "comparison") ||
    run.userMessageId !== input.messageId ||
    !run.activeAttemptId ||
    !modelSelectionsEqual(run.modelSelection, modelSelection) ||
    run.providerInstanceId !== modelSelection.instanceId
  ) {
    return yield* new DiscussionError({ reason: "source" });
  }
  if (input.action === "start") {
    if (
      runs.length ||
      run.ordinal !== 1 ||
      !run.freshContext ||
      thread.lineage.parentThreadId !== input.parentThreadId
    )
      return yield* new DiscussionError({ reason: "source" });
    if (input.passage === undefined) return;
    const job = yield* encodeJob({
      runId: run.id,
      attemptId: run.activeAttemptId,
      promptId: input.messageId,
      modelSelection,
      messageId: MessageId.make(SecureRandom.uuidV4Unsafe()),
      passage: input.passage,
    });
    yield* sql`INSERT INTO discussion_comparisons(thread_id, first_command_id, command_id, status, job)
      VALUES (${threadId}, ${input.commandId}, ${SecureRandom.uuidV4Unsafe()}, 'waiting', ${job})`;
    return;
  }
  const job = yield* readJob(sql, threadId);
  if (
    !job ||
    job.commandId !== input.commandId ||
    job.messageId !== input.messageId ||
    job.status !== "waiting" ||
    run.ordinal !== 2 ||
    run.freshContext ||
    !modelSelectionsEqual(job.modelSelection, modelSelection) ||
    (yield* readAssessment(projections, threadId, job)) !== "ready"
  ) {
    return yield* new DiscussionError({ reason: "source" });
  }
  yield* sql`UPDATE discussion_comparisons SET status = 'sent', job = NULL WHERE thread_id = ${threadId}`;
});
