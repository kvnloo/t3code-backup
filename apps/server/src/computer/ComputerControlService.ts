import * as NodeModule from "node:module";
import * as NodeZlib from "node:zlib";
import {
  type ComputerActionItem,
  type ComputerApprovalDecision,
  type ComputerApprovalRequest,
  type ComputerCaptureDiagnostic,
  ComputerControlError,
  type ComputerControlInput,
  type ComputerControlState,
  type ComputerElement,
  type ComputerEvent,
  type ComputerInputEvent,
  type ComputerStateSnapshot,
  type ComputerWindow,
  type CuaApplication,
  type ProjectId,
  type RuntimeMode,
  type SurfaceAccessTier,
  type ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as CuaSdk from "@trycua/cua-driver";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as CuaDriver from "../cua/CuaDriver.ts";
import { SessionControl } from "../preview/SessionControl.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SurfaceMediaHub from "../surface/SurfaceMediaHub.ts";
import * as SurfacePolicy from "../surface/SurfacePolicy.ts";

export const COMPUTER_MEDIA_STREAM_ID = "computer:local";
const SDK_CALL_TIMEOUT = "8 seconds";
const SDK_SHUTDOWN_TIMEOUT = "2 seconds";
const APPROVAL_TIMEOUT = "5 minutes";
const APPS_CACHE_TTL_MS = 4_000;
const WINDOWS_CACHE_TTL_MS = 1_500;
const CAPTURE_INTERVAL_MS = 500;
const MAX_BATCH_ACTIONS = 12;
const MAX_IDEMPOTENCY_ENTRIES = 64;

const LINUX_DAEMON_RE =
  /^(?:systemd|kthreadd|kworker|ksoftirqd|migration|rcu_|cpuhp|kdevtmpfs|netns|khungtaskd|oom_reaper|writeback|kcompactd|ksmd|khugepaged|kintegrityd|kblockd|blkcg_|tpm_dev|ata_sff|md|edac-|devfreq|watchdogd|irq\/|scsi_|dm_|jbd2|ext4-|dbus-|pipewire|wireplumber|pulseaudio|gvfs|xdg-|at-spi|ibus-|fcitx|gnome-shell-calendar|evolution-|tracker-|goa-|gsd-|dconf-|polkit|gcr-|ssh-agent|gpg-agent|chrome_crashpad|crashpad_handler|chrome-headless|headless_shell|node|bun|python|bash|sh|zsh|fish|tmux|screen|sshd|cron|udevd|journald|logind|resolved|timesyncd|networkd|avahi|cupsd|dockerd|containerd|tailscaled|cloudflared)/i;

const KNOWN_BROWSER_APP_RE =
  /\b(?:google\s*chrome|chromium|arc|brave|microsoft\s*edge|vivaldi|opera|dia|firefox|zen\s*browser|safari)\b/i;

export const isLikelyBrowserAppName = (appName: string): boolean =>
  KNOWN_BROWSER_APP_RE.test(appName.trim());

/** Filters Linux `/proc` noise so `@App` and `computer_status` only surface real user-facing GUI apps. */
export const filterUserFacingApps = (
  apps: ReadonlyArray<CuaApplication>,
  windows: ReadonlyArray<ComputerWindow>,
  platform: NodeJS.Platform,
): ReadonlyArray<CuaApplication> => {
  const windowCounts = new Map<string, number>();
  const windowedPids = new Set<number>();
  for (const win of windows) {
    const key = win.appName.toLowerCase();
    windowCounts.set(key, (windowCounts.get(key) ?? 0) + 1);
    if (win.pid !== undefined) windowedPids.add(win.pid);
  }

  const out: CuaApplication[] = [];
  const seen = new Set<string>();

  for (const app of apps) {
    const trimmed = app.name.trim();
    if (trimmed.length === 0) continue;
    const count = windowCounts.get(trimmed.toLowerCase()) ?? 0;
    const hasWindow = count > 0 || (app.pid !== undefined && windowedPids.has(app.pid));

    if (platform === "linux" && !hasWindow) {
      if (LINUX_DAEMON_RE.test(trimmed)) continue;
      // On Linux without an active window, keep only entries backed by a desktop launcher / launchPath.
      const hasDesktopLauncher =
        app.launchPath !== undefined &&
        (app.launchPath.endsWith(".desktop") ||
          app.launchPath.includes("/applications/") ||
          app.launchPath.includes("/bin/"));
      if (!hasDesktopLauncher) continue;
    }

    const dedupeKey = (app.bundleId ?? app.launchPath ?? trimmed).toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push({
      ...app,
      running: app.running ?? app.pid !== undefined,
      windowCount: count,
    });
  }

  // Ensure any app with a visible window is included even if `listApps` missed it.
  for (const win of windows) {
    const key = (win.bundleId ?? win.appName).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      name: win.appName,
      ...(win.bundleId !== undefined ? { bundleId: win.bundleId } : {}),
      ...(win.pid !== undefined ? { pid: win.pid } : {}),
      running: true,
      windowCount: windowCounts.get(win.appName.toLowerCase()) ?? 1,
    });
  }

  return out.sort((a, b) => {
    const aWin = (a.windowCount ?? 0) > 0 ? 1 : 0;
    const bWin = (b.windowCount ?? 0) > 0 ? 1 : 0;
    if (aWin !== bWin) return bWin - aWin;
    return a.name.localeCompare(b.name);
  });
};

/**
 * Detects 100% solid-black PNG captures returned by uncomposited X11 when a window is occluded.
 * Samples inflated IDAT scanlines so false positives on dark UIs are avoided while pure black
 * frames (all RGB bytes === 0) are reliably caught.
 */
export const detectSolidBlackPng = (bytes: Uint8Array): boolean => {
  if (bytes.byteLength < 33) return false;
  // PNG signature: 89 50 4E 47 0D 0A 1A 0A
  if (bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) {
    return false;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  const bitDepth = bytes[24];
  const colorType = bytes[25];
  if (width === 0 || height === 0 || bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
    return false;
  }
  const channels = colorType === 6 ? 4 : 3;
  const idatChunks: Uint8Array[] = [];
  let offset = 8;
  while (offset + 12 <= bytes.byteLength) {
    const length = view.getUint32(offset, false);
    const type = String.fromCharCode(
      bytes[offset + 4]!,
      bytes[offset + 5]!,
      bytes[offset + 6]!,
      bytes[offset + 7]!,
    );
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd > bytes.byteLength) break;
    if (type === "IDAT") {
      idatChunks.push(bytes.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }
  if (idatChunks.length === 0) return false;
  try {
    const compressed = Buffer.concat(idatChunks);
    const raw = NodeZlib.inflateSync(compressed);
    const stride = 1 + width * channels;
    const rowStep = Math.max(1, Math.floor(height / 32));
    const colStep = Math.max(1, Math.floor(width / 32));
    for (let y = 0; y < height; y += rowStep) {
      const rowStart = y * stride;
      if (rowStart + stride > raw.byteLength) break;
      // Only trust fast raw inspection when filter byte is 0 (None) or 1 (Sub); otherwise check non-zero RGB deltas.
      const filter = raw[rowStart];
      if (filter !== 0 && filter !== 1 && filter !== 2) return false;
      for (let x = 0; x < width; x += colStep) {
        const px = rowStart + 1 + x * channels;
        const r = raw[px] ?? 0;
        const g = raw[px + 1] ?? 0;
        const b = raw[px + 2] ?? 0;
        if (r !== 0 || g !== 0 || b !== 0) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
};

export interface ComputerCallerContext {
  readonly threadId?: ThreadId | undefined;
  readonly projectId?: ProjectId | undefined;
  readonly runtimeMode: RuntimeMode;
  readonly maxRuntimeMode?: RuntimeMode | undefined;
  readonly provenance: SurfacePolicy.SurfaceProvenance;
}

export interface ComputerSnapshotOptions {
  readonly app?: string | undefined;
  readonly windowId?: string | undefined;
  readonly query?: string | undefined;
  readonly includeImage?: boolean | undefined;
  readonly includeTree?: boolean | undefined;
  readonly maxElements?: number | undefined;
  readonly maxImageDimension?: number | undefined;
}

export interface ComputerSnapshotOutput {
  readonly target: string;
  readonly appName?: string | undefined;
  readonly windowId?: string | undefined;
  readonly windowTitle?: string | undefined;
  readonly generation: number;
  readonly width: number;
  readonly height: number;
  readonly scaleFactor: number;
  readonly elements: ReadonlyArray<ComputerElement>;
  readonly treeMarkdown?: string | undefined;
  readonly captureDiagnostic: ComputerCaptureDiagnostic;
  readonly diagnosticHint?: string | undefined;
  readonly mimeType?: string | undefined;
  readonly imageBase64?: string | undefined;
  readonly capturedAt: string;
}

export interface ComputerActOptions {
  readonly actions: ReadonlyArray<ComputerActionItem>;
  readonly app?: string | undefined;
  readonly windowId?: string | undefined;
  readonly dispatch?: "background" | "foreground" | undefined;
  readonly batchId?: string | undefined;
  readonly snapshotAfter?: boolean | undefined;
}

export interface ComputerActOutput {
  readonly ok: boolean;
  readonly completedCount: number;
  readonly failedIndex?: number | undefined;
  readonly error?: string | undefined;
  readonly generation: number;
  readonly replayedFromBatchId?: boolean | undefined;
  readonly snapshot?: ComputerSnapshotOutput | undefined;
}

export interface ComputerAppOperation {
  readonly action: "list" | "launch" | "focus" | "quit";
  readonly app?: string | undefined;
  readonly windowId?: string | undefined;
}

export interface ComputerAppOutput {
  readonly ok: boolean;
  readonly detail: string;
  readonly apps?: ReadonlyArray<CuaApplication> | undefined;
  readonly windows?: ReadonlyArray<ComputerWindow> | undefined;
}

export interface ComputerHandoffOptions {
  readonly action: "pause" | "resume" | "status";
  readonly reason?: string | undefined;
}

export type CuaSdkModule = typeof CuaSdk;

export interface ComputerDriverClient {
  readonly listApps: () => Promise<ReadonlyArray<CuaApplication>>;
  readonly listWindows: () => Promise<ReadonlyArray<ComputerWindow>>;
  readonly getWindowState: (input: {
    readonly pid: number;
    readonly windowId: bigint;
    readonly query?: string | undefined;
    readonly includeAccessibilityTree: boolean;
    readonly includeScreenshot: boolean;
    readonly maxElements: number;
    readonly maxImageDimension: number;
  }) => Promise<CuaSdk.WindowStateOutput>;
  readonly getDesktopState: (input: {
    readonly maxImageDimension: number;
  }) => Promise<CuaSdk.ToolResult>;
  readonly callTool: (name: string, args: Record<string, unknown>) => Promise<CuaSdk.ToolResult>;
  readonly close: () => Promise<void>;
}

const requireSdk = NodeModule.createRequire(import.meta.url);

const loadCuaSdk = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const root of requireSdk.resolve.paths("@trycua/cua-driver") ?? []) {
    const dir = path.join(root, "@trycua", "cua-driver");
    const installed = yield* fs
      .exists(path.join(dir, "package.json"))
      .pipe(Effect.orElseSucceed(() => false));
    if (installed) {
      return yield* Effect.try({
        try: () => requireSdk(path.join(dir, "dist", "index.js")) as CuaSdkModule,
        catch: (cause) =>
          new ComputerControlError({
            code: "unavailable",
            detail: `Failed to load Cua Driver SDK: ${String(cause)}`,
          }),
      });
    }
  }
  return yield* new ComputerControlError({
    code: "unavailable",
    detail: "Cua Driver SDK is not installed in this server build.",
  });
});

const connectCuaDriverClient = (
  sdk: CuaSdkModule,
  socketPath: string,
): Effect.Effect<ComputerDriverClient, ComputerControlError> =>
  Effect.try({
    try: () => {
      const native = sdk.CuaDriver.connect(socketPath);
      return {
        listApps: async () => {
          const res = await native.listApps(sdk.ListAppsInput.new({}));
          const apps: CuaApplication[] = [];
          for (const app of res.apps) {
            const name = app.name?.trim();
            if (!name) continue;
            apps.push({
              name,
              ...(app.bundleId ? { bundleId: app.bundleId } : {}),
              ...(app.launchPath ? { launchPath: app.launchPath } : {}),
              ...(app.running && app.pid > 0 ? { pid: app.pid } : {}),
              running: Boolean(app.running),
            });
          }
          return apps;
        },
        listWindows: async () => {
          const res = await native.listWindows(sdk.ListWindowsInput.new({}));
          const windows: ComputerWindow[] = [];
          for (const win of res.windows) {
            const appName = win.appName?.trim();
            if (!appName) continue;
            windows.push({
              windowId: String(win.windowId),
              title: win.title ?? "",
              appName,
              ...(win.pid !== undefined && win.pid > 0 ? { pid: win.pid } : {}),
              bounds: {
                x: win.bounds.x,
                y: win.bounds.y,
                width: win.bounds.width,
                height: win.bounds.height,
              },
              focused: win.zIndex === 0n,
              ...(win.minimized !== undefined ? { minimized: win.minimized } : {}),
            });
          }
          return windows;
        },
        getWindowState: async (input) =>
          native.getWindowState(
            sdk.GetWindowStateInput.new({
              pid: input.pid,
              windowId: input.windowId,
              ...(input.query ? { query: input.query } : {}),
              includeAccessibilityTree: input.includeAccessibilityTree,
              includeScreenshot: input.includeScreenshot,
              maxElements: input.maxElements,
              maxImageDimension: input.maxImageDimension,
            }),
          ),
        getDesktopState: async (input) =>
          native.getDesktopState(
            sdk.GetDesktopStateInput.new({
              maxImageDimension: input.maxImageDimension,
            }),
          ),
        callTool: async (name, args) => native.callTool(name, JSON.stringify(args)),
        close: async () => {
          try {
            await native.shutdown();
          } finally {
            (native as { uniffiDestroy?: () => void }).uniffiDestroy?.();
          }
        },
      } satisfies ComputerDriverClient;
    },
    catch: (cause) =>
      new ComputerControlError({
        code: "unavailable",
        detail: `Could not connect to Cua Driver daemon: ${String(cause)}`,
      }),
  });

const extractToolResultError = (result: CuaSdk.ToolResult): string | null => {
  if (!result.isError) return null;
  const text = result.text?.trim();
  return text && text.length > 0 ? text : "Cua Driver action failed.";
};

export class ComputerControlService extends Context.Service<
  ComputerControlService,
  {
    readonly snapshotState: Effect.Effect<ComputerStateSnapshot>;
    readonly events: Stream.Stream<ComputerEvent>;
    readonly installDriver: (options?: {
      readonly reinstall?: boolean | undefined;
    }) => Effect.Effect<ComputerStateSnapshot["host"]>;
    readonly listApps: Effect.Effect<ReadonlyArray<CuaApplication>>;
    readonly control: (input: ComputerControlInput) => Effect.Effect<ComputerStateSnapshot>;
    readonly resolveApproval: (input: {
      readonly approvalId: string;
      readonly decision: ComputerApprovalDecision;
    }) => Effect.Effect<void, ComputerControlError>;
    readonly takeSnapshot: (
      caller: ComputerCallerContext,
      options: ComputerSnapshotOptions,
    ) => Effect.Effect<ComputerSnapshotOutput, ComputerControlError>;
    readonly act: (
      caller: ComputerCallerContext,
      options: ComputerActOptions,
    ) => Effect.Effect<ComputerActOutput, ComputerControlError>;
    readonly appOperation: (
      caller: ComputerCallerContext,
      options: ComputerAppOperation,
    ) => Effect.Effect<ComputerAppOutput, ComputerControlError>;
    readonly handoff: (
      caller: ComputerCallerContext,
      options: ComputerHandoffOptions,
    ) => Effect.Effect<ComputerControlState, ComputerControlError>;
  }
>()("t3/computer/ComputerControlService") {}

export interface ComputerControlDependencies {
  readonly connectClient?: (
    socketPath: string,
  ) => Effect.Effect<ComputerDriverClient, ComputerControlError>;
  readonly platform?: NodeJS.Platform | undefined;
}

export const make = Effect.fn("ComputerControlService.make")(function* (
  deps: ComputerControlDependencies = {},
) {
  const driver = yield* CuaDriver.CuaDriver;
  const policy = yield* SurfacePolicy.SurfacePolicyService;
  const mediaHub = yield* SurfaceMediaHub.SurfaceMediaHub;
  const settings = yield* ServerSettings.ServerSettingsService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const services = yield* Effect.context<never>();
  const runForked = Effect.runPromiseWith(services);
  const scope = yield* Effect.scope;
  const workers = yield* Scope.fork(scope);
  const hostPlatform = yield* HostProcess.Platform;
  const platform = deps.platform ?? hostPlatform;
  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const eventsPubSub = yield* PubSub.unbounded<ComputerEvent>();
  const sdkMutex = yield* Semaphore.make(1);
  const sessionControl = new SessionControl(null);

  let controlState: ComputerControlState = {
    controller: "unclaimed",
    generation: 0,
    pausedByHandoff: false,
    updatedAt: yield* nowIso,
  };

  // Generation-bound AX element ref map: ref -> { windowId, pid, elementIndex, bounds }
  let elementRefs = new Map<
    string,
    {
      readonly generation: number;
      readonly windowId: string;
      readonly pid?: number | undefined;
      readonly elementIndex: number;
      readonly bounds?:
        | {
            readonly x: number;
            readonly y: number;
            readonly width: number;
            readonly height: number;
          }
        | undefined;
    }
  >();

  let cachedApps: { readonly at: number; readonly apps: ReadonlyArray<CuaApplication> } | null =
    null;
  let cachedWindows: {
    readonly at: number;
    readonly windows: ReadonlyArray<ComputerWindow>;
  } | null = null;
  const idempotencyCache = new Map<string, ComputerActOutput>();

  const pendingApprovals = new Map<
    string,
    {
      readonly request: ComputerApprovalRequest;
      readonly deferred: Deferred.Deferred<ComputerApprovalDecision>;
    }
  >();

  let handoffResumeDeferred: Deferred.Deferred<void> | null = null;
  let captureFiber: Fiber.Fiber<void, never> | null = null;

  const withDriverClient = <A>(
    run: (client: ComputerDriverClient) => Promise<A>,
  ): Effect.Effect<A, ComputerControlError> =>
    sdkMutex.withPermits(1)(
      Effect.gen(function* () {
        if (!(yield* driver.enabled)) {
          return yield* new ComputerControlError({
            code: "disabled",
            detail: "Computer Use is disabled. Enable it in Settings → Computer.",
          });
        }
        const config = yield* driver.acquire;
        if (Option.isNone(config) || !config.value.socketPath) {
          const status = yield* driver.status;
          return yield* new ComputerControlError({
            code: "unavailable",
            detail:
              status.failure ??
              "Cua Driver is not ready yet. Check Settings → Computer for installation status.",
          });
        }
        const client =
          deps.connectClient !== undefined
            ? yield* deps.connectClient(config.value.socketPath)
            : yield* loadCuaSdk.pipe(
                Effect.provideService(FileSystem.FileSystem, fs),
                Effect.provideService(Path.Path, path),
                Effect.flatMap((sdk) => connectCuaDriverClient(sdk, config.value.socketPath!)),
              );
        return yield* Effect.tryPromise({
          try: () => run(client),
          catch: (cause) =>
            new ComputerControlError({
              code: "unavailable",
              detail: cause instanceof Error ? cause.message : String(cause),
            }),
        }).pipe(
          Effect.timeoutOption(SDK_CALL_TIMEOUT),
          Effect.flatMap((option) =>
            Effect.fromOption(option).pipe(
              Effect.mapError(
                () =>
                  new ComputerControlError({
                    code: "timeout",
                    detail: "Cua Driver operation timed out.",
                  }),
              ),
            ),
          ),
          Effect.ensuring(
            Effect.promise(() => client.close()).pipe(
              Effect.timeoutOption(SDK_SHUTDOWN_TIMEOUT),
              Effect.ignore,
            ),
          ),
        );
      }),
    );

  const listWindowsCached = Effect.fn("ComputerControlService.listWindowsCached")(function* (
    force = false,
  ) {
    const now = yield* Clock.currentTimeMillis;
    if (!force && cachedWindows !== null && now - cachedWindows.at < WINDOWS_CACHE_TTL_MS) {
      return cachedWindows.windows;
    }
    const windows = yield* withDriverClient((client) => client.listWindows()).pipe(
      Effect.orElseSucceed((): ReadonlyArray<ComputerWindow> => []),
    );
    cachedWindows = { at: now, windows };
    return windows;
  });

  const listAppsCached = Effect.fn("ComputerControlService.listAppsCached")(function* (
    force = false,
  ) {
    const now = yield* Clock.currentTimeMillis;
    if (!force && cachedApps !== null && now - cachedApps.at < APPS_CACHE_TTL_MS) {
      return cachedApps.apps;
    }
    const [rawApps, windows] = yield* Effect.all([
      withDriverClient((client) => client.listApps()).pipe(
        Effect.orElseSucceed((): ReadonlyArray<CuaApplication> => []),
      ),
      listWindowsCached(force),
    ]);
    const filtered = filterUserFacingApps(rawApps, windows, platform);
    cachedApps = { at: now, apps: filtered };
    return filtered;
  });

  const buildSnapshotState = Effect.fn("ComputerControlService.buildSnapshotState")(function* () {
    const [enabled, host, grants, recentJournal] = yield* Effect.all([
      driver.enabled,
      driver.status,
      policy.listGrants,
      policy.recentJournal({ surface: "computer", limit: 30 }),
    ]);
    const [windows, apps] =
      enabled && host.running
        ? yield* Effect.all([listWindowsCached(false), listAppsCached(false)])
        : [[], []];
    return {
      enabled,
      host,
      control: controlState,
      windows: [...windows],
      apps: [...apps],
      pendingApprovals: Array.from(pendingApprovals.values(), (entry) => entry.request),
      grants: [...grants],
      recentJournal: [...recentJournal],
      mediaStreamPath: `/api/surface-media/stream?streamId=${encodeURIComponent(COMPUTER_MEDIA_STREAM_ID)}`,
      updatedAt: yield* nowIso,
    } satisfies ComputerStateSnapshot;
  });

  const publishSnapshot = buildSnapshotState().pipe(
    Effect.flatMap((snapshot) => PubSub.publish(eventsPubSub, { type: "snapshot", snapshot })),
    Effect.ignore,
  );

  const unsubscribeDriverStatus = driver.onStatusChange(() => {
    void runForked(publishSnapshot);
  });
  yield* Effect.addFinalizer(() => Effect.sync(unsubscribeDriverStatus));

  const updateControl = Effect.fn("ComputerControlService.updateControl")(function* (
    patch: {
      readonly controller?: ComputerControlState["controller"];
      readonly pausedByHandoff?: boolean;
      readonly handoffReason?: string | undefined;
      readonly activeThreadId?: ThreadId | undefined;
      readonly activeApp?: string | undefined;
      readonly activeWindowId?: string | undefined;
      readonly activeWindowTitle?: string | undefined;
    },
    bumpGeneration = false,
  ) {
    if (bumpGeneration) {
      elementRefs = new Map();
    }
    const nextHandoffReason =
      "handoffReason" in patch ? patch.handoffReason : controlState.handoffReason;
    const nextThreadId =
      "activeThreadId" in patch ? patch.activeThreadId : controlState.activeThreadId;
    const nextApp = "activeApp" in patch ? patch.activeApp : controlState.activeApp;
    const nextWindowId =
      "activeWindowId" in patch ? patch.activeWindowId : controlState.activeWindowId;
    const nextWindowTitle =
      "activeWindowTitle" in patch ? patch.activeWindowTitle : controlState.activeWindowTitle;
    controlState = {
      controller: patch.controller ?? controlState.controller,
      generation: bumpGeneration ? controlState.generation + 1 : controlState.generation,
      pausedByHandoff: patch.pausedByHandoff ?? controlState.pausedByHandoff,
      ...(nextHandoffReason !== undefined ? { handoffReason: nextHandoffReason } : {}),
      ...(nextThreadId !== undefined ? { activeThreadId: nextThreadId } : {}),
      ...(nextApp !== undefined ? { activeApp: nextApp } : {}),
      ...(nextWindowId !== undefined ? { activeWindowId: nextWindowId } : {}),
      ...(nextWindowTitle !== undefined ? { activeWindowTitle: nextWindowTitle } : {}),
      updatedAt: yield* nowIso,
    };
    yield* PubSub.publish(eventsPubSub, { type: "controlChanged", control: controlState });
    yield* publishSnapshot;
    return controlState;
  });

  const ensurePolicyAndApproval = Effect.fn("ComputerControlService.ensurePolicyAndApproval")(
    function* (
      caller: ComputerCallerContext,
      target: string,
      targetLabel: string,
      tier: SurfaceAccessTier,
      actionSummary: string,
    ) {
      const serverSettings = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
      const provenance: SurfacePolicy.SurfaceProvenance =
        caller.provenance.kind === "peer"
          ? {
              ...caller.provenance,
              remoteAllowed: serverSettings?.allowRemoteComputerControl === true,
            }
          : caller.provenance;

      const decision = yield* policy.evaluate({
        provenance,
        runtimeMode: caller.runtimeMode,
        maxRuntimeMode: caller.maxRuntimeMode,
        surface: "computer",
        target,
        targetLabel,
        tier,
        threadId: caller.threadId,
        projectId: caller.projectId,
      });

      if (decision.decision === "allow") {
        return decision.grantId;
      }
      if (decision.decision === "deny") {
        return yield* new ComputerControlError({
          code: "policy-denied",
          detail: decision.reason,
        });
      }

      // Policy requires user approval: emit request and wait for decision.
      const approvalId = yield* random.uuidV4();
      const deferred = yield* Deferred.make<ComputerApprovalDecision>();
      const request: ComputerApprovalRequest = {
        approvalId,
        ...(caller.threadId !== undefined ? { threadId: caller.threadId } : {}),
        target,
        appName: targetLabel,
        tier,
        actionSummary,
        createdAt: yield* nowIso,
      };
      pendingApprovals.set(approvalId, { request, deferred });
      yield* publishSnapshot;

      const answer = yield* Deferred.await(deferred).pipe(
        Effect.timeoutOption(APPROVAL_TIMEOUT),
        Effect.ensuring(
          Effect.sync(() => {
            pendingApprovals.delete(approvalId);
          }).pipe(Effect.andThen(publishSnapshot)),
        ),
      );

      if (Option.isNone(answer) || answer.value === "deny") {
        return yield* new ComputerControlError({
          code: "approval-denied",
          detail: Option.isNone(answer)
            ? `Approval timed out for ${targetLabel}.`
            : `User denied ${tier} access to ${targetLabel}.`,
        });
      }

      if (answer.value === "allow-thread" || answer.value === "allow-always") {
        const created = yield* policy.grant({
          surface: "computer",
          target,
          targetLabel,
          tier,
          scope: answer.value === "allow-always" ? "always" : "thread",
          threadId: caller.threadId,
          projectId: caller.projectId,
        });
        yield* publishSnapshot;
        return created.id;
      }

      return undefined;
    },
  );

  const resolveTargetWindow = Effect.fn("ComputerControlService.resolveTargetWindow")(function* (
    app?: string,
    windowId?: string,
  ) {
    const windows = yield* listWindowsCached(false);
    if (windowId !== undefined) {
      const byId = windows.find((win) => win.windowId === windowId);
      if (byId !== undefined) return byId;
    }
    if (app !== undefined) {
      const lower = app.trim().toLowerCase();
      const byApp =
        windows.find((win) => win.appName.toLowerCase() === lower) ??
        windows.find((win) => win.appName.toLowerCase().includes(lower)) ??
        windows.find((win) => win.bundleId?.toLowerCase() === lower);
      if (byApp !== undefined) return byApp;
    }
    if (controlState.activeWindowId !== undefined) {
      const active = windows.find((win) => win.windowId === controlState.activeWindowId);
      if (active !== undefined) return active;
    }
    return windows.find((win) => win.focused) ?? windows[0];
  });

  // Subscriber-driven background capture loop: ONLY runs while a viewer watches `/api/surface-media/stream`.
  const captureOneFrame = Effect.gen(function* () {
    const host = yield* driver.status;
    if (!(yield* driver.enabled) || !host.running) {
      yield* mediaHub.publishStatus(COMPUTER_MEDIA_STREAM_ID, {
        state: "unavailable",
        detail: host.failure ?? "Computer Use is not running.",
      });
      return;
    }
    if (controlState.pausedByHandoff) {
      yield* mediaHub.publishStatus(COMPUTER_MEDIA_STREAM_ID, {
        state: "paused",
        detail: controlState.handoffReason ?? "Paused for user handoff.",
        ...(controlState.activeApp ? { activeApp: controlState.activeApp } : {}),
        ...(controlState.activeWindowTitle
          ? { activeWindowTitle: controlState.activeWindowTitle }
          : {}),
      });
      return;
    }

    const activeWindow = yield* resolveTargetWindow(
      controlState.activeApp,
      controlState.activeWindowId,
    );
    const frame = yield* withDriverClient(async (client) => {
      if (activeWindow !== undefined && activeWindow.pid !== undefined) {
        const state = await client.getWindowState({
          pid: activeWindow.pid,
          windowId: BigInt(activeWindow.windowId),
          includeAccessibilityTree: false,
          includeScreenshot: true,
          maxElements: 1,
          maxImageDimension: 1280,
        });
        const img = state.images[0];
        if (!img?.dataBase64) return null;
        return {
          bytes: Buffer.from(img.dataBase64, "base64"),
          mimeType: img.mimeType || state.screenshotMimeType || "image/png",
          width:
            state.screenshotWidth ?? Math.max(1, Math.round(activeWindow.bounds?.width ?? 1280)),
          height:
            state.screenshotHeight ?? Math.max(1, Math.round(activeWindow.bounds?.height ?? 720)),
          appName: state.appName ?? activeWindow.appName,
          windowTitle: state.windowTitle ?? activeWindow.title,
        };
      }
      const desktop = await client.getDesktopState({ maxImageDimension: 1280 });
      const img = desktop.images[0];
      if (!img?.dataBase64) return null;
      return {
        bytes: Buffer.from(img.dataBase64, "base64"),
        mimeType: img.mimeType || "image/png",
        width: 1280,
        height: 720,
        appName: "Desktop",
        windowTitle: "Primary display",
      };
    }).pipe(Effect.orElseSucceed(() => null));

    if (frame === null) {
      yield* mediaHub.publishStatus(COMPUTER_MEDIA_STREAM_ID, {
        state: "idle",
        detail: "Waiting for an active window.",
      });
      return;
    }

    if (frame.mimeType.includes("png") && detectSolidBlackPng(frame.bytes)) {
      yield* mediaHub.publishStatus(COMPUTER_MEDIA_STREAM_ID, {
        state: "occluded",
        detail:
          "Window capture returned a solid black frame (occluded under uncomposited X11). Bring the window forward or switch to a composited desktop.",
        activeApp: frame.appName,
        activeWindowTitle: frame.windowTitle,
      });
      return;
    }

    yield* mediaHub.publishImageFrame(
      COMPUTER_MEDIA_STREAM_ID,
      {
        version: 1,
        surface: "computer",
        streamId: COMPUTER_MEDIA_STREAM_ID,
        codec: frame.mimeType.includes("jpeg") ? "jpeg" : "png",
        width: Math.max(1, frame.width),
        height: Math.max(1, frame.height),
        maxFps: Math.round(1000 / CAPTURE_INTERVAL_MS),
        mimeType: frame.mimeType,
      },
      frame.bytes,
    );
    yield* mediaHub.publishStatus(COMPUTER_MEDIA_STREAM_ID, {
      state: "live",
      activeApp: frame.appName,
      activeWindowTitle: frame.windowTitle,
    });
  });

  const stopCaptureLoop = Effect.gen(function* () {
    const running = captureFiber;
    captureFiber = null;
    if (running !== null) {
      yield* Fiber.interrupt(running);
    }
  });

  const ensureCaptureLoop = Effect.gen(function* () {
    if (captureFiber !== null) return;
    captureFiber = yield* captureOneFrame.pipe(
      Effect.repeat(Schedule.spaced(`${CAPTURE_INTERVAL_MS} millis`)),
      Effect.asVoid,
      Effect.ignoreCause,
      Effect.forkIn(workers),
    );
  });

  const unsubscribeMediaSubs = yield* mediaHub.onSubscribers(COMPUTER_MEDIA_STREAM_ID, (count) => {
    void runForked(count > 0 ? ensureCaptureLoop : stopCaptureLoop);
  });
  yield* Effect.addFinalizer(() =>
    Effect.sync(unsubscribeMediaSubs).pipe(Effect.andThen(stopCaptureLoop)),
  );

  // Forward human takeover input coming over `/api/surface-media/input` directly to Cua Driver.
  const unsubscribeInput = yield* mediaHub.registerInputHandler(
    COMPUTER_MEDIA_STREAM_ID,
    Effect.fn("ComputerControlService.handleHumanInput")(function* (event: ComputerInputEvent) {
      if (controlState.controller !== "you") {
        // Human input always wins! Automatically claim takeover and invalidate agent refs.
        yield* Effect.promise(() => sessionControl.take("you")).pipe(Effect.ignore);
        yield* updateControl({ controller: "you", pausedByHandoff: false }, true);
      }
      const targetWindow = yield* resolveTargetWindow(
        controlState.activeApp,
        controlState.activeWindowId,
      );
      const targetPayload =
        targetWindow !== undefined && targetWindow.pid !== undefined
          ? { kind: "window", pid: targetWindow.pid, window_id: Number(targetWindow.windowId) }
          : { kind: "desktop", display_id: "primary" };

      yield* withDriverClient(async (client) => {
        switch (event.kind) {
          case "pointerDown":
            await client.callTool("click", {
              target: targetPayload,
              x: event.x,
              y: event.y,
              button: event.button ?? "left",
              delivery_mode: "foreground",
            });
            return;
          case "pointerMove":
            await client.callTool("move_cursor", {
              target: targetPayload,
              x: event.x,
              y: event.y,
            });
            return;
          case "wheel":
            await client.callTool("scroll", {
              target: targetPayload,
              x: event.x,
              y: event.y,
              direction: event.deltaY >= 0 ? "down" : "up",
              amount: Math.max(1, Math.min(20, Math.round(Math.abs(event.deltaY) / 40))),
              delivery_mode: "foreground",
            });
            return;
          case "key":
            if (event.modifiers && event.modifiers.length > 0) {
              await client.callTool("hotkey", {
                target: targetPayload,
                keys: [...event.modifiers, event.key],
              });
            } else {
              await client.callTool("press_key", {
                target: targetPayload,
                key: event.key,
              });
            }
            return;
          case "text":
            await client.callTool("type_text", {
              target: targetPayload,
              text: event.text,
            });
            return;
          case "pointerUp":
            return;
        }
      }).pipe(Effect.ignore);
    }),
  );
  yield* Effect.addFinalizer(() => Effect.sync(unsubscribeInput));

  const takeSnapshot: ComputerControlService["Service"]["takeSnapshot"] = Effect.fn(
    "ComputerControlService.takeSnapshot",
  )(function* (caller, options) {
    const win = yield* resolveTargetWindow(options.app, options.windowId);
    const targetName = win?.bundleId ?? win?.appName ?? options.app ?? "desktop";
    const targetLabel = win?.appName ?? options.app ?? "Desktop";

    yield* ensurePolicyAndApproval(
      caller,
      targetName,
      targetLabel,
      "view",
      `Inspect ${targetLabel}`,
    );

    const generation = controlState.generation + 1;
    const includeImage = options.includeImage ?? true;
    const includeTree = options.includeTree ?? true;
    const maxElements = Math.min(200, Math.max(10, options.maxElements ?? 80));
    const maxImageDimension = Math.min(1920, Math.max(480, options.maxImageDimension ?? 1280));

    if (win !== undefined && win.pid !== undefined) {
      const state = yield* withDriverClient((client) =>
        client.getWindowState({
          pid: win.pid!,
          windowId: BigInt(win.windowId),
          query: options.query,
          includeAccessibilityTree: includeTree,
          includeScreenshot: includeImage,
          maxElements,
          maxImageDimension,
        }),
      );

      const nextRefs = new Map<
        string,
        typeof elementRefs extends Map<string, infer V> ? V : never
      >();
      const elements: ComputerElement[] = [];
      for (const el of state.elements ?? []) {
        const idx = Number(el.elementIndex);
        const ref = `c-${generation}-${idx}`;
        nextRefs.set(ref, {
          generation,
          windowId: win.windowId,
          pid: win.pid,
          elementIndex: idx,
        });
        elements.push({
          ref,
          role: el.role,
          ...(el.label ? { label: el.label } : {}),
          // Never expose password field contents back to models.
          ...(el.value && !el.isPassword ? { value: el.value } : {}),
          ...(el.enabled !== undefined ? { enabled: el.enabled } : {}),
        });
      }
      elementRefs = nextRefs;

      const img = state.images[0];
      let captureDiagnostic: ComputerCaptureDiagnostic = "ok";
      let diagnosticHint: string | undefined;
      if (includeImage) {
        if (!img?.dataBase64) {
          captureDiagnostic = "unavailable";
          diagnosticHint = "No image returned for this window.";
        } else {
          const bytes = Buffer.from(img.dataBase64, "base64");
          const mime = img.mimeType || state.screenshotMimeType || "image/png";
          if (
            state.screenshotFrameValid === false ||
            (mime.includes("png") && detectSolidBlackPng(bytes))
          ) {
            captureDiagnostic = "occluded_uncomposited";
            diagnosticHint =
              "Captured frame is solid black (occluded window on uncomposited X11). Focus the window first or use a composited desktop.";
          }
        }
      }

      yield* updateControl(
        {
          activeThreadId: caller.threadId,
          activeApp: state.appName ?? win.appName,
          activeWindowId: win.windowId,
          activeWindowTitle: state.windowTitle ?? win.title,
        },
        false,
      );
      controlState = { ...controlState, generation };

      return {
        target: targetName,
        appName: state.appName ?? win.appName,
        windowId: win.windowId,
        windowTitle: state.windowTitle ?? win.title,
        generation,
        width: state.screenshotWidth ?? Math.max(1, Math.round(win.bounds?.width ?? 1280)),
        height: state.screenshotHeight ?? Math.max(1, Math.round(win.bounds?.height ?? 720)),
        scaleFactor: state.screenshotScale ?? 1,
        elements,
        ...(state.treeMarkdown ? { treeMarkdown: state.treeMarkdown } : {}),
        captureDiagnostic,
        ...(diagnosticHint !== undefined ? { diagnosticHint } : {}),
        ...(img?.mimeType ? { mimeType: img.mimeType } : {}),
        ...(img?.dataBase64 ? { imageBase64: img.dataBase64 } : {}),
        capturedAt: yield* nowIso,
      };
    }

    // Fallback: primary desktop capture when no specific window matched.
    const desktop = yield* withDriverClient((client) =>
      client.getDesktopState({ maxImageDimension }),
    );
    const img = desktop.images[0];
    controlState = { ...controlState, generation };
    return {
      target: "desktop",
      appName: "Desktop",
      generation,
      width: maxImageDimension,
      height: Math.round((maxImageDimension * 9) / 16),
      scaleFactor: 1,
      elements: [],
      ...(desktop.text ? { treeMarkdown: desktop.text } : {}),
      captureDiagnostic: img?.dataBase64 ? "ok" : "unavailable",
      ...(img?.mimeType ? { mimeType: img.mimeType } : {}),
      ...(img?.dataBase64 ? { imageBase64: img.dataBase64 } : {}),
      capturedAt: yield* nowIso,
    };
  });

  const act: ComputerControlService["Service"]["act"] = Effect.fn("ComputerControlService.act")(
    function* (caller, options) {
      if (options.actions.length === 0 || options.actions.length > MAX_BATCH_ACTIONS) {
        return yield* new ComputerControlError({
          code: "invalid-input",
          detail: `Provide between 1 and ${MAX_BATCH_ACTIONS} actions per batch.`,
        });
      }
      if (options.batchId !== undefined) {
        const cached = idempotencyCache.get(options.batchId);
        if (cached !== undefined) {
          return { ...cached, replayedFromBatchId: true };
        }
      }
      if (controlState.controller === "you") {
        return yield* new ComputerControlError({
          code: "control-interrupted",
          detail:
            "The user currently has control of the computer. Wait until they hand control back.",
        });
      }
      if (controlState.pausedByHandoff) {
        return yield* new ComputerControlError({
          code: "control-interrupted",
          detail: "Computer control is paused for user handoff. Wait until the user resumes.",
        });
      }

      const win = yield* resolveTargetWindow(options.app, options.windowId);
      const targetName = win?.bundleId ?? win?.appName ?? options.app ?? "desktop";
      const targetLabel = win?.appName ?? options.app ?? "Desktop";
      const requiresFullTier =
        options.actions.some(
          (action) =>
            action.kind === "focus" ||
            (action.kind === "key" && (action.modifiers?.length ?? 0) > 0),
        ) || options.dispatch === "foreground";
      const tier: SurfaceAccessTier = requiresFullTier ? "full" : "act";
      const summary = options.actions.map((action) => action.kind).join(" → ");

      const grantId = yield* ensurePolicyAndApproval(
        caller,
        targetName,
        targetLabel,
        tier,
        `${summary} in ${targetLabel}`,
      );

      yield* updateControl(
        {
          controller: "agent",
          activeThreadId: caller.threadId,
          activeApp: targetLabel,
          ...(win !== undefined
            ? { activeWindowId: win.windowId, activeWindowTitle: win.title }
            : {}),
        },
        false,
      );

      const startGen = controlState.generation;
      const deliveryMode = options.dispatch ?? (win !== undefined ? "background" : "foreground");
      const targetPayload =
        win !== undefined && win.pid !== undefined
          ? { kind: "window", pid: win.pid, window_id: Number(win.windowId) }
          : { kind: "desktop", display_id: "primary" };

      let completedCount = 0;
      let failedIndex: number | undefined;
      let errorDetail: string | undefined;

      for (let i = 0; i < options.actions.length; i++) {
        const liveControl = controlState;
        if (liveControl.controller === "you" || liveControl.generation !== startGen) {
          failedIndex = i;
          errorDetail =
            "Interrupted because control changed mid-batch. Take a fresh snapshot before continuing.";
          break;
        }
        const action = options.actions[i]!;
        if (action.kind === "wait") {
          yield* Effect.sleep(`${action.ms} millis`);
          completedCount += 1;
          continue;
        }

        // Validate generation-bound AX element ref when supplied.
        const actionRef = "ref" in action ? action.ref : undefined;
        let resolvedElementIndex: number | undefined;
        if (actionRef !== undefined) {
          const entry = elementRefs.get(actionRef);
          if (entry === undefined || entry.generation !== startGen) {
            failedIndex = i;
            errorDetail = `Element ref ${actionRef} is stale or unknown (current generation ${startGen}). Call computer_snapshot first.`;
            break;
          }
          resolvedElementIndex = entry.elementIndex;
        }

        const stepResult = yield* withDriverClient(async (client) => {
          switch (action.kind) {
            case "click":
              return client.callTool("click", {
                target: targetPayload,
                ...(resolvedElementIndex !== undefined
                  ? { element_index: resolvedElementIndex }
                  : { x: action.x ?? 0, y: action.y ?? 0 }),
                button: action.button ?? "left",
                count: action.clicks ?? 1,
                delivery_mode: deliveryMode,
              });
            case "move":
              return client.callTool("move_cursor", {
                target: targetPayload,
                x: action.x,
                y: action.y,
              });
            case "drag":
              return client.callTool("drag", {
                target: targetPayload,
                from_x: action.fromX,
                from_y: action.fromY,
                to_x: action.toX,
                to_y: action.toY,
              });
            case "type": {
              if (resolvedElementIndex !== undefined) {
                const focusClick = await client.callTool("click", {
                  target: targetPayload,
                  element_index: resolvedElementIndex,
                  delivery_mode: deliveryMode,
                });
                if (focusClick.isError) return focusClick;
              }
              const typed = await client.callTool("type_text", {
                target: targetPayload,
                text: action.text,
              });
              if (!typed.isError && action.submit) {
                return client.callTool("press_key", {
                  target: targetPayload,
                  key: "Return",
                });
              }
              return typed;
            }
            case "key":
              if (action.modifiers && action.modifiers.length > 0) {
                return client.callTool("hotkey", {
                  target: targetPayload,
                  keys: [...action.modifiers, action.key],
                });
              }
              return client.callTool("press_key", {
                target: targetPayload,
                key: action.key,
              });
            case "scroll":
              return client.callTool("scroll", {
                target: targetPayload,
                x: action.x ?? 400,
                y: action.y ?? 400,
                direction: action.deltaY >= 0 ? "down" : "up",
                amount: Math.max(1, Math.min(20, Math.round(Math.abs(action.deltaY) / 40) || 3)),
                delivery_mode: deliveryMode,
              });
            case "focus":
              return client.callTool("focus_window", {
                ...(action.windowId ? { window_id: Number(action.windowId) } : {}),
                ...(action.app ? { app_name: action.app } : {}),
              });
          }
        }).pipe(Effect.result);

        if (stepResult._tag === "Failure") {
          failedIndex = i;
          errorDetail = stepResult.failure.message;
          break;
        }
        const toolErr = extractToolResultError(stepResult.success);
        if (toolErr !== null) {
          failedIndex = i;
          errorDetail = toolErr;
          break;
        }
        completedCount += 1;
      }

      const journalEntry = yield* policy.recordJournal({
        ...(caller.threadId !== undefined ? { threadId: caller.threadId } : {}),
        surface: "computer",
        target: targetName,
        targetLabel,
        tool: "computer_act",
        summary: `${summary} (${completedCount}/${options.actions.length})`,
        tier,
        ...(grantId !== undefined ? { grantId } : {}),
        ok: failedIndex === undefined,
        ...(errorDetail !== undefined ? { error: errorDetail } : {}),
      });
      yield* PubSub.publish(eventsPubSub, { type: "journalEntry", entry: journalEntry });

      const afterSnapshot =
        failedIndex === undefined && options.snapshotAfter
          ? yield* takeSnapshot(caller, {
              app: options.app ?? win?.appName,
              windowId: options.windowId ?? win?.windowId,
              includeImage: true,
              includeTree: true,
            }).pipe(Effect.orElseSucceed(() => undefined))
          : undefined;

      const output: ComputerActOutput = {
        ok: failedIndex === undefined,
        completedCount,
        ...(failedIndex !== undefined ? { failedIndex } : {}),
        ...(errorDetail !== undefined ? { error: errorDetail } : {}),
        generation: controlState.generation,
        ...(afterSnapshot !== undefined ? { snapshot: afterSnapshot } : {}),
      };

      if (options.batchId !== undefined && output.ok) {
        if (idempotencyCache.size >= MAX_IDEMPOTENCY_ENTRIES) {
          const oldest = idempotencyCache.keys().next().value;
          if (oldest !== undefined) idempotencyCache.delete(oldest);
        }
        idempotencyCache.set(options.batchId, output);
      }

      yield* publishSnapshot;
      return output;
    },
  );

  const appOperation: ComputerControlService["Service"]["appOperation"] = Effect.fn(
    "ComputerControlService.appOperation",
  )(function* (caller, options) {
    if (options.action === "list") {
      const [apps, windows] = yield* Effect.all([listAppsCached(true), listWindowsCached(true)]);
      return {
        ok: true,
        detail: `Found ${apps.length} apps and ${windows.length} open windows.`,
        apps,
        windows,
      };
    }

    const appName = options.app?.trim() ?? options.windowId?.trim();
    if (!appName) {
      return yield* new ComputerControlError({
        code: "invalid-input",
        detail: `Specify an app name or windowId for ${options.action}.`,
      });
    }

    const grantId = yield* ensurePolicyAndApproval(
      caller,
      appName,
      appName,
      "full",
      `${options.action} ${appName}`,
    );

    const toolName =
      options.action === "launch"
        ? "launch_app"
        : options.action === "focus"
          ? "focus_window"
          : "quit_app";
    const result = yield* withDriverClient((client) =>
      client.callTool(toolName, {
        ...(options.app ? { app_name: options.app, name: options.app } : {}),
        ...(options.windowId ? { window_id: Number(options.windowId) } : {}),
      }),
    );
    const toolErr = extractToolResultError(result);
    const ok = toolErr === null;

    const entry = yield* policy.recordJournal({
      ...(caller.threadId !== undefined ? { threadId: caller.threadId } : {}),
      surface: "computer",
      target: appName,
      targetLabel: appName,
      tool: "computer_app",
      summary: `${options.action} ${appName}`,
      tier: "full",
      ...(grantId !== undefined ? { grantId } : {}),
      ok,
      ...(toolErr !== null ? { error: toolErr } : {}),
    });
    yield* PubSub.publish(eventsPubSub, { type: "journalEntry", entry });
    cachedWindows = null;
    cachedApps = null;
    yield* publishSnapshot;

    return {
      ok,
      detail: toolErr ?? `${options.action} succeeded for ${appName}.`,
    };
  });

  const handoff: ComputerControlService["Service"]["handoff"] = Effect.fn(
    "ComputerControlService.handoff",
  )(function* (caller, options) {
    if (options.action === "status") {
      return controlState;
    }
    if (options.action === "resume") {
      const deferred = handoffResumeDeferred;
      handoffResumeDeferred = null;
      if (deferred !== null) {
        yield* Deferred.succeed(deferred, undefined);
      }
      return yield* updateControl(
        {
          controller: "agent",
          pausedByHandoff: false,
          handoffReason: undefined,
          activeThreadId: caller.threadId,
        },
        true,
      );
    }

    // Pause and yield to the user (e.g. login / 2FA / CAPTCHA).
    handoffResumeDeferred = yield* Deferred.make<void>();
    return yield* updateControl(
      {
        controller: "you",
        pausedByHandoff: true,
        handoffReason: options.reason ?? "The agent paused and asked you to take over.",
        activeThreadId: caller.threadId,
      },
      true,
    );
  });

  const control: ComputerControlService["Service"]["control"] = Effect.fn(
    "ComputerControlService.control",
  )(function* (input) {
    switch (input.action) {
      case "take":
        yield* Effect.promise(() => sessionControl.take("you")).pipe(Effect.ignore);
        yield* updateControl({ controller: "you", pausedByHandoff: false }, true);
        break;
      case "release":
      case "resume": {
        yield* Effect.promise(() => sessionControl.release("you")).pipe(Effect.ignore);
        const deferred = handoffResumeDeferred;
        handoffResumeDeferred = null;
        if (deferred !== null) yield* Deferred.succeed(deferred, undefined);
        yield* updateControl(
          { controller: "unclaimed", pausedByHandoff: false, handoffReason: undefined },
          true,
        );
        break;
      }
      case "pause":
        yield* Effect.promise(() => sessionControl.take("you")).pipe(Effect.ignore);
        yield* updateControl(
          {
            controller: "you",
            pausedByHandoff: true,
            handoffReason: input.reason ?? "Paused by user.",
          },
          true,
        );
        break;
      case "stop": {
        yield* Effect.promise(() => sessionControl.take("you")).pipe(Effect.ignore);
        // Deny all pending approvals immediately on global Stop.
        for (const pending of pendingApprovals.values()) {
          yield* Deferred.succeed(pending.deferred, "deny");
        }
        pendingApprovals.clear();
        yield* updateControl(
          {
            controller: "you",
            pausedByHandoff: true,
            handoffReason: input.reason ?? "Stopped by user.",
          },
          true,
        );
        break;
      }
    }
    return yield* buildSnapshotState();
  });

  const resolveApproval: ComputerControlService["Service"]["resolveApproval"] = Effect.fn(
    "ComputerControlService.resolveApproval",
  )(function* (input) {
    const entry = pendingApprovals.get(input.approvalId);
    if (entry === undefined) {
      return yield* new ComputerControlError({
        code: "invalid-input",
        detail: "This approval request is no longer active.",
      });
    }
    yield* Deferred.succeed(entry.deferred, input.decision);
  });

  return ComputerControlService.of({
    snapshotState: buildSnapshotState(),
    events: Stream.concat(
      Stream.fromEffect(
        buildSnapshotState().pipe(
          Effect.map((snapshot): ComputerEvent => ({ type: "snapshot", snapshot })),
        ),
      ),
      Stream.fromPubSub(eventsPubSub),
    ),
    installDriver: Effect.fn("ComputerControlService.installDriver")(function* (options) {
      const host = yield* driver.ensureInstalled(options);
      yield* publishSnapshot;
      return host;
    }),
    listApps: listAppsCached(false),
    control,
    resolveApproval,
    takeSnapshot,
    act,
    appOperation,
    handoff,
  });
});

export const layer = Layer.effect(ComputerControlService, make());
