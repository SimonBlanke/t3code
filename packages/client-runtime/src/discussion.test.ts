import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { assessmentRepeatsPassage, repeatsDiscussionPassage } from "@t3tools/contracts/discussion";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { describe, expect, it } from "vite-plus/test";
import { discussionMessage } from "./discussion.ts";

const citation = {
  version: 1,
  environmentId: EnvironmentId.make("local"),
  threadId: ThreadId.make("parent"),
  messageId: MessageId.make("source"),
  text: "Prefer the blue option",
  start: 0,
  end: 22,
  prefix: "",
  suffix: " and discard the red one",
} as const;

describe("discussion prompts", () => {
  it.each(["deep-dive", "alternatives"] as const)(
    "sends the selected passage with the reviewed %s context",
    (mode) => {
      const prompt = discussionMessage({ mode, citation }, "edited context", "show costs");
      expect(prompt).toContain(citation.text);
      expect(prompt).toContain("edited context");
      expect(prompt).toContain("show costs");
      expect(prompt).toContain("Do not implement");
      expect(prompt).not.toContain(citation.suffix);
    },
  );
  it("only sends the solution in the comparison and catches repeats in edited text", () => {
    const prompt = discussionMessage({ mode: "second-opinion", citation }, "neutral brief", "");
    expect(prompt).toContain("neutral brief");
    expect(prompt).not.toContain(citation.text);
    expect(prompt).not.toContain(citation.suffix);
    const solution = "Nimm Ansatz B. Behalte das bestehende Schema.";
    expect(assessmentRepeatsPassage(prompt, "tools")).toBe(false);
    expect(assessmentRepeatsPassage("Ultrathink:\n" + prompt, "tools")).toBe(false);
    expect(assessmentRepeatsPassage(prompt + "\nUse tools.", "tools")).toBe(true);
    expect(assessmentRepeatsPassage(prompt, "A")).toBe(false);
    expect(repeatsDiscussionPassage("Nimm **Ansatz** B.", solution)).toBe(true);
    expect(repeatsDiscussionPassage("Nimm B.", "Nimm B. Das spart Zeit.")).toBe(true);
    expect(repeatsDiscussionPassage("Use Redis!", "Use Redis. It is fast.")).toBe(true);
    expect(repeatsDiscussionPassage("Nimm Berlin.", "Nimm B. Das spart Zeit.")).toBe(false);
    expect(repeatsDiscussionPassage("Behalte das bestehende Schema", solution)).toBe(true);
    expect(repeatsDiscussionPassage("Welche Daten müssen erhalten bleiben?", solution)).toBe(false);
    expect(repeatsDiscussionPassage("We **prefer** the\nblue option.", citation.text)).toBe(true);
    expect(repeatsDiscussionPassage(prompt, citation.text)).toBe(false);
    expect(repeatsDiscussionPassage(serializeAssistantCitation(citation), citation.text)).toBe(
      true,
    );
  });
});
