import { useAtomValue } from "@effect/atom-react";
import {
  type DeviceHubAccess,
  resolveDeviceHubAccess,
  withDeviceHubQuery,
} from "@t3tools/client-runtime/state/deviceHubAccess";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSession } from "./session";

const SURFACE_MEDIA_BASE_PATH = "/api/surface-media";
const ACCESS_RETRY_INTERVAL_MS = 10_000;

const surfaceMediaAccessAtom = Atom.family((environmentId: EnvironmentId) =>
  connectionAtomRuntime
    .atom((get) => {
      const prepared = Option.getOrNull(
        get(environmentSession.preparedConnectionValueAtom(environmentId)),
      );
      if (prepared === null) return Effect.never;
      return resolveDeviceHubAccess({ prepared, hubBasePath: SURFACE_MEDIA_BASE_PATH });
    })
    .pipe(Atom.setIdleTTL(60_000), Atom.withLabel(`surface-media-access:${environmentId}`)),
);

const retryingSurfaceMediaAccessAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const access = surfaceMediaAccessAtom(environmentId);
    const result = get(access);
    if (AsyncResult.isFailure(result)) {
      const timer = setTimeout(() => get.refresh(access), ACCESS_RETRY_INTERVAL_MS);
      get.addFinalizer(() => clearTimeout(timer));
    }
    return result;
  }),
);

export function useSurfaceMediaAccess(
  environmentId: EnvironmentId,
  options?: { readonly retry?: boolean },
): DeviceHubAccess | null {
  const result = useAtomValue(
    options?.retry
      ? retryingSurfaceMediaAccessAtom(environmentId)
      : surfaceMediaAccessAtom(environmentId),
  );
  return AsyncResult.isSuccess(result) ? result.value : null;
}

export function refreshSurfaceMediaAccess(environmentId: EnvironmentId): void {
  appAtomRegistry.refresh(surfaceMediaAccessAtom(environmentId));
}

export function buildSurfaceMediaStreamUrl(access: DeviceHubAccess, streamId: string): string {
  const base = withDeviceHubQuery(`${access.httpBase}/stream`, access);
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}streamId=${encodeURIComponent(streamId)}`;
}

export function buildSurfaceMediaInputUrl(access: DeviceHubAccess, streamId: string): string {
  const base = withDeviceHubQuery(`${access.wsBase}/input`, access);
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}streamId=${encodeURIComponent(streamId)}`;
}
