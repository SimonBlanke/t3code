import {
  fileDisplayName,
  normalizeProjectPathForComparison,
  normalizeProjectPathForDispatch,
  workspaceRelativeFilePath,
} from "@t3tools/shared/path";

import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";

type MenuProject = Pick<SidebarProjectSnapshot, "projectKey" | "workspaceRoot" | "pinned">;

interface Folder {
  readonly key: string;
  readonly label: string;
  readonly path: string;
  readonly depth: number;
  readonly children: Map<string, Folder>;
  readonly projects: string[];
  count: number;
}

function folder(path: string, label: string, depth: number): Folder {
  return {
    key: `folder:\0${path}`,
    path,
    label,
    depth,
    children: new Map(),
    projects: [],
    count: 0,
  };
}

// The workspace is a display boundary. Never enumerate its contents or add it as a project.
export function buildProjectFolders(
  projects: readonly MenuProject[],
  roots: readonly string[],
  otherLabel: string,
  openPins?: ReadonlySet<string> | null,
  names?: ReadonlyMap<string, string>,
) {
  const label = (path: string) =>
    names?.get(normalizeProjectPathForComparison(path)) ?? (fileDisplayName(path) || path);
  const workspaces = roots.map((path) => {
    const name = label(path);
    const duplicate = roots.some((other) => other !== path && label(other) === name);
    return folder(path, duplicate ? path : name, 0);
  });
  const bySpecificity = workspaces.toSorted((a, b) => b.path.length - a.path.length);
  const other = folder("", otherLabel, 0);
  const parents = new Map<string, readonly Folder[]>();
  const shortcuts = new Map<string, string>();

  for (const project of projects) {
    const path = normalizeProjectPathForDispatch(project.workspaceRoot);
    let parent = other;
    let segments: string[] = [];
    for (const workspace of bySpecificity) {
      const relative = workspaceRelativeFilePath(path, workspace.path);
      if (relative === null) continue;
      parent = workspace;
      segments = relative.split("/").slice(0, -1).filter(Boolean);
      break;
    }
    const ancestors = [parent];
    parent.count++;
    for (const name of segments) {
      const separator = parent.path.endsWith("/") || parent.path.endsWith("\\") ? "" : "/";
      const subpath = normalizeProjectPathForComparison(`${parent.path}${separator}${name}`);
      let child = parent.children.get(subpath);
      if (!child) {
        child = folder(subpath, name, parent.depth + 1);
        parent.children.set(subpath, child);
      }
      child.count++;
      parent = child;
      ancestors.push(child);
    }
    parent.projects.push(project.projectKey);
    parents.set(project.projectKey, ancestors);
    if (openPins?.has(project.projectKey) ?? project.pinned)
      shortcuts.set(`pin:\0${project.projectKey}`, project.projectKey);
  }
  return { roots: [...workspaces, other].filter((root) => root.count > 0), parents, shortcuts };
}

export function visibleFolderRows(
  tree: ReturnType<typeof buildProjectFolders>,
  collapsed: readonly string[],
) {
  const keys = [...tree.shortcuts.keys()];
  const folders = new Map<string, Folder>();
  const hidden = new Set(collapsed);
  function visit(node: Folder) {
    folders.set(node.key, node);
    keys.push(node.key);
    if (hidden.has(node.key)) return;
    const children = [...node.children.values()].sort((a, b) =>
      a.label.localeCompare(b.label, undefined, { numeric: true }),
    );
    for (const child of children) visit(child);
    keys.push(...node.projects);
  }
  for (const root of tree.roots) visit(root);
  return { folders, keys };
}
