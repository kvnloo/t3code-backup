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
import { useEnvironmentHttpBaseUrl } from "~/state/environments";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";

const COMPUTER_STREAM_ID = "computer:local";

export function ComputerPanel({
  environmentId,
  visible,
}: {
  readonly environmentId: EnvironmentId;
  readonly visible: boolean;
}) {
  const gt = useGT();
  const snapshot = useComputerSnapshot(environmentId);
  const httpBaseUrl = useEnvironmentHttpBaseUrl(environmentId);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);

  const controlComputer = useAtomCommand(computerEnvironment.control, { reportFailure: false });
  const resolveApproval = useAtomCommand(computerEnvironment.resolveApproval, {
    reportFailure: false,
  });

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const inputChannelRef = useRef<SurfaceMediaInputChannel | null>(null);
  const [mediaConfig, setMediaConfig] = useState<SurfaceMediaConfig | null>(null);
  const [mediaStatus, setMediaStatus] = useState<SurfaceMediaStatus | null>(null);
  const [hasFrame, setHasFrame] = useState(false);
  const [showJournal, setShowJournal] = useState(false);
  const [busyControl, setBusyControl] = useState(false);
  const [busyApprovalId, setBusyApprovalId] = useState<string | null>(null);

  const enabled = snapshot?.enabled === true;
  const host = snapshot?.host;
  const control = snapshot?.control;
  const pendingApprovals = snapshot?.pendingApprovals ?? [];
  const journal = snapshot?.recentJournal ?? [];

  // Connect to dedicated binary `/api/surface-media/stream` ONLY while panel is visible and enabled.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronizes the browser fetch stream and canvas sink with visibility and server URL.
  useEffect(() => {
    if (!visible || !enabled || !httpBaseUrl) {
      return;
    }
    const streamUrl = `${httpBaseUrl.replace(/\/$/u, "")}/api/surface-media/stream?streamId=${encodeURIComponent(COMPUTER_STREAM_ID)}`;
    const disconnect = connectSurfaceMediaStream(streamUrl, {
      onConfig: (config) => {
        setMediaConfig(config);
      },
      onFrame: (frame) => {
        const canvas = canvasRef.current;
        if (canvas) {
          const width = "displayWidth" in frame ? frame.displayWidth : frame.width;
          const height = "displayHeight" in frame ? frame.displayHeight : frame.height;
          if (width > 0 && height > 0) {
            if (canvas.width !== width) canvas.width = width;
            if (canvas.height !== height) canvas.height = height;
            const ctx = canvas.getContext("2d");
            ctx?.drawImage(frame, 0, 0, width, height);
          }
        }
        frame.close();
        setHasFrame(true);
      },
      onStatus: (status) => {
        setMediaStatus(status);
      },
      onError: (err) => {
        setMediaStatus({ state: "unavailable", detail: err.message });
      },
    });
    return () => {
      disconnect();
    };
  }, [enabled, httpBaseUrl, visible]);

  // Open interactive input WebSocket only while the user holds control and can operate.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronizes the dedicated human-takeover WebSocket with control ownership.
  useEffect(() => {
    if (!visible || !enabled || !canOperate || !httpBaseUrl || control?.controller !== "you") {
      inputChannelRef.current?.close();
      inputChannelRef.current = null;
      return;
    }
    const wsBase = httpBaseUrl.replace(/^http/u, "ws").replace(/\/$/u, "");
    const channel = openSurfaceMediaInputChannel(
      `${wsBase}/api/surface-media/input?streamId=${encodeURIComponent(COMPUTER_STREAM_ID)}`,
    );
    inputChannelRef.current = channel;
    return () => {
      channel.close();
      if (inputChannelRef.current === channel) {
        inputChannelRef.current = null;
      }
    };
  }, [canOperate, control?.controller, enabled, httpBaseUrl, visible]);

  const mapCanvasCoords = (event: MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const logicalWidth = mediaConfig?.logicalWidth ?? mediaConfig?.width ?? canvas.width;
    const logicalHeight = mediaConfig?.logicalHeight ?? mediaConfig?.height ?? canvas.height;
    const x = Math.round(((event.clientX - rect.left) / rect.width) * logicalWidth);
    const y = Math.round(((event.clientY - rect.top) / rect.height) * logicalHeight);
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

  const handleCanvasClick = (event: MouseEvent<HTMLCanvasElement>) => {
    if (!canOperate) return;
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

  const handleCanvasWheel = (event: WheelEvent<HTMLCanvasElement>) => {
    if (!canOperate || control?.controller !== "you") return;
    const coords = mapCanvasCoords(event);
    if (!coords) return;
    inputChannelRef.current?.send({
      kind: "wheel",
      x: coords.x,
      y: coords.y,
      deltaX: Math.round(event.deltaX),
      deltaY: Math.round(event.deltaY),
    });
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
            {gt`Turn it on in Settings → Computer and T3 will automatically install Cua Driver with zero manual setup.`}
          </p>
        </div>
        <Button size="xs" variant="outline" render={<Link to="/settings/computer" />}>
          <SettingsIcon className="size-3.5" />
          <span>{gt`Open Computer Settings`}</span>
        </Button>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {/* Shared Takeover Bar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/80 px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <Badge
            size="sm"
            variant={
              control?.controller === "agent"
                ? "info"
                : control?.controller === "you"
                  ? "warning"
                  : "secondary"
            }
          >
            {control?.controller === "agent"
              ? gt`Agent driving`
              : control?.controller === "you"
                ? gt`You're in control`
                : gt`Watching`}
          </Badge>
          <span className="truncate text-xs font-medium text-foreground">
            {mediaStatus?.activeApp ?? control?.activeApp ?? gt`Desktop`}
          </span>
          {(mediaStatus?.activeWindowTitle ?? control?.activeWindowTitle) ? (
            <span className="hidden truncate text-xs text-muted-foreground sm:inline">
              · {mediaStatus?.activeWindowTitle ?? control?.activeWindowTitle}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-1.5">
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
                  {gt`Allow agent to control ${approval.appName}?`}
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
          onClick={handleCanvasClick}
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
