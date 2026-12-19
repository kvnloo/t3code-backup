import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { useComposerDraftStore, type DraftId } from "../composerDraftStore";
import type { AppRouter } from "../router";
import { useUiStateStore } from "../uiStateStore";

let activeRouter: AppRouter | null = null;

export function setWebPriorityRouter(router: AppRouter): void {
  activeRouter = router;
}

function readInitialWebPriorityEnvironment(): string | null {
  const params = (activeRouter?.matchRoutes(activeRouter.state.location).at(-1)?.params ??
    {}) as Readonly<Record<string, unknown>>;
  const draftId = typeof params.draftId === "string" ? (params.draftId as DraftId) : null;
  const routeId =
    params.environmentId ??
    params.viaEnvironmentId ??
    (draftId && useComposerDraftStore.getState().getDraftSession(draftId)?.environmentId);
  if (typeof routeId === "string" && routeId.length > 0) return routeId;
  let latest: readonly [string, number] | null = null;
  for (const [key, atText] of Object.entries(useUiStateStore.getState().threadLastVisitedAtById)) {
    const ref = parseScopedThreadKey(key);
    const at = Date.parse(atText);
    if (ref !== null && Number.isFinite(at) && (latest === null || at > latest[1])) {
      latest = [ref.environmentId, at];
    }
  }
  return latest?.[0] ?? null;
}

export const layerInitialWebPriorityEnvironment = Layer.succeed(
  EnvironmentRegistry.InitialPriorityEnvironment,
  Effect.sync(readInitialWebPriorityEnvironment),
);
