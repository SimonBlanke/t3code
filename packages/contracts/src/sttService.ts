import * as Schema from "effect/Schema";

/** The model id under which the owner's STT service appears beside the local speech models. */
export const STT_SERVICE_MODEL_ID = "stt-service";

/** Plain facts about one transcription. They fill the report a person hands to an agent. */
export const SpeechDiagnostics = Schema.Record(Schema.String, Schema.String);
export type SpeechDiagnostics = typeof SpeechDiagnostics.Type;

/** A transcript, with what only the STT service reports about it. */
export const EnvironmentSpeechTranscription = Schema.Struct({
  text: Schema.String,
  /** The service found audio without text, so words may be missing. */
  incomplete: Schema.optionalKey(Schema.Boolean),
  diagnostics: Schema.optionalKey(SpeechDiagnostics),
});
export type EnvironmentSpeechTranscription = typeof EnvironmentSpeechTranscription.Type;

export class SttServiceError extends Schema.TaggedError<SttServiceError>()(
  "SttServiceError",
  {
    reason: Schema.Literals([
      "unreachable",
      "busy",
      "rate-limit",
      "timeout",
      "not-configured",
      "invalid-response",
      "failed",
    ]),
    diagnostics: SpeechDiagnostics,
  },
  { httpApiStatus: 422 },
) {
  override get message() {
    switch (this.reason) {
      case "unreachable":
        return "Couldn’t reach the STT service. Check that its container is running.";
      case "busy":
        return "The STT service is busy. Try again in a moment.";
      case "rate-limit":
        return "The STT service reached its provider’s rate limit. Try again later.";
      case "timeout":
        return "The STT service took too long to transcribe this recording.";
      case "not-configured":
        return "The STT service has no API key for its transcription provider.";
      case "invalid-response":
        return "The STT service sent an unexpected answer.";
      case "failed":
        return `The STT service couldn’t transcribe this recording (${this.diagnostics["Error code"] ?? "unknown error"}).`;
    }
  }
}
