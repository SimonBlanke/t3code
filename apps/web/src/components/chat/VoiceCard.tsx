import { useGT, useMessages } from "gt-react";
import {
  AudioLinesIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleStopIcon,
  CircleXIcon,
  Clock3Icon,
  MicIcon,
  TimerIcon,
} from "lucide-react";
import { use, useEffect, useState } from "react";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useClientSettings } from "../../hooks/useSettings";
import { observeResize } from "../../lib/observeResize";
import { useVoiceTranscriptionDestination } from "../../speech/useEnvironmentSpeechInput";
import {
  useRetainedVoiceInputSession,
  useVoiceInputSessionSnapshot,
  type VoiceInputSession,
} from "../../speech/voiceInputSession";
import { DICTATED_TEXT, useStoredVoiceReport, type VoiceReport } from "../../speech/voiceReport";
import { formatShortTimestamp } from "../../timestampFormat";
import { TerminalDockContext } from "../terminal/TerminalDock";
import { Button } from "../ui/button";
import { Collapsible, CollapsibleTrigger, CollapsiblePanel } from "../ui/collapsible";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogPanel,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "../ui/dialog";
import { HiddenThreadContext } from "./backgroundThread";
import { useChatCanvas } from "./ChatCanvasContext";
import { resolveSpeechPresentation } from "./ComposerSpeechButton";
import { CopyVoiceReport } from "./CopyVoiceReport";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { VoiceCardSettings } from "./VoiceCardSettings";
import { VoiceLevelLine } from "./VoiceLevelLine";

function VoiceDetails({ report, close }: { report: VoiceReport; close: () => void }) {
  const gt = useGT();
  const { [DICTATED_TEXT]: transcript, ...facts } = report.facts;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{gt`Last dictation`}</DialogTitle>
          <DialogDescription>{report.message}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {transcript && (
            <blockquote
              dir="auto"
              className="mb-4 whitespace-pre-wrap rounded-lg bg-accent px-3 py-2 text-sm leading-relaxed wrap-anywhere"
            >
              {transcript}
            </blockquote>
          )}
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-xs">
            {Object.entries({ Started: report.startedAt, ...facts }).map(([key, value]) => (
              <div className="contents" key={key}>
                <dt className="text-muted-foreground">{key}</dt>
                <dd className="wrap-anywhere">{value}</dd>
              </div>
            ))}
          </dl>
        </DialogPanel>
        <DialogFooter>
          <CopyVoiceReport report={report} variant="button" />
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function DurationLabel({ recording, seconds }: { recording: boolean; seconds: number }) {
  const gt = useGT();
  const Icon = recording ? Clock3Icon : TimerIcon;
  const time = new Intl.NumberFormat(undefined, {
    style: "unit",
    unit: "second",
    maximumFractionDigits: 1,
  }).format(seconds);
  return (
    <span className="inline-flex items-center gap-1">
      <Icon className="size-3.5" aria-hidden />
      {recording ? gt`Recording ${{ time }}` : gt`Response ${{ time }}`}
    </span>
  );
}

function LiveDuration({ recordingStartedAt }: { recordingStartedAt: number | null }) {
  const [started] = useState(() => recordingStartedAt ?? Date.now());
  const [now, setNow] = useState(() => Date.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- only the active timer needs clock updates
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, []);
  return (
    <DurationLabel
      recording={recordingStartedAt !== null}
      seconds={Math.max(0, now - started) / 1000}
    />
  );
}

function useOutcome(report: VoiceReport | null, live: string | null) {
  const gt = useGT();
  if (live) return { label: live, Icon: MicIcon, color: "text-primary" };
  if (!report)
    return {
      label: gt`Nothing dictated on this device yet.`,
      Icon: Clock3Icon,
      color: "text-muted-foreground",
    };
  switch (report.outcome) {
    case "transcribed":
      return {
        label: gt`Transcribed`,
        Icon: CircleCheckIcon,
        color: "text-emerald-700 dark:text-emerald-400",
      };
    case "incomplete":
      return {
        label: gt`May be missing words`,
        Icon: CircleAlertIcon,
        color: "text-amber-700 dark:text-amber-400",
      };
    case "failed":
      return { label: gt`Failed`, Icon: CircleXIcon, color: "text-destructive" };
    case "unfinished":
      return {
        label: report.facts["Cancelled while"] ? gt`Cancelled` : gt`Not finished`,
        Icon: CircleStopIcon,
        color: "text-muted-foreground",
      };
  }
}

type SummaryProps = {
  report: VoiceReport | null;
  outcome: ReturnType<typeof useOutcome>;
  session: VoiceInputSession | null;
  active: boolean;
  recordingStartedAt: number | null;
};
function DictationSummary({ report, outcome, session, active, recordingStartedAt }: SummaryProps) {
  const gt = useGT();
  const [details, setDetails] = useState<VoiceReport | null>(null);
  const timestamp = useClientSettings((s) => s.timestampFormat);
  const { label, color, Icon } = outcome;
  const recorded = Number.parseFloat(report?.facts.Recording ?? "");
  const elapsed = Number.parseFloat(report?.facts["Round trip"] ?? "");
  return (
    <ThreadDetailsSection
      title={active ? gt`Current dictation` : gt`Last dictation`}
      headingId="last-voice-input"
      actions={
        report ? (
          <time
            dateTime={report.startedAt}
            className="me-1 text-xs tabular-nums text-muted-foreground"
          >
            {formatShortTimestamp(report.startedAt, timestamp)}
          </time>
        ) : null
      }
    >
      <div className="space-y-2 px-2.5 pb-1">
        <div role="status" className={"flex items-center gap-1.5 text-sm font-medium " + color}>
          <Icon className="size-4 shrink-0" aria-hidden />
          {label}
        </div>
        {recordingStartedAt !== null && session && (
          <VoiceLevelLine
            subscribe={session.subscribeLevel}
            history={session.getLevelHistory()}
            fadeEdges="symmetric"
            className="h-6 w-full text-primary"
          />
        )}
        {!active && report?.outcome === "failed" && (
          <p className="text-xs leading-relaxed wrap-anywhere text-muted-foreground">
            {report.message}
          </p>
        )}
        <div className="flex flex-wrap items-center justify-between gap-1 text-xs text-muted-foreground tabular-nums empty:hidden">
          {active ? (
            <LiveDuration
              key={recordingStartedAt ?? "processing"}
              recordingStartedAt={recordingStartedAt}
            />
          ) : (
            <>
              {Number.isFinite(recorded) && <DurationLabel recording seconds={recorded} />}
              {Number.isFinite(elapsed) && (
                <DurationLabel recording={false} seconds={elapsed / 1000} />
              )}
            </>
          )}
        </div>
        {report && (
          <div className="flex flex-wrap items-center justify-between gap-1 pt-1">
            <CopyVoiceReport key={report.startedAt} report={report} variant="button" compact />
            {!active && (
              <Button size="xs" variant="ghost" onClick={() => setDetails(report)}>
                {gt`Details`}
                <ChevronRightIcon aria-hidden />
              </Button>
            )}
          </div>
        )}
        {details && <VoiceDetails report={details} close={() => setDetails(null)} />}
      </div>
    </ThreadDetailsSection>
  );
}

function VoiceCardContent() {
  const gt = useGT();
  const m = useMessages();
  const dock = use(TerminalDockContext);
  const placement = useChatCanvas()?.detailsCardPlacement;
  const [height, setHeight] = useState(0);
  // Only the adjacent card determines the remaining space. Measuring the stack would
  // collapse and reopen the voice card whenever it crossed the available height.
  const measure = useStableCallback((element: HTMLElement | null) => {
    const details = element?.previousElementSibling;
    if (!details) return;
    return observeResize(details, () => setHeight(details.clientHeight));
  });
  const compact =
    dock?.split ||
    (!dock?.side &&
      placement !== undefined &&
      placement !== null &&
      placement.height - height < 410);
  const [collapsed, setCollapsed] = useState(false);
  const [override, setOverride] = useState(false);
  const expanded = compact ? override : !collapsed;
  const report = useStoredVoiceReport();
  const destination = useVoiceTranscriptionDestination();
  const { session } = useRetainedVoiceInputSession(destination);
  const { state, recordingStartedAt } = useVoiceInputSessionSnapshot(session);
  const { status, active } = resolveSpeechPresentation(state, null, m);
  const outcome = useOutcome(report, active ? status : null);
  return (
    <section
      ref={measure}
      aria-label={gt`Voice input`}
      data-voice-card=""
      className="dropdown-glass shrink-0 overflow-hidden rounded-2xl"
    >
      <Collapsible
        open={expanded}
        onOpenChange={(open) => (compact ? setOverride(open) : setCollapsed(!open))}
      >
        <div className={expanded ? "flex items-center px-2 pt-2" : "flex items-center p-2"}>
          <div className="min-w-0 flex-1">
            <CollapsibleTrigger aria-label={gt`Voice input`} render={<ThreadDetailsControl />}>
              {expanded && <AudioLinesIcon aria-hidden className="size-4" />}
              <span className="me-auto font-semibold">{gt`Voice input`}</span>
              {!expanded && report && (
                <span aria-live="polite" className={"min-w-0 truncate text-xs " + outcome.color}>
                  {outcome.label}
                </span>
              )}
              {expanded ? (
                <ChevronDownIcon className="size-4 text-muted-foreground" aria-hidden />
              ) : (
                <ChevronRightIcon className="size-4 text-muted-foreground" aria-hidden />
              )}
            </CollapsibleTrigger>
          </div>
          {!expanded && report && (
            <CopyVoiceReport key={report.startedAt} report={report} variant="icon" compact />
          )}
        </div>
        <CollapsiblePanel animate={false}>
          <VoiceCardSettings destination={destination} disabled={active} />
          <DictationSummary
            report={report}
            session={session}
            active={active}
            outcome={outcome}
            recordingStartedAt={recordingStartedAt}
          />
        </CollapsiblePanel>
      </Collapsible>
    </section>
  );
}

export function VoiceCard() {
  const hidden = use(HiddenThreadContext);
  return hidden ? null : <VoiceCardContent />;
}
