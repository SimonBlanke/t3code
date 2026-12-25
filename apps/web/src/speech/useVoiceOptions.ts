import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import {
  getEnvironmentSpeechModels,
  getEnvironmentSpeechStatus,
  speechModelDownloadErrorDetail,
} from "@t3tools/client-runtime/voice-input";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { VoiceAutoSend } from "@t3tools/contracts/settings";
import type { EnvironmentSpeechModel, EnvironmentSpeechStatus } from "@t3tools/contracts/speech";
import * as Option from "effect/Option";
import { msg, useGT, useMessages, type Msg } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { toastManager } from "../components/ui/toast";
import { useStableCallback } from "../hooks/useStableCallback";
import { useEnvironmentScope, usePreparedConnection } from "../state/session";
import {
  listAudioInputs,
  updateMicrophoneOrder,
  type BrowserMicrophone,
} from "./browserMicrophones";
import { rememberMicrophones } from "./microphoneOrder";
import { runEnvironmentSpeech } from "./runEnvironmentSpeech";
import type { useVoiceTranscriptionDestination } from "./useEnvironmentSpeechInput";

export const AUTO_SEND_MODES: Record<VoiceAutoSend, { label: string | Msg; hint: string }> = {
  always: {
    label: msg({ context: "send dictation automatically" })`Always`,
    hint: msg("Send even if the transcript may be missing words"),
  },
  "when-complete": {
    label: msg({ context: "send dictation automatically" })`Automatic`,
    hint: msg("Keep the text for review if it may be missing words"),
  },
  never: {
    label: msg({ context: "send dictation automatically" })`Never`,
    hint: msg("Send only ends the recording, and the text waits for review"),
  },
};

export function useVoiceModelConnection(
  destination: ReturnType<typeof useVoiceTranscriptionDestination>,
) {
  // Before the first mic press picks it, the same-machine environment is what dictation will use.
  const localDefaultPrepared = Option.getOrNull(
    usePreparedConnection(destination.localDefaultEnvironmentId ?? null),
  );
  return destination.cloudProvider ? null : (destination.prepared ?? localDefaultPrepared);
}

export function useVoiceMicrophones() {
  const [microphones, setMicrophones] = useState<BrowserMicrophone[]>([]);
  const [failed, setFailed] = useState(false);
  const microphoneRefreshId = useRef(0);
  const refreshMicrophones = useStableCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) {
      setFailed(true);
      return;
    }
    const requestId = ++microphoneRefreshId.current;
    const devices = await listAudioInputs().catch(() => null);
    if (requestId !== microphoneRefreshId.current) return;
    setFailed(devices === null);
    if (devices === null) {
      setMicrophones([]);
      return;
    }
    setMicrophones(devices);
    updateMicrophoneOrder((order) => rememberMicrophones(order, devices));
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to microphone device changes while the picker is mounted
  useEffect(() => {
    queueMicrotask(() => void refreshMicrophones());
    const mediaDevices = navigator.mediaDevices;
    if (!mediaDevices?.addEventListener) return;
    const onChange = () => void refreshMicrophones();
    mediaDevices.addEventListener("devicechange", onChange);
    return () => mediaDevices.removeEventListener("devicechange", onChange);
  }, [refreshMicrophones]);

  return { microphones, refreshMicrophones, failed };
}

export function useVoiceModels(prepared: PreparedConnection | null, surface: "settings" | "card") {
  const m = useMessages();
  const gt = useGT();
  const canManage = useEnvironmentScope(prepared?.environmentId ?? null, AuthSettingsWriteScope);
  const [models, setModels] = useState<readonly EnvironmentSpeechModel[]>([]);
  const [status, setStatus] = useState<EnvironmentSpeechStatus | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [requestedDownload, setRequestedDownload] = useState<string | null>(null);
  const [actionConnection, setActionConnection] = useState(prepared);
  if (actionConnection !== prepared) {
    setActionConnection(prepared);
    setBusy(false);
    setRequestedDownload(null);
    setModels([]);
    setStatus(null);
    setLoadFailed(false);
  }
  const epoch = useRef(0);
  const refreshRevision = useRef(0);
  const refresh = useStableCallback(
    async (connection: PreparedConnection, mode: "foreground" | "progress") => {
      const current = epoch.current;
      const revision = ++refreshRevision.current;
      try {
        const [nextStatus, nextModels] = await Promise.all([
          runEnvironmentSpeech(getEnvironmentSpeechStatus(connection)),
          runEnvironmentSpeech(
            getEnvironmentSpeechModels(connection, surface === "settings" && mode === "foreground"),
          ),
        ]);
        if (current !== epoch.current || revision !== refreshRevision.current) return;
        setLoadFailed(false);
        setStatus(nextStatus);
        setModels((previous) => {
          if (mode === "foreground") return nextModels.models;
          const benchmarks = new Map(previous.map((model) => [model.id, model.benchmark]));
          return nextModels.models.map((model) => {
            const benchmark = benchmarks.get(model.id);
            return benchmark ? { ...model, benchmark } : model;
          });
        });
      } catch (error) {
        if (current !== epoch.current || revision !== refreshRevision.current) return;
        setLoadFailed(true);
        if (surface === "card" || mode === "progress") return;
        toastManager.add({
          type: "error",
          title: gt`Could not load transcription models`,
          description:
            error instanceof Error
              ? (thrownErrorMessage(error, m) ?? error.message)
              : String(error),
        });
      }
    },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the environment's model catalog when its connection becomes available
  useEffect(() => {
    epoch.current += 1;
    if (prepared) void refresh(prepared, "foreground");
    return () => {
      epoch.current += 1;
    };
  }, [prepared, refresh]);
  const downloading =
    requestedDownload !== null ||
    models.some((model) => model.state === "downloading" || model.state === "verifying");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls progress while a local request or the environment reports an active download
  useEffect(() => {
    if (!prepared || !downloading) return;
    let cancelled = false;
    let timer: number | undefined;
    const poll = async () => {
      await refresh(prepared, "progress");
      if (!cancelled) timer = window.setTimeout(() => void poll(), 1_000);
    };
    void poll();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [downloading, prepared, refresh]);

  const run = async (label: string, work: () => Promise<unknown>, downloadId?: string) => {
    if (!prepared || !canManage) return;
    const current = epoch.current;
    if (downloadId) setRequestedDownload(downloadId);
    else setBusy(true);
    try {
      await work();
    } catch (error) {
      if (current === epoch.current)
        toastManager.add({
          type: "error",
          title: label,
          description:
            error instanceof Error
              ? (thrownErrorMessage(error, m) ?? error.message)
              : String(error),
          ...(speechModelDownloadErrorDetail(error) !== undefined
            ? { data: { fullDescription: true } }
            : {}),
        });
    }
    if (current === epoch.current) {
      if (downloadId) setRequestedDownload(null);
      else setBusy(false);
      await refresh(prepared, "foreground");
    }
  };
  return {
    models,
    status,
    loadFailed,
    reload: () => {
      if (prepared) void refresh(prepared, "foreground");
    },
    loading: prepared !== null && status === null && !loadFailed,
    run,
    controlsDisabled: busy || downloading || !canManage,
    canCancel: canManage && !busy,
    requestedDownload,
  };
}
