import { T, useGT } from "gt-react";
import { CheckIcon, ClipboardCopyIcon } from "lucide-react";
import { useRef, useState } from "react";

import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { formatVoiceReport, useWindowVoiceReport, type VoiceReport } from "~/speech/voiceReport";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Textarea } from "../ui/textarea";

/** Offers the report beside a failure this window shows. */
export function CopyFailedDictation(props: { readonly compact?: boolean }) {
  const report = useWindowVoiceReport();
  return report?.outcome === "failed" ? (
    <CopyVoiceReport report={report} variant="icon" compact={props.compact ?? false} />
  ) : null;
}

/** Copies the last dictation's report for an agent, and shows it when the clipboard refuses. */
export function CopyVoiceReport(props: {
  readonly report: VoiceReport;
  readonly variant: "icon" | "button";
  readonly compact?: boolean;
}) {
  const gt = useGT();
  const [copied, setCopied] = useState(false);
  const [shown, setShown] = useState<string | null>(null);
  const resetTimer = useRef<number | undefined>(undefined);
  const label = copied
    ? gt`Report copied`
    : props.compact && props.variant === "button"
      ? gt`Copy report`
      : gt`Copy report for an agent`;
  const copy = async () => {
    const text = formatVoiceReport(props.report);
    try {
      await writeTextToClipboard(text);
      setCopied(true);
      window.clearTimeout(resetTimer.current);
      resetTimer.current = window.setTimeout(() => setCopied(false), 2_000);
    } catch {
      setShown(text);
    }
  };
  const icon = copied ? <CheckIcon /> : <ClipboardCopyIcon />;
  return (
    <>
      {props.variant === "icon" ? (
        <SharedTooltipTrigger
          render={
            <Button
              type="button"
              size={props.compact ? "icon-xs-pill" : "icon-sm-pill"}
              variant="ghost"
              aria-label={label}
              onPointerDown={(event) => event.preventDefault()}
              onClick={() => void copy()}
              className="shrink-0"
            >
              {icon}
            </Button>
          }
          label={label}
        />
      ) : (
        <Button
          type="button"
          size={props.compact ? "xs" : "sm"}
          variant="outline"
          onClick={() => void copy()}
        >
          {icon}
          {label}
        </Button>
      )}
      <Dialog open={shown !== null} onOpenChange={(open) => !open && setShown(null)}>
        <DialogPopup className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>
              <T>Copy this report</T>
            </DialogTitle>
            <DialogDescription>
              <T>The clipboard is unavailable. Select the text and copy it yourself.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <Textarea
              readOnly
              autoFocus
              rows={16}
              dir="ltr"
              aria-label={gt`Dictation report`}
              value={shown ?? ""}
              onFocus={(event) => event.currentTarget.select()}
            />
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </>
  );
}
