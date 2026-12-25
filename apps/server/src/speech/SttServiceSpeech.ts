import type {
  EnvironmentSpeechModel,
  SpeechAudioEncoding,
  SpeechCustomWords,
  SpeechTranscriptionOptions,
} from "@t3tools/contracts/speech";
import {
  STT_SERVICE_MODEL_ID,
  SttServiceError,
  type EnvironmentSpeechTranscription,
  type SpeechDiagnostics,
} from "@t3tools/contracts/sttService";
import { describeFailureChain } from "@t3tools/shared/failureChain";
import { effectiveSpeechLanguage, encodeSpeechWav } from "@t3tools/shared/speech";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerSettings from "../serverSettings.ts";
import {
  applySpeechAliases,
  normalizeSpeechCustomWords,
  speechRecognitionWords,
} from "./customWords.ts";
import { removeSpeechFillerWords } from "./fillerWords.ts";
import { DEFAULT_SPEECH_MODEL_ID } from "./model.ts";
import {
  decodeSpeechPcm,
  SpeechInvalidAudioError,
  SpeechOperationError,
  SpeechService,
  type SpeechError,
} from "./SpeechService.ts";

const DEFAULT_URL = "http://127.0.0.1:8443";
// The service allows 180 s in its queue and 120 s each for transcription and correction.
const TIMEOUT = "300 seconds";
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

const STT_SERVICE_MODEL = {
  id: STT_SERVICE_MODEL_ID,
  name: "STT service (Voxtral)",
  description:
    "Sends audio to your own STT service, which forwards it to Mistral and the text to OpenAI for correction. Auto uses the service’s default language.",
  size: 0,
  languages: ["de", "en", "fr", "es", "it", "pt", "nl", "ru", "ar", "hi", "ja", "ko", "zh"],
  accuracy: 0,
  speed: 0,
  recommended: false,
  supportsStreaming: false,
  // Keeps "auto" from being resolved to English; the service then picks its own default.
  supportsLanguageDetection: true,
  supportsTranslation: false,
  state: "installed",
} as const satisfies Omit<EnvironmentSpeechModel, "active">;

/** `SpeechService.transcribe` returns only text; a caller that wants the rest listens here. */
export const TranscriptionNote = Context.Reference<
  ((note: Omit<EnvironmentSpeechTranscription, "text">) => void) | undefined
>("t3/speech/SttServiceSpeech/TranscriptionNote", { defaultValue: () => undefined });

const Transcription = Schema.Struct({
  text: Schema.String,
  language: Schema.optionalKey(Schema.NullOr(Schema.String)),
  model: Schema.optionalKey(Schema.String),
  warning_codes: Schema.Array(Schema.String),
});
const Failure = Schema.Struct({
  code: Schema.String,
  detail: Schema.String,
  request_id: Schema.String,
  retryable: Schema.Boolean,
});

const FAILURE_REASONS: Readonly<Partial<Record<string, SttServiceError["reason"]>>> = {
  SERVICE_BUSY: "busy",
  RATE_LIMITED: "rate-limit",
  PROVIDER_TIMEOUT: "timeout",
  AUDIO_CONVERSION_TIMEOUT: "timeout",
  UPLOAD_TIMEOUT: "timeout",
  PROVIDER_NOT_CONFIGURED: "not-configured",
};

/** Audio may leave this machine only encrypted. */
export function parseServiceUrl(value: string): string | undefined {
  if (!URL.canParse(value)) return undefined;
  const url = new URL(value);
  const allowed =
    url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname));
  if (!allowed || url.username || url.password || url.search || url.hash) return undefined;
  return url.href.replace(/\/+$/, "");
}

const hyphenate = (term: string) => term.trim().replace(/\s+/g, "-");

/** Undefined keeps the service's own list, which any sent list would replace completely. */
export function contextBias(
  words: SpeechCustomWords,
  hints: ReadonlyArray<string> | undefined,
): string | undefined {
  // Clients hint the project name with nearly every recording; alone it is no reason to replace it.
  if (words.length === 0) return undefined;
  const terms = speechRecognitionWords(
    hints,
    words.map(({ term }) => term),
    (term) => term.trim() !== "" && !term.includes(","),
  );
  return [...new Set(terms.map(hyphenate))].join(",") || undefined;
}

/** Voxtral takes terms without spaces only, so everything sent also has to lose its hyphens again. */
export const dictionaryWithHyphens = (
  words: SpeechCustomWords,
  hints: ReadonlyArray<string> = [],
): SpeechCustomWords =>
  normalizeSpeechCustomWords([
    ...words,
    ...(words.length === 0 ? [] : hints.map((term) => ({ term, aliases: [] }))),
  ]).map(({ term, aliases }) => ({
    term,
    aliases: /\s/.test(term) ? [...aliases, hyphenate(term)] : aliases,
  }));

const audioFile = (audio: Uint8Array, encoding: SpeechAudioEncoding | "m4a") => {
  if (encoding === "m4a")
    return { bytes: audio, name: "dictation.m4a", type: "audio/mp4", seconds: undefined };
  if (encoding === "pcm16" && (audio.byteLength === 0 || audio.byteLength % 2 !== 0))
    throw new SpeechInvalidAudioError({
      byteLength: audio.byteLength,
      message: "audio must be 16 kHz mono PCM16",
    });
  return {
    bytes: encodeSpeechWav(encoding === "pcm16" ? { s16le: audio } : decodeSpeechPcm(audio)),
    name: "dictation.wav",
    type: "audio/wav",
    seconds: audio.byteLength / (encoding === "pcm16" ? 2 : 4) / 16_000,
  };
};

const isInvalidAudio = Schema.is(SpeechInvalidAudioError);
const isSttServiceError = Schema.is(SttServiceError);

/** The service's own failure, which has to travel inside `SpeechService`'s error type. */
export const serviceFailure = (error: SpeechError): SttServiceError | undefined =>
  error._tag === "SpeechOperationError" && isSttServiceError(error.cause) ? error.cause : undefined;

const configuredUrl = Effect.gen(function* () {
  const configured = yield* Config.option(Config.String("T3CODE_STT_SERVICE_URL")).pipe(
    Effect.orElseSucceed(() => Option.none<string>()),
  );
  if (Option.isNone(configured)) return DEFAULT_URL;
  if (configured.value === "off") return undefined;
  const url = parseServiceUrl(configured.value);
  // A typo must not keep the server, and with it every agent, from starting.
  if (url === undefined)
    yield* Effect.logError(
      "T3CODE_STT_SERVICE_URL is ignored. Use https, http on this machine, or off.",
    );
  return url;
});

const make = Effect.gen(function* () {
  const local = yield* SpeechService;
  const url = yield* configuredUrl;
  if (url === undefined) return local;
  const settings = yield* ServerSettings.ServerSettingsService;
  const http = yield* HttpClient.HttpClient;

  const settingsFailure = (cause: unknown) =>
    new SpeechOperationError({ operation: "STT service settings", cause });
  const isSelected = settings.getSettings.pipe(
    Effect.map(({ speechModelId }) => speechModelId === STT_SERVICE_MODEL_ID),
    Effect.mapError(settingsFailure),
  );
  const choose = (speechModelId: string) =>
    settings.updateSettings({ speechModelId }).pipe(Effect.mapError(settingsFailure));

  const withService = <A extends { readonly models: ReadonlyArray<EnvironmentSpeechModel> }>(
    catalog: A,
  ) =>
    isSelected.pipe(
      Effect.map((selected) => ({
        ...catalog,
        models: [
          { ...STT_SERVICE_MODEL, active: selected },
          ...catalog.models.map((model) => (selected ? { ...model, active: false } : model)),
        ],
      })),
    );
  // The local service reads an unknown id as its default model, so managing local files can make
  // it save another choice.
  const keepingChoice = Effect.fn("SttServiceSpeech.keepingChoice")(function* <A, R>(
    effect: Effect.Effect<A, SpeechError, R>,
  ) {
    const selected = yield* isSelected;
    const result = yield* effect;
    if (selected && !(yield* isSelected)) yield* choose(STT_SERVICE_MODEL_ID);
    return result;
  });

  const status: SpeechService["Service"]["status"] = Effect.gen(function* () {
    const current = yield* local.status;
    if (!current.supported || !(yield* isSelected)) return current;
    // Reachability is left out on purpose: clients hide the microphone of an unsupported
    // environment and would not bring it back once the service returns.
    return {
      ...current,
      state: "ready",
      modelId: STT_SERVICE_MODEL.id,
      model: STT_SERVICE_MODEL.name,
      size: STT_SERVICE_MODEL.size,
      languages: STT_SERVICE_MODEL.languages,
      supportsLanguageDetection: STT_SERVICE_MODEL.supportsLanguageDetection,
      supportsTranslation: false,
      // Clients then upload the finished recording and can repeat a failed one.
      supportsStreaming: false,
      supportsBufferedStreaming: false,
    };
  });

  const request = Effect.fn("SttServiceSpeech.request")(function* (
    audio: Uint8Array,
    options: SpeechTranscriptionOptions,
    encoding: SpeechAudioEncoding | "m4a",
  ) {
    const file = yield* Effect.try({
      try: () => audioFile(audio, encoding),
      catch: (cause): SpeechError =>
        isInvalidAudio(cause)
          ? cause
          : new SpeechOperationError({ operation: "STT service audio", cause }),
    });
    const words = dictionaryWithHyphens(options.speechCustomWords, options.speechHints);
    const language = effectiveSpeechLanguage(STT_SERVICE_MODEL, options.speechLanguage);
    const terms = contextBias(options.speechCustomWords, options.speechHints);
    const form = new FormData();
    if (language !== "auto") form.set("language", language);
    if (terms !== undefined) form.set("context_bias", terms);
    form.set("file", new File([Uint8Array.from(file.bytes)], file.name, { type: file.type }));

    const sent: SpeechDiagnostics = {
      "STT service": url,
      Audio: [
        ...(file.seconds === undefined ? [] : [`${file.seconds.toFixed(1)} s`]),
        `${file.bytes.byteLength} bytes`,
        file.type,
      ].join(", "),
      "Language sent": language === "auto" ? "none (service default)" : language,
      "Terms sent": terms ?? "none (service list)",
    };
    const fail = Effect.fnUntraced(function* (
      reason: SttServiceError["reason"],
      facts: SpeechDiagnostics,
      cause?: unknown,
    ) {
      const diagnostics = {
        ...sent,
        ...facts,
        ...(cause === undefined ? {} : { Cause: describeFailureChain(cause) }),
      };
      yield* Effect.logError("STT service transcription failed", { reason, diagnostics, cause });
      return yield* new SpeechOperationError({
        operation: "STT service transcription",
        cause: new SttServiceError({ reason, diagnostics }),
      });
    });

    const exchange = Effect.gen(function* () {
      const response = yield* http
        .execute(
          HttpClientRequest.post(`${url}/v1/transcriptions`).pipe(
            HttpClientRequest.bodyFormData(form),
          ),
        )
        .pipe(
          // Audio never follows a redirect to another host.
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
          Effect.catch((cause) => fail("unreachable", {}, cause)),
        );
      const facts: SpeechDiagnostics = {
        "HTTP status": String(response.status),
        "Request ID": response.headers["x-request-id"] ?? "none",
      };
      if (response.status !== 200) {
        const failure = yield* HttpClientResponse.schemaBodyJson(Failure)(response).pipe(
          Effect.catch((cause) => fail("invalid-response", facts, cause)),
        );
        return yield* fail(FAILURE_REASONS[failure.code] ?? "failed", {
          ...facts,
          "Request ID": failure.request_id,
          "Error code": failure.code,
          "Error detail": failure.detail,
          Retryable: String(failure.retryable),
        });
      }
      const body = yield* HttpClientResponse.schemaBodyJson(Transcription)(response).pipe(
        Effect.catch((cause) => fail("invalid-response", facts, cause)),
      );
      return { body, facts };
    });
    const [elapsed, { body, facts }] = yield* exchange.pipe(
      Effect.timeoutOrElse({
        duration: TIMEOUT,
        orElse: () => fail("timeout", { Cause: `No answer within ${TIMEOUT}` }),
      }),
      Effect.timed,
    );

    const incomplete = body.warning_codes.includes("TRANSCRIPT_INCOMPLETE");
    const diagnostics: SpeechDiagnostics = {
      ...sent,
      ...facts,
      ...(body.model === undefined ? {} : { Model: body.model }),
      "Service time": `${Math.round(Duration.toMillis(elapsed))} ms`,
      Warnings: body.warning_codes.join(", ") || "none",
      "Text from the service": body.text,
    };
    if (incomplete)
      yield* Effect.logWarning("STT service transcript may be incomplete", {
        requestId: facts["Request ID"],
      });
    (yield* TranscriptionNote)?.({ ...(incomplete ? { incomplete } : {}), diagnostics });

    const corrected = applySpeechAliases(body.text, words);
    return options.speechRemoveFillerWords
      ? removeSpeechFillerWords(corrected, body.language ?? undefined, options.speechCorrectionWord)
      : corrected.trim();
  });

  return SpeechService.of({
    ...local,
    status,
    models: Effect.fn("SttServiceSpeech.models")((includeBenchmarks) =>
      local.models(includeBenchmarks).pipe(Effect.flatMap(withService)),
    ),
    downloadModel: Effect.fn("SttServiceSpeech.downloadModel")((modelId) =>
      local.downloadModel(modelId).pipe(Effect.flatMap(withService)),
    ),
    cancelDownload: Effect.fn("SttServiceSpeech.cancelDownload")((modelId) =>
      local.cancelDownload(modelId).pipe(Effect.flatMap(withService)),
    ),
    linkModels: Effect.fn("SttServiceSpeech.linkModels")((source) =>
      keepingChoice(local.linkModels(source)).pipe(Effect.flatMap(withService)),
    ),
    selectModel: Effect.fn("SttServiceSpeech.selectModel")(function* (modelId) {
      if (modelId !== STT_SERVICE_MODEL_ID)
        return yield* local.selectModel(modelId).pipe(Effect.flatMap(withService));
      yield* local.unloadModel();
      yield* choose(modelId);
      return yield* local.models(false).pipe(Effect.flatMap(withService));
    }),
    // The entry has no files. Removing it returns to T3 Code's own default.
    removeModel: Effect.fn("SttServiceSpeech.removeModel")(function* (modelId) {
      if (modelId !== STT_SERVICE_MODEL_ID)
        return yield* keepingChoice(local.removeModel(modelId)).pipe(Effect.flatMap(withService));
      if (yield* isSelected) yield* choose(DEFAULT_SPEECH_MODEL_ID);
      return yield* local.models(false).pipe(Effect.flatMap(withService));
    }),
    updateAcceleration: Effect.fn("SttServiceSpeech.updateAcceleration")((acceleration) =>
      local.updateAcceleration(acceleration).pipe(Effect.andThen(status)),
    ),
    updateModelUnloadTimeout: Effect.fn("SttServiceSpeech.updateModelUnloadTimeout")((timeout) =>
      local.updateModelUnloadTimeout(timeout).pipe(Effect.andThen(status)),
    ),
    prepareModel: isSelected.pipe(
      Effect.flatMap((selected) => (selected ? Effect.void : local.prepareModel)),
    ),
    transcribe: Effect.fn("SttServiceSpeech.transcribe")(function* (
      audio,
      options,
      encoding = "float32",
    ) {
      return yield* (yield* isSelected)
        ? request(audio, options, encoding)
        : local.transcribe(audio, options, encoding);
    }),
    startStream: Effect.fn("SttServiceSpeech.startStream")(function* (options, wire) {
      if (yield* isSelected)
        return yield* new SpeechOperationError({
          operation: "STT service streaming",
          cause: new Error("The STT service transcribes finished recordings only."),
        });
      return yield* local.startStream(options, wire);
    }),
  });
});

/** Adds the STT service to the speech models of whatever `SpeechService` it is given. */
export const layer = Layer.effect(SpeechService, make);
