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
  type ProviderInteractionMode,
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
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as CuaDriver from "../cua/CuaDriver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SurfaceMediaHub from "../surface/SurfaceMediaHub.ts";
import * as SurfacePolicy from "../surface/SurfacePolicy.ts";

const COMPUTER_MEDIA_STREAM_ID = "computer:local";
const SDK_CALL_TIMEOUT = "8 seconds";
const SDK_SHUTDOWN_TIMEOUT = "2 seconds";
const APPROVAL_TIMEOUT = "5 minutes";
const APPS_CACHE_TTL_MS = 4_000;
const WINDOWS_CACHE_TTL_MS = 1_500;
const CAPTURE_ACTIVE_INTERVAL_MS = 500;
const CAPTURE_IDLE_INTERVAL_MS = 1_500;
const CAPTURE_IDLE_THRESHOLD = 6;
const MAX_BATCH_ACTIONS = 12;
const MAX_WAIT_MS = 10_000;
const MAX_IDEMPOTENCY_ENTRIES = 64;
const MAX_TREE_MARKDOWN_CHARS = 32_768;
const MAX_PNG_PIXELS = 33_177_600;
const POINTER_MOVE_MIN_INTERVAL_MS = 50;

const LINUX_DAEMON_RE =
  /^(?:systemd|kthreadd|kworker|ksoftirqd|migration|rcu_|cpuhp|kdevtmpfs|netns|khungtaskd|oom_reaper|writeback|kcompactd|ksmd|khugepaged|kintegrityd|kblockd|blkcg_|tpm_dev|ata_sff|md|edac-|devfreq|watchdogd|irq\/|scsi_|dm_|jbd2|ext4-|dbus-|pipewire|wireplumber|pulseaudio|gvfs|xdg-|at-spi|ibus-|fcitx|gnome-shell-calendar|evolution-|tracker-|goa-|gsd-|dconf-|polkit|gcr-|ssh-agent|gpg-agent|chrome_crashpad|crashpad_handler|chrome-headless|headless_shell|node|bun|python|bash|sh|zsh|fish|tmux|screen|sshd|cron|udevd|journald|logind|resolved|timesyncd|networkd|avahi|cupsd|dockerd|containerd|tailscaled|cloudflared)/i;

const KNOWN_BROWSER_APP_RE =
  /\b(?:google\s*chrome|chromium|arc|brave|microsoft\s*edge|vivaldi|opera|dia|firefox|zen\s*browser|safari)\b/i;

export const isLikelyBrowserAppName = (appName: string): boolean =>
  KNOWN_BROWSER_APP_RE.test(appName.trim());

export interface WindowStackMeta {
  readonly zIndex: bigint | null;
  readonly isOnScreen: boolean;
  readonly layer?: number | undefined;
}

const windowStackMeta = new WeakMap<ComputerWindow, WindowStackMeta>();

export const setWindowStackMeta = (win: ComputerWindow, meta: WindowStackMeta): ComputerWindow => {
  windowStackMeta.set(win, meta);
  return win;
};

const getWindowStackMeta = (win: ComputerWindow): WindowStackMeta | undefined =>
  windowStackMeta.get(win);

const isWindowVisibleOnScreen = (win: ComputerWindow): boolean => {
  if (win.minimized === true) return false;
  const meta = getWindowStackMeta(win);
  return meta !== undefined ? meta.isOnScreen : true;
};

const isNormalWindowLayer = (win: ComputerWindow): boolean => {
  const layer = getWindowStackMeta(win)?.layer;
  return layer === undefined || layer === 0;
};

const boundsContainPoint = (
  bounds: ComputerWindow["bounds"],
  point: { readonly x: number; readonly y: number },
): boolean =>
  bounds !== undefined &&
  point.x >= bounds.x &&
  point.x <= bounds.x + bounds.width &&
  point.y >= bounds.y &&
  point.y <= bounds.y + bounds.height;

const hardDenyReasonForWindow = (win: ComputerWindow): string | null =>
  SurfacePolicy.checkHardDeny({
    surface: "computer",
    target: win.bundleId ?? win.appName,
    targetLabel: win.appName,
    windowTitle: win.title,
  });

const isHardDeniedWindow = (win: ComputerWindow): boolean => hardDenyReasonForWindow(win) !== null;

// Blocks desktop input onto protected windows: normal-layer (layer === 0) for keyboard focus,
// all visible layers for pointer hit-testing, and fail-closed on incomplete stacking order.
export const checkDesktopTargetSafe = (
  liveWindows: ReadonlyArray<ComputerWindow>,
  points: ReadonlyArray<{ readonly x: number; readonly y: number }> = [],
): string | null => {
  const visible = liveWindows.filter(isWindowVisibleOnScreen);
  const protectedVisible = visible.filter(isHardDeniedWindow);
  if (protectedVisible.length === 0) return null;

  const allHaveZIndex = visible.every((win) => getWindowStackMeta(win)?.zIndex != null);
  if (allHaveZIndex) {
    const normalVisible = visible.filter(isNormalWindowLayer);
    const frontCandidates = normalVisible.length > 0 ? normalVisible : visible;
    let frontmost: ComputerWindow | undefined;
    let frontmostZ: bigint | undefined;
    for (const win of frontCandidates) {
      const z = getWindowStackMeta(win)!.zIndex!;
      if (frontmostZ === undefined || z > frontmostZ) {
        frontmostZ = z;
        frontmost = win;
      }
    }
    if (frontmost === undefined) {
      return "Desktop input blocked because frontmost window could not be verified.";
    }
    if (isHardDeniedWindow(frontmost)) {
      return (
        hardDenyReasonForWindow(frontmost) ??
        "Desktop input blocked because a protected window is currently in front."
      );
    }
    const protectedOverlayAbove = protectedVisible.find((win) => {
      const meta = getWindowStackMeta(win);
      return meta !== undefined && !isNormalWindowLayer(win) && meta.zIndex! > frontmostZ!;
    });
    if (protectedOverlayAbove !== undefined) {
      return (
        hardDenyReasonForWindow(protectedOverlayAbove) ??
        "Desktop input blocked because a protected panel is floating above the active window."
      );
    }
    for (const point of points) {
      if (protectedVisible.some((win) => win.bounds === undefined)) {
        return "Desktop pointer input blocked because a protected window has unknown bounds.";
      }
      let topAtPoint: ComputerWindow | undefined;
      let topAtPointZ: bigint | undefined;
      for (const win of visible) {
        if (!boundsContainPoint(win.bounds, point)) continue;
        const z = getWindowStackMeta(win)!.zIndex!;
        if (topAtPointZ === undefined || z > topAtPointZ) {
          topAtPointZ = z;
          topAtPoint = win;
        }
      }
      if (topAtPoint !== undefined && isHardDeniedWindow(topAtPoint)) {
        return (
          hardDenyReasonForWindow(topAtPoint) ??
          "Desktop pointer input blocked because the target point is inside a protected window."
        );
      }
    }
    return null;
  }

  // If stacking metadata was attached by the driver but is missing or partial for any visible
  // window (e.g. a protected window without zIndex), fail closed — derived `focused` is not
  // authoritative when stacking order is incomplete.
  const hasDriverStackMetadata = visible.some((win) => getWindowStackMeta(win) !== undefined);
  if (hasDriverStackMetadata) {
    return "Desktop input blocked because window stacking order is incomplete while a protected window is on screen.";
  }

  const focused = visible.find((win) => win.focused === true);
  if (focused === undefined) {
    return "Desktop input blocked because window stacking order is unavailable while a protected window is on screen.";
  }
  if (isHardDeniedWindow(focused)) {
    return (
      hardDenyReasonForWindow(focused) ??
      "Desktop input blocked because a protected window is currently focused."
    );
  }
  for (const point of points) {
    const overlappingProtected = protectedVisible.find(
      (win) => win.bounds === undefined || boundsContainPoint(win.bounds, point),
    );
    if (overlappingProtected !== undefined) {
      return (
        hardDenyReasonForWindow(overlappingProtected) ??
        "Desktop pointer input blocked because the target point overlaps a protected window."
      );
    }
  }
  return null;
};

const isHardDeniedApp = (app: CuaApplication): boolean =>
  SurfacePolicy.checkHardDeny({
    surface: "computer",
    target: app.bundleId ?? app.name,
    targetLabel: app.name,
  }) !== null;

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

/** Parses width and height from a PNG IHDR chunk without decompressing image data. */
export const parsePngDimensions = (
  bytes: Uint8Array,
): { readonly width: number; readonly height: number } | null => {
  if (bytes.byteLength < 24) return null;
  if (
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d ||
    bytes[5] !== 0x0a ||
    bytes[6] !== 0x1a ||
    bytes[7] !== 0x0a
  ) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  if (width === 0 || height === 0) return null;
  return { width, height };
};

/**
 * Exact 100% solid-black PNG detector across all 5 PNG scanline filters (None, Sub, Up, Average,
 * Paeth). By induction, if every prior RGB sample is 0, every filter predictor evaluates to 0, so
 * the first non-black pixel in scanline order must have a non-zero residual byte. Any real UI
 * image exits on the first non-black pixel without allocating a reconstruction buffer.
 */
export const detectSolidBlackPng = (bytes: Uint8Array): boolean => {
  const dims = parsePngDimensions(bytes);
  if (dims === null || bytes.byteLength < 33) return false;
  const { width, height } = dims;
  if (width * height > MAX_PNG_PIXELS) return false;
  const bitDepth = bytes[24];
  const colorType = bytes[25];
  const interlace = bytes[28];
  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6) || interlace !== 0) {
    return false;
  }
  const channels = colorType === 6 ? 4 : 3;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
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
    const stride = 1 + width * channels;
    const expectedLength = stride * height;
    const compressed = idatChunks.length === 1 ? idatChunks[0]! : Buffer.concat(idatChunks);
    const raw = NodeZlib.inflateSync(compressed, { maxOutputLength: expectedLength });
    if (raw.byteLength < expectedLength) return false;
    for (let y = 0; y < height; y++) {
      const rowStart = y * stride;
      const filter = raw[rowStart]!;
      if (filter > 4) return false;
      for (let px = rowStart + 1, rowEnd = rowStart + stride; px < rowEnd; px += channels) {
        if (raw[px] !== 0 || raw[px + 1] !== 0 || raw[px + 2] !== 0) {
          return false;
        }
      }
    }
    return true;
  } catch {
    return false;
  }
};

const hashBase64Frame = (base64: string): string => {
  // Fast FNV-1a 32-bit dual-lane hash over length + full base64 string (no node:crypto needed).
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  const len = base64.length;
  for (let i = 0; i < len; i++) {
    const c = base64.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x01000193);
  }
  return `${len}:${h1 >>> 0}:${h2 >>> 0}`;
};

const truncateTreeMarkdown = (text: string | undefined): string | undefined => {
  if (!text) return undefined;
  if (text.length <= MAX_TREE_MARKDOWN_CHARS) return text;
  return `${text.slice(0, MAX_TREE_MARKDOWN_CHARS)}\n...[truncated]`;
};

export interface ComputerCallerContext {
  readonly threadId?: ThreadId | undefined;
  readonly projectId?: ProjectId | undefined;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode?: ProviderInteractionMode | undefined;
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
}

export interface ComputerActOutput {
  readonly ok: boolean;
  readonly completedCount: number;
  readonly failedIndex?: number | undefined;
  readonly error?: string | undefined;
  readonly generation: number;
  readonly replayedFromBatchId?: boolean | undefined;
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
  readonly action: "pause" | "status";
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
let cachedCuaSdk: CuaSdkModule | null = null;

const loadCuaSdk = Effect.gen(function* () {
  if (cachedCuaSdk !== null) return cachedCuaSdk;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const root of requireSdk.resolve.paths("@trycua/cua-driver") ?? []) {
    const dir = path.join(root, "@trycua", "cua-driver");
    const installed = yield* fs
      .exists(path.join(dir, "package.json"))
      .pipe(Effect.orElseSucceed(() => false));
    if (installed) {
      const loaded = yield* Effect.try({
        try: () => requireSdk(path.join(dir, "dist", "index.js")) as CuaSdkModule,
        catch: (cause) =>
          new ComputerControlError({
            code: "unavailable",
            detail: `Failed to load Cua Driver SDK: ${String(cause)}`,
          }),
      });
      cachedCuaSdk = loaded;
      return loaded;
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
          let maxVisibleNormalZIndex: bigint | undefined;
          let maxVisibleAnyZIndex: bigint | undefined;
          for (const win of res.windows) {
            if (win.kind === "window_sharing_indicator") continue;
            if (!win.isOnScreen || win.minimized === true || win.zIndex === undefined) continue;
            if (maxVisibleAnyZIndex === undefined || win.zIndex > maxVisibleAnyZIndex) {
              maxVisibleAnyZIndex = win.zIndex;
            }
            if (
              (win.layer === undefined || win.layer === 0) &&
              (maxVisibleNormalZIndex === undefined || win.zIndex > maxVisibleNormalZIndex)
            ) {
              maxVisibleNormalZIndex = win.zIndex;
            }
          }
          const focusZIndex = maxVisibleNormalZIndex ?? maxVisibleAnyZIndex;
          const windows: ComputerWindow[] = [];
          for (const win of res.windows) {
            if (win.kind === "window_sharing_indicator") continue;
            const appName = win.appName?.trim();
            if (!appName) continue;
            const rawBundleId =
              "bundleId" in win && typeof (win as { bundleId?: unknown }).bundleId === "string"
                ? (win as { bundleId: string }).bundleId.trim()
                : undefined;
            const isNormalLayer = win.layer === undefined || win.layer === 0;
            const focused =
              win.isOnScreen &&
              win.minimized !== true &&
              focusZIndex !== undefined &&
              win.zIndex === focusZIndex &&
              (maxVisibleNormalZIndex === undefined || isNormalLayer);
            const mapped: ComputerWindow = {
              windowId: String(win.windowId),
              title: win.title ?? "",
              appName,
              ...(rawBundleId ? { bundleId: rawBundleId } : {}),
              ...(win.pid !== undefined && win.pid > 0 ? { pid: win.pid } : {}),
              bounds: {
                x: win.bounds.x,
                y: win.bounds.y,
                width: win.bounds.width,
                height: win.bounds.height,
              },
              focused,
              ...(win.minimized !== undefined ? { minimized: win.minimized } : {}),
            };
            windows.push(
              setWindowStackMeta(mapped, {
                zIndex: win.zIndex ?? null,
                isOnScreen: win.isOnScreen,
                ...(win.layer !== undefined ? { layer: win.layer } : {}),
              }),
            );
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

const extractToolResultError = (
  result: Pick<CuaSdk.ToolResult, "isError" | "text">,
): string | null => {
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

type ResolvedAgentTarget =
  | { readonly kind: "window"; readonly window: ComputerWindow }
  | { readonly kind: "desktop" };

const windowMatchesAppHint = (win: ComputerWindow, app: string): boolean => {
  const lower = app.trim().toLowerCase();
  if (lower.length === 0) return true;
  return (
    win.appName.toLowerCase() === lower ||
    win.appName.toLowerCase().includes(lower) ||
    win.bundleId?.toLowerCase() === lower
  );
};

const make = Effect.fn("ComputerControlService.make")(function* (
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

  const eventsPubSub = yield* PubSub.sliding<ComputerEvent>(32);
  const sdkMutex = yield* Semaphore.make(1);
  const captureMutex = yield* Semaphore.make(1);

  let controlState: ComputerControlState = {
    controller: "unclaimed",
    generation: 0,
    pausedByHandoff: false,
    updatedAt: yield* nowIso,
  };

  let elementRefs = new Map<
    string,
    {
      readonly generation: number;
      readonly windowId: string;
      readonly pid?: number | undefined;
      readonly elementIndex: number;
    }
  >();

  let pooledDriver: { readonly socketPath: string; readonly client: ComputerDriverClient } | null =
    null;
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

  let captureFiber: Fiber.Fiber<void, never> | null = null;
  let lastFrameHash: string | null = null;
  let unchangedFrameStreak = 0;
  let lastPointerMoveAtMs = 0;
  let activeLeaseOwner: string | undefined;
  let lastPublishedHostJson: string | null = null;
  let nextAcquireRetryAtMs = 0;
  let acquireFailureStreak = 0;
  let cachedRemoteAllowed =
    (yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null)))
      ?.allowRemoteComputerControl === true;

  const closePooledDriverUnsafe = Effect.gen(function* () {
    const existing = pooledDriver;
    pooledDriver = null;
    if (existing !== null) {
      yield* Effect.promise(() => existing.client.close()).pipe(
        Effect.timeoutOption(SDK_SHUTDOWN_TIMEOUT),
        Effect.ignore,
      );
    }
  });

  const invalidatePooledDriver = sdkMutex.withPermits(1)(closePooledDriverUnsafe);

  yield* Effect.addFinalizer(() => invalidatePooledDriver.pipe(Effect.ignore));

  const withDriverClientChecked = <A>(
    run: (client: ComputerDriverClient) => Promise<A>,
    beforeDispatch?: () => ComputerControlError | null,
  ): Effect.Effect<A, ComputerControlError> =>
    sdkMutex.withPermits(1)(
      Effect.gen(function* () {
        if (beforeDispatch !== undefined) {
          const guardError = beforeDispatch();
          if (guardError !== null) {
            return yield* guardError;
          }
        }
        if (!(yield* driver.enabled)) {
          return yield* new ComputerControlError({
            code: "disabled",
            detail: "Computer Use is disabled. Enable it in Settings → Control.",
          });
        }
        const config = yield* driver.acquire;
        if (Option.isNone(config) || !config.value.socketPath) {
          const status = yield* driver.status;
          return yield* new ComputerControlError({
            code: "unavailable",
            detail:
              status.failure ??
              "Computer Use is not ready yet. Check Settings → Control for installation status.",
          });
        }

        const socketPath = config.value.socketPath;
        if (pooledDriver !== null && pooledDriver.socketPath !== socketPath) {
          yield* closePooledDriverUnsafe;
        }
        if (pooledDriver === null) {
          const client =
            deps.connectClient !== undefined
              ? yield* deps.connectClient(socketPath)
              : yield* loadCuaSdk.pipe(
                  Effect.provideService(FileSystem.FileSystem, fs),
                  Effect.provideService(Path.Path, path),
                  Effect.flatMap((sdk) => connectCuaDriverClient(sdk, socketPath)),
                );
          pooledDriver = { socketPath, client };
        }
        const activeClient = pooledDriver.client;

        if (beforeDispatch !== undefined) {
          const postAcquireError = beforeDispatch();
          if (postAcquireError !== null) {
            return yield* postAcquireError;
          }
        }

        const outcome = yield* Effect.tryPromise({
          try: () => run(activeClient),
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
          Effect.result,
        );

        if (outcome._tag === "Failure") {
          yield* closePooledDriverUnsafe;
          return yield* outcome.failure;
        }
        return outcome.success;
      }),
    );

  const withDriverClient = <A>(
    run: (client: ComputerDriverClient) => Promise<A>,
  ): Effect.Effect<A, ComputerControlError> => withDriverClientChecked(run);

  const listLiveWindowsOrFail = Effect.fn("ComputerControlService.listLiveWindowsOrFail")(
    function* () {
      const now = yield* Clock.currentTimeMillis;
      const windows = yield* withDriverClient((client) => client.listWindows());
      cachedWindows = { at: now, windows };
      return windows;
    },
  );

  const listWindowsCached = Effect.fn("ComputerControlService.listWindowsCached")(function* (
    force = false,
  ) {
    const now = yield* Clock.currentTimeMillis;
    if (!force && cachedWindows !== null && now - cachedWindows.at < WINDOWS_CACHE_TTL_MS) {
      return cachedWindows.windows;
    }
    const result = yield* listLiveWindowsOrFail().pipe(Effect.result);
    if (result._tag === "Failure") {
      return cachedWindows?.windows ?? [];
    }
    return result.success;
  });

  const listAppsCached = Effect.fn("ComputerControlService.listAppsCached")(function* (
    force = false,
    preloadedWindows?: ReadonlyArray<ComputerWindow>,
  ) {
    const now = yield* Clock.currentTimeMillis;
    if (!force && cachedApps !== null && now - cachedApps.at < APPS_CACHE_TTL_MS) {
      return cachedApps.apps;
    }
    const rawResult = yield* withDriverClient((client) => client.listApps()).pipe(Effect.result);
    const windows = preloadedWindows ?? (yield* listWindowsCached(force));
    if (rawResult._tag === "Failure") {
      return cachedApps?.apps ?? filterUserFacingApps([], windows, platform);
    }
    const filtered = filterUserFacingApps(rawResult.success, windows, platform);
    cachedApps = { at: now, apps: filtered };
    return filtered;
  });

  const publishApprovals = Effect.suspend(() =>
    PubSub.publish(eventsPubSub, {
      type: "approvalsChanged",
      pendingApprovals: Array.from(pendingApprovals.values(), (entry) => entry.request),
    }),
  );

  const publishGrants = policy.listGrants.pipe(
    Effect.flatMap((grants) =>
      PubSub.publish(eventsPubSub, { type: "grantsChanged", grants: [...grants] }),
    ),
    Effect.ignore,
  );

  const publishHost = Effect.all([driver.enabled, driver.status]).pipe(
    Effect.tap(([enabled, host]) =>
      Effect.gen(function* () {
        if (!host.running) {
          yield* invalidatePooledDriver;
        }
        if (host.running || !enabled) {
          acquireFailureStreak = 0;
          nextAcquireRetryAtMs = 0;
        }
      }),
    ),
    Effect.flatMap(([enabled, host]) => {
      const encoded = JSON.stringify({ enabled, host });
      if (encoded === lastPublishedHostJson) return Effect.void;
      lastPublishedHostJson = encoded;
      return PubSub.publish(eventsPubSub, { type: "hostChanged", enabled, host });
    }),
    Effect.ignore,
  );

  const buildSnapshotState = Effect.fn("ComputerControlService.buildSnapshotState")(function* () {
    const [enabled, host, grants, recentJournal] = yield* Effect.all([
      driver.enabled,
      driver.status,
      policy.listGrants,
      policy.recentJournal({ surface: "computer", limit: 15 }),
    ]);
    const windows = enabled && host.running ? yield* listWindowsCached(false) : [];
    const apps = enabled && host.running ? yield* listAppsCached(false, windows) : [];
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

  const unsubscribeDriverStatus = driver.onStatusChange(() => {
    void runForked(publishHost);
  });
  yield* Effect.addFinalizer(() => Effect.sync(unsubscribeDriverStatus));

  const unsubscribeGrants = policy.onGrantsChange(() => {
    void runForked(publishGrants);
  });
  yield* Effect.addFinalizer(() => Effect.sync(unsubscribeGrants));

  const leaseOwnerOf = (caller: ComputerCallerContext): string =>
    caller.provenance.kind === "peer"
      ? `peer:${caller.provenance.linkOrigin}:${caller.threadId ?? ""}`
      : (caller.threadId ?? caller.provenance.kind);

  const assertRemoteAllowed = Effect.fn("ComputerControlService.assertRemoteAllowed")(function* (
    caller: ComputerCallerContext,
  ) {
    if (caller.provenance.kind !== "peer") return;
    const serverSettings = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
    const allowed = serverSettings?.allowRemoteComputerControl === true;
    cachedRemoteAllowed = allowed;
    if (!allowed) {
      return yield* new ComputerControlError({
        code: "policy-denied",
        detail:
          "Remote Computer Use is disabled on this machine. Enable Allow linked environments in Settings → Control.",
      });
    }
  });

  const verifyLiveTargetSafety = Effect.fn("ComputerControlService.verifyLiveTargetSafety")(
    function* (
      win: ComputerWindow | undefined,
      desktopPoints: ReadonlyArray<{ readonly x: number; readonly y: number }> = [],
    ): Effect.fn.Return<ComputerWindow | undefined, ComputerControlError> {
      const liveWindows = yield* listLiveWindowsOrFail().pipe(
        Effect.mapError(
          () =>
            new ComputerControlError({
              code: "unavailable",
              detail: "Could not verify live window state before dispatch.",
            }),
        ),
      );
      if (win !== undefined) {
        const liveWin = liveWindows.find((candidate) => candidate.windowId === win.windowId);
        if (liveWin === undefined) {
          return yield* new ComputerControlError({
            code: "unavailable",
            detail: `Target window '${win.appName}' is no longer open.`,
          });
        }
        const liveDeny = hardDenyReasonForWindow(liveWin);
        if (liveDeny !== null) {
          return yield* new ComputerControlError({
            code: "policy-denied",
            detail: liveDeny,
          });
        }
        return liveWin;
      }
      const desktopDeny = checkDesktopTargetSafe(liveWindows, desktopPoints);
      if (desktopDeny !== null) {
        return yield* new ComputerControlError({
          code: "policy-denied",
          detail: desktopDeny,
        });
      }
      return undefined;
    },
  );

  const updateControl = Effect.fn("ComputerControlService.updateControl")(function* (
    patch: {
      readonly controller?: ComputerControlState["controller"];
      readonly pausedByHandoff?: boolean;
      readonly pausedBy?: "agent" | "user" | undefined;
      readonly handoffReason?: string | undefined;
      readonly activeThreadId?: ThreadId | undefined;
      readonly activeLeaseOwner?: string | undefined;
      readonly activeApp?: string | undefined;
      readonly activeWindowId?: string | undefined;
      readonly activeWindowTitle?: string | undefined;
    },
    bumpGeneration = false,
  ) {
    // Compute timestamp BEFORE reading controlState so no yield separates read from write.
    const updatedAt = yield* nowIso;
    if (bumpGeneration) {
      elementRefs = new Map();
    }
    const nextController = patch.controller ?? controlState.controller;
    if ("activeLeaseOwner" in patch) {
      activeLeaseOwner = patch.activeLeaseOwner;
    } else if (nextController === "unclaimed" || nextController === "you") {
      activeLeaseOwner = undefined;
    }
    const nextPausedBy = "pausedBy" in patch ? patch.pausedBy : controlState.pausedBy;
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
      controller: nextController,
      generation: bumpGeneration ? controlState.generation + 1 : controlState.generation,
      pausedByHandoff: patch.pausedByHandoff ?? controlState.pausedByHandoff,
      ...(nextPausedBy !== undefined ? { pausedBy: nextPausedBy } : {}),
      ...(nextHandoffReason !== undefined ? { handoffReason: nextHandoffReason } : {}),
      ...(nextThreadId !== undefined ? { activeThreadId: nextThreadId } : {}),
      ...(nextApp !== undefined ? { activeApp: nextApp } : {}),
      ...(nextWindowId !== undefined ? { activeWindowId: nextWindowId } : {}),
      ...(nextWindowTitle !== undefined ? { activeWindowTitle: nextWindowTitle } : {}),
      updatedAt,
    };
    yield* PubSub.publish(eventsPubSub, { type: "controlChanged", control: controlState });
    return controlState;
  });

  yield* settings.streamChanges.pipe(
    Stream.runForEach((next) =>
      Effect.gen(function* () {
        const nextAllowed = next.allowRemoteComputerControl === true;
        cachedRemoteAllowed = nextAllowed;
        if (!nextAllowed && activeLeaseOwner?.startsWith("peer:")) {
          yield* updateControl(
            {
              controller: "unclaimed",
              activeLeaseOwner: undefined,
              activeThreadId: undefined,
              activeApp: undefined,
              activeWindowId: undefined,
              activeWindowTitle: undefined,
            },
            true,
          );
        }
      }),
    ),
    Effect.ignore,
    Effect.forkScoped,
  );

  const checkAgentMayOperateSync = (
    caller: ComputerCallerContext,
    expectedGeneration?: number,
  ): ComputerControlError | null => {
    if (caller.provenance.kind === "peer" && !cachedRemoteAllowed) {
      return new ComputerControlError({
        code: "policy-denied",
        detail:
          "Remote Computer Use is disabled on this machine. Enable Allow linked environments in Settings → Control.",
      });
    }
    if (controlState.controller === "you") {
      return new ComputerControlError({
        code: "control-interrupted",
        detail:
          "The user currently has control of the computer. Wait until they hand control back.",
      });
    }
    if (controlState.pausedByHandoff) {
      return new ComputerControlError({
        code: "control-interrupted",
        detail: "Computer control is paused. Wait until the user resumes control.",
      });
    }
    const callerLease = leaseOwnerOf(caller);
    if (
      controlState.controller === "agent" &&
      activeLeaseOwner !== undefined &&
      activeLeaseOwner !== callerLease
    ) {
      return new ComputerControlError({
        code: "control-interrupted",
        detail: "Another agent session currently holds the computer control lease.",
      });
    }
    if (expectedGeneration !== undefined && controlState.generation !== expectedGeneration) {
      return new ComputerControlError({
        code: "control-interrupted",
        detail:
          "Interrupted because control changed mid-batch. Take a fresh snapshot before continuing.",
      });
    }
    return null;
  };

  const assertAgentMayOperate = (
    caller: ComputerCallerContext,
    expectedGeneration?: number,
  ): Effect.Effect<void, ComputerControlError> => {
    const err = checkAgentMayOperateSync(caller, expectedGeneration);
    return err === null ? Effect.void : Effect.fail(err);
  };

  const ensurePolicyAndApproval = Effect.fn("ComputerControlService.ensurePolicyAndApproval")(
    function* (
      caller: ComputerCallerContext,
      target: string,
      targetLabel: string,
      tier: SurfaceAccessTier,
      actionSummary: string,
      windowTitle?: string,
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
        interactionMode: caller.interactionMode,
        maxRuntimeMode: caller.maxRuntimeMode,
        surface: "computer",
        target,
        targetLabel,
        windowTitle,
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
      yield* publishApprovals;

      const answer = yield* Deferred.await(deferred).pipe(
        Effect.timeoutOption(APPROVAL_TIMEOUT),
        Effect.ensuring(
          Effect.sync(() => {
            pendingApprovals.delete(approvalId);
          }).pipe(Effect.andThen(publishApprovals)),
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
        return created.id;
      }

      return undefined;
    },
  );

  const resolveViewerWindow = Effect.fn("ComputerControlService.resolveViewerWindow")(function* () {
    const windows = (yield* listWindowsCached(false)).filter((win) => !isHardDeniedWindow(win));
    if (controlState.activeWindowId !== undefined) {
      const active = windows.find((win) => win.windowId === controlState.activeWindowId);
      if (active !== undefined) return active;
    }
    if (controlState.activeApp !== undefined) {
      const byApp = windows.find((win) => windowMatchesAppHint(win, controlState.activeApp!));
      if (byApp !== undefined) return byApp;
    }
    return windows.find((win) => win.focused) ?? windows[0];
  });

  const resolveTargetForAgent = Effect.fn("ComputerControlService.resolveTargetForAgent")(
    function* (
      app?: string,
      windowId?: string,
    ): Effect.fn.Return<ResolvedAgentTarget, ComputerControlError> {
      const trimmedWindowId = windowId?.trim();
      const trimmedApp = app?.trim();

      if (trimmedWindowId !== undefined && trimmedWindowId.length > 0) {
        const windows = yield* listWindowsCached(true);
        const match = windows.find((win) => win.windowId === trimmedWindowId);
        if (match === undefined) {
          return yield* new ComputerControlError({
            code: "invalid-input",
            detail: `Window '${trimmedWindowId}' was not found. Call computer_status to list open windows.`,
          });
        }
        if (trimmedApp && !windowMatchesAppHint(match, trimmedApp)) {
          return yield* new ComputerControlError({
            code: "invalid-input",
            detail: `Window '${trimmedWindowId}' belongs to ${match.appName}, not '${trimmedApp}'.`,
          });
        }
        return { kind: "window", window: match };
      }

      if (trimmedApp !== undefined && trimmedApp.length > 0) {
        if (trimmedApp.toLowerCase() === "desktop") {
          return { kind: "desktop" };
        }
        const windows = yield* listWindowsCached(true);
        const match =
          windows.find((win) => win.bundleId?.toLowerCase() === trimmedApp.toLowerCase()) ??
          windows.find((win) => win.appName.toLowerCase() === trimmedApp.toLowerCase()) ??
          windows.find((win) => win.appName.toLowerCase().includes(trimmedApp.toLowerCase()));
        if (match === undefined) {
          const denyReason = SurfacePolicy.checkHardDeny({
            surface: "computer",
            target: trimmedApp,
            targetLabel: trimmedApp,
          });
          if (denyReason !== null) {
            return yield* new ComputerControlError({
              code: "policy-denied",
              detail: denyReason,
            });
          }
          return yield* new ComputerControlError({
            code: "invalid-input",
            detail: `No open window matched '${trimmedApp}'. Launch it with computer_app or target 'desktop' explicitly.`,
          });
        }
        return { kind: "window", window: match };
      }

      const fallback = yield* resolveViewerWindow();
      return fallback !== undefined ? { kind: "window", window: fallback } : { kind: "desktop" };
    },
  );

  const resetCaptureBackoff = () => {
    lastFrameHash = null;
    unchangedFrameStreak = 0;
  };

  // Subscriber-driven background capture loop: ONLY runs while a viewer watches `/api/surface-media/stream`.
  // Keeps streaming during pausedByHandoff so the human can see the live screen they are taking over.
  const captureOneFrame = Effect.gen(function* () {
    if (!(yield* driver.enabled)) {
      lastFrameHash = null;
      unchangedFrameStreak += 1;
      yield* mediaHub.publishStatus(COMPUTER_MEDIA_STREAM_ID, {
        state: "unavailable",
        detail: "Computer Use is turned off. Enable it in Settings → Control.",
      });
      return;
    }
    let host = yield* driver.status;
    if (!host.running) {
      const canAutoAcquire =
        host.failure === undefined &&
        host.install?.state !== "error" &&
        host.install?.state !== "unsupported";
      const now = yield* Clock.currentTimeMillis;
      if (canAutoAcquire && now >= nextAcquireRetryAtMs) {
        yield* driver.acquire.pipe(Effect.ignore);
        host = yield* driver.status;
        if (!host.running) {
          acquireFailureStreak += 1;
          nextAcquireRetryAtMs =
            now + Math.min(30_000, 1_000 * 2 ** Math.min(5, acquireFailureStreak));
        } else {
          acquireFailureStreak = 0;
          nextAcquireRetryAtMs = 0;
        }
      }
    }
    if (!host.running) {
      lastFrameHash = null;
      unchangedFrameStreak += 1;
      yield* mediaHub.publishStatus(COMPUTER_MEDIA_STREAM_ID, {
        state: "unavailable",
        detail: host.failure ?? "Desktop control is starting or not installed yet.",
      });
      return;
    }

    const activeWindow = yield* resolveViewerWindow();
    const viewerMaxDimension = controlState.controller === "you" ? 1280 : 960;
    const frame = yield* withDriverClient(async (client) => {
      if (activeWindow !== undefined && activeWindow.pid !== undefined) {
        const state = await client.getWindowState({
          pid: activeWindow.pid,
          windowId: BigInt(activeWindow.windowId),
          includeAccessibilityTree: false,
          includeScreenshot: true,
          maxElements: 1,
          maxImageDimension: viewerMaxDimension,
        });
        const img = state.images[0];
        if (!img?.dataBase64) return null;
        return {
          dataBase64: img.dataBase64,
          mimeType: img.mimeType || state.screenshotMimeType || "image/png",
          frameValid: state.screenshotFrameValid,
          width: state.screenshotWidth,
          height: state.screenshotHeight,
          fallbackWidth: Math.max(1, Math.round(activeWindow.bounds?.width ?? 1280)),
          fallbackHeight: Math.max(1, Math.round(activeWindow.bounds?.height ?? 720)),
          appName: state.appName ?? activeWindow.appName,
          windowTitle: state.windowTitle ?? activeWindow.title,
        };
      }
      const desktop = await client.getDesktopState({ maxImageDimension: viewerMaxDimension });
      const img = desktop.images[0];
      if (!img?.dataBase64) return null;
      return {
        dataBase64: img.dataBase64,
        mimeType: img.mimeType || "image/png",
        frameValid: undefined as boolean | undefined,
        width: undefined as number | undefined,
        height: undefined as number | undefined,
        fallbackWidth: 1280,
        fallbackHeight: 720,
        appName: "Desktop",
        windowTitle: "Primary display",
      };
    }).pipe(Effect.orElseSucceed(() => null));

    if (frame === null) {
      lastFrameHash = null;
      unchangedFrameStreak += 1;
      yield* mediaHub.publishStatus(COMPUTER_MEDIA_STREAM_ID, {
        state: "idle",
        detail: "Waiting for an active window.",
      });
      return;
    }

    const frameHash = hashBase64Frame(frame.dataBase64);
    if (frameHash === lastFrameHash) {
      unchangedFrameStreak += 1;
      return;
    }
    lastFrameHash = frameHash;
    unchangedFrameStreak = 0;

    const bytes = Buffer.from(frame.dataBase64, "base64");
    const pngDims = frame.mimeType.includes("png") ? parsePngDimensions(bytes) : null;
    const width = Math.max(1, frame.width ?? pngDims?.width ?? frame.fallbackWidth);
    const height = Math.max(1, frame.height ?? pngDims?.height ?? frame.fallbackHeight);

    if (
      frame.frameValid === false ||
      (frame.frameValid === undefined &&
        frame.mimeType.includes("png") &&
        detectSolidBlackPng(bytes))
    ) {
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
        width,
        height,
        maxFps: Math.round(1000 / CAPTURE_ACTIVE_INTERVAL_MS),
        mimeType: frame.mimeType,
      },
      bytes,
    );
    yield* mediaHub.publishStatus(COMPUTER_MEDIA_STREAM_ID, {
      state: controlState.pausedByHandoff ? "paused" : "live",
      ...(controlState.pausedByHandoff && controlState.handoffReason
        ? { detail: controlState.handoffReason }
        : {}),
      activeApp: frame.appName,
      activeWindowTitle: frame.windowTitle,
    });
  });

  const captureLoop = Effect.forever(
    Effect.gen(function* () {
      yield* captureOneFrame;
      const delayMs =
        unchangedFrameStreak >= CAPTURE_IDLE_THRESHOLD
          ? CAPTURE_IDLE_INTERVAL_MS
          : CAPTURE_ACTIVE_INTERVAL_MS;
      yield* Effect.sleep(`${delayMs} millis`);
    }),
  );

  const reconcileCaptureLoop = captureMutex.withPermits(1)(
    Effect.gen(function* () {
      const count = yield* mediaHub.subscriberCount(COMPUTER_MEDIA_STREAM_ID);
      if (count > 0 && captureFiber === null) {
        resetCaptureBackoff();
        captureFiber = yield* captureLoop.pipe(
          Effect.asVoid,
          Effect.ignoreCause,
          Effect.forkIn(workers),
        );
      } else if (count === 0 && captureFiber !== null) {
        const running = captureFiber;
        captureFiber = null;
        resetCaptureBackoff();
        yield* Fiber.interrupt(running).pipe(Effect.ignore);
      }
    }),
  );

  const unsubscribeMediaSubs = yield* mediaHub.onSubscribers(COMPUTER_MEDIA_STREAM_ID, () => {
    void runForked(reconcileCaptureLoop);
  });
  yield* Effect.addFinalizer(() =>
    Effect.sync(unsubscribeMediaSubs).pipe(
      Effect.andThen(
        captureMutex.withPermits(1)(
          Effect.gen(function* () {
            const running = captureFiber;
            captureFiber = null;
            if (running !== null) {
              yield* Fiber.interrupt(running).pipe(Effect.ignore);
            }
          }),
        ),
      ),
    ),
  );

  // Forward human takeover input coming over `/api/surface-media/input` directly to Cua Driver.
  const unsubscribeInput = yield* mediaHub.registerInputHandler(
    COMPUTER_MEDIA_STREAM_ID,
    Effect.fn("ComputerControlService.handleHumanInput")(function* (event: ComputerInputEvent) {
      if (event.kind === "pointerMove") {
        const now = yield* Clock.currentTimeMillis;
        if (now - lastPointerMoveAtMs < POINTER_MOVE_MIN_INTERVAL_MS) {
          return;
        }
        lastPointerMoveAtMs = now;
      }

      if (controlState.controller !== "you") {
        // Human input always wins! Automatically claim takeover and invalidate agent refs.
        yield* updateControl(
          {
            controller: "you",
            pausedByHandoff: false,
            pausedBy: "user",
            handoffReason: undefined,
          },
          true,
        );
      }
      resetCaptureBackoff();

      const targetWindow = yield* resolveViewerWindow();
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
              amount: Math.max(1, Math.min(20, Math.round(Math.abs(event.deltaY) / 40) || 1)),
              delivery_mode: "foreground",
            });
            return;
          case "key":
            if (event.modifiers && event.modifiers.length > 0) {
              await client.callTool("hotkey", {
                target: targetPayload,
                keys: [...event.modifiers, event.key],
                delivery_mode: "foreground",
              });
            } else {
              await client.callTool("press_key", {
                target: targetPayload,
                key: event.key,
                delivery_mode: "foreground",
              });
            }
            return;
          case "text":
            await client.callTool("type_text", {
              target: targetPayload,
              text: event.text,
              delivery_mode: "foreground",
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
    yield* assertRemoteAllowed(caller);
    yield* assertAgentMayOperate(caller);

    const resolved = yield* resolveTargetForAgent(options.app, options.windowId);
    const win = resolved.kind === "window" ? resolved.window : undefined;
    if (win !== undefined && win.pid === undefined) {
      return yield* new ComputerControlError({
        code: "unavailable",
        detail: `Window '${win.appName}' does not expose a process ID for targeted capture.`,
      });
    }

    const targetName = win !== undefined ? (win.bundleId ?? win.appName) : "desktop";
    const targetLabel = win !== undefined ? win.appName : "Desktop";

    yield* ensurePolicyAndApproval(
      caller,
      targetName,
      targetLabel,
      "view",
      `Inspect ${targetLabel}`,
      win?.title,
    );
    yield* assertRemoteAllowed(caller);
    yield* assertAgentMayOperate(caller);
    const liveWin = yield* verifyLiveTargetSafety(win);

    const updatedControl = yield* updateControl(
      {
        activeThreadId: caller.threadId,
        activeLeaseOwner: leaseOwnerOf(caller),
        activeApp: targetLabel,
        ...(liveWin !== undefined
          ? { activeWindowId: liveWin.windowId, activeWindowTitle: liveWin.title }
          : { activeWindowId: undefined, activeWindowTitle: undefined }),
      },
      true,
    );
    const generation = updatedControl.generation;
    const includeImage = options.includeImage ?? true;
    const includeTree = options.includeTree ?? true;
    const maxElements = Math.min(200, Math.max(10, options.maxElements ?? 80));
    const maxImageDimension = Math.min(1920, Math.max(480, options.maxImageDimension ?? 1280));

    if (win !== undefined && win.pid !== undefined) {
      const state = yield* withDriverClientChecked(
        (client) =>
          client.getWindowState({
            pid: win.pid!,
            windowId: BigInt(win.windowId),
            query: options.query,
            includeAccessibilityTree: includeTree,
            includeScreenshot: includeImage,
            maxElements,
            maxImageDimension,
          }),
        () => checkAgentMayOperateSync(caller, generation),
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
          ...(el.value && !el.isPassword ? { value: el.value } : {}),
          ...(el.enabled !== undefined ? { enabled: el.enabled } : {}),
        });
      }
      if (controlState.generation === generation) {
        elementRefs = nextRefs;
      }

      const img = includeImage ? state.images[0] : undefined;
      let captureDiagnostic: ComputerCaptureDiagnostic = "ok";
      let diagnosticHint: string | undefined;
      let width = state.screenshotWidth ?? Math.max(1, Math.round(win.bounds?.width ?? 1280));
      let height = state.screenshotHeight ?? Math.max(1, Math.round(win.bounds?.height ?? 720));

      if (includeImage) {
        if (!img?.dataBase64) {
          captureDiagnostic = "unavailable";
          diagnosticHint = "No image returned for this window.";
        } else {
          const bytes = Buffer.from(img.dataBase64, "base64");
          const mime = img.mimeType || state.screenshotMimeType || "image/png";
          const pngDims = mime.includes("png") ? parsePngDimensions(bytes) : null;
          if (state.screenshotWidth === undefined && pngDims !== null) {
            width = pngDims.width;
            height = pngDims.height;
          }
          if (
            state.screenshotFrameValid === false ||
            (state.screenshotFrameValid === undefined &&
              mime.includes("png") &&
              detectSolidBlackPng(bytes))
          ) {
            captureDiagnostic = "occluded_uncomposited";
            diagnosticHint =
              "Captured frame is solid black (occluded window on uncomposited X11). Focus the window first or use a composited desktop.";
          }
        }
      }

      const treeMarkdown = truncateTreeMarkdown(state.treeMarkdown);
      return {
        target: targetName,
        appName: state.appName ?? win.appName,
        windowId: win.windowId,
        windowTitle: state.windowTitle ?? win.title,
        generation,
        width,
        height,
        scaleFactor: state.screenshotScale ?? 1,
        elements,
        ...(treeMarkdown !== undefined ? { treeMarkdown } : {}),
        captureDiagnostic,
        ...(diagnosticHint !== undefined ? { diagnosticHint } : {}),
        ...(img?.mimeType ? { mimeType: img.mimeType } : {}),
        ...(img?.dataBase64 ? { imageBase64: img.dataBase64 } : {}),
        capturedAt: yield* nowIso,
      };
    }

    const desktop = yield* withDriverClientChecked(
      (client) => client.getDesktopState({ maxImageDimension }),
      () => checkAgentMayOperateSync(caller, generation),
    );
    const img = includeImage ? desktop.images[0] : undefined;
    let width = maxImageDimension;
    let height = Math.round((maxImageDimension * 9) / 16);
    if (img?.dataBase64) {
      const mime = img.mimeType || "image/png";
      if (mime.includes("png")) {
        const pngDims = parsePngDimensions(Buffer.from(img.dataBase64, "base64"));
        if (pngDims !== null) {
          width = pngDims.width;
          height = pngDims.height;
        }
      }
    }
    const treeMarkdown = truncateTreeMarkdown(desktop.text);
    return {
      target: "desktop",
      appName: "Desktop",
      generation,
      width,
      height,
      scaleFactor: 1,
      elements: [],
      ...(treeMarkdown !== undefined ? { treeMarkdown } : {}),
      captureDiagnostic: !includeImage || img?.dataBase64 ? "ok" : "unavailable",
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
      for (let i = 0; i < options.actions.length; i++) {
        const action = options.actions[i]!;
        if (
          action.kind === "click" &&
          action.ref === undefined &&
          (action.x === undefined || action.y === undefined)
        ) {
          return yield* new ComputerControlError({
            code: "invalid-input",
            detail: `Action ${i} (click) requires either 'ref' or both 'x' and 'y'.`,
          });
        }
        if (
          action.kind === "wait" &&
          (!Number.isFinite(action.ms) || action.ms < 0 || action.ms > MAX_WAIT_MS)
        ) {
          return yield* new ComputerControlError({
            code: "invalid-input",
            detail: `Action ${i} (wait) must specify ms between 0 and ${MAX_WAIT_MS}.`,
          });
        }
      }

      yield* assertRemoteAllowed(caller);
      yield* assertAgentMayOperate(caller);

      const resolved = yield* resolveTargetForAgent(options.app, options.windowId);
      const win = resolved.kind === "window" ? resolved.window : undefined;
      if (win !== undefined && win.pid === undefined) {
        return yield* new ComputerControlError({
          code: "unavailable",
          detail: `Window '${win.appName}' does not expose a process ID for targeted input.`,
        });
      }

      const targetName = win !== undefined ? (win.bundleId ?? win.appName) : "desktop";
      const targetLabel = win !== undefined ? win.appName : "Desktop";
      const deliveryMode =
        options.dispatch ?? (resolved.kind === "window" ? "background" : "foreground");
      const requiresFullTier =
        resolved.kind === "desktop" ||
        deliveryMode === "foreground" ||
        options.actions.some(
          (action) => action.kind === "key" && (action.modifiers?.length ?? 0) > 0,
        );
      const tier: SurfaceAccessTier = requiresFullTier ? "full" : "act";
      const summary = options.actions.map((action) => action.kind).join(" → ");

      const grantId = yield* ensurePolicyAndApproval(
        caller,
        targetName,
        targetLabel,
        tier,
        `${summary} in ${targetLabel}`,
        win?.title,
      );

      yield* assertRemoteAllowed(caller);
      yield* assertAgentMayOperate(caller);

      const cacheKey =
        options.batchId !== undefined
          ? `${leaseOwnerOf(caller)}:${targetName}:${options.batchId}`
          : undefined;
      if (cacheKey !== undefined) {
        const cached = idempotencyCache.get(cacheKey);
        if (cached !== undefined) {
          return { ...cached, replayedFromBatchId: true };
        }
      }

      yield* updateControl(
        {
          controller: "agent",
          activeThreadId: caller.threadId,
          activeLeaseOwner: leaseOwnerOf(caller),
          activeApp: targetLabel,
          ...(win !== undefined
            ? { activeWindowId: win.windowId, activeWindowTitle: win.title }
            : { activeWindowId: undefined, activeWindowTitle: undefined }),
        },
        false,
      );

      const startGen = controlState.generation;
      const targetPayload =
        win !== undefined && win.pid !== undefined
          ? { kind: "window", pid: win.pid, window_id: Number(win.windowId) }
          : { kind: "desktop", display_id: "primary" };

      const validateWindowPoint = (
        x: number,
        y: number,
        bounds: ComputerWindow["bounds"],
      ): string | null => {
        if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) {
          return `Invalid coordinates (${x}, ${y}).`;
        }
        if (bounds !== undefined && (x > bounds.width + 2 || y > bounds.height + 2)) {
          return `Coordinates (${x}, ${y}) are outside ${targetLabel}'s window bounds (${bounds.width}x${bounds.height}).`;
        }
        return null;
      };

      const desktopPointsForAction = (
        action: ComputerActionItem,
      ): ReadonlyArray<{ readonly x: number; readonly y: number }> => {
        if (win !== undefined) return [];
        switch (action.kind) {
          case "click":
            return action.x !== undefined && action.y !== undefined
              ? [{ x: action.x, y: action.y }]
              : [];
          case "move":
            return [{ x: action.x, y: action.y }];
          case "drag":
            return [
              { x: action.fromX, y: action.fromY },
              { x: action.toX, y: action.toY },
            ];
          case "scroll":
            return [{ x: action.x ?? 400, y: action.y ?? 400 }];
          default:
            return [];
        }
      };

      let completedCount = 0;
      let failedIndex: number | undefined;
      let errorDetail: string | undefined;

      for (let i = 0; i < options.actions.length; i++) {
        const remoteErr = yield* assertRemoteAllowed(caller).pipe(Effect.result);
        if (remoteErr._tag === "Failure") {
          failedIndex = i;
          errorDetail = remoteErr.failure.detail;
          break;
        }
        const preErr = checkAgentMayOperateSync(caller, startGen);
        if (preErr !== null) {
          failedIndex = i;
          errorDetail = preErr.detail;
          break;
        }
        const action = options.actions[i]!;
        if (action.kind === "wait") {
          yield* Effect.sleep(`${action.ms} millis`);
          completedCount += 1;
          continue;
        }

        // Revalidate live window state before every input primitive (fail closed on driver error,
        // protected frontmost window, protected pointer hit, or missing stacking order).
        const liveTargetResult = yield* verifyLiveTargetSafety(
          win,
          desktopPointsForAction(action),
        ).pipe(Effect.result);
        if (liveTargetResult._tag === "Failure") {
          failedIndex = i;
          errorDetail = liveTargetResult.failure.detail;
          break;
        }
        const liveWin = liveTargetResult.success;
        const activeBounds = liveWin?.bounds ?? win?.bounds;

        const actionRef = "ref" in action ? action.ref : undefined;
        let resolvedElementIndex: number | undefined;
        if (actionRef !== undefined) {
          const entry = elementRefs.get(actionRef);
          if (entry === undefined || entry.generation !== startGen) {
            failedIndex = i;
            errorDetail = `Element ref ${actionRef} is stale or unknown (current generation ${startGen}). Call computer_snapshot first.`;
            break;
          }
          if (win === undefined || entry.windowId !== win.windowId) {
            failedIndex = i;
            errorDetail = `Element ref ${actionRef} does not belong to the active target window. Call computer_snapshot first.`;
            break;
          }
          resolvedElementIndex = entry.elementIndex;
        } else if (action.kind === "click" && action.x !== undefined && action.y !== undefined) {
          const boundsErr = validateWindowPoint(action.x, action.y, activeBounds);
          if (boundsErr !== null) {
            failedIndex = i;
            errorDetail = boundsErr;
            break;
          }
        } else if (action.kind === "move") {
          const boundsErr = validateWindowPoint(action.x, action.y, activeBounds);
          if (boundsErr !== null) {
            failedIndex = i;
            errorDetail = boundsErr;
            break;
          }
        } else if (action.kind === "drag") {
          const fromErr = validateWindowPoint(action.fromX, action.fromY, activeBounds);
          const toErr = validateWindowPoint(action.toX, action.toY, activeBounds);
          if (fromErr !== null || toErr !== null) {
            failedIndex = i;
            errorDetail = fromErr ?? toErr ?? "Invalid drag coordinates.";
            break;
          }
        }

        // Always validate scroll deltaY and coordinates even when a ref was provided.
        if (action.kind === "scroll") {
          if (!Number.isFinite(action.deltaY)) {
            failedIndex = i;
            errorDetail = `Invalid scroll deltaY (${action.deltaY}).`;
            break;
          }
          const scrollX =
            action.x ?? (activeBounds !== undefined ? Math.round(activeBounds.width / 2) : 400);
          const scrollY =
            action.y ?? (activeBounds !== undefined ? Math.round(activeBounds.height / 2) : 400);
          const boundsErr = validateWindowPoint(scrollX, scrollY, activeBounds);
          if (boundsErr !== null) {
            failedIndex = i;
            errorDetail = boundsErr;
            break;
          }
        }

        const verifyLiveWithinClient = async (
          client: ComputerDriverClient,
        ): Promise<string | null> => {
          const authErrBefore = checkAgentMayOperateSync(caller, startGen);
          if (authErrBefore !== null) return authErrBefore.detail;
          try {
            const windowsNow = await client.listWindows();
            // Recheck authority/generation after awaiting listWindows() so takeover or remote
            // disable occurring during enumeration still cancels the pending continuation.
            const authErrAfter = checkAgentMayOperateSync(caller, startGen);
            if (authErrAfter !== null) return authErrAfter.detail;
            if (win !== undefined) {
              const currentWin = windowsNow.find(
                (candidate) => candidate.windowId === win.windowId,
              );
              if (currentWin === undefined) {
                return `Target window '${win.appName}' closed mid-action.`;
              }
              return hardDenyReasonForWindow(currentWin);
            }
            return checkDesktopTargetSafe(windowsNow);
          } catch {
            return "Could not verify live window state before continuation.";
          }
        };

        const stepResult = yield* withDriverClientChecked(
          async (client) => {
            switch (action.kind) {
              case "click":
                return client.callTool("click", {
                  target: targetPayload,
                  ...(resolvedElementIndex !== undefined
                    ? { element_index: resolvedElementIndex }
                    : { x: action.x!, y: action.y! }),
                  button: action.button ?? "left",
                  count: action.clicks ?? 1,
                  delivery_mode: deliveryMode,
                });
              case "move":
                return client.callTool("move_cursor", {
                  target: targetPayload,
                  x: action.x,
                  y: action.y,
                  delivery_mode: deliveryMode,
                });
              case "drag":
                return client.callTool("drag", {
                  target: targetPayload,
                  from_x: action.fromX,
                  from_y: action.fromY,
                  to_x: action.toX,
                  to_y: action.toY,
                  delivery_mode: deliveryMode,
                });
              case "type": {
                if (resolvedElementIndex !== undefined) {
                  const focusClick = await client.callTool("click", {
                    target: targetPayload,
                    element_index: resolvedElementIndex,
                    delivery_mode: deliveryMode,
                  });
                  if (focusClick.isError) return focusClick;
                  const afterFocusErr = await verifyLiveWithinClient(client);
                  if (afterFocusErr !== null) {
                    return { isError: true, text: afterFocusErr, images: [] };
                  }
                }
                const typed = await client.callTool("type_text", {
                  target: targetPayload,
                  text: action.text,
                  delivery_mode: deliveryMode,
                });
                if (!typed.isError && action.submit) {
                  const afterTypeErr = await verifyLiveWithinClient(client);
                  if (afterTypeErr !== null) {
                    return { isError: true, text: afterTypeErr, images: [] };
                  }
                  return client.callTool("press_key", {
                    target: targetPayload,
                    key: "Return",
                    delivery_mode: deliveryMode,
                  });
                }
                return typed;
              }
              case "key":
                if (action.modifiers && action.modifiers.length > 0) {
                  return client.callTool("hotkey", {
                    target: targetPayload,
                    keys: [...action.modifiers, action.key],
                    delivery_mode: deliveryMode,
                  });
                }
                return client.callTool("press_key", {
                  target: targetPayload,
                  key: action.key,
                  delivery_mode: deliveryMode,
                });
              case "scroll":
                return client.callTool("scroll", {
                  target: targetPayload,
                  x:
                    action.x ??
                    (activeBounds !== undefined ? Math.round(activeBounds.width / 2) : 400),
                  y:
                    action.y ??
                    (activeBounds !== undefined ? Math.round(activeBounds.height / 2) : 400),
                  direction: action.deltaY >= 0 ? "down" : "up",
                  amount: Math.max(1, Math.min(20, Math.round(Math.abs(action.deltaY) / 40) || 3)),
                  delivery_mode: deliveryMode,
                });
            }
          },
          () => checkAgentMayOperateSync(caller, startGen),
        ).pipe(Effect.result);

        if (stepResult._tag === "Failure") {
          failedIndex = i;
          errorDetail = stepResult.failure.detail;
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

      resetCaptureBackoff();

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

      const output: ComputerActOutput = {
        ok: failedIndex === undefined,
        completedCount,
        ...(failedIndex !== undefined ? { failedIndex } : {}),
        ...(errorDetail !== undefined ? { error: errorDetail } : {}),
        generation: controlState.generation,
      };

      if (cacheKey !== undefined && output.ok) {
        if (idempotencyCache.size >= MAX_IDEMPOTENCY_ENTRIES) {
          const oldest = idempotencyCache.keys().next().value;
          if (oldest !== undefined) idempotencyCache.delete(oldest);
        }
        idempotencyCache.set(cacheKey, output);
      }

      return output;
    },
  );

  const appOperation: ComputerControlService["Service"]["appOperation"] = Effect.fn(
    "ComputerControlService.appOperation",
  )(function* (caller, options) {
    yield* assertRemoteAllowed(caller);
    if (!(yield* driver.enabled)) {
      return yield* new ComputerControlError({
        code: "disabled",
        detail: "Computer Use is disabled. Enable it in Settings → Control.",
      });
    }
    if (options.action === "list") {
      const allWindows = yield* listWindowsCached(true);
      const allApps = yield* listAppsCached(true, allWindows);
      const windows = allWindows.filter((win) => !isHardDeniedWindow(win));
      const apps = allApps.filter((app) => !isHardDeniedApp(app));
      return {
        ok: true,
        detail: `Found ${apps.length} apps and ${windows.length} open windows.`,
        apps,
        windows,
      };
    }

    yield* assertAgentMayOperate(caller);

    const trimmedWindowId = options.windowId?.trim();
    const trimmedApp = options.app?.trim();
    if (!trimmedApp && !trimmedWindowId) {
      return yield* new ComputerControlError({
        code: "invalid-input",
        detail: `Specify an app name or windowId for ${options.action}.`,
      });
    }

    let resolvedTarget = trimmedApp ?? "";
    let resolvedLabel = trimmedApp ?? "";
    let resolvedWindowTitle: string | undefined;
    let resolvedWindow: ComputerWindow | undefined;

    if (trimmedWindowId) {
      const windows = yield* listWindowsCached(true);
      const match = windows.find((win) => win.windowId === trimmedWindowId);
      if (match === undefined) {
        return yield* new ComputerControlError({
          code: "invalid-input",
          detail: `Window '${trimmedWindowId}' was not found. Call computer_status to list open windows.`,
        });
      }
      if (trimmedApp && !windowMatchesAppHint(match, trimmedApp)) {
        return yield* new ComputerControlError({
          code: "invalid-input",
          detail: `Window '${trimmedWindowId}' belongs to ${match.appName}, not '${trimmedApp}'.`,
        });
      }
      resolvedWindow = match;
      resolvedTarget = match.bundleId ?? match.appName;
      resolvedLabel = match.appName;
      resolvedWindowTitle = match.title;
    } else if (trimmedApp) {
      const rawDeny = SurfacePolicy.checkHardDeny({
        surface: "computer",
        target: trimmedApp,
        targetLabel: trimmedApp,
      });
      if (rawDeny !== null) {
        return yield* new ComputerControlError({
          code: "policy-denied",
          detail: rawDeny,
        });
      }
      const windows = yield* listWindowsCached(true);
      const matchedWin = windows.find((win) => windowMatchesAppHint(win, trimmedApp));
      if (matchedWin !== undefined) {
        resolvedWindow = matchedWin;
        resolvedTarget = matchedWin.bundleId ?? matchedWin.appName;
        resolvedLabel = matchedWin.appName;
        resolvedWindowTitle = matchedWin.title;
      } else {
        const apps = yield* listAppsCached(false, windows);
        const lower = trimmedApp.toLowerCase();
        const matchedApp = apps.find(
          (app) => app.bundleId?.toLowerCase() === lower || app.name.toLowerCase() === lower,
        );
        if (matchedApp !== undefined) {
          resolvedTarget = matchedApp.bundleId ?? matchedApp.name;
          resolvedLabel = matchedApp.name;
        }
      }
    }

    const grantId = yield* ensurePolicyAndApproval(
      caller,
      resolvedTarget,
      resolvedLabel,
      "full",
      `${options.action} ${resolvedLabel}`,
      resolvedWindowTitle,
    );

    yield* assertRemoteAllowed(caller);
    yield* assertAgentMayOperate(caller);
    if (resolvedWindow !== undefined) {
      yield* verifyLiveTargetSafety(resolvedWindow);
    }

    const toolName =
      options.action === "launch"
        ? "launch_app"
        : options.action === "focus"
          ? "focus_window"
          : "quit_app";
    const result = yield* withDriverClientChecked(
      (client) =>
        client.callTool(toolName, {
          ...(resolvedLabel ? { app_name: resolvedLabel, name: resolvedLabel } : {}),
          ...(resolvedWindow !== undefined ? { window_id: Number(resolvedWindow.windowId) } : {}),
        }),
      () => checkAgentMayOperateSync(caller),
    );
    const toolErr = extractToolResultError(result);
    const ok = toolErr === null;

    const entry = yield* policy.recordJournal({
      ...(caller.threadId !== undefined ? { threadId: caller.threadId } : {}),
      surface: "computer",
      target: resolvedTarget,
      targetLabel: resolvedLabel,
      tool: "computer_app",
      summary: `${options.action} ${resolvedLabel}`,
      tier: "full",
      ...(grantId !== undefined ? { grantId } : {}),
      ok,
      ...(toolErr !== null ? { error: toolErr } : {}),
    });
    yield* PubSub.publish(eventsPubSub, { type: "journalEntry", entry });
    cachedWindows = null;
    cachedApps = null;
    resetCaptureBackoff();

    return {
      ok,
      detail: toolErr ?? `${options.action} succeeded for ${resolvedLabel}.`,
    };
  });

  const handoff: ComputerControlService["Service"]["handoff"] = Effect.fn(
    "ComputerControlService.handoff",
  )(function* (caller, options) {
    yield* assertRemoteAllowed(caller);
    if (!(yield* driver.enabled)) {
      return yield* new ComputerControlError({
        code: "disabled",
        detail: "Computer Use is disabled. Enable it in Settings → Control.",
      });
    }
    if (options.action === "status") {
      return controlState;
    }
    if (caller.interactionMode === "plan") {
      return yield* new ComputerControlError({
        code: "policy-denied",
        detail: "Computer handoff pause is blocked in plan mode.",
      });
    }
    yield* assertAgentMayOperate(caller);

    return yield* updateControl(
      {
        controller: "you",
        pausedByHandoff: true,
        pausedBy: "agent",
        handoffReason: options.reason ?? "The agent paused and asked you to take over.",
        activeThreadId: caller.threadId,
        activeLeaseOwner: undefined,
      },
      true,
    );
  });

  const control: ComputerControlService["Service"]["control"] = Effect.fn(
    "ComputerControlService.control",
  )(function* (input) {
    switch (input.action) {
      case "take":
        yield* updateControl(
          {
            controller: "you",
            pausedByHandoff: false,
            pausedBy: "user",
            handoffReason: undefined,
          },
          true,
        );
        break;
      case "release":
      case "resume":
        yield* updateControl(
          {
            controller: "unclaimed",
            pausedByHandoff: false,
            pausedBy: undefined,
            handoffReason: undefined,
            activeThreadId: undefined,
          },
          true,
        );
        break;
      case "pause":
        yield* updateControl(
          {
            controller: "you",
            pausedByHandoff: true,
            pausedBy: "user",
            handoffReason: input.reason ?? "Paused by user.",
          },
          true,
        );
        break;
      case "stop": {
        for (const pending of pendingApprovals.values()) {
          yield* Deferred.succeed(pending.deferred, "deny");
        }
        pendingApprovals.clear();
        yield* publishApprovals;
        yield* updateControl(
          {
            controller: "you",
            pausedByHandoff: true,
            pausedBy: "user",
            handoffReason: input.reason ?? "Stopped by user.",
            activeThreadId: undefined,
          },
          true,
        );
        break;
      }
    }
    resetCaptureBackoff();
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

  const eventsStream: Stream.Stream<ComputerEvent> = Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(eventsPubSub);
      const initial = yield* buildSnapshotState();
      return Stream.concat(
        Stream.succeed<ComputerEvent>({ type: "snapshot", snapshot: initial }),
        Stream.fromSubscription(subscription),
      );
    }),
  );

  return ComputerControlService.of({
    snapshotState: buildSnapshotState(),
    events: eventsStream,
    installDriver: Effect.fn("ComputerControlService.installDriver")(function* (options) {
      acquireFailureStreak = 0;
      nextAcquireRetryAtMs = 0;
      if (options?.reinstall === true) {
        yield* invalidatePooledDriver;
      }
      const host = yield* driver.ensureInstalled(options);
      yield* publishHost;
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
