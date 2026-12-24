import { useAtomValue } from "@effect/atom-react";
import {
  appendSideChatConclusion,
  conclusionPrompt,
  sideChatConclusion,
} from "@t3tools/client-runtime/discussion";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { atomCommandFailureMessage } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Stream from "effect/Stream";
import { msg, useGT, useMessages } from "gt-react";
import { FileOutputIcon } from "lucide-react";
import { create } from "zustand";

import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { Spinner } from "~/components/ui/spinner";
import { toastManager } from "~/components/ui/toast";
import { useComposerDraftStore } from "~/composerDraftStore";
import { newMessageId } from "~/lib/utils";
import { readThreadShell } from "~/state/entities";
import { environmentThreadDetails, startComposerTurn, threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";

// Switching panel tabs unmounts the button while the original request is still in flight.
const usePendingConclusions = create<ReadonlySet<string>>(() => new Set());
const pausedQueue = msg("Resume or clear the paused side chat queue first.");
const unavailable = msg("Available when the side chat has finished answering.");
const incomplete = msg("The side chat did not return a complete answer.");

const requestConclusion = {
  label: "side-chat:conclusion",
  run: Effect.fn("SideChat.conclusion")(function* (
    registry: AtomRegistry.AtomRegistry,
    target: ScopedThreadRef,
  ) {
    const { environmentId, threadId } = target;
    const atom = environmentThreadDetails.stateAtom(target);
    // A follow-up during the gap between assessment and comparison would withhold the passage.
    if (Option.getOrNull(registry.get(atom).data)?.runs.at(-1)?.discussionPhase === "initial") {
      const status = yield* threadEnvironment.discussion.run(registry, {
        environmentId,
        input: { action: "status", threadId },
      });
      if (status === "waiting" || status === "failed" || status === "sent") {
        return { issue: msg("Finish or cancel the comparison first.") };
      }
    }
    // A regular send also releases held messages. Recheck after the comparison RPC.
    const queue = registry.get(environmentThreadDetails.queueWorkflowAtom(target));
    if (queue?.isHeld) return { issue: pausedQueue };
    const state = registry.get(atom);
    if (!queue?.canSendNow || state.status !== "live" || Option.isNone(state.data)) {
      return { issue: unavailable };
    }
    const { thread } = state.data.value;
    const messageId = newMessageId();
    const { sequence } = yield* startComposerTurn.run(registry, {
      environmentId,
      input: {
        threadId,
        message: { messageId, role: "user", text: conclusionPrompt, attachments: [] },
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        dispatchMode: "start",
        // A reconnect could replay this send after another client paused the queue.
        resendAfterSocketLoss: false,
      },
    });
    const text = yield* AtomRegistry.toStream(registry, atom).pipe(
      Stream.map((next) => {
        if (next.status === "empty" || next.status === "deleted" || Option.isSome(next.error))
          return null;
        if (next.status !== "live" || Option.isNone(next.data)) return undefined;
        return sideChatConclusion(
          next.data.value,
          messageId,
          sequence !== undefined && next.sequence >= sequence,
        );
      }),
      Stream.filter((result) => result !== undefined),
      Stream.runHead,
      Effect.map(Option.getOrNull),
    );
    return text ? { text } : { issue: incomplete };
  }),
};

export function SideChatConclusionButton({
  target,
  parentRef,
  shell,
  disabled,
}: {
  target: ScopedThreadRef;
  parentRef: ScopedThreadRef;
  shell: EnvironmentThreadShell | null;
  disabled: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const key = scopedThreadKey(target);
  const pending = usePendingConclusions((set) => set.has(key));
  const live = useAtomValue(environmentThreadDetails.statusAtom(target)) === "live";
  const queue = useAtomValue(environmentThreadDetails.queueWorkflowAtom(target));
  const request = useOrchestrationCommand(requestConclusion, { reportFailure: false });
  const ready =
    !disabled &&
    live &&
    queue?.canSendNow &&
    !queue.isHeld &&
    shell?.latestUserMessageAt != null &&
    shell.latestRun !== null &&
    !threadRuntimeIsActive(shell.runtime);

  const add = async () => {
    if (!ready || usePendingConclusions.getState().has(key)) return;
    usePendingConclusions.setState((set) => new Set(set).add(key), true);
    const result = await request(target);
    const remaining = new Set(usePendingConclusions.getState());
    remaining.delete(key);
    usePendingConclusions.setState(remaining, true);

    let description: string;
    if (result._tag === "Failure") {
      description = atomCommandFailureMessage(result, m);
    } else if ("issue" in result.value) {
      description = m(result.value.issue);
    } else {
      const parent = readThreadShell(parentRef);
      if (parent && parent.deletedAt === null && parent.archivedAt === null) {
        const store = useComposerDraftStore.getState();
        const prompt = store.getComposerDraft(parentRef)?.prompt ?? "";
        store.setPrompt(
          parentRef,
          appendSideChatConclusion(prompt, shell.title, result.value.text),
        );
        return;
      }
      description = gt`The main chat is no longer available.`;
    }
    toastManager.add({
      type: "error",
      title: gt`Could not add the conclusion to the main chat`,
      description,
    });
  };

  const label = gt`Add conclusion to chat`;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          variant="secondary"
          size="xs"
          aria-label={label}
          aria-busy={pending}
          aria-disabled={!ready || pending || undefined}
          onClick={() => void add()}
        >
          {pending ? <Spinner size="xs" /> : <FileOutputIcon aria-hidden="true" />}
          <span className="hidden @md:inline">{label}</span>
        </Button>
      }
      label={
        pending
          ? gt`Writing the conclusion…`
          : ready
            ? gt`Ask the side chat for its conclusion and append it to the main chat draft without sending.`
            : m(queue?.isHeld ? pausedQueue : unavailable)
      }
      side="bottom"
    />
  );
}
