import {
  DISCUSSION_ONLY,
  INDEPENDENT_ASSESSMENT,
  type DiscussionMode,
  PrepareDiscussionInput,
  DISCUSSION_CONTEXT_LIMIT,
} from "@t3tools/contracts/discussion";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import {
  latestProviderTurnForAttempt,
  RUN_STOPPED_BY_PROVIDER_REASON,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";

import * as Schema from "effect/Schema";

export const DiscussionDraft = Schema.Struct({
  input: PrepareDiscussionInput,
  context: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(DISCUSSION_CONTEXT_LIMIT))),
  partialHistory: Schema.optionalKey(Schema.Boolean),
});
export type DiscussionDraft = typeof DiscussionDraft.Type;

export const discussionTitles = {
  "deep-dive": "Deep Dive",
  alternatives: "Explore Alternatives",
  "second-opinion": "Independent Second Opinion",
} as const satisfies Record<DiscussionMode, string>;

const instruction = {
  "deep-dive":
    "Explain the selected passage in depth. Walk through the reasoning, decisions, assumptions, consequences and a concrete example. Identify what remains uncertain.",
  alternatives:
    "Explore genuinely different approaches to the problem in the selection. Compare them against the same requirements and constraints, including earlier options and why they might fail. Leave the choice open.",
  "second-opinion": INDEPENDENT_ASSESSMENT,
};

export function discussionMessage(input: PrepareDiscussionInput, context: string, extra: string) {
  return [
    DISCUSSION_ONLY,
    instruction[input.mode],
    "Discussion context:\n" + context.trim(),
    ...(input.mode === "second-opinion"
      ? []
      : ["Selected assistant passage (quoted):\n" + JSON.stringify(input.citation.text)]),
    ...(extra.trim() ? ["Additional request for this discussion:\n" + extra.trim()] : []),
  ].join("\n\n");
}

export const conclusionPrompt = [
  DISCUSSION_ONLY,
  "Write only the conclusion of this side chat for the agent in the main chat, in the language the user has been using.",
  "State the outcome and the essential reasons, findings, constraints and technical details needed to use it. Make it concise and self-contained.",
  "Distinguish decisions the user actually made from recommendations and material open questions. If no decision was reached, say so. Never imply permission to act.",
  "Omit the conversation history, superseded ideas and discarded options unless their exclusion still matters. Do not include an introduction, a heading, or links to the conversation.",
].join("\n\n");

/** Undefined while pending, null when the requested turn ended without a usable answer. */
export function sideChatConclusion(
  thread: Pick<OrchestrationV2ThreadProjection, "runs" | "providerTurns" | "turnItems">,
  messageId: MessageId,
  caughtUp: boolean,
) {
  const run = thread.runs.findLast((candidate) => candidate.userMessageId === messageId);
  if (!run) return caughtUp ? null : undefined;
  if (run.completedAt === null) return undefined;
  if (run.status !== "completed") return null;

  const turn = latestProviderTurnForAttempt(thread.providerTurns, run.activeAttemptId);
  if (
    !turn ||
    turn.providerThreadId !== run.providerThreadId ||
    turn.status !== "completed" ||
    turn.promptDropped
  )
    return null;

  // Steering can replace the request mid-run, and a provider hook can stop a "completed" turn.
  for (const item of thread.turnItems) {
    if (item.runId !== run.id) continue;
    if (
      item.type === "user_message" &&
      (item.messageId !== messageId ||
        item.inputIntent !== "turn_start" ||
        item.text !== conclusionPrompt)
    )
      return null;
    if (item.status === "cancelled") continue;
    if (
      item.type === "run_interrupt_result" ||
      (item.type === "system_notice" && item.title === RUN_STOPPED_BY_PROVIDER_REASON)
    )
      return null;
  }

  const answer = thread.turnItems.findLast(
    (item) =>
      item.runId === run.id &&
      item.type === "assistant_message" &&
      item.providerThreadId === turn.providerThreadId &&
      item.providerTurnId === turn.id &&
      item.delivery !== "async",
  );
  if (
    answer?.type !== "assistant_message" ||
    answer.status !== "completed" ||
    answer.textOmitted ||
    answer.streaming ||
    (answer.phase !== undefined && answer.phase !== "final_answer")
  ) {
    return null;
  }
  return answer.text.trim() || null;
}

export function appendSideChatConclusion(prompt: string, title: string, conclusion: string) {
  const heading = `Conclusion from side chat (${title}):`;
  return `${prompt}${prompt ? "\n\n" : ""}${heading}\n${conclusion}`;
}
