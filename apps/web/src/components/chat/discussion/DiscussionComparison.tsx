import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { DiscussionStatus } from "@t3tools/contracts/discussion";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useServerConfigs } from "~/state/entities";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";

export function DiscussionComparison({
  target,
  started,
}: {
  target: ScopedThreadRef;
  started: boolean;
}) {
  const { threadId, environmentId } = target;
  const enabled = useServerConfigs().get(environmentId)?.environment.capabilities.discussionContext;
  const permitted = useAtomValue(threadEnvironment.discussion.permissionAtom(environmentId));
  const command = useAtomCommand(threadEnvironment.discussion, { reportFailure: false });
  const [status, setStatus] = useState<DiscussionStatus>("none");
  const [failure, setFailure] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const current = useRef<AbortController | null>(null);
  const gt = useGT();
  const m = useMessages();

  const request = useStableCallback(async (action: "status" | "cancel" | "retry") => {
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    if (action !== "status") setSending(true);
    const result = await command(
      { environmentId, input: { action, threadId } },
      { signal: controller.signal },
    );
    if (controller.signal.aborted) return;
    current.current = null;
    setSending(false);
    if (result._tag === "Failure") {
      setFailure(
        thrownErrorMessage(squashAtomCommandFailure(result), m) ??
          gt`Could not check the comparison status.`,
      );
      return;
    }
    setFailure(null);
    setStatus(result.value);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- read server state on opening a side chat, including on another device
  useEffect(() => {
    if (!enabled || !permitted || !started) return;
    void request("status");
    return () => current.current?.abort();
  }, [enabled, permitted, started, request]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancellation and delivery can happen without any timeline change
  useEffect(() => {
    if (!enabled || !permitted || sending || failure || status !== "waiting") return;
    const timer = window.setInterval(() => {
      if (current.current) return;
      void request("status");
    }, 3000);
    return () => window.clearInterval(timer);
  }, [enabled, permitted, sending, failure, status, request]);

  if (
    !enabled ||
    !permitted ||
    (!failure && (status === "none" || status === "cancelled" || status === "sent"))
  )
    return null;
  const warning =
    failure ??
    (status === "withheld"
      ? gt`The assessment stopped or the chat changed. The passage was withheld.`
      : status === "failed"
        ? gt`Could not send the comparison.`
        : null);
  return (
    <div className="flex items-center gap-2 border-b bg-muted/40 px-3 py-2 text-xs">
      <span className="flex-1 wrap-anywhere" role={warning ? "alert" : "status"}>
        {warning ?? gt`Waiting for an independent answer before sharing the passage.`}
      </span>
      {failure || status === "failed" ? (
        <Button
          size="xs"
          variant="outline"
          disabled={sending}
          onClick={() => void request(failure ? "status" : "retry")}
        >
          <T>Try again</T>
        </Button>
      ) : null}
      {status === "waiting" || status === "failed" ? (
        <Button size="xs" variant="ghost" disabled={sending} onClick={() => void request("cancel")}>
          <T>Cancel</T>
        </Button>
      ) : null}
    </div>
  );
}
