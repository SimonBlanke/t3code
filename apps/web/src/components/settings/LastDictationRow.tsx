import { useGT } from "gt-react";

import { useStoredVoiceReport } from "../../speech/voiceReport";
import { CopyVoiceReport } from "../chat/CopyVoiceReport";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

/** What the last dictation did. It stays available after its error or notice is gone. */
export function LastDictationRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const report = useStoredVoiceReport();
  const outcome =
    report === null
      ? gt`Nothing dictated on this device yet.`
      : report.outcome === "failed"
        ? gt`Failed`
        : report.outcome === "incomplete"
          ? gt`May be missing words`
          : report.outcome === "unfinished"
            ? gt`Not finished`
            : gt`Transcribed`;
  return (
    <SettingsRow
      {...setting("voice-last-dictation")}
      title={gt`Last dictation`}
      devicePreference
      description={report ? `${outcome} · ${report.message}` : outcome}
      control={report ? <CopyVoiceReport report={report} variant="button" /> : undefined}
    >
      {report ? (
        <dl className="mt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 pb-2 text-xs">
          {Object.entries({ Started: report.startedAt, ...report.facts }).map(([name, value]) => (
            <div key={name} className="contents">
              <dt className="text-muted-foreground">{name}</dt>
              <dd className="wrap-anywhere">{value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
    </SettingsRow>
  );
}
