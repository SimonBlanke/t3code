import {
  DISCUSSION_ONLY,
  INDEPENDENT_ASSESSMENT,
  type DiscussionMode,
  PrepareDiscussionInput,
  DISCUSSION_CONTEXT_LIMIT,
} from "@t3tools/contracts/discussion";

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
