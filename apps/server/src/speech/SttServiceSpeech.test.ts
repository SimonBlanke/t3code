import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  type EnvironmentSpeechModel,
  type EnvironmentSpeechStatus,
} from "@t3tools/contracts/speech";
import {
  STT_SERVICE_MODEL_ID,
  type EnvironmentSpeechTranscription,
} from "@t3tools/contracts/sttService";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { describe, expect, vi } from "vite-plus/test";

import * as ServerSettings from "../serverSettings.ts";
import { DEFAULT_SPEECH_MODEL_ID } from "./model.ts";
import * as SpeechService from "./SpeechService.ts";
import * as SttServiceSpeech from "./SttServiceSpeech.ts";

const word = (term: string, aliases: string[] = []) => ({ term, aliases });
const options = {
  ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  speechHints: ["my-project"],
};
const pcm16 = new Uint8Array(new Int16Array(16_000).fill(500).buffer);

const localStatus: EnvironmentSpeechStatus = {
  supported: true,
  state: "missing-model",
  modelId: DEFAULT_SPEECH_MODEL_ID,
  model: "Local",
  size: 1,
  supportsStreaming: true,
  supportsBufferedStreaming: true,
  supportsConcurrentPreparation: true,
  supportsTranslation: true,
  acceleration: "auto",
  benchmarkTier: "cpu",
  modelUnloadTimeout: "min_15",
  gpuDevices: [],
};
const localModel: EnvironmentSpeechModel = {
  id: DEFAULT_SPEECH_MODEL_ID,
  name: "Local",
  description: "",
  size: 1,
  languages: ["en"],
  accuracy: 0,
  speed: 0,
  recommended: true,
  supportsStreaming: true,
  supportsLanguageDetection: false,
  supportsTranslation: false,
  // The local service falls back to its default for ids it does not know.
  active: true,
  state: "installed",
};

const reply = (body: object = {}, init: ResponseInit = {}) =>
  vi.fn<typeof fetch>(async () =>
    Response.json(
      { text: "Hallo.", language: "de", warning_codes: [], ...body },
      { headers: { "x-request-id": "request-1" }, ...init },
    ),
  );

function harness(
  input: { readonly fetch?: typeof fetch; readonly url?: string; readonly modelId?: string } = {},
) {
  const calls: string[] = [];
  const local = Layer.effect(
    SpeechService.SpeechService,
    Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      const models = Effect.succeed({ models: [localModel] });
      // Like the real service, managing files can save another choice.
      const changesChoice = settings
        .updateSettings({ speechModelId: "other" })
        .pipe(Effect.orDie, Effect.andThen(models));
      return SpeechService.SpeechService.of({
        status: Effect.succeed(localStatus),
        models: () => models,
        downloadModel: () => Effect.succeed({ models: [localModel], cancelled: false }),
        cancelDownload: () => models,
        linkModels: () => changesChoice,
        removeModel: () => changesChoice,
        selectModel: (speechModelId) =>
          settings.updateSettings({ speechModelId }).pipe(Effect.orDie, Effect.andThen(models)),
        prepareModel: Effect.sync(() => void calls.push("prepare")),
        unloadModel: () => Effect.sync(() => void calls.push("unload")),
        transcribe: () => Effect.sync(() => (calls.push("transcribe"), "local")),
        startStream: () => Effect.die("not used"),
        updateAcceleration: () => Effect.succeed(localStatus),
        updateModelUnloadTimeout: () => Effect.succeed(localStatus),
      });
    }),
  );
  const layer = SttServiceSpeech.layer.pipe(
    Layer.provide(local),
    Layer.provideMerge(
      ServerSettings.layerTest({ speechModelId: input.modelId ?? STT_SERVICE_MODEL_ID }),
    ),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(NodeServices.layer),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnv({
          env: input.url === undefined ? {} : { T3CODE_STT_SERVICE_URL: input.url },
        }),
      ),
    ),
  );
  return {
    calls,
    run: <A, E>(
      effect: Effect.Effect<
        A,
        E,
        SpeechService.SpeechService | ServerSettings.ServerSettingsService
      >,
    ) =>
      effect.pipe(
        Effect.provide(layer),
        Effect.provideService(FetchHttpClient.Fetch, input.fetch ?? reply()),
      ),
  };
}

const sentForm = (upstream: ReturnType<typeof reply>) => {
  const [url, init] = upstream.mock.calls[0]!;
  return { url: String(url), init: init!, form: init!.body as FormData };
};

describe("choosing the service", () => {
  it.effect("lists it beside the local models and saves the choice", () => {
    const { run, calls } = harness({ modelId: DEFAULT_SPEECH_MODEL_ID });
    return run(
      Effect.gen(function* () {
        const speech = yield* SpeechService.SpeechService;
        const before = yield* speech.models(false);
        expect(before.models.map(({ id, active }) => [id, active])).toEqual([
          [STT_SERVICE_MODEL_ID, false],
          [DEFAULT_SPEECH_MODEL_ID, true],
        ]);
        expect(yield* speech.status).toEqual(localStatus);
        expect(yield* speech.transcribe(pcm16, options, "pcm16")).toBe("local");

        const after = yield* speech.selectModel(STT_SERVICE_MODEL_ID);
        expect(after.models.map(({ active }) => active)).toEqual([true, false]);
        expect(yield* speech.transcribe(pcm16, options, "pcm16")).toBe("Hallo.");
        yield* speech.prepareModel;
        expect(calls).toEqual(["transcribe", "unload"]);

        yield* speech.selectModel(DEFAULT_SPEECH_MODEL_ID);
        expect(yield* speech.transcribe(pcm16, options, "pcm16")).toBe("local");
      }),
    );
  });

  it.effect("asks clients for finished recordings and is always ready", () => {
    const { run } = harness();
    return run(
      Effect.gen(function* () {
        const speech = yield* SpeechService.SpeechService;
        const expected = {
          state: "ready",
          modelId: STT_SERVICE_MODEL_ID,
          supportsStreaming: false,
          supportsBufferedStreaming: false,
          supportsLanguageDetection: true,
        };
        expect(yield* speech.status).toMatchObject(expected);
        expect(yield* speech.updateAcceleration("cpu")).toMatchObject(expected);
        expect(yield* speech.updateModelUnloadTimeout("never")).toMatchObject(expected);
        const stream = yield* Effect.flip(Effect.scoped(speech.startStream(options)));
        expect(stream._tag).toBe("SpeechOperationError");
      }),
    );
  });

  it.effect("survives managing local files, and removing it returns to the default model", () => {
    const { run } = harness();
    return run(
      Effect.gen(function* () {
        const speech = yield* SpeechService.SpeechService;
        const settings = yield* ServerSettings.ServerSettingsService;
        const chosen = settings.getSettings.pipe(Effect.map(({ speechModelId }) => speechModelId));
        yield* speech.linkModels("/models");
        expect(yield* chosen).toBe(STT_SERVICE_MODEL_ID);
        const { models } = yield* speech.removeModel(DEFAULT_SPEECH_MODEL_ID);
        expect(yield* chosen).toBe(STT_SERVICE_MODEL_ID);
        expect(models[0]).toMatchObject({ id: STT_SERVICE_MODEL_ID, active: true });
        yield* speech.removeModel(STT_SERVICE_MODEL_ID);
        expect(yield* chosen).toBe(DEFAULT_SPEECH_MODEL_ID);
      }),
    );
  });

  it.effect("does not touch another choice when its entry is removed", () => {
    const { run } = harness({ modelId: "handy-computer/cohere-transcribe-2.0" });
    return run(
      Effect.gen(function* () {
        const speech = yield* SpeechService.SpeechService;
        const settings = yield* ServerSettings.ServerSettingsService;
        yield* speech.removeModel(STT_SERVICE_MODEL_ID);
        expect((yield* settings.getSettings).speechModelId).toBe(
          "handy-computer/cohere-transcribe-2.0",
        );
      }),
    );
  });

  it.effect.each(["off", "http://192.168.1.5:8443", "not a url", "https://user:pass@host"])(
    "leaves speech unchanged with the address %s",
    (url) => {
      const upstream = reply();
      const { run } = harness({ url, fetch: upstream });
      return run(
        Effect.gen(function* () {
          const speech = yield* SpeechService.SpeechService;
          expect((yield* speech.models(false)).models).toEqual([localModel]);
          expect(yield* speech.transcribe(pcm16, options, "pcm16")).toBe("local");
          expect(upstream).not.toHaveBeenCalled();
        }),
      );
    },
  );
});

describe("the request", () => {
  it.effect.each([
    ["pcm16", pcm16],
    ["float32", new Uint8Array(new Float32Array(16_000).fill(0.1).buffer)],
  ] as const)(
    "uploads %s as one second of WAV and never follows a redirect",
    ([encoding, audio]) => {
      const upstream = reply();
      return harness({ fetch: upstream, url: "https://stt.example/base/" }).run(
        Effect.gen(function* () {
          const speech = yield* SpeechService.SpeechService;
          yield* speech.transcribe(audio, options, encoding);
          const { url, init, form } = sentForm(upstream);
          expect(url).toBe("https://stt.example/base/v1/transcriptions");
          expect(init.redirect).toBe("error");
          expect([...form.keys()]).toEqual(["file"]);
          const file = form.get("file") as File;
          expect([file.name, file.size]).toEqual(["dictation.wav", 32_044]);
        }),
      );
    },
  );

  it.effect("passes M4A through and rejects broken audio before sending it", () => {
    const upstream = reply();
    return harness({ fetch: upstream }).run(
      Effect.gen(function* () {
        const speech = yield* SpeechService.SpeechService;
        for (const [audio, encoding] of [
          [new Uint8Array(0), "pcm16"],
          [new Uint8Array(3), "pcm16"],
          [new Uint8Array(3), "float32"],
        ] as const) {
          const error = yield* Effect.flip(speech.transcribe(audio, options, encoding));
          expect(error._tag).toBe("SpeechInvalidAudioError");
        }
        expect(upstream).not.toHaveBeenCalled();
        yield* speech.transcribe(new Uint8Array([1, 2, 3]), options, "m4a");
        const file = sentForm(upstream).form.get("file") as File;
        expect([file.name, file.size]).toEqual(["dictation.m4a", 3]);
      }),
    );
  });

  it.effect.each([
    ["auto", null],
    ["de", "de"],
    ["en", "en"],
  ] as const)("sends the language %s as %s", ([speechLanguage, expected]) => {
    const upstream = reply();
    return harness({ fetch: upstream }).run(
      Effect.gen(function* () {
        const speech = yield* SpeechService.SpeechService;
        yield* speech.transcribe(pcm16, { ...options, speechLanguage }, "pcm16");
        expect(sentForm(upstream).form.get("language")).toBe(expected);
      }),
    );
  });

  it("sends terms only for a dictionary, in the form Voxtral accepts", () => {
    expect(SttServiceSpeech.contextBias([], ["my-project"])).toBeUndefined();
    expect(
      SttServiceSpeech.contextBias(
        [word("Claude Code"), word("Claude-Code"), word("a,b"), word("sktime")],
        ["my project"],
      ),
    ).toBe("my-project,Claude-Code,sktime");
    const many = Array.from({ length: 130 }, (_, index) => word(`term${index}`));
    expect(SttServiceSpeech.contextBias(many, undefined)?.split(",")).toHaveLength(100);
  });
});

describe("the answer", () => {
  it.effect("restores dictionary spellings and applies the filler word setting", () => {
    const fetch = reply({ text: "Ähm, Claude-Code öffnet einen Pull-Request für SG Time." });
    const spoken = {
      ...options,
      speechCustomWords: [word("Claude Code"), word("Pull-Request"), word("sktime", ["SG Time"])],
    };
    return harness({ fetch }).run(
      Effect.gen(function* () {
        const speech = yield* SpeechService.SpeechService;
        const clean = yield* speech.transcribe(pcm16, spoken, "pcm16");
        expect(clean).toContain("Claude Code öffnet einen Pull-Request für sktime.");
        expect(clean).not.toMatch(/ähm/i);
        const hinted = { ...spoken, speechHints: ["SG Time Projekt", "Pull Request Bot"] };
        expect(SttServiceSpeech.dictionaryWithHyphens([], ["My Project"])).toEqual([]);
        expect(
          SttServiceSpeech.dictionaryWithHyphens(hinted.speechCustomWords, hinted.speechHints),
        ).toContainEqual({ term: "Pull Request Bot", aliases: ["Pull-Request-Bot"] });
        const verbatim = { ...spoken, speechRemoveFillerWords: false };
        expect(yield* speech.transcribe(pcm16, verbatim, "pcm16")).toMatch(/^Ähm/);
      }),
    );
  });

  it.effect("notes an incomplete transcript and the facts for a report", () => {
    const fetch = reply({ text: "Anfang", warning_codes: ["TRANSCRIPT_INCOMPLETE"] });
    return harness({ fetch }).run(
      Effect.gen(function* () {
        const speech = yield* SpeechService.SpeechService;
        let note: Omit<EnvironmentSpeechTranscription, "text"> = {};
        yield* speech.transcribe(pcm16, options, "pcm16").pipe(
          Effect.provideService(SttServiceSpeech.TranscriptionNote, (value) => {
            note = value;
          }),
        );
        expect(note.incomplete).toBe(true);
        expect(note.diagnostics).toMatchObject({
          "STT service": "http://127.0.0.1:8443",
          Audio: "1.0 s, 32044 bytes, audio/wav",
          "Request ID": "request-1",
          "Terms sent": "none (service list)",
          Warnings: "TRANSCRIPT_INCOMPLETE",
          "Text from the service": "Anfang",
        });
      }),
    );
  });
});

describe("failures", () => {
  const failure = (fetch: typeof globalThis.fetch) =>
    harness({ fetch }).run(
      Effect.gen(function* () {
        const speech = yield* SpeechService.SpeechService;
        const error = yield* Effect.flip(speech.transcribe(pcm16, options, "pcm16"));
        return SttServiceSpeech.serviceFailure(error);
      }),
    );

  it.effect.each([
    [503, "SERVICE_BUSY", "busy"],
    [429, "RATE_LIMITED", "rate-limit"],
    [504, "PROVIDER_TIMEOUT", "timeout"],
    [503, "PROVIDER_NOT_CONFIGURED", "not-configured"],
    [502, "PROVIDER_ERROR", "failed"],
  ] as const)("explains %s %s as %s", ([status, code, reason]) =>
    Effect.gen(function* () {
      const body = { code, detail: "Fixed detail.", request_id: "request-2", retryable: true };
      const error = yield* failure(async () => Response.json(body, { status }));
      expect(error?.reason).toBe(reason);
      if (reason === "failed") expect(error?.message).toContain(code);
      expect(error?.diagnostics).toMatchObject({
        "HTTP status": String(status),
        "Error code": code,
        "Request ID": "request-2",
      });
    }),
  );

  it.effect("tells an unreachable service from one that answers something else", () =>
    Effect.gen(function* () {
      const offline = yield* failure(async () => {
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }),
        });
      });
      expect(offline?.reason).toBe("unreachable");
      expect(offline?.diagnostics.Cause).toMatch(/fetch failed.*ECONNREFUSED/);
      expect(offline?.diagnostics["STT service"]).toBe("http://127.0.0.1:8443");
      const wrong = yield* failure(async () => new Response("<html>"));
      expect(wrong?.reason).toBe("invalid-response");
      expect(wrong?.diagnostics.Cause).toBeTruthy();
      expect((yield* failure(async () => new Response("", { status: 500 })))?.reason).toBe(
        "invalid-response",
      );
    }),
  );

  it.effect("gives up after five minutes and stops the request", () => {
    let signal: AbortSignal | null | undefined;
    return Effect.gen(function* () {
      const running = yield* Effect.forkChild(
        failure((_, init) => {
          signal = init?.signal;
          return new Promise(() => {});
        }),
      );
      yield* TestClock.adjust("299 seconds");
      expect(running.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("2 seconds");
      expect((yield* Fiber.join(running))?.reason).toBe("timeout");
      expect(signal?.aborted).toBe(true);
    });
  });
});
