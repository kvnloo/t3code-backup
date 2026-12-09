import {
  connectSurfaceMediaStream,
  openSurfaceMediaInputChannel,
  type SurfaceMediaInputChannel,
} from "@t3tools/client-runtime/surface/surfaceMediaStream";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type ComputerApprovalDecision,
  type EnvironmentId,
  type SurfaceMediaConfig,
  type SurfaceMediaStatus,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  ActivityIcon,
  AlertTriangleIcon,
  CheckIcon,
  HandIcon,
  MonitorIcon,
  PlayIcon,
  SettingsIcon,
  SquareIcon,
  XIcon,
} from "lucide-react";
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type WheelEvent,
} from "react";

import { computerEnvironment, useComputerSnapshot } from "~/state/computer";
import { useEnvironmentScope } from "~/state/session";
import {
  buildSurfaceMediaInputUrl,
  buildSurfaceMediaStreamUrl,
  refreshSurfaceMediaAccess,
  useSurfaceMediaAccess,
} from "~/state/surfaceMedia";
import { useAtomCommand } from "~/state/use-atom-command";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";

const COMPUTER_STREAM_ID = "computer:local";

function drawSurfaceFrameToCanvas(
  canvas: HTMLCanvasElement | null,
  ctxRef: { current: CanvasRenderingContext2D | null },
  frame: ImageBitmap | VideoFrame,
): void {
  try {
    if (!canvas) return;
    const width = "displayWidth" in frame ? frame.displayWidth : frame.width;
    const height = "displayHeight" in frame ? frame.displayHeight : frame.height;
    if (width <= 0 || height <= 0) return;
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    let ctx = ctxRef.current;
    if (ctx === null || ctx.canvas !== canvas) {
      ctx = canvas.getContext("2d");
      ctxRef.current = ctx;
    }
    ctx?.drawImage(frame, 0, 0, width, height);
  } finally {
    frame.close();
  }
}

const MAX_AUTH_REFRESH_RETRIES = 3;
const AUTH_REFRESH_BASE_MS = 2_000;

export function ComputerPanel({
  environmentId,
  visible,
}: {
  readonly environmentId: EnvironmentId;
  readonly visible: boolean;
}) {
  const gt = useGT();
  const snapshot = useComputerSnapshot(environmentId);
  const mediaAccess = useSurfaceMediaAccess(environmentId, { retry: visible });
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);

  const controlComputer = useAtomCommand(computerEnvironment.control, { reportFailure: false });
  const resolveApproval = useAtomCommand(computerEnvironment.resolveApproval, {
    reportFailure: false,
  });

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const ctxRef = useRef<CanvasRenderingContext2D | null>(null);
  const inputChannelRef = useRef<SurfaceMediaInputChannel | null>(null);
  const pendingWheelRef = useRef<{ x: number; y: number; deltaX: number; deltaY: number } | null>(
    null,
  );
  const wheelRafRef = useRef<number | null>(null);
  const streamAuthRetryRef = useRef<{
    key: string;
    count: number;
    timer: ReturnType<typeof setTimeout> | null;
  }>({
    key: "",
    count: 0,
    timer: null,
  });
  const inputAuthRetryRef = useRef<{
    key: string;
    count: number;
    timer: ReturnType<typeof setTimeout> | null;
  }>({
    key: "",
    count: 0,
    timer: null,
  });
  const [docVisible, setDocVisible] = useState(
    () => typeof document === "undefined" || !document.hidden,
  );
  const [mediaConfigEntry, setMediaConfigEntry] = useState<{
    readonly envId: EnvironmentId;
    readonly value: SurfaceMediaConfig;
  } | null>(null);
  const [mediaStatusEntry, setMediaStatusEntry] = useState<{
    readonly envId: EnvironmentId;
    readonly value: SurfaceMediaStatus;
  } | null>(null);
  const [frameEnvId, setFrameEnvId] = useState<EnvironmentId | null>(null);
  const [showJournal, setShowJournal] = useState(false);
  const [busyControl, setBusyControl] = useState(false);
  const [busyApprovalId, setBusyApprovalId] = useState<string | null>(null);

  const mediaConfig = mediaConfigEntry?.envId === environmentId ? mediaConfigEntry.value : null;
  const mediaStatus = mediaStatusEntry?.envId === environmentId ? mediaStatusEntry.value : null;
  const hasFrame = frameEnvId === environmentId;

  const enabled = snapshot?.enabled === true;
  const host = snapshot?.host;
  const control = snapshot?.control;
  const pendingApprovals = snapshot?.pendingApprovals ?? [];
  const journal = snapshot?.recentJournal ?? [];

  // Pause media subscription whenever the browser tab/window is hidden.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Tracks browser document visibility to avoid background streaming work.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibilityChange = () => setDocVisible(!document.hidden);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, []);

  // Connect to dedicated binary `/api/surface-media/stream` ONLY while panel and document are visible.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronizes the browser fetch stream and canvas sink with visibility and auth access.
  useEffect(() => {
    if (!visible || !docVisible || !enabled || !mediaAccess) {
      return;
    }
    if (streamAuthRetryRef.current.key !== environmentId) {
      streamAuthRetryRef.current.key = environmentId;
      streamAuthRetryRef.current.count = 0;
    }
    const scheduleAuthRefresh = () => {
      const state = streamAuthRetryRef.current;
      if (state.count >= MAX_AUTH_REFRESH_RETRIES || state.timer !== null) return;
      const delay = AUTH_REFRESH_BASE_MS * 2 ** state.count;
      state.count += 1;
      state.timer = setTimeout(() => {
        state.timer = null;
        refreshSurfaceMediaAccess(environmentId);
      }, delay);
    };
    const streamUrl = buildSurfaceMediaStreamUrl(mediaAccess, COMPUTER_STREAM_ID);
    const disconnect = connectSurfaceMediaStream(
      streamUrl,
      {
        onConfig: (config) => {
          streamAuthRetryRef.current.count = 0;
          setMediaConfigEntry({ envId: environmentId, value: config });
        },
        onFrame: (frame) => {
          streamAuthRetryRef.current.count = 0;
          drawSurfaceFrameToCanvas(canvasRef.current, ctxRef, frame);
          setFrameEnvId(environmentId);
        },
        onStatus: (status) => {
          setMediaStatusEntry({ envId: environmentId, value: status });
        },
        onUnauthorized: scheduleAuthRefresh,
        onError: (err) => {
          setMediaStatusEntry({
            envId: environmentId,
            value: { state: "unavailable", detail: err.message },
          });
        },
      },
      { credentials: mediaAccess.credentials ? "include" : "omit" },
    );
    return () => {
      if (streamAuthRetryRef.current.timer !== null) {
        clearTimeout(streamAuthRetryRef.current.timer);
        streamAuthRetryRef.current.timer = null;
      }
      disconnect();
    };
  }, [docVisible, enabled, environmentId, mediaAccess, visible]);

  // Open interactive input WebSocket only while the user holds control and can operate.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronizes the dedicated human-takeover WebSocket with control ownership.
  useEffect(() => {
    if (
      !visible ||
      !docVisible ||
      !enabled ||
      !canOperate ||
      !mediaAccess ||
      control?.controller !== "you"
    ) {
      inputChannelRef.current?.close();
      inputChannelRef.current = null;
      return;
    }
    if (inputAuthRetryRef.current.key !== environmentId) {
      inputAuthRetryRef.current.key = environmentId;
      inputAuthRetryRef.current.count = 0;
    }
    const wsUrl = buildSurfaceMediaInputUrl(mediaAccess, COMPUTER_STREAM_ID);
    const channel = openSurfaceMediaInputChannel(wsUrl, {
      onUnauthorized: () => {
        const state = inputAuthRetryRef.current;
        if (state.count >= MAX_AUTH_REFRESH_RETRIES || state.timer !== null) return;
        const delay = AUTH_REFRESH_BASE_MS * 2 ** state.count;
        state.count += 1;
        state.timer = setTimeout(() => {
          state.timer = null;
          refreshSurfaceMediaAccess(environmentId);
        }, delay);
      },
    });
    inputChannelRef.current = channel;
    return () => {
      if (inputAuthRetryRef.current.timer !== null) {
        clearTimeout(inputAuthRetryRef.current.timer);
        inputAuthRetryRef.current.timer = null;
      }
      if (wheelRafRef.current !== null) {
        cancelAnimationFrame(wheelRafRef.current);
        wheelRafRef.current = null;
      }
      pendingWheelRef.current = null;
      channel.close();
      if (inputChannelRef.current === channel) {
        inputChannelRef.current = null;
      }
    };
  }, [canOperate, control?.controller, docVisible, enabled, environmentId, mediaAccess, visible]);

  const mapCanvasCoords = (event: MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const logicalWidth = mediaConfig?.logicalWidth ?? mediaConfig?.width ?? canvas.width;
    const logicalHeight = mediaConfig?.logicalHeight ?? mediaConfig?.height ?? canvas.height;
    const x = Math.max(
      0,
      Math.min(logicalWidth, Math.round(((event.clientX - rect.left) / rect.width) * logicalWidth)),
    );
    const y = Math.max(
      0,
      Math.min(
        logicalHeight,
        Math.round(((event.clientY - rect.top) / rect.height) * logicalHeight),
      ),
    );
    return { x, y };
  };

  const handleControl = async (action: "take" | "release" | "stop") => {
    if (busyControl) return;
    setBusyControl(true);
    const result = await controlComputer({ environmentId, input: { action } });
    setBusyControl(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not update computer control`,
        description: String(squashAtomCommandFailure(result)),
      });
    }
  };

  const handleApproval = async (approvalId: string, decision: ComputerApprovalDecision) => {
    if (busyApprovalId !== null) return;
    setBusyApprovalId(approvalId);
    const result = await resolveApproval({ environmentId, input: { approvalId, decision } });
    setBusyApprovalId(null);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not resolve approval`,
        description: String(squashAtomCommandFailure(result)),
      });
    }
  };

  const handleCanvasMouseDown = (event: MouseEvent<HTMLCanvasElement>) => {
    if (!canOperate) return;
    canvasRef.current?.focus();
    const coords = mapCanvasCoords(event);
    if (!coords) return;
    if (control?.controller !== "you") {
      void handleControl("take");
      return;
    }
    inputChannelRef.current?.send({
      kind: "pointerDown",
      x: coords.x,
      y: coords.y,
      button: event.button === 2 ? "right" : event.button === 1 ? "middle" : "left",
    });
  };

  const handleCanvasMouseUp = (event: MouseEvent<HTMLCanvasElement>) => {
    if (!canOperate || control?.controller !== "you") return;
    const coords = mapCanvasCoords(event);
    if (!coords) return;
    inputChannelRef.current?.send({
      kind: "pointerUp",
      x: coords.x,
      y: coords.y,
      button: event.button === 2 ? "right" : event.button === 1 ? "middle" : "left",
    });
  };

  const handleCanvasWheel = (event: WheelEvent<HTMLCanvasElement>) => {
    if (!canOperate || control?.controller !== "you") return;
    const coords = mapCanvasCoords(event);
    if (!coords) return;
    const prev = pendingWheelRef.current;
    pendingWheelRef.current = {
      x: coords.x,
      y: coords.y,
      deltaX: (prev?.deltaX ?? 0) + Math.round(event.deltaX),
      deltaY: (prev?.deltaY ?? 0) + Math.round(event.deltaY),
    };
    if (wheelRafRef.current === null) {
      wheelRafRef.current = requestAnimationFrame(() => {
        wheelRafRef.current = null;
        const queued = pendingWheelRef.current;
        pendingWheelRef.current = null;
        if (queued !== null) {
          inputChannelRef.current?.send({
            kind: "wheel",
            x: queued.x,
            y: queued.y,
            deltaX: queued.deltaX,
            deltaY: queued.deltaY,
          });
        }
      });
    }
  };

  const handleCanvasKeyDown = (event: KeyboardEvent<HTMLCanvasElement>) => {
    if (!canOperate || control?.controller !== "you") return;
    event.preventDefault();
    if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
      inputChannelRef.current?.send({ kind: "text", text: event.key });
      return;
    }
    const modifiers: Array<"cmd" | "ctrl" | "alt" | "shift"> = [];
    if (event.metaKey) modifiers.push("cmd");
    if (event.ctrlKey) modifiers.push("ctrl");
    if (event.altKey) modifiers.push("alt");
    if (event.shiftKey) modifiers.push("shift");
    inputChannelRef.current?.send({
      kind: "key",
      key: event.key,
      ...(modifiers.length > 0 ? { modifiers } : {}),
    });
  };

  if (!enabled) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
        <div className="flex size-10 items-center justify-center rounded-xl border border-border/80 bg-card">
          <MonitorIcon className="size-5 text-muted-foreground" />
        </div>
        <div className="space-y-1">
          <h3 className="text-sm font-medium text-foreground">{gt`Computer Use is off`}</h3>
          <p className="max-w-xs text-xs text-muted-foreground">
            {gt`Turn it on in Settings → Control to let agents view and control desktop apps.`}
          </p>
        </div>
        <Button size="xs" variant="outline" render={<Link to="/settings/computer" />}>
          <SettingsIcon className="size-3.5" />
          <span>{gt`Open Control Settings`}</span>
        </Button>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {/* Shared Takeover Bar */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/80 px-3 py-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Badge
            size="sm"
            variant={
              control?.controller === "agent"
                ? "info"
                : control?.controller === "you" || control?.pausedByHandoff
                  ? "warning"
                  : "secondary"
            }
          >
            {control?.pausedByHandoff
              ? gt`Your turn`
              : control?.controller === "agent"
                ? gt`Agent driving`
                : control?.controller === "you"
                  ? gt`You're in control`
                  : gt`Watching`}
          </Badge>
          <span className="truncate text-xs font-medium text-foreground">
            {mediaStatus?.activeApp ?? control?.activeApp ?? gt`Desktop`}
          </span>
          {(mediaStatus?.activeWindowTitle ?? control?.activeWindowTitle) ? (
            <span className="hidden min-w-0 flex-1 truncate text-xs text-muted-foreground sm:inline">
              · {mediaStatus?.activeWindowTitle ?? control?.activeWindowTitle}
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {control?.controller === "you" || control?.pausedByHandoff ? (
            <Button
              size="xs"
              variant="outline"
              disabled={!canOperate || busyControl}
              onClick={() => void handleControl("release")}
            >
              <PlayIcon className="size-3.5" />
              <span>{gt`Hand back`}</span>
            </Button>
          ) : (
            <Button
              size="xs"
              variant="outline"
              disabled={!canOperate || busyControl}
              onClick={() => void handleControl("take")}
            >
              <HandIcon className="size-3.5" />
              <span>{gt`Take control`}</span>
            </Button>
          )}
          <Button
            size="xs"
            variant="destructive-outline"
            disabled={!canOperate || busyControl}
            onClick={() => void handleControl("stop")}
          >
            <SquareIcon className="size-3.5" />
            <span>{gt`Stop`}</span>
          </Button>
          <Button
            size="xs"
            variant={showJournal ? "secondary" : "ghost"}
            onClick={() => setShowJournal((prev) => !prev)}
            aria-label={gt`Toggle activity journal`}
          >
            <ActivityIcon className="size-3.5" />
          </Button>
        </div>
      </div>

      {/* Pending Approvals */}
      {pendingApprovals.length > 0 ? (
        <div className="shrink-0 space-y-2 border-b border-border/80 bg-warning/10 px-3 py-2.5">
          {pendingApprovals.map((approval) => (
            <div
              key={approval.approvalId}
              className="flex flex-wrap items-center justify-between gap-2"
            >
              <div className="min-w-0 flex-1">
                <div className="text-xs font-medium text-foreground">
                  {gt`Allow agent to control ${{ app: approval.appName }}?`}
                </div>
                <div className="truncate text-2xs text-muted-foreground">
                  {approval.actionSummary}
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                <Button
                  size="xs"
                  variant="default"
                  disabled={!canOperate || busyApprovalId !== null}
                  onClick={() => void handleApproval(approval.approvalId, "allow-thread")}
                >
                  <CheckIcon className="size-3.5" />
                  <span>{gt`Allow`}</span>
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={!canOperate || busyApprovalId !== null}
                  onClick={() => void handleApproval(approval.approvalId, "allow-always")}
                >
                  <span>{gt`Always`}</span>
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  aria-label={gt`Deny`}
                  disabled={!canOperate || busyApprovalId !== null}
                  onClick={() => void handleApproval(approval.approvalId, "deny")}
                >
                  <XIcon className="size-3.5" />
                </Button>
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {/* Main Live Canvas + Optional Journal Drawer */}
      <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-muted/25">
        <canvas
          ref={canvasRef}
          tabIndex={0}
          role="application"
          aria-label={gt`Live computer view`}
          onMouseDown={handleCanvasMouseDown}
          onMouseUp={handleCanvasMouseUp}
          onContextMenu={(event) => event.preventDefault()}
          onWheel={handleCanvasWheel}
          onKeyDown={handleCanvasKeyDown}
          className="max-h-full max-w-full cursor-pointer object-contain outline-none"
        />

        {mediaStatus?.state === "occluded" ? (
          <div className="absolute inset-x-4 bottom-4 flex items-start gap-2 rounded-lg border border-warning/40 bg-background/95 p-3 shadow-sm">
            <AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-warning" />
            <div className="text-xs text-muted-foreground">
              <span className="font-medium text-foreground">{gt`Window is occluded. `}</span>
              {mediaStatus.detail}
            </div>
          </div>
        ) : null}

        {!hasFrame ? (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 p-6 text-center">
            <MonitorIcon className="size-6 text-muted-foreground/60" />
            <p className="max-w-xs text-xs text-muted-foreground">
              {mediaStatus?.detail ??
                host?.failure ??
                gt`Stream connects automatically over the dedicated media channel as soon as a window is captured.`}
            </p>
          </div>
        ) : null}
      </div>

      {showJournal ? (
        <div className="max-h-48 shrink-0 overflow-y-auto border-t border-border/80 bg-card/60 px-3 py-2">
          <div className="mb-1.5 text-2xs font-medium uppercase tracking-wide text-muted-foreground">
            {gt`Action journal`}
          </div>
          {journal.length === 0 ? (
            <p className="text-xs text-muted-foreground">{gt`No actions recorded yet.`}</p>
          ) : (
            <div className="space-y-1">
              {journal.slice(0, 15).map((entry) => (
                <div key={entry.id} className="flex items-center justify-between gap-2 text-xs">
                  <span className="truncate text-foreground">
                    {entry.targetLabel ?? entry.target} · {entry.summary}
                  </span>
                  <Badge variant={entry.ok ? "success" : "destructive"} size="sm">
                    {entry.ok ? gt`OK` : gt`Blocked`}
                  </Badge>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}
