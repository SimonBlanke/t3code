import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import {
  missingPaths,
  readWorkspaceList,
  uniquePaths,
  writeWorkspaceList,
  type WorkspaceList,
} from "./workspaceConfig";
import {
  canWriteWorkspaceFile,
  checkUnchanged,
  pickWorkspaceExport,
  pickWorkspaceFile,
  saveWorkspaceFile,
  workspaceSettings,
  type WorkspaceFile,
  type WorkspaceSettings,
} from "./workspaceFile";
import type { WorkspaceProjects } from "./workspaceProjects";

type Preview = Awaited<ReturnType<WorkspaceProjects["inspect"]>> & {
  environmentId: EnvironmentId;
  file: WorkspaceFile;
  list: WorkspaceList;
};

export function useWorkspaceFiles(
  projects: WorkspaceProjects | null,
  roots: readonly string[],
  setRoots: (paths: readonly string[]) => void,
) {
  const gt = useGT();
  const environmentId = projects?.environmentId;
  const live = projects?.live;
  const [stored, setStored] = useState<{ id: EnvironmentId; settings: WorkspaceSettings } | null>(
    null,
  );
  const settings = stored && stored.id === environmentId ? stored.settings : null;
  const [selected, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [paused, setPaused] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  function report(cause: unknown) {
    const message = cause instanceof Error ? cause.message : String(cause);
    setError(message);
    toastManager.add({ type: "error", title: gt`Workspace configuration`, description: message });
  }
  const loadError = useEffectEvent(report);
  const pauseNotice = useEffectEvent(() => {
    toastManager.add({
      type: "info",
      title: gt`Auto-save paused`,
      description: gt`Open Workspace folders and choose Resume.`,
    });
  });

  const channel = useRef<BroadcastChannel | null>(null);
  const revision = useRef(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep the file handle and imported paths in sync across windows
  useEffect(() => {
    if (!environmentId) return;
    const updates = new BroadcastChannel("t3code:workspace-files");
    channel.current = updates;
    async function reload(id: EnvironmentId) {
      const current = ++revision.current;
      try {
        const value = await workspaceSettings(id);
        const needsPermission = value.auto && !(await canWriteWorkspaceFile(value.auto));
        if (current !== revision.current) return;
        setStored({ id, settings: value });
        setPaused(!!needsPermission);
        if (needsPermission) pauseNotice();
      } catch (cause) {
        if (current === revision.current) loadError(cause);
      }
    }
    updates.onmessage = ({ data }) => {
      if (data === environmentId) void reload(environmentId);
    };
    void reload(environmentId);
    return () => {
      revision.current++;
      updates.close();
      channel.current = null;
    };
  }, [environmentId]);

  const preview = settings && selected?.environmentId === environmentId ? selected : null;

  const active = projects?.active ?? [];
  const pending = settings && projects ? missingPaths(settings.pending, projects.registered) : [];
  const auto = settings?.auto;
  const ready = !!settings && !!live && !busy;
  function snapshot(value: WorkspaceSettings) {
    return writeWorkspaceList({
      roots,
      names: value.names,
      projects: [...active, ...value.pending],
    });
  }

  // Read under the same lock as the write so a queued auto-save sees a disable or an import.
  function update(action: (latest: WorkspaceSettings) => Promise<WorkspaceSettings | void>) {
    const id = environmentId!;
    return navigator.locks.request(`t3code:workspace-settings:${id}`, async () => {
      const latest = await workspaceSettings(id);
      const next = await action({
        ...latest,
        pending: missingPaths(latest.pending, projects!.registered),
      });
      if (!next) return;
      await workspaceSettings(id, next);
      revision.current++;
      setStored({ id, settings: next });
      channel.current?.postMessage(id);
    });
  }

  async function run(action: () => Promise<void>) {
    if (!ready) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await action();
    } catch (cause) {
      report(cause);
    } finally {
      setBusy(false);
    }
  }

  const sync = useEffectEvent(async () => {
    if (!ready || preview || !settings) return;
    try {
      if (
        pending.length === settings.pending.length &&
        (!auto || paused || snapshot({ ...settings, pending }) === auto.contents)
      )
        return;
      setBusy(true);
      await update(async (latest) => {
        if (!latest.auto || paused) return latest;
        const contents = snapshot(latest);
        if (contents === latest.auto.contents) return latest;
        const file = await saveWorkspaceFile(latest.auto, contents);
        setNotice(gt`Saved`);
        return { ...latest, auto: file };
      });
    } catch (cause) {
      setPaused(true);
      report(cause);
    } finally {
      setBusy(false);
    }
  });
  const changeKey =
    auto || settings?.pending.length ? JSON.stringify([roots, active, pending]) : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- coalesce server snapshots before writing the selected file, even with the dialog closed
  useEffect(() => {
    if (!ready || preview || !changeKey || paused) return;
    const timer = setTimeout(() => void sync(), 400);
    return () => clearTimeout(timer);
  }, [ready, preview, changeKey, paused]);

  async function inspect() {
    const file = await pickWorkspaceFile();
    if (!file) return;
    let list: WorkspaceList;
    try {
      list = readWorkspaceList(file.contents);
    } catch (cause) {
      throw new Error(gt`Invalid workspace file.` + " " + String(cause), { cause });
    }
    const result = await projects!.inspect(list);
    setPreview({ ...result, file, list, environmentId: environmentId! });
  }

  async function apply(link: boolean) {
    if (!preview || !settings) return;
    const { file, list, available, unavailable } = preview;
    if (link && !(await canWriteWorkspaceFile(file, true))) throw new Error(gt`Access denied`);
    const added = uniquePaths([...roots, ...list.roots]);
    await update(async (latest) => {
      await checkUnchanged(file);
      const same = latest.auto && (await latest.auto.handle.isSameEntry(file.handle));
      return {
        auto: link || same ? file : latest.auto,
        names: new Map([...latest.names, ...list.names]),
        // Include in-flight creates until the server has published them to the sidebar.
        pending: uniquePaths([...latest.pending, ...available, ...unavailable]),
      };
    });
    if (link) setPaused(false);
    setRoots(added);
    setPreview(null);
    const errors = await projects!.register(available);
    if (errors.length) report(errors.join("\n"));
    else setNotice(gt`Import complete`);
  }

  async function saveAs(link: boolean) {
    const file = await pickWorkspaceExport();
    if (!file) return;
    await update(async (latest) => {
      const saved = await saveWorkspaceFile(file, snapshot(latest));
      if (link || (latest.auto && (await latest.auto.handle.isSameEntry(file.handle)))) {
        setPaused(false);
        return { ...latest, auto: saved };
      }
    });
    setNotice(file.label);
  }

  async function resume() {
    if (!auto) return;
    if (!(await canWriteWorkspaceFile(auto, true))) throw new Error(gt`Access denied`);
    await checkUnchanged(auto);
    setPaused(false);
  }

  const panel = environmentId ? (
    <section className="mt-4 space-y-2 border-t pt-4 text-sm">
      <div className="flex items-center gap-2 font-medium">
        {gt`Workspace configuration`}
        {busy && <Spinner />}
      </div>
      {auto && (
        <div className="text-xs text-muted-foreground">
          {paused ? gt`Auto-save paused` : gt`Auto-save`}
          <code className="block break-all" dir="ltr">
            {auto.label}
          </code>
        </div>
      )}
      {!live && <p>{gt`Offline`}</p>}
      {preview ? (
        <>
          <code className="block break-all text-xs" dir="ltr">
            {preview.file.label}
          </code>
          <div className="flex flex-wrap gap-x-4 text-xs font-medium">
            <span>
              {gt`Already registered`} ({preview.existing})
            </span>
            <span>
              {gt`Add projects`} ({preview.available.length})
            </span>
          </div>
          {preview.unavailable.length > 0 && (
            <p className="text-xs">
              {gt`Unavailable paths stay in the file. Import again to retry.`} (
              {preview.unavailable.length})
            </p>
          )}
          <div className="max-h-44 space-y-2 overflow-auto text-xs">
            {preview.list.roots.map((path) => (
              <code key={path} className="block break-all" dir="ltr">
                {path}
              </code>
            ))}
            {preview.available.map((path) => (
              <code key={path} className="block break-all" dir="ltr">
                {path}
              </code>
            ))}
            {preview.unavailable.map((path) => (
              <code key={path} className="block break-all text-muted-foreground" dir="ltr">
                {path}
              </code>
            ))}
            {preview.errors.map((message) => (
              <p role="alert" key={message}>
                {message}
              </p>
            ))}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              disabled={!ready}
              onClick={() => void run(() => apply(false))}
            >{gt`Import`}</Button>
            <Button
              size="sm"
              variant="outline"
              disabled={!ready}
              onClick={() => void run(() => apply(true))}
            >{gt`Import and auto-save`}</Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => setPreview(null)}
            >{gt`Cancel`}</Button>
          </div>
        </>
      ) : (
        <>
          {pending.length > 0 && (
            <p className="text-xs text-muted-foreground">
              {gt`Unavailable paths stay in the file. Import again to retry.`} ({pending.length})
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={!ready}
              onClick={() => void run(inspect)}
            >{gt`Preview import`}</Button>
            <Button
              size="sm"
              variant="outline"
              disabled={!ready}
              onClick={() => void run(() => saveAs(false))}
            >{gt`Export`}</Button>
            {!auto && (
              <Button
                size="sm"
                variant="outline"
                disabled={!ready}
                onClick={() => void run(() => saveAs(true))}
              >{gt`Export and auto-save`}</Button>
            )}
            {auto && paused && (
              <Button
                size="sm"
                disabled={!ready}
                onClick={() => void run(resume)}
              >{gt`Resume`}</Button>
            )}
            {auto && (
              <Button
                size="sm"
                variant="outline"
                disabled={!ready}
                onClick={() =>
                  void run(async () => {
                    await update(async (latest) => ({ ...latest, auto: null }));
                    setPaused(false);
                  })
                }
              >{gt`Disable auto-save`}</Button>
            )}
          </div>
        </>
      )}
      {notice && (
        <p role="status" className="break-all text-xs">
          {notice}
        </p>
      )}
      {error && (
        <p
          role="alert"
          className="max-h-28 overflow-auto text-xs whitespace-pre-wrap break-words text-destructive"
        >
          {error}
        </p>
      )}
    </section>
  ) : null;
  return { panel, busy, names: settings?.names, cancelPreview: () => setPreview(null) };
}
