import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { CLOUD_SPEECH_LABELS, CloudSpeechProvider } from "@t3tools/contracts/speech";
import { T, useGT, Var } from "gt-react";
import {
  ChevronDownIcon,
  KeyRoundIcon,
  LaptopIcon,
  MonitorIcon,
  MicOffIcon,
  ServerIcon,
} from "lucide-react";
import { useState } from "react";
import { chooseAudioDestination } from "../../speech/voiceConsent";
import {
  APPLE_SPEECH_LABEL,
  type useVoiceTranscriptionDestination,
} from "../../speech/useEnvironmentSpeechInput";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import { Button } from "../ui/button";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { CloudVoiceConfiguration } from "./CloudVoiceConfiguration";
import { SpeechProviderIcon as CloudSpeechLogo } from "./SpeechProviderIcon";

const OFF = "off";
const UNSET = "unset";
const DEVICE = "device";

export function useVoiceDestinationPicker(
  destination: ReturnType<typeof useVoiceTranscriptionDestination>,
  appleSpeechAvailable: boolean,
  { compact = false, disabled = false }: { compact?: boolean; disabled?: boolean } = {},
) {
  const gt = useGT();
  const appleSpeechLabel = appleSpeechAvailable
    ? APPLE_SPEECH_LABEL
    : gt`Apple Speech (unavailable)`;
  const canManageKey = useEnvironmentScope(destination.environmentId, AuthSettingsWriteScope);
  const [pendingCloud, setPendingCloud] = useState<{
    provider: CloudSpeechProvider;
    environmentId: EnvironmentId;
  } | null>(null);
  const { environments } = useEnvironments();
  const environmentChoices = environments.map((environment) => ({
    environment,
    value: JSON.stringify(["environment", environment.environmentId]),
  }));
  const cloudGroups = environments
    .filter(
      (environment) => environment.serverConfig?.environment.capabilities.cloudVoiceTranscription,
    )
    .map((environment) => ({
      environment,
      choices: CloudSpeechProvider.literals.map((provider) => ({
        environment,
        provider,
        value: JSON.stringify(["cloud", environment.environmentId, provider]),
      })),
    }));
  const cloudChoices = cloudGroups.flatMap((group) => group.choices);
  const destinationValue = destination.device
    ? DEVICE
    : destination.cloudProvider
      ? JSON.stringify(["cloud", destination.environmentId, destination.cloudProvider])
      : destination.environmentId
        ? JSON.stringify(["environment", destination.environmentId])
        : destination.offerFirstRunSetup
          ? UNSET
          : OFF;
  const cloudEnvironment = environments.find(
    (env) => env.environmentId === pendingCloud?.environmentId,
  );
  const manageLabel = gt`Manage key`;
  const chosenEnvironment = environments.find(
    (environment) => environment.environmentId === destination.environmentId,
  );
  const chosenUnsupported =
    !destination.cloudProvider &&
    chosenEnvironment?.serverConfig != null &&
    chosenEnvironment.serverConfig.environment.capabilities.voiceTranscription !== true;
  const localDefaultEnvironment = environments.find(
    (environment) => environment.environmentId === destination.localDefaultEnvironmentId,
  );

  const description =
    destination.environmentId && chosenUnsupported
      ? gt`${{ label: chosenEnvironment.label }} can’t transcribe audio locally. Choose another destination.`
      : destinationValue === UNSET && localDefaultEnvironment
        ? gt`Your first dictation uses ${{ label: localDefaultEnvironment.label }}, so audio stays on this computer.`
        : gt`Where your speech is turned into text.`;
  const control = (
    <>
      <div className="flex w-full min-w-0 items-center gap-1.5 @min-[32rem]/settings-row:w-auto">
        <Select
          disabled={disabled}
          value={destinationValue}
          onValueChange={(value) => {
            if (!value) return;
            const cloud = cloudChoices.find((choice) => choice.value === value);
            if (cloud) {
              setPendingCloud({
                environmentId: cloud.environment.environmentId,
                provider: cloud.provider,
              });
              return;
            }
            setPendingCloud(null);
            const chosen = environmentChoices.find((choice) => choice.value === value);
            if (value === OFF) chooseAudioDestination(null);
            else if (value === DEVICE) chooseAudioDestination({ kind: "device" });
            else if (chosen)
              chooseAudioDestination({
                kind: "environment",
                environmentId: chosen.environment.environmentId,
              });
          }}
        >
          {compact ? (
            <SelectTrigger
              variant="ghost"
              size="sm"
              aria-label={gt({ context: "voice transcription destination" })`Source`}
              className="w-full min-w-0"
              icon={<ChevronDownIcon className="size-4" />}
            >
              <ServerIcon aria-hidden className="me-1 size-4" />
              <span className="shrink-0 text-xs">{gt({
                context: "voice transcription destination",
              })`Source`}</span>
              <SelectValue className="text-right">
                <span className="text-sm font-medium text-foreground/80">
                  {destination.device
                    ? appleSpeechLabel
                    : (destination.label ??
                      localDefaultEnvironment?.label ??
                      (destination.environmentId
                        ? gt`Chosen environment (unavailable)`
                        : destination.offerFirstRunSetup
                          ? gt`Not set`
                          : gt`Off`))}
                </span>
              </SelectValue>
            </SelectTrigger>
          ) : (
            <SelectTrigger
              size="sm"
              aria-label={gt`Transcribe with`}
              className="min-w-0 @min-[32rem]/settings-row:w-auto @min-[32rem]/settings-row:max-w-72"
            >
              <SelectValue>
                <span className="flex min-w-0 items-center gap-2">
                  {destination.device ? (
                    <LaptopIcon aria-hidden className="size-4" />
                  ) : destination.cloudProvider ? (
                    <CloudSpeechLogo provider={destination.cloudProvider} />
                  ) : destination.environmentId ||
                    (destinationValue === UNSET && localDefaultEnvironment) ? (
                    <MonitorIcon aria-hidden className="size-4" />
                  ) : (
                    <MicOffIcon aria-hidden className="size-4" />
                  )}
                  <span className="truncate">
                    {destination.device ? (
                      appleSpeechLabel
                    ) : destination.cloudProvider ? (
                      <T>
                        <Var>{CLOUD_SPEECH_LABELS[destination.cloudProvider]}</Var>
                        <span className="text-muted-foreground">
                          {" "}
                          via <Var>{chosenEnvironment?.label ?? gt`unavailable environment`}</Var>
                        </span>
                      </T>
                    ) : destination.environmentId ? (
                      (chosenEnvironment?.label ?? gt`Chosen environment (unavailable)`)
                    ) : destinationValue === UNSET && localDefaultEnvironment ? (
                      localDefaultEnvironment.label
                    ) : destination.offerFirstRunSetup ? (
                      gt`Not set`
                    ) : (
                      gt`Off`
                    )}
                  </span>
                </span>
              </SelectValue>
            </SelectTrigger>
          )}
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem value={OFF}>
              <span className="flex items-center gap-2">
                <MicOffIcon aria-hidden className="size-4" />
                <T>Off</T>
              </span>
            </SelectItem>
            {(appleSpeechAvailable || destination.device) && (
              <SelectGroup>
                <SelectGroupLabel>
                  <T>On this Mac</T>
                </SelectGroupLabel>
                <SelectItem value={DEVICE}>
                  <span className="flex items-center gap-2">
                    <LaptopIcon aria-hidden className="size-4" />
                    {appleSpeechLabel}
                  </span>
                </SelectItem>
              </SelectGroup>
            )}
            {environmentChoices.length > 0 && (
              <SelectGroup>
                <SelectGroupLabel>
                  <T>On an environment</T>
                </SelectGroupLabel>
                {environmentChoices.map(({ environment, value }) => (
                  <SelectItem key={value} value={value}>
                    <span className="flex items-center gap-2">
                      <MonitorIcon aria-hidden className="size-4" />
                      {environment.label}
                    </span>
                  </SelectItem>
                ))}
              </SelectGroup>
            )}
            {cloudGroups.map(({ environment, choices }) => (
              <SelectGroup key={environment.environmentId}>
                <SelectGroupLabel>
                  <T>
                    Cloud via <Var>{environment.label}</Var>
                  </T>
                </SelectGroupLabel>
                {choices.map(({ value, provider }) => (
                  <SelectItem
                    key={value}
                    value={value}
                    aria-label={gt`${{ provider: CLOUD_SPEECH_LABELS[provider] }} via ${{ environment: environment.label }}`}
                  >
                    <span className="flex items-center gap-2">
                      <CloudSpeechLogo provider={provider} />
                      {CLOUD_SPEECH_LABELS[provider]}
                    </span>
                  </SelectItem>
                ))}
              </SelectGroup>
            ))}
            {destination.environmentId &&
            (!chosenEnvironment ||
              (destination.cloudProvider &&
                !cloudChoices.some((option) => option.value === destinationValue))) ? (
              <SelectItem value={destinationValue}>
                <T>Chosen environment (unavailable)</T>
              </SelectItem>
            ) : null}
          </SelectPopup>
        </Select>
        {!compact && destination.cloudProvider && chosenEnvironment && canManageKey && (
          <SharedTooltipTrigger
            render={
              <Button
                size="icon-sm"
                type="button"
                variant="ghost"
                aria-label={manageLabel}
                onClick={() => {
                  if (destination.cloudProvider)
                    setPendingCloud({
                      provider: destination.cloudProvider,
                      environmentId: chosenEnvironment.environmentId,
                    });
                }}
              >
                <KeyRoundIcon aria-hidden className="size-4" />
              </Button>
            }
            label={manageLabel}
          />
        )}
      </div>
      {pendingCloud && cloudEnvironment && (
        <CloudVoiceConfiguration
          key={JSON.stringify(pendingCloud)}
          provider={pendingCloud.provider}
          environment={cloudEnvironment}
          active={
            destination.environmentId === pendingCloud.environmentId &&
            destination.cloudProvider === pendingCloud.provider
          }
          close={() => setPendingCloud(null)}
        />
      )}
    </>
  );
  return { description, control };
}
