import type { ServerProviderModel } from "@t3tools/contracts/server";
import * as Predicate from "effect/Predicate";
import {
  type ClaudeModelCatalog,
  CLAUDE_EFFORT_LEVELS,
  resolveClaudeModelSettingsKey,
} from "../provider/ClaudeModelCatalog.ts";

export function isDiscussionSonnet(model: ServerProviderModel) {
  return (
    !model.isCustom &&
    model.supportsTextGeneration !== false &&
    (model.aliases?.includes("sonnet") || model.slug === "sonnet")
  );
}

export function supportsMedium(model: ServerProviderModel) {
  const effort = model.capabilities?.optionDescriptors?.find((option) => option.id === "effort");
  const medium =
    effort?.type === "select" && effort.options.find((option) => option.id === "medium");
  return Boolean(medium && !medium.label.includes("(capped to "));
}

// The CLI can silently clamp --effort. A model override replaces only its own source's cap.
export function permitsMedium(
  catalog: ClaudeModelCatalog,
  slug: string,
  settings: Record<string, unknown> | undefined,
) {
  const allows = (cap: unknown) =>
    cap === undefined || CLAUDE_EFFORT_LEVELS.some((value) => value === cap && value !== "low");
  const models = settings?.modelSettings;
  if (models === undefined) return allows(settings?.maxEffortLevel);
  if (!Predicate.isObject(models) || Array.isArray(models)) return false;
  let overridden = false;
  for (const [key, config] of Object.entries(models)) {
    if (resolveClaudeModelSettingsKey(catalog, key) !== slug) continue;
    if (!Predicate.isObject(config) || Array.isArray(config) || !allows(config.maxEffortLevel))
      return false;
    if (config.maxEffortLevel !== undefined) overridden = true;
  }
  return overridden || allows(settings?.maxEffortLevel);
}
