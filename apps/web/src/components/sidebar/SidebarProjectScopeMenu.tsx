import { Combobox as ComboboxPrimitive } from "@base-ui/react/combobox";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import * as Schema from "effect/Schema";
import { part, plural, T, useGT } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  FolderIcon,
  FolderPlusIcon,
  FoldersIcon,
  SettingsIcon,
  PinIcon,
} from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
  useReducer,
  useRef,
  useState,
} from "react";

import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useOrderWhileOpen } from "~/hooks/useOrderWhileOpen";
import { useProjectPin } from "~/hooks/useProjectGroupUpdate";
import { shortcutLabelForCommand } from "~/keybindings";
import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";
import { textDirection } from "~/textDirection";
import { SidebarEnvironmentFilter } from "./SidebarEnvironmentFilter";
import { ProjectRowActions } from "../ProjectComboboxRow";
import { ProjectEnvironmentBadge } from "../ProjectEnvironmentBadge";
import { ProjectFavicon } from "../ProjectFavicon";
import { isProjectPinShortcut, ProjectPinButton } from "../ProjectPinButton";
import { ADD_PROJECT_SCOPE_ITEM_VALUE, reduceSidebarProjectScopeMenuState } from "../Sidebar.logic";
import { useVirtualizedCombobox, VirtualizedComboboxList } from "../VirtualizedComboboxList";
import { Button } from "../ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "../ui/combobox";
import { TooltipScrollDismissArea } from "../ui/tooltip";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenuButton } from "../ui/sidebar";
import { buildProjectFolders, visibleFolderRows } from "./projectFolders";
import { useWorkspaceProjects } from "./workspaceProjects";
import { useWorkspaceFiles } from "./useWorkspaceFiles";
import { ProjectWorkspacesDialog } from "./ProjectWorkspacesDialog";

const FolderPaths = Schema.Array(Schema.String);
const EMPTY_PATHS: readonly string[] = [];

const ALL_PROJECTS_SCOPE_VALUE = "all";

const EMPTY_PROJECT_GROUP_MAP: ReadonlyMap<string, SidebarProjectSnapshot> = new Map();
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

function identityKey(value: string) {
  return value;
}

function ProjectScopeRowIcon(props: {
  readonly isSelected: boolean;
  readonly children: ReactNode;
}) {
  return (
    <span className="relative flex shrink-0">
      {props.children}
      {props.isSelected ? (
        <span className="pointer-events-none absolute -right-1 -bottom-1 grid size-3 place-items-center rounded-full bg-primary ring-2 ring-popover">
          <CheckIcon className="size-2 text-primary-foreground" strokeWidth={4} aria-hidden />
        </span>
      ) : null}
    </span>
  );
}

export interface SidebarProjectScopeMenuProps {
  readonly triggerRef: RefObject<HTMLButtonElement | null>;
  readonly environments: readonly { environmentId: EnvironmentId; label: string }[];
  readonly excludedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly onChangeEnvironmentFilter: (next: ReadonlySet<EnvironmentId>) => void;
  readonly scopeGroups: readonly SidebarProjectSnapshot[];
  readonly scopedProjectGroups: readonly SidebarProjectSnapshot[];
  readonly projectScopeKeys: readonly string[];
  readonly showProjectEnvironments: boolean;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly environmentMachineById: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly onSetProjectScopeKeys: (keys: readonly string[]) => void;
  readonly onToggleProjectScopeKey: (key: string) => void;
  readonly onOpenProjectSettings: (projectGroup: SidebarProjectSnapshot) => void;
  readonly onOpenAddProject: () => void;
}

/**
 * Isolated sidebar project scope dropdown. Keeps transient open/search state and virtualized
 * list work out of `Sidebar` so opening or filtering never re-renders thread rows.
 */
export function SidebarProjectScopeMenu({
  triggerRef,
  environments,
  excludedEnvironmentIds,
  onChangeEnvironmentFilter,
  scopeGroups,
  scopedProjectGroups,
  projectScopeKeys,
  showProjectEnvironments,
  primaryEnvironmentId,
  environmentMachineById,
  keybindings,
  onSetProjectScopeKeys,
  onToggleProjectScopeKey,
  onOpenProjectSettings,
  onOpenAddProject,
}: SidebarProjectScopeMenuProps) {
  const gt = useGT();
  const selected = environments.filter(
    (environment) => !excludedEnvironmentIds.has(environment.environmentId),
  );
  const filtered = selected.length < environments.length;
  const showEnvironmentFilter = environments.length > 1 || filtered;
  const environmentLabel = !filtered
    ? gt`All environments`
    : selected.length === 0
      ? gt`No environments`
      : selected.length === 1
        ? selected[0]!.label
        : gt`${plural(
            { count: selected.length },
            {
              one: part`${{ count: selected.length }} environments`,
              other: part`${{ count: selected.length }} environments`,
            },
          )}`;

  const projectNames = scopedProjectGroups.map((project) => project.displayName).join(", ");
  const projectLabel = projectNames ? gt`Projects: ${{ projects: projectNames }}` : gt`Projects`;
  const [menuState, dispatchMenu] = useReducer(reduceSidebarProjectScopeMenuState, {
    open: false,
    query: "",
  });
  const [roots, setRoots] = useLocalStorage("t3:sidebar:workspaces", EMPTY_PATHS, FolderPaths);
  const localProjects = useWorkspaceProjects(primaryEnvironmentId);
  const files = useWorkspaceFiles(localProjects, roots, setRoots);
  const [collapsed, setCollapsed] = useLocalStorage(
    "t3:sidebar:collapsed-folders",
    EMPTY_PATHS,
    FolderPaths,
  );
  const [managing, setManaging] = useState(false);
  const [openPins, setOpenPins] = useState<ReadonlySet<string> | null>(null);
  const hasPopupContent = menuState.open || openPins !== null;
  const baseFilter = ComboboxPrimitive.useFilter();
  const { canPinProjectGroup, toggleProjectGroupPin } = useProjectPin();
  const combobox = useVirtualizedCombobox();
  // Safari may click after Ctrl+click opens settings; suppress that selection until the picker reopens.
  const suppressNextScopeChangeRef = useRef(false);

  // Keeping string keys available while closed lets Base UI track selectedIndex before open
  // without allocating row maps or search sets.
  const baseKeys: readonly string[] = [
    ADD_PROJECT_SCOPE_ITEM_VALUE,
    ALL_PROJECTS_SCOPE_VALUE,
    ...scopeGroups.map((project) => project.projectKey),
  ];
  const projectGroupByScopeKey: ReadonlyMap<string, SidebarProjectSnapshot> = hasPopupContent
    ? new Map(scopeGroups.map((project) => [project.projectKey, project] as const))
    : EMPTY_PROJECT_GROUP_MAP;

  // Pinning from a row keeps rows in place while the menu is open.
  const orderedKeys = useOrderWhileOpen(baseKeys, identityKey, hasPopupContent);

  const projectScopeKeySet: ReadonlySet<string> = hasPopupContent
    ? new Set(projectScopeKeys)
    : EMPTY_STRING_SET;

  const selectedKey =
    projectScopeKeys.length > 1
      ? null
      : (orderedKeys.find((key) => key === (projectScopeKeys[0] ?? ALL_PROJECTS_SCOPE_VALUE)) ??
        ALL_PROJECTS_SCOPE_VALUE);

  const otherLabel = gt`Other projects`;
  const tree =
    hasPopupContent && roots.length > 0
      ? buildProjectFolders(
          orderedKeys.flatMap((key) => projectGroupByScopeKey.get(key) ?? []),
          roots,
          otherLabel,
          openPins,
          files.names,
        )
      : null;
  const rows = tree ? visibleFolderRows(tree, collapsed) : null;
  const items = rows
    ? [ADD_PROJECT_SCOPE_ITEM_VALUE, ALL_PROJECTS_SCOPE_VALUE, ...rows.keys]
    : orderedKeys;
  const initialSelectedIndex =
    hasPopupContent && projectScopeKeys.length > 0 ? items.indexOf(projectScopeKeys[0]!) : -1;
  const projectForKey = (key: string) =>
    projectGroupByScopeKey.get(tree?.shortcuts.get(key) ?? key);
  function toggleFolder(key: string) {
    setCollapsed((keys) =>
      keys.includes(key) ? keys.filter((item) => item !== key) : [...keys, key],
    );
  }

  const normalizedQuery = hasPopupContent ? menuState.query.trim().normalize("NFC") : "";
  const filteredKeys: readonly string[] =
    !hasPopupContent || normalizedQuery.length === 0
      ? items
      : orderedKeys.filter((key) => {
          if (key === ALL_PROJECTS_SCOPE_VALUE || key === ADD_PROJECT_SCOPE_ITEM_VALUE) {
            return false;
          }
          const project = projectGroupByScopeKey.get(key);
          return (
            project !== undefined &&
            (baseFilter.contains(project.displayName.normalize("NFC"), normalizedQuery) ||
              project.memberProjects.some((member) =>
                baseFilter.contains(member.workspaceRoot.normalize("NFC"), normalizedQuery),
              ))
          );
        });

  const labelForKey = (key: string) => {
    if (key === ADD_PROJECT_SCOPE_ITEM_VALUE) return gt`Add project`;
    if (key === ALL_PROJECTS_SCOPE_VALUE) return gt`All projects`;
    return rows?.folders.get(key)?.label ?? projectForKey(key)?.displayName ?? key;
  };

  const pinShortcutLabel = hasPopupContent
    ? shortcutLabelForCommand(keybindings, "thread.pin")
    : null;

  const handleProjectSettings = (
    event: ReactMouseEvent<HTMLElement> | ReactKeyboardEvent<HTMLInputElement>,
    projectGroup: SidebarProjectSnapshot,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    suppressNextScopeChangeRef.current = true;
    combobox.clearHighlight();
    dispatchMenu({ type: "project-settings-opened" });
    onOpenProjectSettings(projectGroup);
  };

  const commitKeySelection = (key: string) => {
    if (key === ADD_PROJECT_SCOPE_ITEM_VALUE) {
      dispatchMenu({ type: "open-changed", open: false });
      onOpenAddProject();
      return;
    }
    if (key === ALL_PROJECTS_SCOPE_VALUE) {
      onSetProjectScopeKeys([]);
    } else {
      onSetProjectScopeKeys([key]);
    }
  };

  const listExtraData = {
    projectScopeKeys,
    showProjectEnvironments,
    primaryEnvironmentId,
    environmentMachineById,
    pinShortcutLabel,
    scopeGroups,
    rows,
    collapsed,
  };

  const picker = (
    <Combobox
      items={normalizedQuery ? orderedKeys : items}
      filteredItems={filteredKeys}
      autoHighlight
      virtualized
      itemToStringLabel={labelForKey}
      open={menuState.open}
      onOpenChange={(open, eventDetails) => {
        if (eventDetails.isCanceled) return;
        if (open) {
          suppressNextScopeChangeRef.current = false;
          setOpenPins(
            new Set(scopeGroups.filter((group) => group.pinned).map((group) => group.projectKey)),
          );
          if (collapsed.length && scopedProjectGroups.length) {
            const selectedTree = buildProjectFolders(
              scopedProjectGroups,
              roots,
              otherLabel,
              null,
              files.names,
            );
            const reveal = new Set(
              [...selectedTree.parents.values()].flat().map((node) => node.key),
            );
            const next = collapsed.filter((key) => !reveal.has(key));
            if (next.length !== collapsed.length) setCollapsed(next);
          }
        }
        if (!open) combobox.clearHighlight();
        dispatchMenu({ type: "open-changed", open });
      }}
      onOpenChangeComplete={(open) => {
        if (!open) setOpenPins(null);
      }}
      onItemHighlighted={(key, eventDetails) => {
        combobox.onItemHighlighted(menuState.open, key, eventDetails);
      }}
      value={selectedKey}
      onValueChange={(key, eventDetails) => {
        if (suppressNextScopeChangeRef.current) {
          suppressNextScopeChangeRef.current = false;
          return;
        }
        if (!key) return;
        if (rows?.folders.has(key)) {
          eventDetails.cancel();
          toggleFolder(key);
          return;
        }
        const target = tree?.shortcuts.get(key) ?? key;
        if (
          key !== ADD_PROJECT_SCOPE_ITEM_VALUE &&
          key !== ALL_PROJECTS_SCOPE_VALUE &&
          eventDetails.event instanceof MouseEvent &&
          eventDetails.event.shiftKey
        ) {
          // Canceling skips Base UI's commit, which would freeze the search query, and its close.
          eventDetails.cancel();
          onToggleProjectScopeKey(target);
          return;
        }
        commitKeySelection(target);
      }}
    >
      <ComboboxTrigger
        ref={triggerRef}
        render={
          <SidebarMenuButton
            type="button"
            aria-label={
              filtered
                ? gt`${{ projects: projectLabel }} · ${{ environments: environmentLabel }}`
                : projectLabel
            }
          />
        }
      >
        {scopedProjectGroups.length > 1 ? (
          <span className="flex shrink-0">
            {scopedProjectGroups.slice(0, 2).map((project, index) => (
              <span
                key={project.projectKey}
                className={
                  index === 0 ? "flex" : "-ml-1 flex rounded-[25%] bg-sidebar ring-2 ring-sidebar"
                }
              >
                <ProjectFavicon
                  project={project}
                  fallbackProjects={groupIconFallbacks(project.memberProjects, project)}
                  className="size-3.5"
                />
              </span>
            ))}
          </span>
        ) : scopedProjectGroups[0] ? (
          <span className="flex shrink-0">
            <ProjectFavicon
              project={scopedProjectGroups[0]}
              fallbackProjects={groupIconFallbacks(
                scopedProjectGroups[0].memberProjects,
                scopedProjectGroups[0],
              )}
              className="size-4"
            />
          </span>
        ) : (
          <FoldersIcon className="size-4" />
        )}
        <span className="min-w-0 flex-1 truncate text-start">
          {projectNames || gt`All projects`}
        </span>
        <ChevronDownIcon className="size-3.5" />
        {filtered ? (
          <span
            aria-hidden
            className="size-1.5 shrink-0 rounded-full bg-warning ring-2 ring-sidebar"
          />
        ) : null}
      </ComboboxTrigger>
      {/* Refocusing the trigger after a pointer close shows its focus ring and opens its tooltip. */}
      <ComboboxPopup
        maxHeight="available"
        aria-label={gt`Projects`}
        align="start"
        collisionAvoidance={{ side: "flip", align: "shift" }}
        className="w-[min(23rem,var(--available-width))] overflow-hidden"
        finalFocus={(closeType) => closeType === "keyboard"}
        render={<TooltipScrollDismissArea holdPositionOnExit />}
      >
        <ComboboxSearchInput
          aria-label={gt`Search projects`}
          placeholder={gt`Search projects...`}
          value={menuState.query}
          onKeyDown={(event) => {
            if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) {
              return;
            }
            const scopeKey = combobox.getHighlightedKey();
            const project = scopeKey ? projectForKey(scopeKey) : null;
            if (
              scopeKey &&
              rows?.folders.has(scopeKey) &&
              !menuState.query &&
              !event.ctrlKey &&
              !event.altKey &&
              !event.metaKey &&
              !event.shiftKey &&
              (event.key === "ArrowRight" || event.key === "ArrowLeft")
            ) {
              event.preventDefault();
              if ((event.key === "ArrowRight") === collapsed.includes(scopeKey)) {
                toggleFolder(scopeKey);
              }
              return;
            }
            // The thread pin shortcut pins the highlighted project here.
            if (
              project &&
              canPinProjectGroup(project) &&
              isProjectPinShortcut(event, keybindings)
            ) {
              event.preventDefault();
              event.stopPropagation();
              toggleProjectGroupPin(project);
              return;
            }
            if (event.ctrlKey || event.altKey || event.metaKey) return;
            if (event.shiftKey && event.key === "Enter") {
              if (!project) return;
              event.preventDefault();
              onToggleProjectScopeKey(project.projectKey);
              return;
            }
            if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) {
              return;
            }
            if (project) handleProjectSettings(event, project);
          }}
          onChange={(event) => {
            dispatchMenu({
              type: "query-changed",
              query: event.target.value,
            });
          }}
        />
        <ComboboxEmpty>
          <T>No matching projects.</T>
        </ComboboxEmpty>
        <VirtualizedComboboxList
          items={filteredKeys}
          controller={combobox}
          extraData={listExtraData}
          maxListHeight={tree ? 528 : undefined}
          initialSelectedIndex={initialSelectedIndex}
          searchQuery={menuState.query}
          aria-multiselectable
          aria-label={gt`Projects`}
          renderItem={(key, index) => {
            const label = labelForKey(key);
            if (key === ADD_PROJECT_SCOPE_ITEM_VALUE) {
              return (
                <ComboboxItem
                  key={key}
                  index={index}
                  aria-posinset={index + 1}
                  aria-setsize={filteredKeys.length}
                  hideIndicator
                  value={key}
                >
                  <FolderPlusIcon className="size-4 shrink-0" />
                  <span dir="auto" className="min-w-0 truncate text-sm">
                    {label}
                  </span>
                  {/* Keeps "Add project" as tall as the project rows. */}
                  <span className="ml-auto size-7 shrink-0 sm:size-6" />
                </ComboboxItem>
              );
            }
            const folder = rows?.folders.get(key);
            if (folder) {
              const closed = collapsed.includes(key);
              const Chevron = closed ? ChevronRightIcon : ChevronDownIcon;
              return (
                <ComboboxItem
                  key={key}
                  index={index}
                  hideIndicator
                  value={key}
                  aria-label={folder.label}
                  aria-posinset={index + 1}
                  aria-setsize={filteredKeys.length}
                  aria-description={closed ? gt`Collapsed` : gt`Expanded`}
                >
                  <span
                    className="flex min-w-0 flex-1 items-center gap-2 text-sm font-medium"
                    style={{ paddingInlineStart: Math.min(folder.depth, 8) * 14 }}
                  >
                    <Chevron aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                    <FolderIcon aria-hidden className="size-4 shrink-0" />
                    <span className="truncate">{folder.label}</span>
                    <span className="ms-auto text-xs tabular-nums text-muted-foreground">
                      {folder.count}
                    </span>
                  </span>
                </ComboboxItem>
              );
            }
            const project = projectForKey(key);
            const parents = tree?.parents.get(key);
            const searching = normalizedQuery.length > 0;
            const shortcut = tree?.shortcuts.has(key);
            const depth = searching ? 0 : (parents?.length ?? 0);
            const isSelected = project
              ? projectScopeKeySet.has(project.projectKey)
              : projectScopeKeys.length === 0;
            return (
              <ComboboxItem
                key={key}
                index={index}
                aria-posinset={index + 1}
                aria-setsize={filteredKeys.length}
                hideIndicator
                value={key}
                aria-selected={isSelected}
                aria-label={label}
                // The icon badge marks selection; Base UI's single value would shade one row.
                data-selected={undefined}
                onContextMenu={(event) => {
                  if (project) handleProjectSettings(event, project);
                }}
              >
                <SharedTooltipTrigger
                  label={project?.workspaceRoot}
                  disabled={!project}
                  side="right"
                  render={
                    <span
                      className="flex min-w-0 flex-1 items-center gap-2"
                      style={{ paddingInlineStart: depth ? Math.min(depth, 8) * 14 + 22 : 0 }}
                    />
                  }
                >
                  {shortcut && (
                    <PinIcon
                      aria-label={gt`Pinned`}
                      className="size-3 shrink-0 text-muted-foreground"
                    />
                  )}
                  <ProjectScopeRowIcon isSelected={isSelected}>
                    {project ? (
                      <ProjectFavicon
                        project={project}
                        fallbackProjects={groupIconFallbacks(project.memberProjects, project)}
                        className="size-4 shrink-0"
                        defer
                      />
                    ) : (
                      <FolderIcon className="size-4 shrink-0" />
                    )}
                  </ProjectScopeRowIcon>
                  <span
                    className="flex min-w-0 flex-col text-sm"
                    dir={project ? textDirection(label) : undefined}
                  >
                    <span className="truncate">{label}</span>
                    {searching && parents && (
                      <span dir="ltr" className="truncate text-xs text-muted-foreground">
                        {parents.map((parent) => parent.label).join(" / ")}
                      </span>
                    )}
                  </span>
                </SharedTooltipTrigger>
                {project && showProjectEnvironments ? (
                  <ProjectEnvironmentBadge
                    group={project}
                    primaryEnvironmentId={primaryEnvironmentId}
                    machineByEnvironmentId={environmentMachineById}
                  />
                ) : null}
                {project ? (
                  <ProjectRowActions
                    pin={
                      canPinProjectGroup(project) ? (
                        <ProjectPinButton
                          name={project.displayName}
                          pinned={project.pinned}
                          shortcutLabel={pinShortcutLabel}
                          onToggle={() => toggleProjectGroupPin(project)}
                        />
                      ) : null
                    }
                    settings={
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        tabIndex={-1}
                        aria-hidden="true"
                        title={gt`Project settings for ${{ project: project.displayName }}`}
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={(event) => {
                          handleProjectSettings(event, project);
                        }}
                      >
                        <SettingsIcon className="size-3.5" />
                      </Button>
                    }
                  />
                ) : (
                  // Keeps "All projects" as tall as the project rows.
                  <span className="ml-auto size-7 shrink-0 sm:size-6" />
                )}
              </ComboboxItem>
            );
          }}
        />
        {showEnvironmentFilter ? (
          <SidebarEnvironmentFilter
            label={environmentLabel}
            selectedCount={selected.length}
            environments={environments}
            excludedEnvironmentIds={excludedEnvironmentIds}
            machineByEnvironmentId={environmentMachineById}
            primaryEnvironmentId={primaryEnvironmentId}
            onChange={onChangeEnvironmentFilter}
          />
        ) : null}
        <div className="shrink-0 border-t border-border/70 p-1">
          <Button
            variant="ghost-muted"
            size="sm"
            className="w-full"
            onClick={() => {
              dispatchMenu({ type: "open-changed", open: false });
              setManaging(true);
            }}
          >
            <FoldersIcon />
            {roots.length ? gt`Workspace folders` : gt`Add workspace`}
          </Button>
        </div>
      </ComboboxPopup>
    </Combobox>
  );

  return (
    <>
      {picker}
      {managing && (
        <ProjectWorkspacesDialog
          roots={roots}
          onChange={(next) => {
            setRoots(next);
            if (next.length === 0) setCollapsed([]);
          }}
          busy={files.busy}
          onClose={() => {
            files.cancelPreview();
            setManaging(false);
          }}
        >
          {files.panel}
        </ProjectWorkspacesDialog>
      )}
    </>
  );
}
