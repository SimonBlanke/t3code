import type { Element, Root } from "hast";
import { useRef, type RefObject } from "react";
import { useStableCallback } from "~/hooks/useStableCallback";
import type { LegendListRef } from "@legendapp/list/react";
import { renderCodexDirectivesForCopy } from "~/markdown/markdownText";
import { markdownTree } from "~/markdown/wordsHast";
import { hastPlainTextDeep } from "./markdownHast.logic";
import { TIMELINE_MINIMAP_TARGET_OFFSET } from "./MessagesTimeline.logic";
import { userMessagePreview, type TimelineMinimapItem } from "./timelineMinimapItems";

export interface ThreadHeading {
  readonly label: string;
  readonly level: number;
  readonly ordinal: number;
}

function threadHeadings(text: string): ThreadHeading[] {
  const headings: ThreadHeading[] = [];
  if (!/#(?:\s|$)|^[ \t]*(?:=+|-+)[ \t]*$|<h[123]\b/im.test(text)) return headings;
  let ordinal = 0;
  function collect(parent: Root | Element) {
    for (const child of parent.children) {
      if (child.type !== "element" || child.properties.dataFootnotes !== undefined) continue;
      if (/^h[123]$/.test(child.tagName)) {
        const label = hastPlainTextDeep(child).replace(/\s+/g, " ").trim();
        if (label) headings.push({ label, level: Number(child.tagName[1]), ordinal });
        ordinal++;
      } else {
        collect(child);
      }
    }
  }
  collect(markdownTree(renderCodexDirectivesForCopy(text)));
  return headings;
}

// Stable timeline rows outlive minimap renders, including when a history page shifts every index.
const headingsByRow = new WeakMap<NonNullable<TimelineMinimapItem["prompt"]>, ThreadHeading[]>();
const labelsByRow = new WeakMap<NonNullable<TimelineMinimapItem["prompt"]>, string | null>();

export function contentsFor(item: TimelineMinimapItem) {
  const row = item.answer?.row;
  let headings = row && headingsByRow.get(row);
  if (!headings) {
    headings = row ? threadHeadings(row.message.text) : [];
    if (row) headingsByRow.set(row, headings);
  }
  let label = item.prompt && labelsByRow.get(item.prompt);
  if (label === undefined) {
    label = item.userText ? userMessagePreview(item.userText) : null;
    if (item.prompt) labelsByRow.set(item.prompt, label);
  }
  return { label, headings };
}

function renderedHeadings(row: HTMLElement) {
  return row.querySelectorAll<HTMLElement>(".chat-markdown :is(h1,h2,h3):not([data-footnotes] *)");
}

export function readingHeading(row: HTMLElement | null | undefined, top: number) {
  if (!row) return null;
  const headings = renderedHeadings(row);
  for (let index = headings.length - 1; index >= 0; index--) {
    const heading = headings[index]!;
    if (heading.getBoundingClientRect().top <= top && heading.getClientRects().length) return index;
  }
  return null;
}

async function revealThreadHeading(
  list: LegendListRef,
  answer: NonNullable<TimelineMinimapItem["answer"]>,
  heading: ThreadHeading,
  isCurrent: () => boolean,
) {
  const scroller = list.getScrollableNode();
  const view = scroller?.ownerDocument.defaultView;
  if (!view || !scroller) throw new Error("Timeline unavailable");
  const findRow = () => {
    const container: HTMLElement | null = list.getState().elementAtIndex(answer.index);
    return container?.querySelector<HTMLElement>("[data-timeline-row-id]");
  };
  // A far-away answer has no DOM yet. Let the list measure it before locating the heading.
  if (!findRow()) {
    await list.scrollToIndex({
      index: answer.index,
      animated: false,
      viewOffset: TIMELINE_MINIMAP_TARGET_OFFSET,
    });
  }
  // Closing a compact preview changes the scrollport before the next paint.
  await new Promise<void>((ready) => view.requestAnimationFrame(() => ready()));
  if (!isCurrent()) return;
  const row = findRow();
  const target =
    row && row.dataset.timelineRowId === answer.row.id
      ? renderedHeadings(row)[heading.ordinal]
      : null;
  if (!target || target.tagName !== "H" + heading.level || !target.getClientRects().length) {
    throw new Error("Timeline heading unavailable");
  }
  const delta =
    target.getBoundingClientRect().top -
    scroller.getBoundingClientRect().top -
    TIMELINE_MINIMAP_TARGET_OFFSET;
  await list.scrollToOffset({ offset: scroller.scrollTop + delta, animated: false });
}

interface HeadingRequest {
  readonly id: string;
  readonly ordinal: number;
  readonly key: string;
  landedAt?: number;
}

export function useTimelineHeadingNavigation(
  listRef: RefObject<LegendListRef | null>,
  threadKey: string,
  onError: () => void,
) {
  const request = useRef<HeadingRequest | null>(null);
  const isCurrent = useStableCallback(
    (target: HeadingRequest) => target === request.current && target.key === threadKey,
  );
  const cancel = () => {
    request.current = null;
  };
  const jump = async (item: TimelineMinimapItem, heading: ThreadHeading) => {
    const list = listRef.current;
    if (!list || !item.answer) {
      onError();
      return;
    }
    const target: HeadingRequest = { id: item.id, ordinal: heading.ordinal, key: threadKey };
    request.current = target;
    const valid = () => listRef.current === list && isCurrent(target);
    try {
      await revealThreadHeading(list, item.answer, heading, valid);
      if (!valid()) return;
      const node = list.getScrollableNode();
      if (node) target.landedAt = node.scrollTop;
    } catch {
      if (valid()) {
        cancel();
        onError();
      }
    }
  };
  // At the end of a thread the chosen heading may not reach the top edge.
  const selectedAt = (offset: number) => {
    const target = request.current;
    if (target?.landedAt === undefined || !isCurrent(target)) return null;
    if (Math.abs(offset - target.landedAt) <= 1) return target;
    cancel();
    return null;
  };
  return { jump, cancel, selectedAt };
}
