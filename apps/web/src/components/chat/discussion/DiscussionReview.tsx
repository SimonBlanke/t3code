import { useAtomValue } from "@effect/atom-react";
import { type DiscussionDraft, discussionTitles } from "@t3tools/client-runtime/discussion";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import { DISCUSSION_CONTEXT_LIMIT, type DiscussionMode } from "@t3tools/contracts/discussion";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT, useMessages } from "gt-react";
import { GitBranchIcon, ScaleIcon, TelescopeIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "~/components/ui/button";
import { useComposerDraftStore } from "~/composerDraftStore";
import { useStableCallback } from "~/hooks/useStableCallback";
import { Spinner } from "~/components/ui/spinner";
import { Textarea } from "~/components/ui/textarea";
import { useServerConfigs } from "~/state/entities";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { ComposerBanner } from "../ComposerBanner";
import "./discussionReview.css";

const actions = [
  ["deep-dive", TelescopeIcon],
  ["alternatives", GitBranchIcon],
  ["second-opinion", ScaleIcon],
] as const;

export function DiscussionActions(props: {
  citation: AssistantCitation;
  onSelect: (mode: DiscussionMode) => void;
}) {
  const capabilities = useServerConfigs().get(props.citation.environmentId)?.environment
    .capabilities;
  const permitted = useAtomValue(
    threadEnvironment.prepareDiscussion.permissionAtom(props.citation.environmentId),
  );
  if (!permitted || !capabilities?.discussionContext || !capabilities.freshContext) return null;
  return actions.map(([mode, Icon]) => (
    <Button
      key={mode}
      type="button"
      size="sm-multiline"
      variant="ghost"
      onClick={() => props.onSelect(mode)}
    >
      <Icon aria-hidden="true" />
      {discussionTitles[mode]}
    </Button>
  ));
}

export function DiscussionReview({
  target,
  draft,
  disabled,
  blockReason,
  started,
}: {
  target: ScopedThreadRef;
  draft: DiscussionDraft;
  disabled: boolean;
  blockReason: string | null;
  started: boolean;
}) {
  const { input, context } = draft;
  const { mode, citation } = input;
  const second = mode === "second-opinion";
  const gt = useGT();
  const m = useMessages();
  const [failure, setFailure] = useState<string | null>(null);
  const prepare = useAtomCommand(threadEnvironment.prepareDiscussion, { reportFailure: false });
  const permitted = useAtomValue(
    threadEnvironment.prepareDiscussion.permissionAtom(target.environmentId),
  );
  const capabilities = useServerConfigs().get(target.environmentId)?.environment.capabilities;
  const supported =
    capabilities?.discussionContext && capabilities.freshContext && capabilities.sideChats;
  const unavailable = !supported
    ? gt`This environment needs a T3 Code server with discussion support.`
    : !permitted
      ? gt`This connection cannot change threads or projects.`
      : null;
  const update = useStableCallback((next: DiscussionDraft | undefined) => {
    const store = useComposerDraftStore.getState();
    if (store.getComposerDraft(target)?.discussion === draft) store.setDiscussion(target, next);
  });
  const load = useStableCallback(async (signal: AbortSignal) => {
    const result = await prepare({ environmentId: target.environmentId, input }, { signal });
    if (signal.aborted) return;
    if (result._tag === "Failure") {
      setFailure(
        thrownErrorMessage(squashAtomCommandFailure(result), m) ??
          gt`Could not prepare the discussion.`,
      );
      return;
    }
    update({ input, context: result.value.context, partialHistory: result.value.partialHistory });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- track preparation for this mounted side chat and retire a draft already sent in another window
  useEffect(() => {
    if (started) {
      update(undefined);
      return;
    }
    if (unavailable || failure || context !== undefined) return;
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [started, context, unavailable, failure, load, update]);

  if (started) return null;
  const error = unavailable ?? failure ?? (context === undefined ? null : blockReason);
  const contextLabel = second ? gt`Neutral brief` : gt`Discussion context`;
  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root
        density="comfortable"
        data-discussion-review=""
        variant={error ? "error" : "info"}
      >
        <div className="flex min-w-0 flex-col gap-1 overflow-y-auto overscroll-contain px-2 py-1">
          <details>
            <summary>{second ? gt`Passage for comparison` : gt`Selected passage`}</summary>
            <blockquote
              dir="auto"
              className="my-1 border-s-2 border-primary/40 ps-2 whitespace-pre-wrap text-muted-foreground wrap-anywhere"
            >
              {citation.text}
            </blockquote>
          </details>
          {context !== undefined ? (
            <details open>
              <summary>{contextLabel}</summary>
              <Textarea
                aria-label={contextLabel}
                dir="auto"
                value={context}
                rows={4}
                maxLength={DISCUSSION_CONTEXT_LIMIT}
                disabled={disabled || !!unavailable}
                onChange={(event) => update({ ...draft, context: event.target.value })}
              />
              {draft.partialHistory ? (
                <p className="mt-1 text-muted-foreground">
                  <T>Long history was shortened.</T>
                </p>
              ) : null}
              {second ? (
                <p className="mt-1 text-muted-foreground">
                  <T>The original passage is shared only after the independent answer.</T>
                </p>
              ) : null}
            </details>
          ) : !error ? (
            <p role="status" className="flex items-center gap-2 text-muted-foreground">
              <Spinner size="sm" /> <T>Claude Sonnet is preparing the context…</T>
            </p>
          ) : null}
          {error ? (
            <div className="flex items-center gap-2">
              <p role="alert" className="min-w-0 flex-1 text-destructive wrap-anywhere">
                {error}
              </p>
              {failure && !unavailable ? (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() => {
                    setFailure(null);
                  }}
                >
                  <T>Try again</T>
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}
