# Save and restore workspace folders

This custom desktop frontend can save the project menu as a local JSON file. The file lists workspace folders and project paths. It contains no source files, credentials, threads, project settings or pin and collapse preferences. The paths can reveal private project names and usernames, so check the file before sharing it.

## Import a list

1. Open **All projects** or the selected project above Search. Choose **Workspace folders**, or **Add workspace** if you have no folders yet.

2. Choose **Preview import** and select a JSON file you trust. T3 checks the listed project directories on the local server. The preview shows registered projects, projects to add and unavailable paths. **Cancel** leaves the list unchanged.

3. Choose **Import** to merge the folders and register the available projects. Existing projects and threads stay in place. Archived projects stay archived. T3 skips duplicate paths and never creates missing directories.

4. Choose **Done** and reopen the project menu. A workspace appears once it contains a visible project.

If a network drive is offline, connect it and import the same file again. T3 checks paths individually and only registers missing projects. Paths that could not be added are retained for subsequent exports. If registration fails for one project, the dialog reports the error and the other registrations can still succeed.

## Export and move to another machine

Choose **Export**, pick a destination such as `workspaces.json`, then confirm the save. Repeat this after changing your project list. A manual import leaves automatic saving off by default. Choose a new filename to keep an earlier copy.

Copy the JSON file to the other machine. Make the project directories available there, edit the workspace paths if needed, and run **Preview import**. For example, changing `/work` to `/home/alex/work` moves both projects in this list to the new base path.

```json
{
  "version": 1,
  "workspaces": [
    {
      "name": "Local Workspace",
      "path": "/work",
      "projects": ["apps/editor", "tools/speech"]
    }
  ],
  "otherProjects": ["/srv/shared/docs"]
}
```

Each workspace has an absolute `path`, an optional display `name` and an array of relative `projects`. Use forward slashes in relative paths. A single `.` represents a project at the workspace root. When roots overlap, the most specific one wins. The optional `otherProjects` array holds absolute paths outside all roots. Update those separately when moving. Use local paths for mounted drives. Network share paths, parent traversal, unknown fields and unsupported versions are rejected.

## What stays on the device

T3 keeps project registrations and threads in the local server's database. The sidebar saves folder paths and collapse state in local storage under `t3:sidebar:workspaces` and `t3:sidebar:collapsed-folders`. The desktop profile stores imported display names and pending paths in IndexedDB under `t3code:workspace-files` for the local server. Clearing the profile loses these preferences. Reimport a saved file to restore the folders and project list.

Exports include active projects on the local server, even if a sidebar filter hides them. Scratch projects, archived projects and projects on other connected servers are excluded. Removing a workspace folder keeps its projects registered. Their paths move to the closest remaining workspace or to `otherProjects` at the next export.

## Optional automatic saving

**Import and auto-save** links the selected file to the merged list. **Export and auto-save** starts a linked file from the current list. T3 remembers the file handle and the last saved contents in the desktop profile. It saves changes while the local server is connected. A manual **Export** to another file leaves the link in place.

After restarting, the app may require another click to grant write access. Open **Workspace folders** and choose **Resume**. If the file changed outside T3, saving pauses. Inspect the file and preview it again before linking it, or export the current list to a separate file. Importing merges entries, so removing a line from the JSON file does not delete a project in T3.

Choose **Disable auto-save** to disconnect the file. The file and all projects stay in place.
