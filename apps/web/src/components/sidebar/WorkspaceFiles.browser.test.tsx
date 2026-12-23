import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useState } from "react";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "~/index.css";
import { render, stubGlobal } from "../../../test/render";
import { ProjectWorkspacesDialog } from "./ProjectWorkspacesDialog";
import { useWorkspaceFiles } from "./useWorkspaceFiles";
import { readWorkspaceList } from "./workspaceConfig";
import { workspaceSettings, saveWorkspaceFile } from "./workspaceFile";
import type { WorkspaceProjects } from "./workspaceProjects";

function Manager({ projects }: { projects: WorkspaceProjects }) {
  const [roots, setRoots] = useState<readonly string[]>(["/work"]);
  const files = useWorkspaceFiles(projects, roots, setRoots);
  return (
    <ProjectWorkspacesDialog
      roots={roots}
      onChange={setRoots}
      busy={files.busy}
      onClose={files.cancelPreview}
    >
      {files.panel}
    </ProjectWorkspacesDialog>
  );
}

async function write(handle: FileSystemFileHandle, contents: string) {
  const stream = await handle.createWritable();
  await stream.write(contents);
  await stream.close();
}

it("previews before importing, retains offline projects in auto-save and manual export, and protects external edits", async () => {
  const id = EnvironmentId.make("local-file-test");
  const added: string[] = [];
  const projects: WorkspaceProjects = {
    environmentId: id,
    live: true,
    active: ["/work/current"],
    registered: ["/work/current"],
    inspect: async () => ({
      existing: 1,
      available: ["/work/new"],
      unavailable: ["/mnt/offline/repo"],
      errors: [],
    }),
    register: async (paths) => {
      added.push(...paths);
      return [];
    },
  };
  await workspaceSettings(id, { auto: null, pending: [], names: new Map() });
  const dir = await navigator.storage.getDirectory();
  const file = await dir.getFileHandle("workspaces.json", { create: true });
  const copy = await dir.getFileHandle("copy.json", { create: true });
  const contents = JSON.stringify({
    version: 1,
    workspaces: [
      { path: "/work", projects: ["current", "new"] },
      { path: "/mnt/offline", name: "Network", projects: ["repo"] },
    ],
  });
  await write(file, contents);
  using _bridge = stubGlobal("desktopBridge", {
    getPathForFile: (file: File) => "/config/" + file.name,
  });
  using _picker = stubGlobal("showOpenFilePicker", async () => [file]);
  using _save = stubGlobal("showSaveFilePicker", async () => copy);
  await using screen = await render(<Manager projects={projects} />);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await button("Preview import").click();
  await expect.element(page.getByText("/mnt/offline/repo", { exact: true })).toBeVisible();
  expect(added).toEqual([]);
  expect(await (await file.getFile()).text()).toBe(contents);
  await button("Import and auto-save").click();
  await expect.element(page.getByText("Import complete")).toBeVisible();
  expect(added).toEqual(["/work/new"]);
  await page.getByRole("textbox", { name: "Workspace path" }).fill("/extra");
  await button("Add").click();
  await expect.element(button("Remove /extra")).toBeVisible();
  await button("Export").click();
  await expect.element(page.getByText("/config/copy.json")).toBeVisible();
  const exported = await (await copy.getFile()).text();
  const list = readWorkspaceList(exported);
  expect(list.roots).toEqual(["/work", "/mnt/offline", "/extra"]);
  expect(list.projects).toEqual(["/work/current", "/work/new", "/mnt/offline/repo"]);
  expect(list.names.get("/mnt/offline")).toBe("Network");
  await expect.element(page.getByText("Saved", { exact: true })).toBeVisible();
  expect(await (await file.getFile()).text()).toBe(exported);
  const state = await workspaceSettings(id);
  expect(state.auto?.label).toBe("/config/workspaces.json");
  await write(file, "external change");
  await expect(saveWorkspaceFile(state.auto!, "local change")).rejects.toThrow("The file changed");
  expect(await (await file.getFile()).text()).toBe("external change");
  await button("Disable auto-save").click();
  await expect.element(button("Export and auto-save")).toBeVisible();
  expect((await workspaceSettings(id)).auto).toBeNull();
  await screen.unmount();
});

it("keeps a manual import read-only and exports unavailable projects after reopening", async () => {
  const id = EnvironmentId.make("manual-import");
  const projects: WorkspaceProjects = {
    environmentId: id,
    live: true,
    active: ["/work/current"],
    registered: ["/work/current"],
    inspect: async () => ({
      existing: 1,
      available: [],
      unavailable: ["/mnt/offline/repo"],
      errors: [],
    }),
    register: async (paths) => {
      expect(paths).toEqual([]);
      return [];
    },
  };
  await workspaceSettings(id, { auto: null, pending: [], names: new Map() });
  const dir = await navigator.storage.getDirectory();
  const file = await dir.getFileHandle("manual.json", { create: true });
  const copy = await dir.getFileHandle("manual-copy.json", { create: true });
  const contents = JSON.stringify({
    version: 1,
    workspaces: [
      { path: "/work", projects: ["current"] },
      { path: "/mnt/offline", name: "Network", projects: ["repo"] },
    ],
  });
  await write(file, contents);
  using _bridge = stubGlobal("desktopBridge", {
    getPathForFile: (file: File) => "/config/" + file.name,
  });
  using _picker = stubGlobal("showOpenFilePicker", async () => [file]);
  using _save = stubGlobal("showSaveFilePicker", async () => copy);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await using screen = await render(<Manager projects={projects} />, { locale: "de" });
  await button("Importvorschau").click();
  await expect.element(page.getByText("/mnt/offline/repo", { exact: true })).toBeVisible();
  await button("Importieren").click();
  await expect.element(page.getByText("Import abgeschlossen")).toBeVisible();
  await screen.unmount();
  expect((await workspaceSettings(id)).auto).toBeNull();
  await using reopened = await render(<Manager projects={projects} />, { locale: "de" });
  await button("Exportieren").click();
  await expect.element(page.getByText("/config/manual-copy.json")).toBeVisible();
  expect(readWorkspaceList(await (await copy.getFile()).text()).projects).toEqual([
    "/work/current",
    "/mnt/offline/repo",
  ]);
  expect(await (await file.getFile()).text()).toBe(contents);
  await reopened.unmount();
});
