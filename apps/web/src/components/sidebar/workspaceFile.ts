import type { EnvironmentId } from "@t3tools/contracts";
import { getMessages, msg } from "gt-react";

type Permission = { mode: "readwrite" };
interface WorkspaceHandle extends FileSystemFileHandle {
  queryPermission(options: Permission): Promise<PermissionState>;
  requestPermission(options: Permission): Promise<PermissionState>;
}

interface PickerOptions {
  types: { description: string; accept: Record<string, string[]> }[];
  suggestedName?: string;
}

declare global {
  interface Window {
    showOpenFilePicker(options: PickerOptions): Promise<WorkspaceHandle[]>;
    showSaveFilePicker(options: PickerOptions): Promise<WorkspaceHandle>;
  }
}
const options = { types: [{ description: "JSON", accept: { "application/json": [".json"] } }] };
const readWrite = { mode: "readwrite" } as const;

export interface WorkspaceFile {
  readonly handle: WorkspaceHandle;
  readonly label: string;
  readonly contents: string;
}

export interface WorkspaceSettings {
  readonly auto: WorkspaceFile | null;
  readonly pending: readonly string[];
  readonly names: ReadonlyMap<string, string>;
}

export function workspaceSettings(environmentId: EnvironmentId, value?: WorkspaceSettings) {
  // File handles require structured cloning. Bind the permission and snapshot to one local T3 server.
  return new Promise<WorkspaceSettings>((resolve, reject) => {
    const request = indexedDB.open("t3code:workspace-files", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("settings");
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("IndexedDB: t3code:workspace-files"));
    request.onsuccess = () => {
      const db = request.result;
      try {
        const tx = db.transaction("settings", value ? "readwrite" : "readonly");
        const store = tx.objectStore("settings");
        tx.onabort = () => reject(tx.error);
        if (value) {
          store.put(value, environmentId);
          tx.oncomplete = () => resolve(value);
        } else {
          const read = store.get(environmentId);
          tx.oncomplete = () =>
            resolve(read.result ?? { auto: null, pending: [], names: new Map() });
        }
      } catch (error) {
        reject(error);
      } finally {
        db.close();
      }
    };
  });
}

async function openFile(handle: WorkspaceHandle): Promise<WorkspaceFile> {
  const file = await handle.getFile();
  if (file.size > 1024 * 1024) throw new Error((await getMessages())(msg("Too large to copy.")));
  return {
    handle,
    label: window.desktopBridge?.getPathForFile?.(file) || file.name,
    contents: await file.text(),
  };
}

function cancelled(cause: unknown) {
  if (cause instanceof DOMException && cause.name === "AbortError") return null;
  throw cause;
}

export async function pickWorkspaceFile() {
  const handles = await window.showOpenFilePicker(options).catch(cancelled);
  return handles ? openFile(handles[0]!) : null;
}

export async function exportWorkspaceFile(contents: string) {
  const handle = await window
    .showSaveFilePicker({ ...options, suggestedName: "workspaces.json" })
    .catch(cancelled);
  if (!handle) return null;
  return saveWorkspaceFile(await openFile(handle), contents);
}

export async function canWriteWorkspaceFile(file: WorkspaceFile, request = false) {
  return (
    (await (request
      ? file.handle.requestPermission(readWrite)
      : file.handle.queryPermission(readWrite))) === "granted"
  );
}

export async function checkUnchanged(file: WorkspaceFile) {
  if ((await openFile(file.handle)).contents !== file.contents) {
    throw new Error((await getMessages())(msg("The file changed. Import it again before saving.")));
  }
}

export async function saveWorkspaceFile(file: WorkspaceFile, contents: string) {
  if (new Blob([contents]).size > 1024 * 1024)
    throw new Error((await getMessages())(msg("Too large to copy.")));
  // A second T3 window must see the first window's completed write before comparing snapshots.
  return navigator.locks.request("t3code:workspace-files", async () => {
    await checkUnchanged(file);
    if (contents === file.contents) return file;
    const writable = await file.handle.createWritable();
    await new Blob([contents]).stream().pipeTo(writable);
    return { ...file, contents };
  });
}
