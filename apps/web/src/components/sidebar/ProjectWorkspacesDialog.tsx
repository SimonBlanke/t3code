import {
  isAbsolutePath,
  normalizeProjectPathForComparison,
  normalizeProjectPathForDispatch,
} from "@t3tools/shared/path";
import { T, useGT } from "gt-react";
import { FolderOpenIcon, XIcon } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";

import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";

export function ProjectWorkspacesDialog({
  children,
  busy,
  roots,
  onChange,
  onClose,
}: {
  readonly children: ReactNode;
  readonly busy: boolean;
  readonly roots: readonly string[];
  readonly onChange: (roots: readonly string[]) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const inputRef = useRef<HTMLInputElement>(null);
  const [path, setPath] = useState("");
  const [error, setError] = useState<string | null>(null);
  const pickFolder = window.desktopBridge?.pickFolder;

  async function browse() {
    if (!pickFolder) return;
    try {
      const chosen = await pickFolder();
      if (chosen) {
        setPath(chosen);
        setError(null);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  function add() {
    const next = normalizeProjectPathForDispatch(path);
    const key = normalizeProjectPathForComparison(next);
    if (!isAbsolutePath(next) || /^[a-z]:$/i.test(next) || /(^|[/\\])\.{1,2}([/\\]|$)/.test(next)) {
      setError(gt`Enter an absolute folder path.`);
      return;
    }
    if (roots.some((root) => normalizeProjectPathForComparison(root) === key)) {
      setError(gt`This workspace is already in the list.`);
      return;
    }
    onChange([...roots, next]);
    setPath("");
    setError(null);
    inputRef.current?.focus();
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup initialFocus={inputRef}>
        <DialogHeader>
          <DialogTitle>{gt`Workspace folders`}</DialogTitle>
          <DialogDescription>
            {gt`Group existing projects by their paths on this device. Adding or removing a folder only changes the menu.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <fieldset disabled={busy}>
            <form
              className="flex items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                add();
              }}
            >
              <Input
                ref={inputRef}
                font="mono"
                aria-label={gt`Workspace path`}
                placeholder={gt`Workspace path`}
                spellCheck={false}
                value={path}
                onChange={(event) => {
                  setPath(event.currentTarget.value);
                  setError(null);
                }}
              />
              {pickFolder && (
                <Button
                  type="button"
                  variant="outline"
                  aria-label={gt`Browse a folder on disk`}
                  onClick={browse}
                  size="icon"
                >
                  <FolderOpenIcon />
                </Button>
              )}
              <Button type="submit" disabled={!path.trim()}>{gt`Add`}</Button>
            </form>
            {error && (
              <p role="alert" className="mt-2 text-sm text-destructive">
                {error}
              </p>
            )}
            {roots.length > 0 && (
              <ul className="mt-4 divide-y divide-border">
                {roots.map((root) => (
                  <li key={root} className="flex items-center gap-2 py-1.5">
                    <code className="min-w-0 flex-1 break-all text-xs" dir="ltr">
                      {root}
                    </code>
                    <Button
                      size="icon-sm"
                      variant="ghost-muted"
                      aria-label={gt`Remove ${{ name: root }}`}
                      onClick={() => onChange(roots.filter((item) => item !== root))}
                    >
                      <XIcon />
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </fieldset>
          {children}
        </DialogPanel>
        <DialogFooter>
          <Button disabled={busy} onClick={onClose}>
            <T>Done</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
