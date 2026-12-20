import { describe, expect, it } from "vite-plus/test";
import { missingPaths, readWorkspaceList, writeWorkspaceList } from "./workspaceConfig";

describe("portable workspace files", () => {
  it("uses the most specific root and round-trips projects outside any root", () => {
    const source = {
      roots: ["/work", "/work/code", "D:\\Dev"],
      names: new Map([["/work", "Work"]]),
      projects: [
        "/work/code/a",
        "/work/code",
        "/work-old/b",
        "/work/code/a/",
        "d:\\dev\\Repo",
        "D:/Dev/repo",
      ],
    };
    const contents = writeWorkspaceList(source);
    expect(JSON.parse(contents)).toEqual({
      version: 1,
      workspaces: [
        { name: "Work", path: "/work", projects: [] },
        { name: "code", path: "/work/code", projects: [".", "a"] },
        { name: "Dev", path: "D:\\Dev", projects: ["Repo"] },
      ],
      otherProjects: ["/work-old/b"],
    });
    const restored = readWorkspaceList(contents);
    expect(writeWorkspaceList(restored)).toBe(contents);
    expect(missingPaths(restored.projects, ["d:/dev/REPO", "/work/code/"])).toEqual([
      "/work/code/a",
      "/work-old/b",
    ]);
  });

  it("deduplicates equivalent roots and preserves the entries under each", () => {
    const list = readWorkspaceList(
      JSON.stringify({
        version: 1,
        workspaces: [
          { path: "/work/", projects: ["a"] },
          { path: "/work", projects: ["a/", "b"] },
        ],
      }),
    );
    expect(list.roots).toEqual(["/work"]);
    expect(list.projects).toEqual(["/work/a", "/work/b"]);
  });

  it.each([
    "../escape",
    "a/../b",
    "/outside",
    "D:\\elsewhere",
    "\\\\server\\share",
    "a\\..\\b",
    "~/home",
    "",
    "a\0b",
  ])("rejects unsafe relative path %j before any directory check", (path) => {
    expect(() =>
      readWorkspaceList(
        JSON.stringify({ version: 1, workspaces: [{ path: "/work", projects: [path] }] }),
      ),
    ).toThrow();
  });

  it.each([
    { version: 2, workspaces: [] },
    { version: 1, workspaces: [], unknown: true },
    { version: 1, workspaces: [{ path: "//share/folder", projects: [] }] },
    { version: 1, workspaces: [], otherProjects: ["a"] },
  ])("refuses unsupported data rather than losing it on save", (data) => {
    expect(() => readWorkspaceList(JSON.stringify(data))).toThrow();
  });
});
