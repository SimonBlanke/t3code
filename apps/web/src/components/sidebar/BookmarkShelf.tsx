import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { BookmarkIcon, ChevronDownIcon, EllipsisIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { getLocalStorageItem, useLocalStorage } from "../../hooks/useLocalStorage";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { olderSettledThreads, threadFamilies } from "../../state/threads";
import { textDirection } from "../../textDirection";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { toastManager } from "../ui/toast";
import { pickWorkspaceExport, pickWorkspaceFile, saveWorkspaceFile } from "./workspaceFile";

const key = "t3code:sidebar:bookmarks";
const refs = Schema.Array(ScopedThreadRef);
const decode = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.Literal(1),
      bookmarks: refs,
    }),
  ),
);

function merge(current: readonly ScopedThreadRef[], added: readonly ScopedThreadRef[]) {
  const unique = new Map(current.map((ref) => [scopedThreadKey(ref), ref]));
  for (const ref of added) unique.set(scopedThreadKey(ref), ref);
  return [...unique.values()];
}

export function useThreadBookmarks() {
  const gt = useGT();
  const [bookmarks, setBookmarks] = useLocalStorage(key, [], refs);
  const keys = new Set(bookmarks.map(scopedThreadKey));
  function update(change: (current: readonly ScopedThreadRef[]) => readonly ScopedThreadRef[]) {
    const next = change(getLocalStorageItem(key, refs) ?? []);
    setBookmarks(next);
    if (JSON.stringify(getLocalStorageItem(key, refs)) !== JSON.stringify(next))
      throw new Error(gt`Could not save bookmarks`);
  }
  function report(error: unknown) {
    toastManager.add({
      type: "error",
      title: gt`Bookmark action failed`,
      description: String(error),
    });
  }
  function modify(change: Parameters<typeof update>[0]) {
    try {
      update(change);
    } catch (error) {
      report(error);
    }
  }
  return {
    keys,
    bookmarks,
    toggle: (ref: ScopedThreadRef) =>
      modify((current) => {
        const remaining = current.filter(
          (entry) => scopedThreadKey(entry) !== scopedThreadKey(ref),
        );
        return remaining.length === current.length ? [...current, ref] : remaining;
      }),
    move: (from: string, to: string) =>
      modify((current) => {
        const order = current.map(scopedThreadKey);
        const a = order.indexOf(from);
        const b = order.indexOf(to);
        if (a < 0 || b < 0) return current;
        return current.with(a, current[b]!).with(b, current[a]!);
      }),
    importFile: async () => {
      try {
        const file = await pickWorkspaceFile();
        if (!file) return;
        const data = decode(file.contents, { onExcessProperty: "error" });
        update((current) => merge(current, data.bookmarks));
        toastManager.add({ type: "success", title: gt`Bookmarks imported` });
      } catch (error) {
        report(error);
      }
    },
    exportFile: async () => {
      try {
        const file = await pickWorkspaceExport("bookmarks.json");
        if (!file) return;
        const contents =
          JSON.stringify({ version: 1, bookmarks: getLocalStorageItem(key, refs) ?? [] }, null, 2) +
          "\n";
        await saveWorkspaceFile(file, contents);
        toastManager.add({ type: "success", title: gt`Bookmarks exported` });
      } catch (error) {
        report(error);
      }
    },
  };
}

function BookmarkLookup({ entry, missing }: { entry: ScopedThreadRef; missing: boolean }) {
  const { environmentId, threadId } = entry;
  const truncated = useAtomValue(
    olderSettledThreads.olderSettledAtom(environmentId),
    (older) => older !== null,
  );
  const [requested, setRequested] = useState(false);
  if (missing && truncated && !requested) setRequested(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep older settled rows mounted for the count and navigation after they arrive
  useEffect(() => {
    if (requested) return threadFamilies.mount(appAtomRegistry, environmentId, threadId);
  }, [environmentId, threadId, requested]);
  return null;
}

export function BookmarkShelf({
  bookmarks,
  threads,
  current,
  connected,
  onOpen,
}: {
  bookmarks: ReturnType<typeof useThreadBookmarks>;
  threads: readonly EnvironmentThreadShell[];
  connected: readonly EnvironmentId[];
  current: string | null;
  onOpen: (ref: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const [expanded, toggle] = useLocalStorage(
    "t3code:sidebar:bookmarks-expanded",
    true,
    Schema.Boolean,
  );
  const entries = bookmarks.bookmarks.filter((entry) => connected.includes(entry.environmentId));
  const byKey = new Map<string, EnvironmentThreadShell>();
  if (entries.length) {
    for (const thread of threads) {
      const id = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
      if (thread.archivedAt === null && bookmarks.keys.has(id)) byKey.set(id, thread);
    }
  }
  const visible = entries.filter((entry) => byKey.has(scopedThreadKey(entry)));
  return (
    <section className="shrink-0 border-t border-sidebar-border px-2 py-1">
      <div className="flex items-center gap-1">
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-xs font-medium text-secondary-label hover:bg-sidebar-row-hover hover:text-foreground"
          aria-expanded={expanded}
          onClick={() => toggle((value) => !value)}
        >
          <BookmarkIcon aria-hidden className="size-3.5" />
          {gt`Bookmarks`}
          <span className="ms-auto tabular-nums">{visible.length}</span>
          <ChevronDownIcon aria-hidden className={expanded ? "size-3" : "size-3 -rotate-90"} />
        </button>
        <Menu>
          <MenuTrigger
            render={<Button variant="ghost-muted" size="icon-xs" />}
            aria-label={gt`Manage bookmarks`}
          >
            <EllipsisIcon />
          </MenuTrigger>
          <MenuPopup align="end" side="top">
            <MenuItem onClick={bookmarks.importFile}>{gt`Import bookmarks`}</MenuItem>
            <MenuItem onClick={bookmarks.exportFile}>{gt`Export bookmarks`}</MenuItem>
          </MenuPopup>
        </Menu>
      </div>
      {entries.map((entry) => (
        <BookmarkLookup
          key={scopedThreadKey(entry)}
          entry={entry}
          missing={!byKey.has(scopedThreadKey(entry))}
        />
      ))}
      {expanded && (
        <div className="max-h-[25vh] overflow-y-auto">
          {visible.map((entry, index) => {
            const id = scopedThreadKey(entry);
            const title = byKey.get(id)!.title;
            return (
              <div
                key={id}
                className="group/bookmark flex items-center rounded-md hover:bg-sidebar-row-hover has-aria-current:bg-sidebar-row-active"
              >
                <SharedTooltipTrigger
                  side="right"
                  label={title}
                  render={
                    <button
                      type="button"
                      aria-current={current === id ? "page" : undefined}
                      onClick={() => onOpen(entry)}
                      className="min-w-0 flex-1 truncate py-1 ps-3 text-start text-sm"
                      dir={textDirection(title)}
                    />
                  }
                >
                  {title}
                </SharedTooltipTrigger>
                <div className="opacity-0 focus-within:opacity-100 group-hover/bookmark:opacity-100">
                  <Menu>
                    <MenuTrigger
                      render={<Button variant="ghost-muted" size="icon-xs" />}
                      aria-label={gt`Bookmark options`}
                    >
                      <EllipsisIcon />
                    </MenuTrigger>
                    <MenuPopup side="top" align="end">
                      <MenuItem
                        disabled={index === 0}
                        onClick={() => bookmarks.move(id, scopedThreadKey(visible[index - 1]!))}
                      >{gt`Move up`}</MenuItem>
                      <MenuItem
                        disabled={index === visible.length - 1}
                        onClick={() => bookmarks.move(id, scopedThreadKey(visible[index + 1]!))}
                      >{gt`Move down`}</MenuItem>
                      <MenuItem
                        onClick={() => bookmarks.toggle(entry)}
                      >{gt`Remove bookmark`}</MenuItem>
                    </MenuPopup>
                  </Menu>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
