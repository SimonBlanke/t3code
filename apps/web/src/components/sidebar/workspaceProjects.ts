import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { inferProjectTitleFromPath } from "@t3tools/client-runtime/state/projects";
import {
  createEnvironmentRpcQueryAtomFamily,
  executeAtomQuery,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { FILESYSTEM_METADATA_BATCH_LIMIT } from "@t3tools/contracts/filesystem";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { workspaceRelativeFilePath } from "@t3tools/shared/path";
import { getMessages, msg } from "gt-react";

import { connectionAtomRuntime } from "~/connection/runtime";
import { useProjects } from "~/state/entities";
import { useEnvironmentShellStatus } from "~/state/shell";
import { newProjectId } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentProjects, projectEnvironment } from "~/state/projects";
import { missingPaths, type WorkspaceList } from "./workspaceConfig";

const directoryMetadata = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "workspace-import:metadata",
  tag: WS_METHODS.filesystemGetMetadata,
  staleTimeMs: 0,
  idleTtlMs: 0,
});

function localPaths(
  projects: readonly EnvironmentProject[],
  environmentId: EnvironmentId,
  includeArchived = false,
) {
  return projects
    .filter(
      (p) =>
        p.environmentId === environmentId &&
        (includeArchived || (!p.isScratch && p.archivedAt == null)),
    )
    .map((p) => p.workspaceRoot);
}

function registeredPaths(environmentId: EnvironmentId) {
  return localPaths(appAtomRegistry.get(environmentProjects.projectsAtom), environmentId, true);
}

async function failureMessage(result: Parameters<typeof squashAtomCommandFailure>[0]) {
  const m = await getMessages();
  return thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred."));
}

async function inspectBatch(environmentId: EnvironmentId, paths: readonly string[]) {
  const result = await executeAtomQuery(
    appAtomRegistry,
    directoryMetadata({ environmentId, input: { paths } }),
    { label: "Check workspace projects", refresh: true, reportFailure: false },
  );
  if (result._tag === "Failure") return { unavailable: paths, error: await failureMessage(result) };
  return {
    unavailable: paths.filter((_, index) => result.value.entries[index]?.kind !== "directory"),
    error: null,
  };
}

async function inspectProjects(environmentId: EnvironmentId, list: WorkspaceList) {
  const candidates = missingPaths(list.projects, registeredPaths(environmentId));
  // Keep a stalled mount from blocking the preview of projects on another disk.
  const groups = new Map<string | undefined, string[]>();
  const roots = list.roots.toSorted((a, b) => b.length - a.length);
  for (const path of candidates) {
    const root = roots.find((item) => workspaceRelativeFilePath(path, item) !== null);
    const group = groups.get(root);
    if (group) group.push(path);
    else groups.set(root, [path]);
  }
  const batches: string[][] = [];
  for (const group of groups.values()) {
    for (let i = 0; i < group.length; i += FILESYSTEM_METADATA_BATCH_LIMIT)
      batches.push(group.slice(i, i + FILESYSTEM_METADATA_BATCH_LIMIT));
  }
  const unavailable: string[] = [];
  const errors = new Set<string>();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => {
    timeout = setTimeout(() => resolve(null), 8000);
  });
  try {
    await Promise.all(
      Array.from({ length: Math.min(4, batches.length) }, async () => {
        while (batches.length) {
          const paths = batches.pop()!;
          const result = await Promise.race([inspectBatch(environmentId, paths), deadline]);
          if (!result) {
            unavailable.push(...paths, ...batches.splice(0).flat());
            break;
          }
          unavailable.push(...result.unavailable);
          if (result.error) errors.add(result.error);
        }
      }),
    );
  } finally {
    clearTimeout(timeout);
  }
  return {
    existing: list.projects.length - candidates.length,
    available: missingPaths(candidates, unavailable),
    unavailable,
    errors: [...errors],
  };
}

async function registerProjects(environmentId: EnvironmentId, paths: readonly string[]) {
  const errors: string[] = [];
  for (const path of missingPaths(paths, registeredPaths(environmentId))) {
    const result = await runAtomCommand(
      appAtomRegistry,
      projectEnvironment.create,
      {
        environmentId,
        input: {
          projectId: newProjectId(),
          workspaceRoot: path,
          title: inferProjectTitleFromPath(path),
          createWorkspaceRootIfMissing: false,
          defaultModelSelection: null,
        },
      },
      { label: "Import workspace project", reportFailure: false },
    );
    if (result._tag === "Failure") errors.push(`${path}: ${await failureMessage(result)}`);
  }
  return errors;
}

export interface WorkspaceProjects {
  readonly environmentId: EnvironmentId;
  readonly live: boolean;
  readonly active: readonly string[];
  readonly registered: readonly string[];
  readonly inspect: (list: WorkspaceList) => ReturnType<typeof inspectProjects>;
  readonly register: (paths: readonly string[]) => Promise<string[]>;
}

export function useWorkspaceProjects(primary: EnvironmentId | null): WorkspaceProjects | null {
  const environmentId = window.desktopBridge ? primary : null;
  const live = useEnvironmentShellStatus(environmentId) === "live";
  const projects = useProjects();
  if (!environmentId) return null;
  return {
    environmentId,
    live,
    active: localPaths(projects, environmentId),
    registered: localPaths(projects, environmentId, true),
    inspect: (list) => inspectProjects(environmentId, list),
    register: (paths) => registerProjects(environmentId, paths),
  };
}
