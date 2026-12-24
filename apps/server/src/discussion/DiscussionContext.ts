import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  DISCUSSION_CONTEXT_LIMIT,
  PrepareDiscussionError,
  repeatsDiscussionPassage,
  type PrepareDiscussionInput,
  type PrepareDiscussionResult,
} from "@t3tools/contracts/discussion";
import { isProviderAvailable, isProviderTextGenerationCapable } from "@t3tools/contracts/server";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { createModelSelection } from "@t3tools/shared/model";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { isDiscussionSonnet, supportsMedium } from "./discussionSonnet.ts";
import { readDiscussionHistory, type HistoryReader } from "./discussionHistory.ts";

export class DiscussionContext extends Context.Service<
  DiscussionContext,
  {
    readonly prepare: (
      input: PrepareDiscussionInput,
    ) => Effect.Effect<PrepareDiscussionResult, PrepareDiscussionError>;
  }
>()("t3/discussion/DiscussionContext") {}

export const make = Effect.fn("DiscussionContext.make")(function* (
  environmentId: EnvironmentId,
  threads: HistoryReader & {
    readonly homeDirectory: string;
    readonly projectRoot: (
      id: ProjectId,
    ) => Effect.Effect<string | undefined, PrepareDiscussionError>;
  },
  instances: Pick<
    ProviderInstanceRegistry.ProviderInstanceRegistry["Service"],
    "getInstance" | "listInstances"
  >,
) {
  const installation = yield* ProviderInstallationGate.ProviderInstallationGate;
  const settings = yield* ServerSettings.ServerSettingsService;
  const permits = yield* Semaphore.make(2);

  const readContext = Effect.fn("DiscussionContext.readContext")(
    function* (input: PrepareDiscussionInput) {
      const { citation } = input;
      if (citation.environmentId !== environmentId) {
        return yield* new PrepareDiscussionError({ reason: "source" });
      }
      const shell = yield* threads.getThreadShell(citation.threadId);
      if (
        !shell ||
        shell.deletedAt !== null ||
        shell.lineage.sideChat ||
        shell.lineage.relationshipToParent === "subagent" ||
        shell.delegatedFrom
      ) {
        return yield* new PrepareDiscussionError({ reason: "source" });
      }

      const summary = yield* readDiscussionHistory(
        threads,
        input,
        Effect.gen(function* () {
          return {
            cwd: shell.worktreePath ?? (yield* threads.projectRoot(shell.projectId)),
            homeDirectory: threads.homeDirectory,
          };
        }),
      );
      if (!summary) return yield* new PrepareDiscussionError({ reason: "source" });
      return { ...summary, shell };
    },
    Effect.mapError((error) =>
      error._tag === "PrepareDiscussionError"
        ? error
        : new PrepareDiscussionError({ reason: "history" }),
    ),
  );

  const prepare = Effect.fn("DiscussionContext.prepare")(
    function* (input: PrepareDiscussionInput) {
      const { prompt, partialHistory, modelSelection, shell } = yield* readContext(input);
      const config = yield* settings.getSettings.pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("Cannot read discussion provider settings", { error: cause._tag }),
        ),
        Effect.mapError(() => new PrepareDiscussionError({ reason: "provider" })),
      );
      const accounts = (yield* instances.listInstances).filter(
        (candidate) =>
          candidate.driverKind === "claudeAgent" &&
          resolveProjectProviderInstanceEnabled(config, shell.projectId, candidate.instanceId),
      );
      const account =
        accounts.find((candidate) => candidate.instanceId === "claudeAgent") ??
        (accounts.length === 1 ? accounts[0] : undefined);
      if (!account)
        return yield* new PrepareDiscussionError({
          reason: accounts.length > 1 ? "ambiguous" : "provider",
        });
      const instanceId = account.instanceId;
      // TextGeneration can switch providers when a model is unavailable. A transcript must stay on the selected Claude account.
      const { context: generated } = yield* installation.execute(
        instanceId,
        Effect.gen(function* () {
          const instance = yield* instances.getInstance(instanceId);
          if (instance !== account || !instance.textGeneration.generateDiscussionContext) {
            return yield* new PrepareDiscussionError({ reason: "provider" });
          }
          const provider = yield* instance.snapshot.getSnapshot;
          const sonnet = provider.models.find(isDiscussionSonnet);
          if (
            !sonnet ||
            !provider.enabled ||
            !provider.installed ||
            !isProviderAvailable(provider) ||
            !isProviderTextGenerationCapable(provider) ||
            provider.status === "error" ||
            provider.auth.status === "unauthenticated"
          ) {
            return yield* new PrepareDiscussionError({ reason: "provider" });
          }
          if (!supportsMedium(sonnet)) {
            return yield* new PrepareDiscussionError({ reason: "effort" });
          }
          return yield* instance.textGeneration
            .generateDiscussionContext({
              prompt,
              modelSelection: createModelSelection(instanceId, sonnet.slug, [
                { id: "effort", value: "medium" },
              ]),
            })
            .pipe(
              Effect.tapError((cause) =>
                Effect.logWarning("Discussion summary failed", {
                  operation: cause.operation,
                  instanceId,
                }),
              ),
              Effect.mapError(() => new PrepareDiscussionError({ reason: "generation" })),
            );
        }),
      );
      const context = generated.trim();
      if (!context || context.length > DISCUSSION_CONTEXT_LIMIT)
        return yield* new PrepareDiscussionError({ reason: "generation" });
      if (
        input.mode === "second-opinion" &&
        repeatsDiscussionPassage(context, input.citation.text)
      ) {
        return yield* new PrepareDiscussionError({ reason: "disclosure" });
      }
      return { context, partialHistory, modelSelection };
    },
    Effect.timeoutOrElse({
      duration: "90 seconds",
      orElse: () => Effect.fail(new PrepareDiscussionError({ reason: "timeout" })),
    }),
    permits.withPermitsIfAvailable(1),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.fail(new PrepareDiscussionError({ reason: "busy" })),
        onSome: Effect.succeed,
      }),
    ),
  );
  return DiscussionContext.of({ prepare });
});

export const layer = Layer.effect(
  DiscussionContext,
  Effect.gen(function* () {
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const projects = yield* ProjectService.ProjectService;
    return yield* make(
      yield* environment.getEnvironmentId,
      {
        homeDirectory: yield* HostProcess.HomeDirectory,
        projectRoot: (id) =>
          projects.getById(id).pipe(
            Effect.map((project) => Option.getOrUndefined(project)?.workspaceRoot),
            Effect.tapError((cause) =>
              Effect.logWarning("Cannot read discussion project path", { error: cause._tag }),
            ),
            Effect.mapError(() => new PrepareDiscussionError({ reason: "history" })),
          ),
        getThreadShell: threads.getThreadShell,
        getTimelinePage: threads.getTimelinePage,
        throughRun: Effect.fn("DiscussionContext.throughRun")(function* (threadId, throughRunId) {
          const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], { throughRunId });
          const fresh = runs.filter((run) => run.freshContext).map((run) => run.id);
          const { turnItems } =
            fresh.length === 0
              ? { turnItems: [] }
              : yield* threads.getThreadRecords(threadId, ["turnItems"], {
                  turnItemTypes: ["user_message"],
                  turnItemRunIds: fresh,
                });
          return { runs, turnItems };
        }),
      },
      yield* ProviderInstanceRegistry.ProviderInstanceRegistry,
    );
  }),
);
