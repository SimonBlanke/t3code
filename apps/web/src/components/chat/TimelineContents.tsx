import { useGT } from "gt-react";
import { ChevronRightIcon, ListTreeIcon, XIcon } from "lucide-react";
import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useChatCanvas } from "./ChatCanvasContext";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { contentsFor, type ThreadHeading } from "./timelineHeadings";
import type { TimelineMinimapItem } from "./timelineMinimapItems";

type Select = (item: TimelineMinimapItem, heading?: ThreadHeading) => void;

const RAIL_WIDTH = 72;
const TEXT_GAP = 12;

function ContentsGroup({
  item,
  current,
  ordinal,
  preview,
  onSelect,
}: {
  item: TimelineMinimapItem;
  current: boolean;
  ordinal: number | null;
  preview: boolean;
  onSelect: Select;
}) {
  const gt = useGT();
  const contents = contentsFor(item);
  const label = contents.label || gt`User message`;
  const [manual, setManual] = useState<boolean | null>(null);
  if (!current && manual === false) setManual(null);
  const expanded = preview || (manual ?? current);
  const top = Math.min(...contents.headings.map((h) => h.level));
  const active = current && expanded && contents.headings.some((h) => h.ordinal === ordinal);
  return (
    <div data-current-turn={current ? item.id : undefined}>
      <div className="flex items-start">
        {!preview &&
          (contents.headings.length ? (
            <Button
              size="icon-micro"
              variant="ghost-muted"
              aria-expanded={expanded}
              aria-label={expanded ? gt`Collapse ${{ label }}` : gt`Expand ${{ label }}`}
              onClick={() => setManual(!expanded)}
            >
              <ChevronRightIcon className={expanded ? "rotate-90" : undefined} />
            </Button>
          ) : (
            <span className="size-5 shrink-0" />
          ))}
        <button
          type="button"
          data-contents-prompt=""
          aria-current={current && !active ? "location" : undefined}
          className={cn(
            "min-w-0 flex-1 rounded-md px-1.5 py-1 text-start text-xs leading-4 font-medium wrap-anywhere hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-[current=location]:bg-info/10 aria-[current=location]:text-info-foreground",
            current || preview ? "text-foreground" : "text-muted-foreground",
          )}
          onClick={() => onSelect(item)}
        >
          <span dir="auto" className={preview ? "line-clamp-5" : "line-clamp-2"}>
            {label}
          </span>
        </button>
      </div>
      {preview && item.assistantText && (
        <p dir="auto" className="mx-1.5 my-1 line-clamp-3 text-xs leading-4 text-muted-foreground">
          {item.assistantText}
        </p>
      )}
      {expanded && contents.headings.length > 0 && (
        <div className={cn("my-1 border-s border-border ps-1.5", preview ? "ms-1.5" : "ms-2.5")}>
          {contents.headings.map((heading) => (
            <button
              type="button"
              dir="auto"
              key={heading.ordinal}
              data-heading-index={heading.ordinal}
              aria-current={current && ordinal === heading.ordinal ? "location" : undefined}
              className={cn(
                "block w-full rounded-md py-1 pe-1.5 text-start text-xs leading-4 wrap-anywhere text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-[current=location]:bg-info/10 aria-[current=location]:font-medium aria-[current=location]:text-info-foreground",
                heading.level === top ? "ps-2" : heading.level === top + 1 ? "ps-5" : "ps-8",
              )}
              onClick={() => onSelect(item, heading)}
            >
              {heading.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function TimelineContents({
  items,
  gutter: measuredGutter,
  partial,
  activeItem,
  currentId,
  ordinal,
  onSelect,
  onDismiss,
  onEnter,
  onLeave,
  previewRef,
}: {
  items: ReadonlyArray<TimelineMinimapItem>;
  gutter: number;
  partial: boolean;
  activeItem: TimelineMinimapItem | null;
  currentId: string | undefined;
  ordinal: number | null;
  onSelect: Select;
  onDismiss: () => void;
  onEnter: () => void;
  onLeave: () => void;
  previewRef: RefObject<HTMLElement | null>;
}) {
  const gt = useGT();
  const title = gt`Table of contents`;
  const canvas = useChatCanvas();
  const gutter = Math.min(measuredGutter, canvas?.layout.htmlPreview.left ?? measuredGutter);
  const wide = gutter >= 240;
  const availableWidth = gutter - RAIL_WIDTH - TEXT_GAP;
  const width = Math.min(260, availableWidth);
  const [override, setOverride] = useState<boolean | null>(null);
  const open = override ?? wide;
  const treeRef = useRef<HTMLElement>(null);
  const showTree = open && !activeItem;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep the reading position in view without scrolling the surrounding chat
  useLayoutEffect(() => {
    const tree = treeRef.current;
    if (!tree || !showTree || !currentId) return;
    const revealCurrent = () => {
      const turn = tree.querySelector<HTMLElement>(
        `[data-current-turn="${CSS.escape(currentId)}"]`,
      );
      if (!turn) return;
      const link = turn.querySelector<HTMLElement>(`[data-heading-index="${ordinal}"]`);
      const target = turn.offsetHeight > tree.clientHeight && link ? link : turn;
      const rect = target.getBoundingClientRect();
      const bounds = tree.getBoundingClientRect();
      if (rect.top < bounds.top) tree.scrollTop += rect.top - bounds.top;
      else if (rect.bottom > bounds.bottom) tree.scrollTop += rect.bottom - bounds.bottom;
    };
    revealCurrent();
    return observeResize(tree, revealCurrent);
  }, [showTree, currentId, ordinal]);

  const toggle = (
    <Button
      variant="ghost-muted"
      size={wide ? "compact" : "icon-xs"}
      aria-label={title}
      aria-expanded={open}
      onClick={() => {
        onDismiss();
        setOverride(!open);
      }}
    >
      <ListTreeIcon />
      {wide && <span className="truncate">{title}</span>}
    </Button>
  );
  return (
    <>
      {!wide && <div className="absolute start-0.5 top-2 z-10">{toggle}</div>}
      {(wide || open || activeItem) && (
        <div
          data-timeline-contents=""
          className={
            wide
              ? "pointer-events-none absolute top-[calc(50%-var(--chat-header-height,0px)/2)] z-10 flex max-h-[calc(100%-var(--chat-header-height,0px)-2rem)] -translate-y-1/2 flex-col items-start gap-2 *:pointer-events-auto *:max-w-full"
              : "order-first flex h-[min(32cqh,13rem)] shrink-0 flex-col overflow-hidden border-b border-border ps-16 pe-3 py-1"
          }
          style={
            wide
              ? {
                  left: RAIL_WIDTH + (activeItem ? 0 : (availableWidth - width) / 2),
                  width,
                }
              : undefined
          }
        >
          {wide && toggle}
          {open && (
            <nav
              aria-label={title}
              ref={treeRef}
              hidden={!showTree}
              className="min-h-0 w-full space-y-1 overflow-y-auto overscroll-contain pe-1 select-none"
            >
              {partial && (
                <p className="px-2 py-1 text-xs text-muted-foreground">{gt`Only loaded messages are shown.`}</p>
              )}
              {items.map((item) => (
                <ContentsGroup
                  key={item.id}
                  item={item}
                  current={item.id === currentId}
                  ordinal={item.id === currentId ? ordinal : null}
                  preview={false}
                  onSelect={onSelect}
                />
              ))}
            </nav>
          )}
          {activeItem && (
            <nav
              aria-label={title}
              ref={previewRef}
              key={activeItem.id}
              className={cn(
                "min-h-0 w-full overflow-y-auto overscroll-contain select-none",
                wide && "my-auto rounded-xl border border-border bg-popover p-2",
              )}
              onMouseEnter={onEnter}
              onMouseLeave={onLeave}
              onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget)) onLeave();
              }}
              onKeyDownCapture={(event) => {
                if (event.key === "Escape" || event.key === "ArrowLeft") {
                  event.stopPropagation();
                  event.preventDefault();
                  onDismiss();
                }
              }}
            >
              <div className="flex justify-end">
                <Button
                  aria-label={gt`Close`}
                  onClick={onDismiss}
                  variant="ghost-muted"
                  size="icon-micro"
                >
                  <XIcon />
                </Button>
              </div>
              <ContentsGroup
                item={activeItem}
                current={activeItem.id === currentId}
                ordinal={ordinal}
                preview
                onSelect={onSelect}
              />
            </nav>
          )}
        </div>
      )}
    </>
  );
}
