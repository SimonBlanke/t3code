import { selectEnvironmentSpeechModel } from "@t3tools/client-runtime/voice-input";
import type { VoiceAutoSend } from "@t3tools/contracts/settings";
import {
  CLOUD_SPEECH_LABELS,
  DEFAULT_OPENROUTER_TRANSCRIPTION_MODEL,
} from "@t3tools/contracts/speech";
import { STT_SERVICE_MODEL_ID } from "@t3tools/contracts/sttService";
import { T, useGT, useMessages } from "gt-react";
import { BoxIcon, MicIcon, RefreshCwIcon } from "lucide-react";
import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { updateMicrophoneOrder } from "../../speech/browserMicrophones";
import {
  microphoneOrder,
  preferredMicrophone,
  preferMicrophone,
  isSystemDefaultDeviceId,
} from "../../speech/microphoneOrder";
import { runEnvironmentSpeech } from "../../speech/runEnvironmentSpeech";
import { useAppleSpeechLocales } from "../../speech/appleSpeech";
import {
  APPLE_SPEECH_LABEL,
  type useVoiceTranscriptionDestination,
} from "../../speech/useEnvironmentSpeechInput";
import {
  AUTO_SEND_MODES,
  useVoiceMicrophones,
  useVoiceModels,
  useVoiceModelConnection,
} from "../../speech/useVoiceOptions";
import { OpenRouterDictationModel } from "../settings/CloudVoiceConfiguration";
import { useVoiceDestinationPicker } from "../settings/VoiceDestinationPicker";
import {
  Menu,
  MenuTrigger,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
} from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "./threadDetailsPanelStyles";

type Destination = ReturnType<typeof useVoiceTranscriptionDestination>;
type Controls = { destination: Destination; disabled: boolean };

function Choice({
  title,
  Icon,
  label,
  value,
  items,
  onChange,
  disabled,
  onOpen,
}: {
  title: string;
  Icon: typeof MicIcon;
  label: string;
  value: string;
  items: ReadonlyArray<{ id: string; name: string; description?: string }>;
  onChange: (value: string) => void;
  disabled: boolean;
  onOpen?: () => void;
}) {
  return (
    <Menu
      onOpenChange={(open) => {
        if (open) onOpen?.();
      }}
    >
      <MenuTrigger
        disabled={disabled || items.length === 0}
        render={<ThreadDetailsControl part="select" aria-label={title} aria-description={label} />}
      >
        <Icon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
        <span className="shrink-0 text-xs font-normal text-muted-foreground">{title}</span>
        <span className="ms-auto min-w-0 truncate">{label}</span>
      </MenuTrigger>
      <MenuPopup align="end" aria-label={title} className="max-w-72">
        <MenuRadioGroup value={value} onValueChange={onChange}>
          {items.map((item) => (
            <MenuRadioItem value={item.id} key={item.id} closeOnClick>
              <span className="flex items-center gap-2">
                <span className="min-w-0 flex-1 wrap-anywhere">
                  {item.name}
                  {item.description && (
                    <span className="block text-xs text-muted-foreground">{item.description}</span>
                  )}
                </span>
                <MenuRadioItemIndicator />
              </span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}

function Retry({
  disabled,
  retry,
  label,
}: {
  disabled: boolean;
  retry: () => void;
  label: string;
}) {
  return (
    <ThreadDetailsControl disabled={disabled} onClick={retry}>
      <RefreshCwIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
      {label}
    </ThreadDetailsControl>
  );
}

function VoiceModel({ destination, disabled }: Controls) {
  const gt = useGT();
  const prepared = useVoiceModelConnection(destination);
  const catalog = useVoiceModels(prepared, "card");
  const { status, models, controlsDisabled, run } = catalog;
  if (destination.cloudProvider === "openrouter" && destination.environmentId) {
    return (
      <div className="px-2.5 py-1">
        <OpenRouterDictationModel
          environmentId={destination.environmentId}
          model={destination.cloudModel ?? DEFAULT_OPENROUTER_TRANSCRIPTION_MODEL}
          disabled={disabled}
        />
      </div>
    );
  }
  if (catalog.loadFailed)
    return <Retry disabled={disabled} retry={catalog.reload} label={gt`Retry loading models`} />;
  const installed = models.filter((model) => model.state === "installed");
  const active = models.find((model) => model.active);
  const label = destination.device
    ? APPLE_SPEECH_LABEL
    : destination.cloudProvider
      ? CLOUD_SPEECH_LABELS[destination.cloudProvider]
      : catalog.loading
        ? gt`Loading…`
        : status?.supported
          ? status.state === "missing-model"
            ? gt`Not downloaded`
            : status.modelId === STT_SERVICE_MODEL_ID
              ? "STT · Voxtral"
              : status.model
          : destination.environmentId
            ? gt`Unavailable`
            : gt`Off`;
  return (
    <Choice
      title={gt({ context: "speech-to-text model setting" })`Model`}
      Icon={BoxIcon}
      disabled={disabled || !prepared || controlsDisabled || !status?.supported}
      label={label}
      value={active?.id ?? ""}
      items={installed.map((model) =>
        model.id === STT_SERVICE_MODEL_ID
          ? {
              id: model.id,
              name: model.name,
              description: gt`Audio goes to Mistral and text to OpenAI.`,
            }
          : { id: model.id, name: model.name },
      )}
      onOpen={catalog.reload}
      onChange={(id) => {
        if (!prepared || id === active?.id || !installed.some((model) => model.id === id)) return;
        void run(gt`Could not select the model`, () =>
          runEnvironmentSpeech(selectEnvironmentSpeechModel(prepared, id)),
        );
      }}
    />
  );
}

function Microphone({ disabled }: { disabled: boolean }) {
  const gt = useGT();
  const { microphones, refreshMicrophones, failed } = useVoiceMicrophones();
  const order = microphoneOrder(useClientSettings());
  const mic = preferredMicrophone(order, microphones);
  const system = gt`System default`;
  if (failed)
    return (
      <Retry
        disabled={disabled}
        retry={() => void refreshMicrophones()}
        label={gt`Retry loading microphones`}
      />
    );
  const items = [
    { id: "default", name: system },
    ...microphones
      .filter((device) => !isSystemDefaultDeviceId(device.deviceId))
      .map((device, index) => ({
        id: device.deviceId,
        name: device.label || gt`Microphone ${{ number: index + 1 }}`,
      })),
  ];
  const selected = mic.kind === "device" ? mic.deviceId : "default";
  return (
    <Choice
      title={gt`Microphone`}
      Icon={MicIcon}
      disabled={disabled}
      label={
        items.find((item) => item.id === selected)?.name ??
        (mic.kind === "device" ? mic.label : system)
      }
      value={selected}
      items={items}
      onOpen={() => void refreshMicrophones()}
      onChange={(id) => {
        const item = items.find((entry) => entry.id === id);
        if (item)
          updateMicrophoneOrder((current) =>
            preferMicrophone(
              current,
              id === "default"
                ? { kind: "default" }
                : { kind: "device", deviceId: id, label: item.name },
            ),
          );
      }}
    />
  );
}

export function VoiceCardSettings({ destination, disabled }: Controls) {
  const gt = useGT();
  const m = useMessages();
  const mode = useClientSettings((settings) => settings.voiceAutoSend);
  const picker = useVoiceDestinationPicker(destination, useAppleSpeechLocales().length > 0, {
    compact: true,
    disabled,
  });
  const labels: Record<VoiceAutoSend, string> = {
    always: gt`On`,
    "when-complete": m(AUTO_SEND_MODES["when-complete"].label),
    never: gt`Off`,
  };
  return (
    <ThreadDetailsSection headingId="voice-settings" title={gt`Voice settings`} showHeading={false}>
      <div className="flex flex-col">
        {picker.control}
        <VoiceModel destination={destination} disabled={disabled} />
        <Microphone disabled={disabled} />
        <div className="space-y-2 px-2.5 pt-2 pb-1">
          <h4 className="text-xs text-muted-foreground">
            <T>Send automatically</T>
          </h4>
          <ToggleGroup
            aria-label={gt`Send dictation automatically`}
            className="w-full"
            variant="segmented"
            value={[mode]}
            disabled={disabled}
            onValueChange={(values) => {
              const [next] = values;
              if (next && Object.hasOwn(labels, next))
                void updateClientSettings({ voiceAutoSend: next as VoiceAutoSend });
            }}
          >
            {(["always", "when-complete", "never"] as const).map((value) => {
              const hint = gt`When you press Send while recording: ${{ behavior: m(AUTO_SEND_MODES[value].hint) }}.`;
              return (
                <SharedTooltipTrigger
                  key={value}
                  label={hint}
                  render={
                    <Toggle value={value} className="grow" aria-description={hint}>
                      {labels[value]}
                    </Toggle>
                  }
                />
              );
            })}
          </ToggleGroup>
        </div>
      </div>
    </ThreadDetailsSection>
  );
}
