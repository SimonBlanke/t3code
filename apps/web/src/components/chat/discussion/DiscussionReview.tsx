import { useAtomValue } from "@effect/atom-react";
import { discussionMessage, discussionTitles } from "@t3tools/client-runtime/discussion";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import {
  DISCUSSION_CONTEXT_LIMIT,
  repeatsDiscussionPassage,
  type DiscussionMode,
  type PrepareDiscussionInput,
  type PrepareDiscussionResult,
} from "@t3tools/contracts/discussion";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT, useMessages } from "gt-react";
import { GitBranchIcon, ScaleIcon, TelescopeIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import {
  Sheet,
  SheetDescription,
  SheetHeader,
  SheetPopup,
  SheetTitle,
} from "~/components/ui/sheet";
import { Spinner } from "~/components/ui/spinner";
import { Textarea } from "~/components/ui/textarea";
import { useServerConfigs } from "~/state/entities";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useSideChat } from "../useSideChat";
import "./discussionReview.css";

const actions = [
  ["deep-dive", TelescopeIcon],
  ["alternatives", GitBranchIcon],
  ["second-opinion", ScaleIcon],
] as const;

export function DiscussionActions(props: {
  citation: AssistantCitation;
  disabled: boolean;
  onSelect: (mode: DiscussionMode) => void;
}) {
  const capabilities = useServerConfigs().get(props.citation.environmentId)?.environment
    .capabilities;
  const permitted = useAtomValue(
    threadEnvironment.prepareDiscussion.permissionAtom(props.citation.environmentId),
  );
  if (!permitted || !capabilities?.discussionContext || !capabilities.freshContext) return null;
  return (
    <div className="flex w-full flex-wrap gap-0.5 border-t border-border/60 pt-0.5">
      {actions.map(([mode, Icon]) => (
        <Button
          key={mode}
          type="button"
          size="sm"
          variant="ghost"
          disabled={props.disabled}
          onClick={() => props.onSelect(mode)}
        >
          <Icon aria-hidden="true" />
          {discussionTitles[mode]}
        </Button>
      ))}
    </div>
  );
}

type Review = {
  input: PrepareDiscussionInput;
  result?: PrepareDiscussionResult;
  error?: string;
};

export function useDiscussionReview(threadRef: ScopedThreadRef) {
  const [review, setReview] = useState<Review | null>(null);
  const controller = useRef<AbortController | null>(null);
  const prepare = useAtomCommand(threadEnvironment.prepareDiscussion, { reportFailure: false });
  const gt = useGT();
  const m = useMessages();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- interrupt the summarizer when its source timeline unmounts
  useEffect(() => () => controller.current?.abort(), []);

  const close = () => {
    controller.current?.abort();
    setReview(null);
  };
  const open = async (input: PrepareDiscussionInput) => {
    controller.current?.abort();
    const request = new AbortController();
    controller.current = request;
    setReview({ input });
    const result = await prepare(
      { environmentId: input.citation.environmentId, input },
      { signal: request.signal },
    );
    if (request.signal.aborted) return;
    if (result._tag === "Failure") {
      setReview({
        input,
        error:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ??
          gt`Could not prepare the discussion.`,
      });
      return;
    }
    setReview({ input, result: result.value });
  };
  const sameSource =
    review &&
    review.input.citation.threadId === threadRef.threadId &&
    review.input.citation.environmentId === threadRef.environmentId;
  return {
    open,
    sheet: sameSource ? (
      <DiscussionReview review={review} close={close} retry={() => void open(review.input)} />
    ) : null,
  };
}

function DiscussionReview({
  review,
  close,
  retry,
}: {
  review: Review;
  close: () => void;
  retry: () => void;
}) {
  const { input, result } = review;
  const { mode, citation } = input;
  const second = mode === "second-opinion";
  const gt = useGT();
  const [edited, setEdited] = useState<string>();
  const [extra, setExtra] = useState("");
  const [failure, setFailure] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const capabilities = useServerConfigs().get(citation.environmentId)?.environment.capabilities;
  const permitted = useAtomValue(
    threadEnvironment.prepareDiscussion.permissionAtom(citation.environmentId),
  );
  const supported =
    capabilities?.discussionContext && capabilities.freshContext && capabilities.sideChats;
  const context = edited ?? result?.context ?? "";
  const title = discussionTitles[mode];
  const side = useSideChat({
    threadRef: scopeThreadRef(citation.environmentId, citation.threadId),
    readSettings: () => ({
      runtimeMode: "approval-required",
      modelSelection: result?.modelSelection,
    }),
    onError: setFailure,
    discussion: {
      title,
      selection: citation.text,
      compare: second,
    },
  });
  const discloses =
    second && [context, extra].some((value) => repeatsDiscussionPassage(value, citation.text));
  const canSend = result && supported && permitted && context.trim() && !discloses && !sending;
  const send = async () => {
    if (!canSend) return;
    setSending(true);
    setFailure(null);
    const started = await side.open({
      text: discussionMessage(input, context, extra),
      titleSeed: title,
      attachments: [],
      draftAttachments: [],
    });
    if (started) close();
    else {
      setFailure((previous) => previous ?? gt`Could not start the discussion.`);
      setSending(false);
    }
  };
  const error = !supported
    ? gt`This environment needs a T3 Code server with discussion support.`
    : !permitted
      ? gt`This connection cannot change threads or projects.`
      : discloses
        ? gt`Remove the original passage from the first message.`
        : (review.error ?? failure);
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open && !sending) close();
      }}
    >
      <SheetPopup data-discussion-review="" side="right" showCloseButton={!sending}>
        <SheetHeader>
          <SheetTitle>{title}</SheetTitle>
          <SheetDescription>
            {second
              ? gt`Check that the brief and your instructions contain no proposed solutions. The server shares the passage only after an independent answer, even if you close this window.`
              : gt`Review the context before starting a fresh side chat with the selected passage.`}
          </SheetDescription>
        </SheetHeader>
        <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-6 pb-5 text-sm">
          <div className="flex flex-col gap-1.5">
            <span className="font-medium">
              {second ? gt`Passage for comparison` : gt`Selected passage`}
            </span>
            <blockquote
              dir="auto"
              className="max-h-36 overflow-y-auto border-s-2 border-primary/40 ps-3 whitespace-pre-wrap text-muted-foreground wrap-anywhere"
            >
              {citation.text}
            </blockquote>
          </div>
          {result ? (
            <div className="flex flex-col gap-2">
              <label className="flex flex-col gap-1.5">
                <span className="font-medium">
                  {second ? gt`Neutral brief` : gt`Discussion context`}
                </span>
                <Textarea
                  rows={7}
                  maxLength={DISCUSSION_CONTEXT_LIMIT}
                  value={context}
                  onChange={(event) => setEdited(event.target.value)}
                  disabled={sending}
                />
              </label>
              <p className="text-xs text-muted-foreground">
                <T>Prepared by Claude Sonnet with medium effort.</T>
                {result.partialHistory ? " " + gt`Long history was shortened.` : null}
              </p>
            </div>
          ) : !error ? (
            <p role="status" className="flex items-center gap-2 text-muted-foreground">
              <Spinner size="sm" /> <T>Claude Sonnet is preparing the context…</T>
            </p>
          ) : null}
          <label className="flex flex-col gap-1.5">
            <span className="font-medium">
              <T>Additional instructions (optional)</T>
            </span>
            <Textarea
              rows={3}
              value={extra}
              maxLength={4000}
              onChange={(event) => setExtra(event.target.value)}
              disabled={sending}
            />
          </label>
          {error ? (
            <div role="alert" className="text-destructive wrap-anywhere">
              {error}
            </div>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2 border-t px-6 py-4">
          {result ? (
            <span className="me-auto min-w-0 truncate text-xs text-muted-foreground" dir="ltr">
              {result.modelSelection.model}
            </span>
          ) : null}
          <Button variant="ghost" disabled={sending} onClick={close}>
            <T>Cancel</T>
          </Button>
          {review.error && supported && permitted ? (
            <Button onClick={retry}>
              <T>Try again</T>
            </Button>
          ) : (
            <Button disabled={!canSend} onClick={() => void send()}>
              {sending ? <Spinner size="sm" /> : null}
              <T>Start discussion</T>
            </Button>
          )}
        </div>
      </SheetPopup>
    </Sheet>
  );
}
