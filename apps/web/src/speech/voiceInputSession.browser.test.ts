import { BearerConnectionTarget } from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_CLIENT_SETTINGS, type VoiceAutoSend } from "@t3tools/contracts/settings";
import type { EnvironmentSpeechStatus } from "@t3tools/contracts/speech";
import { STT_SERVICE_MODEL_ID } from "@t3tools/contracts/sttService";
import { describe, expect, it, vi } from "vite-plus/test";

import { stubGlobal } from "../../test/render";
import { toastManager } from "../components/ui/toast";
import { VoiceInputSession, type VoiceInputTarget } from "./voiceInputSession";
import { copyWindowVoiceReport } from "./voiceReport";

const environmentId = EnvironmentId.make("this-machine");
const target = new BearerConnectionTarget({
  environmentId,
  label: "This machine",
  connectionId: "this-machine",
});
const prepared = {
  environmentId,
  label: target.label,
  target,
  httpBaseUrl: "https://t3.example.test",
  socketUrl: "wss://t3.example.test/ws",
  httpAuthorization: { _tag: "Bearer" as const, token: "secret-token" },
};
const status = {
  supported: true,
  state: "ready",
  modelId: STT_SERVICE_MODEL_ID,
  model: "STT service",
  size: 0,
  supportsStreaming: false,
  supportsBufferedStreaming: false,
  supportsTranslation: false,
  languages: ["de"],
  supportsLanguageDetection: true,
  acceleration: "cpu",
  modelUnloadTimeout: "never",
  gpuDevices: [],
  benchmarkTier: "cpu",
} satisfies EnvironmentSpeechStatus;

const REPORT_KEY = "t3code:voice-last-report:v1";
const savedReport = () => JSON.parse(localStorage.getItem(REPORT_KEY) ?? "null");

/** One dictation session with a silent microphone and a T3 server that `answer` stands in for. */
function dictation(answer: () => Response | Promise<Response>) {
  const resources = new DisposableStack();
  const server = { answer, status: (): Response | Promise<Response> => Response.json(status) };
  let receive: ((event: { data: Float32Array | "stopped" }) => void) | undefined;
  resources.use(
    stubGlobal(
      "AudioContext",
      class extends EventTarget {
        audioWorklet = { addModule: async () => {} };
        createMediaStreamSource() {
          return { connect() {} };
        }
        resume = async () => {};
        close = async () => {};
      },
    ),
  );
  resources.use(
    stubGlobal(
      "AudioWorkletNode",
      class {
        port = {
          set onmessage(handler: typeof receive) {
            receive = handler;
          },
          postMessage(message: string) {
            if (message === "stop") receive?.({ data: "stopped" });
          },
          close() {},
        };
        connect() {}
        disconnect() {}
      },
    ),
  );
  const getUserMedia = resources.use(
    vi.spyOn(navigator.mediaDevices, "getUserMedia").mockResolvedValue({
      getTracks: () => [{ stop() {}, addEventListener() {} }],
    } as unknown as MediaStream),
  );
  const originalFetch = globalThis.fetch;
  resources.use(
    stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith("/api/voice/status")) return server.status();
      if (url.endsWith("/api/voice/transcribe")) return server.answer();
      return originalFetch(input, init);
    }),
  );
  localStorage.setItem(
    "t3code:voice-audio-grant:v1",
    JSON.stringify({ id: "grant", destination: { kind: "environment", environmentId } }),
  );
  const session = new VoiceInputSession({
    prepared,
    grantId: "grant",
    cloudProvider: undefined,
    cloudModel: undefined,
  });
  resources.defer(() => {
    session.dispose();
    localStorage.clear();
  });
  return {
    session,
    server,
    getUserMedia,
    useRawAudio: () => {
      localStorage.setItem("t3code:voice-raw-audio:v1", "true");
      return { [Symbol.dispose]: () => localStorage.removeItem("t3code:voice-raw-audio:v1") };
    },
    record: async (voiceTarget: VoiceInputTarget) => {
      await session.start(voiceTarget);
      await vi.waitFor(() => expect(session.state.phase).toBe("recording"));
      receive?.({ data: new Float32Array(16_000).fill(0.1) });
    },
    settled: () =>
      vi.waitFor(() => expect(["idle", "error"]).toContain(session.state.phase), {
        timeout: 5_000,
      }),
    [Symbol.dispose]: () => resources.dispose(),
  };
}

const transcript = (extra: object = {}) =>
  Response.json({
    text: "Hallo Welt.",
    diagnostics: { "Request ID": "request-1", Warnings: "none" },
    ...extra,
  });
const serviceFailure = () =>
  Response.json(
    {
      _tag: "SttServiceError",
      reason: "unreachable",
      diagnostics: { "STT service": "http://127.0.0.1:8443", Cause: "connection refused" },
    },
    { status: 422 },
  );

function draft(voiceAutoSend: VoiceAutoSend) {
  const state = { text: "" };
  const voiceTarget: VoiceInputTarget = {
    ownerKey: "draft",
    label: null,
    persistent: true,
    open: null,
    readDraft: () => ({
      text: state.text,
      selection: { start: state.text.length, end: state.text.length },
    }),
    commitDraft: (text) => {
      state.text = text;
    },
    readContext: () => ({
      environmentId,
      projectName: null,
      projectWords: [],
      clientSettings: { ...DEFAULT_CLIENT_SETTINGS, voiceAutoSend },
      cleanup: false,
      cleanupPrepared: null,
      partialText: false,
    }),
  };
  return { state, voiceTarget };
}

describe("Send while dictating", () => {
  it.each<[VoiceAutoSend, boolean, boolean]>([
    ["always", false, true],
    ["always", true, true],
    ["when-complete", false, true],
    ["when-complete", true, false],
    ["never", false, false],
    ["never", true, false],
  ])("with %s and incomplete=%s sends: %s", async (mode, incomplete, sends) => {
    using toast = vi.spyOn(toastManager, "add");
    using voice = dictation(() => transcript(incomplete ? { incomplete } : {}));
    const { state, voiceTarget } = draft(mode);
    const submit = vi.fn();
    await voice.record(voiceTarget);
    voice.session.queueSubmission("draft", submit);
    await voice.settled();

    expect(submit.mock.calls).toEqual(sends ? [["Hallo Welt."]] : []);
    expect(state.text).toBe("Hallo Welt.");
    expect(voice.session.getSnapshot().sendPending).toBe(false);
    if (incomplete) await vi.waitFor(() => expect(toast).toHaveBeenCalledOnce());
    else expect(toast).not.toHaveBeenCalled();
    expect(savedReport()).toMatchObject({
      outcome: incomplete ? "incomplete" : "transcribed",
      facts: { Recording: "1.0 s", "Request ID": "request-1" },
    });
  });

  it("keeps an incomplete transcript even when Send comes after the answer", async () => {
    using _toast = vi.spyOn(toastManager, "add");
    using voice = dictation(() => transcript({ incomplete: true }));
    const { state, voiceTarget } = draft("when-complete");
    const typing = Promise.withResolvers<void>();
    const waitForDraft = vi.fn(() => typing.promise);
    await voice.record({ ...voiceTarget, waitForDraft });
    void voice.session.stop();
    // The answer is in, but the text waits for an open input composition.
    await vi.waitFor(() => expect(waitForDraft).toHaveBeenCalled());
    const submit = vi.fn();
    voice.session.queueSubmission("draft", submit);
    typing.resolve();
    await voice.settled();
    expect(state.text).toBe("Hallo Welt.");
    expect(submit).not.toHaveBeenCalled();
  });

  it("still sends a raw recording with never, which has no transcript to check", async () => {
    using voice = dictation(() => transcript());
    using _raw = voice.useRawAudio();
    const { voiceTarget } = draft("never");
    const attachRecording = vi.fn(async () => {});
    const submit = vi.fn();
    await voice.record({ ...voiceTarget, attachRecording });
    voice.session.queueSubmission("draft", submit);
    await voice.settled();
    expect(attachRecording).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledOnce();
    expect(savedReport()).toMatchObject({ outcome: "transcribed" });
  });

  it("offers the report of this dictation in the notice", async () => {
    using toast = vi.spyOn(toastManager, "add");
    using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    using voice = dictation(() => transcript({ incomplete: true }));
    await voice.record(draft("never").voiceTarget);
    await voice.session.stop();
    await voice.settled();
    await vi.waitFor(() => expect(toast).toHaveBeenCalledOnce());
    toast.mock.calls[0]![0].actionProps!.onClick!({} as never);
    await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
    expect(write.mock.calls[0]![0]).toMatch(/may be missing words[^]*request-1/);
    await vi.waitFor(() =>
      expect(toast).toHaveBeenLastCalledWith(expect.objectContaining({ type: "success" })),
    );
  });

  it("never sends after Stop", async () => {
    using voice = dictation(() => transcript());
    const { state, voiceTarget } = draft("always");
    await voice.record(voiceTarget);
    await voice.session.stop();
    await voice.settled();
    expect(state.text).toBe("Hallo Welt.");
  });
});

describe("the report after a failure", () => {
  it("names the service's failure, keeps the recording and updates after a retry", async () => {
    using voice = dictation(serviceFailure);
    const { state, voiceTarget } = draft("always");
    const submit = vi.fn();
    await voice.record(voiceTarget);
    voice.session.queueSubmission("draft", submit);
    await voice.settled();
    expect(voice.session.state).toMatchObject({
      phase: "error",
      error: "Couldn’t reach the STT service. Check that its container is running.",
    });
    expect(savedReport()).toMatchObject({
      outcome: "failed",
      message: "Couldn’t reach the STT service. Check that its container is running.",
      facts: {
        "STT service": "http://127.0.0.1:8443",
        Cause: "connection refused",
        "Failed while": "transcribing",
        "Client error code": "transcription-failed",
      },
    });

    voice.server.answer = () => transcript();
    await voice.session.start(voiceTarget);
    await voice.settled();
    expect(state.text).toBe("Hallo Welt.");
    expect(submit).not.toHaveBeenCalled();
    expect(savedReport()).toMatchObject({ outcome: "transcribed" });
    expect(savedReport().facts).not.toHaveProperty("Cause");
  });

  it("exists without any server and never contains the access token", async () => {
    using voice = dictation(() => Promise.reject(new TypeError("Failed to fetch")));
    await voice.record(draft("never").voiceTarget);
    await voice.session.stop();
    await voice.settled();
    const report = savedReport();
    expect(report).toMatchObject({ outcome: "failed" });
    expect(report.facts["T3 server"]).toContain("https://t3.example.test");
    expect(report.facts.Failure).toBeTruthy();
    expect(JSON.stringify(report)).not.toContain("secret-token");
  });

  it.each(["recording", "transcribing"] as const)(
    "covers a connection that is lost while %s",
    async (phase) => {
      using toast = vi.spyOn(toastManager, "add");
      using voice = dictation(() => new Promise(() => {}));
      await voice.record(draft("never").voiceTarget);
      if (phase === "transcribing") {
        void voice.session.stop();
        await vi.waitFor(() => expect(voice.session.state.phase).toBe("transcribing"));
      }
      voice.session.dispose();
      expect(savedReport()).toMatchObject({
        outcome: "failed",
        message: "Dictation stopped because its connection or destination changed",
        facts: { "Failed while": phase },
      });
      await vi.waitFor(() => expect(toast).toHaveBeenCalledOnce());
    },
  );

  it("stays silent when an idle or cancelled dictation goes away", async () => {
    using toast = vi.spyOn(toastManager, "add");
    using voice = dictation(() => transcript());
    await voice.record(draft("never").voiceTarget);
    voice.session.cancel();
    await voice.settled();
    voice.session.dispose();
    expect(savedReport()).toMatchObject({
      outcome: "unfinished",
      message: "I cancelled it while it was recording",
    });
    expect(toast).not.toHaveBeenCalled();
  });

  it("stands while a transcription hangs and after it is cancelled", async () => {
    using voice = dictation(() => new Promise(() => {}));
    await voice.record(draft("never").voiceTarget);
    expect(savedReport()).toMatchObject({
      outcome: "unfinished",
      message: "The last thing it did was recording",
    });
    void voice.session.stop();
    await vi.waitFor(() =>
      expect(savedReport().message).toBe("The last thing it did was transcribing"),
    );
    voice.session.cancel();
    await voice.settled();
    expect(savedReport()).toMatchObject({
      outcome: "unfinished",
      message: "I cancelled it while it was transcribing",
    });
  });

  it("names the cause when the T3 server is gone before the recording starts", async () => {
    using voice = dictation(() => transcript());
    voice.server.status = () => Promise.reject(new TypeError("Failed to fetch"));
    await voice.session.start(draft("never").voiceTarget);
    await vi.waitFor(() => expect(voice.session.state.phase).toBe("error"), { timeout: 5_000 });
    expect(savedReport()).toMatchObject({ outcome: "failed" });
    expect(savedReport().facts.Failure).toContain("Failed to fetch");
  });

  it("covers a microphone that cannot be opened", async () => {
    using voice = dictation(() => transcript());
    voice.getUserMedia.mockRejectedValue(new DOMException("denied", "NotAllowedError"));
    await voice.session.start(draft("never").voiceTarget);
    await voice.settled();
    expect(savedReport()).toMatchObject({
      outcome: "failed",
      facts: { "Client error code": "microphone-blocked", Failure: "NotAllowedError: denied" },
    });
  });

  it("does not disturb the dictation when browser storage is full", async () => {
    using voice = dictation(() => transcript());
    using _storage = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    using _console = vi.spyOn(console, "error").mockImplementation(() => {});
    const { state, voiceTarget } = draft("never");
    await voice.record(voiceTarget);
    await voice.session.stop();
    await voice.settled();
    expect(voice.session.state.phase).toBe("idle");
    expect(state.text).toBe("Hallo Welt.");
    using _toast = vi.spyOn(toastManager, "add");
    using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    await copyWindowVoiceReport();
    expect(write.mock.calls[0]![0]).toContain("request-1");
  });
});
