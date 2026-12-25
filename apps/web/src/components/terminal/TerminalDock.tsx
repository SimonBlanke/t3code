import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import {
  ChevronDown,
  PanelBottom,
  PanelRight,
  PanelsRightBottom,
  RotateCcw,
  SquareMenu,
  Terminal,
} from "lucide-react";
import { createContext, useContext, useState, type CSSProperties, type ReactNode } from "react";
import { useLocalStorage, writeLocalStorageValue } from "~/hooks/useLocalStorage";
import { useResizableWidth } from "~/hooks/useResizableWidth";
import { useStableCallback } from "~/hooks/useStableCallback";
import { focusActiveDrawerTerminal } from "~/lib/terminalFocus";
import { observeResize } from "~/lib/observeResize";
import { useRightPanelStore } from "~/rightPanelStore";
import { useTerminalUiStateStore } from "~/terminalUiStateStore";
import { DEFAULT_THREAD_TERMINAL_HEIGHT } from "~/types";
import { RightPanelResizeHandle } from "../preview/RightPanelResizeHandle";
import { Button } from "../ui/button";
import {
  Menu,
  MenuTrigger,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuItem,
  MenuSeparator,
} from "../ui/menu";
import { Toggle } from "../ui/toggle";

const Position = Schema.Literals(["bottom", "stack", "right"]);
const widthKeys = { stack: "t3code:terminal-stack-width", right: "t3code:terminal-right-width" };
const heightKey = "t3code:terminal-stack-height";
const Size = Schema.NullOr(Schema.Finite);
const clearSize = (key: string) => writeLocalStorageValue(key, null, null, Size);

export function useTerminalDock(
  thread: ScopedThreadRef | null,
  open: boolean,
  inlineOpen: boolean,
  toggle: () => void,
) {
  const [position, setPosition] = useLocalStorage("t3code:terminal-position", "bottom", Position);
  const [target, setTarget] = useState<HTMLDivElement | null>(null);
  const full = position === "right";
  const side = thread !== null && position !== "bottom" && (open || (full && inlineOpen));
  const split = side && !full && inlineOpen;
  const showDetails = () => {
    if (!thread) return;
    useRightPanelStore.getState().setThreadPanelOpen(thread, "inline", true);
    if (full && open) toggle();
  };
  return {
    position,
    side,
    split,
    full,
    open,
    target,
    setTarget,
    toggle,
    showDetails,
    move(next: typeof position) {
      setPosition(next);
      if (thread && next === "stack")
        useRightPanelStore.getState().setThreadPanelOpen(thread, "inline", true);
      if (!open) toggle();
      else if (thread) focusActiveDrawerTerminal(thread);
    },
    reset() {
      clearSize(widthKeys.stack);
      clearSize(widthKeys.right);
      clearSize(heightKey);
      if (thread)
        useTerminalUiStateStore
          .getState()
          .setTerminalHeight(thread, DEFAULT_THREAD_TERMINAL_HEIGHT);
    },
  };
}

export const TerminalDockContext = createContext<ReturnType<typeof useTerminalDock> | null>(null);

export function TerminalPositionMenu({
  children,
  disabled = false,
}: {
  children?: ReactNode;
  disabled?: boolean;
}) {
  const dock = useContext(TerminalDockContext);
  const [open, setOpen] = useState(false);
  const gt = useGT();
  if (!dock) return children;
  const label = gt`Terminal position`;
  const options = [
    ["bottom", PanelBottom, gt`Bottom`],
    ["stack", PanelsRightBottom, gt`Below thread details`],
    ["right", PanelRight, gt`Right, full height`],
  ] as const;
  return (
    <Menu open={open} onOpenChange={setOpen}>
      {children && (
        <span
          className="flex"
          onContextMenu={(event) => {
            if (disabled) return;
            event.preventDefault();
            setOpen(true);
          }}
        >
          {children}
        </span>
      )}
      <MenuTrigger
        render={
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={label}
            title={label}
            disabled={disabled}
          />
        }
      >
        {children ? (
          <ChevronDown className="size-3" />
        ) : (
          <PanelsRightBottom className="size-3.25" />
        )}
      </MenuTrigger>
      <MenuPopup align="end" aria-label={label} finalFocus={(type) => type === "keyboard"}>
        <MenuRadioGroup value={dock.position}>
          {options.map(([value, Icon, text]) => (
            <MenuRadioItem closeOnClick key={value} value={value} onClick={() => dock.move(value)}>
              <span className="flex items-center gap-2">
                <Icon />
                {text}
                <MenuRadioItemIndicator className="ms-auto" />
              </span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
        <MenuSeparator />
        <MenuItem onClick={dock.reset}>
          <RotateCcw />
          {gt`Reset terminal sizes`}
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

export function TerminalPositionIcon() {
  const dock = useContext(TerminalDockContext);
  const Icon = dock?.full
    ? PanelRight
    : dock?.position === "stack"
      ? PanelsRightBottom
      : PanelBottom;
  return <Icon className="size-4" />;
}

export const DrawerSizeContext = createContext<{
  height: number | null;
  setHeight: (value: number | null) => void;
} | null>(null);

export function TerminalDock({ children }: { children: ReactNode }) {
  const dock = useContext(TerminalDockContext);
  const gt = useGT();
  const [available, setAvailable] = useState({ width: 1100, height: 800 });
  const [height, setHeight] = useLocalStorage(heightKey, null, Size);
  const widthKey = dock?.full ? widthKeys.right : widthKeys.stack;
  const minWidth = Math.min(320, Math.floor(available.width / 2));
  const maxWidth = Math.max(minWidth, available.width - 360);
  const { width, setWidth, handlers } = useResizableWidth({
    storageKey: widthKey,
    edge: "left",
    defaultWidth: Math.min(680, Math.max(385, Math.round(available.width * 0.35))),
    minWidth,
    maxWidth,
  });
  const observeColumn = useStableCallback((host: HTMLDivElement | null) => {
    if (!host?.parentElement) return;
    return observeResize(host.parentElement, (entries) => {
      const rect = entries[0]?.contentRect;
      if (rect) setAvailable({ width: Math.floor(rect.width), height: Math.floor(rect.height) });
    });
  });
  // Reserve space for the title bar and details even before their content has loaded.
  const splitHeight = height ?? Math.max(available.height * 0.5, available.height - 365);
  const side = dock?.side;
  return (
    <div
      ref={side ? observeColumn : undefined}
      data-terminal-dock={side ? dock.position : "bottom"}
      className={
        side
          ? "relative col-start-2 row-start-2 flex min-h-0 w-(--resizable-width) min-w-0 flex-col border-l border-border"
          : "contents"
      }
      style={side ? ({ "--resizable-width": width + "px" } as CSSProperties) : undefined}
    >
      {side && (
        <>
          <RightPanelResizeHandle
            handlers={handlers}
            onDoubleClick={() => clearSize(widthKey)}
            label={gt`Terminal width`}
            tabIndex={0}
            aria-valuenow={width}
            aria-valuemin={minWidth}
            aria-valuemax={maxWidth}
            className="-left-1 z-50 w-2 after:absolute after:top-1/2 after:left-0.5 after:h-9 after:w-1 after:rounded-full after:bg-foreground/25 hover:after:bg-primary"
            onKeyDown={(event) => {
              if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
              event.preventDefault();
              setWidth(width + (event.key === "ArrowLeft" ? 16 : -16));
            }}
          />
          {dock.full && (
            <div className="flex shrink-0 items-center gap-1 border-b border-border p-1">
              <Toggle
                size="segmented"
                pressed={dock.open}
                onPressedChange={() => {
                  if (!dock.open) dock.toggle();
                }}
              >
                <Terminal />
                {gt`Terminal`}
              </Toggle>
              <Toggle size="segmented" pressed={!dock.open} onPressedChange={dock.showDetails}>
                <SquareMenu />
                {gt`Thread details`}
              </Toggle>
            </div>
          )}
          {(dock.split || !dock.open) && (
            <div className="min-h-0 flex-1 p-3" ref={dock.setTarget} />
          )}
        </>
      )}
      <DrawerSizeContext
        value={side ? { height: dock.split ? splitHeight : null, setHeight } : null}
      >
        {children}
      </DrawerSizeContext>
    </div>
  );
}
