import {
  fileDisplayName,
  isAbsolutePath,
  isNetworkPath,
  normalizeProjectPathForComparison as key,
  normalizeProjectPathForDispatch,
  resolveWorkspaceFilePath,
  workspaceRelativeFilePath,
} from "@t3tools/shared/path";
import * as Schema from "effect/Schema";

const paths = Schema.Array(Schema.String);
const Config = Schema.Struct({
  version: Schema.Literal(1),
  workspaces: Schema.Array(
    Schema.Struct({
      name: Schema.optional(Schema.String),
      path: Schema.String,
      projects: paths,
    }),
  ),
  otherProjects: Schema.optional(paths),
});

const decodeConfig = Schema.decodeSync(Schema.fromJsonString(Config));

export interface WorkspaceList {
  readonly roots: readonly string[];
  readonly names: ReadonlyMap<string, string>;
  readonly projects: readonly string[];
}

function checkedPath(path: string, absolute: boolean) {
  // A network share can trigger an OS login even if all we do is check its metadata.
  if (
    !path ||
    path !== path.trim() ||
    path.includes("\0") ||
    isNetworkPath(path) ||
    isAbsolutePath(path) !== absolute ||
    /^([a-z]:$|~[/\\])/i.test(path) ||
    (!absolute && /^([a-z]:|[/\\])/i.test(path)) ||
    /(^|[/\\])\.{1,2}([/\\]|$)/.test(path) ||
    (!absolute && path.includes("\\")) ||
    /[/\\]{2}/.test(path)
  ) {
    throw new Error(JSON.stringify(path));
  }
  return normalizeProjectPathForDispatch(path);
}

export function uniquePaths(values: readonly string[]) {
  const paths = new Map<string, string>();
  for (const value of values) {
    const path = normalizeProjectPathForDispatch(value);
    if (!paths.has(key(path))) paths.set(key(path), path);
  }
  return [...paths.values()];
}

export function readWorkspaceList(contents: string): WorkspaceList {
  const input = decodeConfig(contents, {
    onExcessProperty: "error",
  });
  const names = new Map<string, string>();
  const projects: string[] = [];
  const roots = input.workspaces.map((workspace) => {
    const root = checkedPath(workspace.path, true);
    if (workspace.name?.trim()) names.set(key(root), workspace.name.trim());
    for (const path of workspace.projects) {
      projects.push(path === "." ? root : resolveWorkspaceFilePath(checkedPath(path, false), root));
    }
    return root;
  });
  for (const path of input.otherProjects ?? []) projects.push(checkedPath(path, true));
  return { roots: uniquePaths(roots), names, projects: uniquePaths(projects) };
}

export function writeWorkspaceList(list: WorkspaceList): string {
  const workspaces = uniquePaths(list.roots).map((root) => ({
    name: list.names.get(key(root)) ?? (fileDisplayName(root) || root),
    path: checkedPath(root, true),
    projects: [] as string[],
  }));
  const bySpecificity = workspaces.toSorted((a, b) => b.path.length - a.path.length);
  const otherProjects: string[] = [];
  for (const path of uniquePaths(list.projects).sort()) {
    checkedPath(path, true);
    const workspace = bySpecificity.find(
      (root) => workspaceRelativeFilePath(path, root.path) !== null,
    );
    if (!workspace) otherProjects.push(path);
    else {
      const relative = workspaceRelativeFilePath(path, workspace.path)!;
      workspace.projects.push(relative === "." ? "." : checkedPath(relative, false));
    }
  }
  const config = { version: 1, workspaces, ...(otherProjects.length ? { otherProjects } : {}) };
  return JSON.stringify(config, null, 2) + "\n";
}

export function missingPaths(paths: readonly string[], known: readonly string[]) {
  const seen = new Set(known.map(key));
  return uniquePaths(paths).filter((path) => !seen.has(key(path)));
}
