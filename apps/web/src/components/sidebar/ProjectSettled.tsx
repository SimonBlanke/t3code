import {
  resolveOlderSettledScopes,
  THREAD_LIST_SETTLED_INITIAL_COUNT,
  THREAD_LIST_SETTLED_PAGE_COUNT,
} from "@t3tools/client-runtime/state/thread-list";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { unloadedOlderSettledCount } from "@t3tools/client-runtime/state/threads";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import { useState } from "react";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { useOlderSettledShelf, useOlderSettledShelfGrowth } from "../../state/olderSettledShelf";
import { groupSidebarThreadsByProject } from "../Sidebar.logic";

const expandedSchema = Schema.Array(Schema.String);

export function useProjectSettled(
  groups: readonly SidebarProjectSnapshot[] | null,
  settled: readonly EnvironmentThreadShell[],
  environments: ReturnType<typeof useOlderSettledShelf>["environments"],
) {
  const [expandedKeys, setExpandedKeys] = useLocalStorage(
    "t3code:sidebar:project-settled",
    [],
    expandedSchema,
  );
  const [limits, setLimits] = useState<ReadonlyMap<string, number>>(new Map());
  const folders = groupSidebarThreadsByProject(groups ?? [], groups ? settled : [], () => true);
  const history = new Map(
    folders.map(({ group, threads }) => {
      const scopes = resolveOlderSettledScopes({
        environmentIds: [...environments.keys()],
        projectRefs: group.memberProjectRefs,
      });
      const count =
        threads.length +
        unloadedOlderSettledCount({
          olderSettled: (id) => environments.get(id)?.older ?? null,
          scopes,
          threads,
        });
      return [group.projectKey, { threads, count, scopes }] as const;
    }),
  );
  return {
    has: (group: SidebarProjectSnapshot) => (history.get(group.projectKey)?.count ?? 0) > 0,
    forFolder: (group: SidebarProjectSnapshot, collapsed: boolean) => {
      const key = group.projectKey;
      const { threads, count, scopes } = history.get(key)!;
      const expanded = !collapsed && expandedKeys.includes(key);
      const limit = limits.get(key) ?? THREAD_LIST_SETTLED_INITIAL_COUNT;
      return {
        count,
        scopes,
        expanded,
        limit,
        threads,
        rows: expanded ? threads.slice(0, limit) : [],
        toggle: () =>
          setExpandedKeys((keys) =>
            keys.includes(key) ? keys.filter((k) => k !== key) : [...keys, key],
          ),
        more: () =>
          setLimits((current) => new Map(current).set(key, limit + THREAD_LIST_SETTLED_PAGE_COUNT)),
      };
    },
  };
}

type History = ReturnType<ReturnType<typeof useProjectSettled>["forFolder"]>;

export function ProjectSettledMore({ history, parent }: { history: History; parent: string }) {
  const gt = useGT();
  const shelf = useOlderSettledShelf({
    scopes: history.scopes,
    expanded: true,
    visibleCount: Math.min(history.count, history.limit),
  });
  const failed = useOlderSettledShelfGrowth(shelf, history.threads.filter(shelf.isListed));
  if (!failed && !shelf.loading && history.count <= history.rows.length) return null;
  return (
    <li className="list-none">
      <button
        type="button"
        className="flex w-full items-center gap-1 rounded-md py-1 ps-8 text-xs text-muted-foreground hover:bg-sidebar-row-hover hover:text-foreground"
        data-sidebar-row={parent + ":more"}
        data-sidebar-parent={parent}
        disabled={shelf.loading}
        onClick={failed ? shelf.retry : history.more}
      >
        <ChevronDownIcon aria-hidden className="size-3" />
        {shelf.loading
          ? gt`Loading`
          : failed
            ? gt`Could not load older threads. Retry`
            : gt`Show more`}
      </button>
    </li>
  );
}
