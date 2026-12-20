import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useState } from "react";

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
  exportWorkspaceFile,
  pickWorkspaceFile,
  saveWorkspaceFile,
  workspaceSettings,
  type WorkspaceFile,
  type WorkspaceSettings,
} from "./workspaceFile";
import type { WorkspaceProjects } from "./workspaceProjects";

type Preview = Awaited<ReturnType<WorkspaceProjects["inspect"]>> & {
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restore a user-selected file handle from IndexedDB for this server only
  useEffect(() => {
    if (!environmentId) return;
    let cancelled = false;
    void workspaceSettings(environmentId)
      .then(async (value) => {
        const needsPermission = value.auto && !(await canWriteWorkspaceFile(value.auto));
        if (cancelled) return;
        setStored({ id: environmentId, settings: value });
        setPaused(!!needsPermission);
        setPreview(null);
        if (needsPermission) pauseNotice();
      })
      .catch((cause) => {
        if (!cancelled) loadError(cause);
      });
    return () => {
      cancelled = true;
    };
  }, [environmentId]);

  const preview = settings ? selected : null;

  const active = projects?.active ?? [];
  const pending = settings && projects ? missingPaths(settings.pending, projects.registered) : [];
  const auto = settings?.auto;
  const ready = !!settings && !!live && !busy;
  function snapshot() {
    return writeWorkspaceList({ roots, names: settings!.names, projects: [...active, ...pending] });
  }
  async function remember(value: WorkspaceSettings) {
    await workspaceSettings(environmentId!, value);
    setStored({ id: environmentId!, settings: value });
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
      const contents = auto && !paused ? snapshot() : null;
      if (
        pending.length === settings.pending.length &&
        (contents === null || contents === auto?.contents)
      )
        return;
      setBusy(true);
      const next =
        auto && contents !== null ? await saveWorkspaceFile(auto, contents) : settings.auto;
      await remember({ ...settings, auto: next, pending });
      if (next && next !== auto) setNotice(gt`Saved`);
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
    setPreview({ ...result, file, list });
  }

  async function apply(link: boolean) {
    if (!preview || !settings) return;
    const { file, list, available, unavailable } = preview;
    if (link && !(await canWriteWorkspaceFile(file, true))) throw new Error(gt`Access denied`);
    await checkUnchanged(file);
    const added = uniquePaths([...roots, ...list.roots]);
    const same = auto && (await auto.handle.isSameEntry(file.handle));
    await remember({
      auto: link || same ? file : settings.auto,
      names: new Map([...settings.names, ...list.names]),
      // Include in-flight creates until the server has published them to the sidebar.
      pending: uniquePaths([...pending, ...available, ...unavailable]),
    });
    if (link) setPaused(false);
    setRoots(added);
    setPreview(null);
    const errors = await projects!.register(available);
    if (errors.length) report(errors.join("\n"));
    else setNotice(gt`Import complete`);
  }

  async function saveAs(link: boolean) {
    const file = await exportWorkspaceFile(snapshot());
    if (!file) return;
    if (link || (auto && (await auto.handle.isSameEntry(file.handle)))) {
      await remember({ ...settings!, auto: file, pending });
      setPaused(false);
    }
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
                    await remember({ ...settings!, auto: null });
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
