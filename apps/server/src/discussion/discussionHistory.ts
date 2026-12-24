import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PrepareDiscussionError, type PrepareDiscussionInput } from "@t3tools/contracts/discussion";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import {
  contextBoundaryOrdinal,
  isScheduledFreshRun,
} from "../orchestration-v2/contextBoundary.ts";
import { forkInheritedRunOrdinals } from "../orchestration-v2/ProjectionStore.ts";
import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { discussionPrompt } from "./discussionPrompt.ts";

type Threads = ThreadManagementService.ThreadManagementService["Service"];
type Records = {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
};
export type HistoryReader = Pick<Threads, "getThreadShell" | "getTimelinePage"> & {
  readonly throughRun: (
    id: ThreadId,
    throughRunId: RunId,
  ) => Effect.Effect<Records, Effect.Error<ReturnType<Threads["getThreadRecords"]>>>;
};

type DisplayPaths = { cwd: string | undefined; homeDirectory: string };

// The selection comes from rendered Markdown. Use the same text as thread search,
// including displayed file labels, and keep punctuation and numbers significant.
const visibleText = (text: string) => text.normalize("NFC").replace(/\s+/gu, " ").trim();
const matchesPassage = Effect.fn("DiscussionContext.matchesPassage")(function* (
  markdown: string,
  passage: string,
  paths?: Effect.Effect<DisplayPaths, PrepareDiscussionError>,
) {
  if (markdown.includes(passage)) return true;
  const selection = visibleText(passage);
  if (!selection) return false;
  if (visibleText(markdown).includes(selection)) return true;
  const display = paths ? yield* paths : undefined;
  return yield* Effect.tryPromise({
    try: async () => {
      const { searchableMessageSegments } = await import("@t3tools/shared/threadFindText");
      const segments = searchableMessageSegments(
        { role: "assistant", text: markdown, streaming: false },
        display?.cwd,
        [],
        undefined,
        undefined,
        display?.homeDirectory,
      );
      return segments !== null && visibleText(segments.join("\n")).includes(selection);
    },
    catch: () => new PrepareDiscussionError({ reason: "history" }),
  });
});

export const readDiscussionHistory = Effect.fn("DiscussionContext.history")(function* (
  threads: HistoryReader,
  input: PrepareDiscussionInput,
  paths?: Effect.Effect<DisplayPaths, PrepareDiscussionError>,
) {
  const { citation } = input;
  const pages: OrchestrationV2ProjectedTurnItem[][] = [];
  let beforePosition = Number.POSITIVE_INFINITY;
  let source: OrchestrationV2ProjectedTurnItem | undefined;
  let partial = true;
  // Read contiguous message pages. A question and its reply often straddle a page.
  // Intermediate assistant messages can sit between the question and the selection.
  for (let i = 0; partial && i < 17; i++) {
    if (
      i === 16 &&
      (!source ||
        pages.some((page) =>
          page.some(
            (row) => row.item.type === "user_message" && row.item.runId === source?.item.runId,
          ),
        ))
    )
      break;
    const page = yield* threads.getTimelinePage(citation.threadId, {
      view: "messages",
      beforePosition,
      limit: 64,
    });
    const oldest = page.items[0];
    if (!oldest && !source) break;
    if (!oldest || oldest.position >= beforePosition) return null;
    beforePosition = oldest.position;
    partial = page.hasEarlier;
    source ??= page.items.find(
      ({ item }) => item.type === "assistant_message" && item.messageId === citation.messageId,
    );
    const position = source?.position;
    if (position !== undefined) pages.unshift(page.items.filter((row) => row.position <= position));
  }
  if (source?.item.type !== "assistant_message" || !source.item.runId) {
    return yield* new PrepareDiscussionError({ reason: "source", sourceIssue: "missing" });
  }
  const { status, streaming } = source.item;
  if (status !== "completed" || streaming) {
    const stopped = status === "failed" || status === "cancelled" || status === "interrupted";
    return yield* new PrepareDiscussionError({
      reason: "source",
      sourceIssue: stopped ? "interrupted" : "unfinished",
    });
  }
  const rows = pages.flat();
  if (partial && rows[0]?.sourceThreadId === citation.threadId) {
    // When the gap is local, the run index below covers every clear in the gap.
    const initial = yield* threads.getTimelinePage(citation.threadId, {
      view: "messages",
      limit: 16,
    });
    rows.unshift(
      ...initial.items.filter(
        (row) => row.position < beforePosition && row.sourceThreadId === citation.threadId,
      ),
    );
  }
  const eligible = new Set<OrchestrationV2ProjectedTurnItem>();
  let modelSelection;
  let childId = citation.threadId;
  const visited = new Set<ThreadId>();
  // Fork ancestors have their own run ordinals. Stop walking back at the first
  // fresh boundary, even when its prompt is outside the visible page.
  for (const id of new Set(rows.toReversed().map((row) => row.sourceThreadId))) {
    const local = rows.filter((row) => row.sourceThreadId === id);
    const last = local.findLast((row) => row.item.runId !== null)?.item.runId;
    if (!last) break;
    let records = yield* threads.throughRun(id, last);
    // Each fork retains the clears it inherited even after a later rollback in its parent.
    while (childId !== id) {
      if (visited.has(childId)) return null;
      visited.add(childId);
      const child = yield* threads.getThreadShell(childId);
      if (child?.forkedFrom?.type !== "run") return null;
      childId = child.forkedFrom.threadId;
      if (childId !== id) continue;
      const inherited = forkInheritedRunOrdinals(records.runs, child.createdAt);
      records = {
        turnItems: records.turnItems,
        runs: records.runs
          .filter((run) => inherited.has(run.id))
          .map((run) =>
            run.status === "rolled_back" ? { ...run, status: "completed" as const } : run,
          ),
      };
    }
    const runs = new Map(records.runs.map((run) => [run.id, run]));
    const boundary = contextBoundaryOrdinal(records);
    const selected = id === source.sourceThreadId ? runs.get(source.item.runId) : undefined;
    if (selected) modelSelection = selected.modelSelection;
    const isolated = selected && isScheduledFreshRun(selected, records.turnItems);
    if (partial && boundary > 0 && !isolated) {
      // The first task of the current context can be in the gap after a clear.
      // Resolve the original prompt in the *visible* timeline, so no rolled-back or hidden row is added.
      const first = records.turnItems.find(
        (item) =>
          item.type === "user_message" &&
          item.runId !== null &&
          runs.get(item.runId)?.ordinal === boundary &&
          (item.inputIntent === "turn_start" || item.inputIntent === "queued_turn"),
      );
      if (first && !local.some((row) => row.sourceItemId === first.id)) {
        const page = yield* threads.getTimelinePage(citation.threadId, {
          view: "messages",
          itemId: first.id,
          limit: 1,
        });
        const initial = page.items[0];
        if (
          initial?.sourceThreadId === id &&
          initial.sourceItemId === first.id &&
          initial.position < beforePosition
        ) {
          rows.unshift(initial);
          local.unshift(initial);
        }
      }
    }
    for (const row of local) {
      const run = row.item.runId && runs.get(row.item.runId);
      if (!run || run.status === "rolled_back" || run.ordinal < boundary) continue;
      if (isolated ? run.id !== selected.id : isScheduledFreshRun(run, records.turnItems)) continue;
      eligible.add(row);
    }
    if (isolated || boundary > 0) break;
  }
  if (!modelSelection || !eligible.has(source)) return null;
  if (!(yield* matchesPassage(source.item.text, citation.text, paths))) {
    return yield* new PrepareDiscussionError({ reason: "source", sourceIssue: "mismatch" });
  }
  const summary = discussionPrompt(
    input,
    rows.filter((row) => eligible.has(row)),
    partial,
  );
  return summary && { ...summary, modelSelection };
});
