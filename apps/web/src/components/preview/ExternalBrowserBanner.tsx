import { connectSurfaceMediaStream } from "@t3tools/client-runtime/surface/surfaceMediaStream";
import {
  AuthPreviewOperateScope,
  type EnvironmentId,
  type ExternalBrowserControlAction,
  type ExternalBrowserOriginDecision,
  type ExternalBrowserTabSummary,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { useExternalBrowserMedia, useExternalBrowserSnapshot } from "~/state/externalBrowser";
import { previewEnvironment } from "~/state/preview";
import { useEnvironmentScope } from "~/state/session";
import {
  buildSurfaceMediaStreamUrl,
  refreshSurfaceMediaAccess,
  useSurfaceMediaAccess,
} from "~/state/surfaceMedia";
import { useAtomCommand } from "~/state/use-atom-command";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { AgentCursorMark } from "./AgentBrowserCursor";

const SCREENCAST_RENEW_MS = 15_000;

function drawExternalBrowserFrame(
  canvas: HTMLCanvasElement | null,
  ctxRef: { current: CanvasRenderingContext2D | null },
  frame: ImageBitmap | VideoFrame,
): { readonly width: number; readonly height: number } | null {
  try {
    if (!canvas) return null;
    const width = "displayWidth" in frame ? frame.displayWidth : frame.width;
    const height = "displayHeight" in frame ? frame.displayHeight : frame.height;
    if (width <= 0 || height <= 0) return null;
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    let ctx = ctxRef.current;
    if (ctx === null || ctx.canvas !== canvas) {
      ctx = canvas.getContext("2d");
      ctxRef.current = ctx;
    }
    ctx?.drawImage(frame, 0, 0, width, height);
    return { width: canvas.clientWidth, height: canvas.clientHeight };
  } finally {
    frame.close();
  }
}

const MAX_AUTH_REFRESH_RETRIES = 3;
const AUTH_REFRESH_BASE_MS = 2_000;

function ExternalBrowserLiveViewport({
  environmentId,
  clientId,
  hostLabel,
  tab,
}: {
  readonly environmentId: EnvironmentId;
  readonly clientId: string;
  readonly hostLabel: string;
  readonly tab: ExternalBrowserTabSummary;
}) {
  const gt = useGT();
  const { pointersByTabId } = useExternalBrowserMedia(environmentId);
  const mediaAccess = useSurfaceMediaAccess(environmentId, { retry: true });
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const ctxRef = useRef<CanvasRenderingContext2D | null>(null);
  const authRetryRef = useRef<{
    key: string;
    count: number;
    timer: ReturnType<typeof setTimeout> | null;
  }>({
    key: "",
    count: 0,
    timer: null,
  });
  const [binaryFrameStreamId, setBinaryFrameStreamId] = useState<string | null>(null);
  const [renderedSize, setRenderedSize] = useState<{ width: number; height: number } | null>(null);

  const streamId = `external-browser:${clientId}:${tab.tabId}`;
  const hasBinaryFrame = binaryFrameStreamId === streamId;

  // Stream live external browser frames exclusively over the dedicated binary `/api/surface-media/stream`
  // endpoint so continuous screenshots stay off the main `/ws` RPC socket.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronizes the binary surface-media fetch stream with the active external browser tab.
  useEffect(() => {
    if (!mediaAccess) return;
    if (authRetryRef.current.key !== `${environmentId}:${streamId}`) {
      authRetryRef.current.key = `${environmentId}:${streamId}`;
      authRetryRef.current.count = 0;
    }
    const streamUrl = buildSurfaceMediaStreamUrl(mediaAccess, streamId);
    const disconnect = connectSurfaceMediaStream(
      streamUrl,
      {
        onFrame: (frame) => {
          authRetryRef.current.count = 0;
          const size = drawExternalBrowserFrame(canvasRef.current, ctxRef, frame);
          if (size !== null) {
            setRenderedSize((prev) =>
              prev && prev.width === size.width && prev.height === size.height ? prev : size,
            );
          }
          setBinaryFrameStreamId(streamId);
        },
        onUnauthorized: () => {
          const state = authRetryRef.current;
          if (state.count >= MAX_AUTH_REFRESH_RETRIES || state.timer !== null) return;
          const delay = AUTH_REFRESH_BASE_MS * 2 ** state.count;
          state.count += 1;
          state.timer = setTimeout(() => {
            state.timer = null;
            refreshSurfaceMediaAccess(environmentId);
          }, delay);
        },
      },
      { credentials: mediaAccess.credentials ? "include" : "omit" },
    );
    return () => {
      if (authRetryRef.current.timer !== null) {
        clearTimeout(authRetryRef.current.timer);
        authRetryRef.current.timer = null;
      }
      disconnect();
    };
  }, [environmentId, mediaAccess, streamId]);

  const activePointer = pointersByTabId[tab.tabId];
  const cursorLeft =
    activePointer && renderedSize && activePointer.viewportWidth > 0
      ? (activePointer.x / activePointer.viewportWidth) * renderedSize.width
      : null;
  const cursorTop =
    activePointer && renderedSize && activePointer.viewportHeight > 0
      ? (activePointer.y / activePointer.viewportHeight) * renderedSize.height
      : null;

  return (
    <div className="relative overflow-hidden rounded-lg border border-border/70 bg-black">
      <div className="relative mx-auto w-full">
        <canvas
          ref={canvasRef}
          className={
            hasBinaryFrame ? "block max-h-80 w-full object-contain" : "hidden max-h-80 w-full"
          }
        />
        {hasBinaryFrame && activePointer && cursorLeft !== null && cursorTop !== null ? (
          <AgentCursorMark
            phase={activePointer.phase}
            sequence={activePointer.sequence}
            left={cursorLeft}
            top={cursorTop}
            controller={tab.paused ? "human" : "agent"}
          />
        ) : null}
      </div>
      {!hasBinaryFrame ? (
        <div className="px-4 py-8 text-center text-xs text-muted-foreground">
          {gt`Waiting for live frame from ${{ hostLabel }}… (Keep the agent window unminimized to stream.)`}
        </div>
      ) : null}
      {activePointer?.targetLabel ? (
        <div className="border-t border-border/60 bg-background/85 px-2.5 py-1 text-2xs text-muted-foreground">
          {activePointer.phase === "click"
            ? gt`Clicked: ${{ target: activePointer.targetLabel }}`
            : gt`Looking at: ${{ target: activePointer.targetLabel }}`}
        </div>
      ) : null}
    </div>
  );
}

export function ExternalBrowserBanner({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthPreviewOperateScope);
  const snapshot = useExternalBrowserSnapshot(threadRef.environmentId);
  const bindThread = useAtomCommand(previewEnvironment.externalBrowserBindThread);
  const resolveApproval = useAtomCommand(previewEnvironment.externalBrowserResolveOriginApproval);
  const controlHost = useAtomCommand(previewEnvironment.externalBrowserControl);
  const setScreencast = useAtomCommand(previewEnvironment.externalBrowserSetScreencast);

  const [liveViewOpen, setLiveViewOpen] = useState(false);

  const binding = snapshot.threadBindings.find((item) => item.threadId === threadRef.threadId);
  const boundHost = binding
    ? snapshot.hosts.find((host) => host.clientId === binding.clientId)
    : undefined;
  const threadTabs = snapshot.hosts.flatMap((host) =>
    host.tabs.filter((tab) => tab.threadId === threadRef.threadId).map((tab) => ({ host, tab })),
  );
  const activeEntry =
    (boundHost ? threadTabs.find((entry) => entry.host.clientId === boundHost.clientId) : null) ??
    threadTabs[0] ??
    null;
  const pendingApprovals = snapshot.hosts.flatMap((host) =>
    host.pendingApprovals.filter((approval) => approval.threadId === threadRef.threadId),
  );
  const handoffs = threadTabs.filter(({ tab }) => tab.handoffReason);
  const [resolvingApprovalIds, setResolvingApprovalIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const decide = async (
    approval: (typeof pendingApprovals)[number],
    decision: ExternalBrowserOriginDecision,
  ) => {
    if (resolvingApprovalIds.has(approval.approvalId)) return;
    setResolvingApprovalIds((ids) => new Set(ids).add(approval.approvalId));
    await resolveApproval({
      environmentId: threadRef.environmentId,
      input: { clientId: approval.clientId, approvalId: approval.approvalId, decision },
    });
    setResolvingApprovalIds((ids) => {
      const next = new Set(ids);
      next.delete(approval.approvalId);
      return next;
    });
  };

  const control = (entry: (typeof threadTabs)[number], action: ExternalBrowserControlAction) =>
    void controlHost({
      environmentId: threadRef.environmentId,
      input: { clientId: entry.host.clientId, tabId: entry.tab.tabId, action },
    });

  const screencastClientId = liveViewOpen ? activeEntry?.host.clientId : undefined;
  const screencastTabId = liveViewOpen ? activeEntry?.tab.tabId : undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds an opt-in screencast lease on the external browser while the live view is open
  useEffect(() => {
    if (!screencastClientId || !screencastTabId) return;
    const send = (enabled: boolean) =>
      void setScreencast({
        environmentId: threadRef.environmentId,
        input: {
          clientId: screencastClientId,
          threadId: threadRef.threadId,
          tabId: screencastTabId,
          enabled,
        },
      });
    send(true);
    // The server and extension drop the screencast after a 30s lease unless it is renewed.
    const renew = setInterval(() => send(true), SCREENCAST_RENEW_MS);
    return () => {
      clearInterval(renew);
      send(false);
    };
  }, [
    screencastClientId,
    screencastTabId,
    setScreencast,
    threadRef.environmentId,
    threadRef.threadId,
  ]);

  if (snapshot.hosts.length === 0 && !binding) return null;

  return (
    <div className="flex flex-col gap-2 border-b border-border/70 bg-card/50 px-3 py-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2 text-xs">
          <span className="font-medium text-foreground">{gt`External browser`}</span>
          {boundHost ? (
            <Badge variant="outline">{boundHost.label}</Badge>
          ) : binding ? (
            <Badge variant="outline">{`${binding.clientId} (${gt`offline`})`}</Badge>
          ) : (
            <span className="text-muted-foreground">{gt`Built-in preview`}</span>
          )}
          {activeEntry?.tab.sharedSessionWith && activeEntry.tab.sharedSessionWith.length > 0 ? (
            <Badge variant="secondary">{gt`Shared profile cookies`}</Badge>
          ) : null}
        </div>
        {canOperate ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {binding && !boundHost ? (
              <Button
                size="xs"
                variant="outline"
                onClick={() =>
                  void bindThread({
                    environmentId: threadRef.environmentId,
                    input: { threadId: threadRef.threadId, clientId: null },
                  })
                }
              >
                {gt`Unbind`}
              </Button>
            ) : null}
            {snapshot.hosts.map((host) => {
              const isBound = boundHost?.clientId === host.clientId;
              return (
                <Button
                  key={host.clientId}
                  size="xs"
                  variant={isBound ? "default" : "outline"}
                  onClick={() =>
                    void bindThread({
                      environmentId: threadRef.environmentId,
                      input: {
                        threadId: threadRef.threadId,
                        clientId: isBound ? null : host.clientId,
                      },
                    })
                  }
                >
                  {isBound ? gt`Using ${{ label: host.label }}` : gt`Use ${{ label: host.label }}`}
                </Button>
              );
            })}
            {activeEntry ? (
              <>
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => setLiveViewOpen((open) => !open)}
                >
                  {liveViewOpen ? gt`Hide live view` : gt`Watch live`}
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => control(activeEntry, "show-window")}
                >
                  {gt`Show window`}
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() =>
                    control(activeEntry, activeEntry.tab.paused ? "resume" : "take-control")
                  }
                >
                  {activeEntry.tab.paused ? gt`Hand back` : gt`Take control`}
                </Button>
                <Button
                  size="xs"
                  variant="destructive-outline"
                  onClick={() => control(activeEntry, "stop")}
                >
                  {gt`Stop`}
                </Button>
              </>
            ) : null}
          </div>
        ) : null}
      </div>

      {canOperate
        ? handoffs.map((entry) => (
            <div
              key={entry.tab.tabId}
              role="alert"
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-xs"
            >
              <span className="min-w-0 font-medium text-foreground">
                {gt`Agent needs you: ${{ reason: entry.tab.handoffReason }}`}
              </span>
              <div className="flex items-center gap-1.5">
                <Button size="xs" onClick={() => control(entry, "show-window")}>
                  {gt`Show tab`}
                </Button>
                <Button size="xs" variant="outline" onClick={() => control(entry, "resume")}>
                  {gt`Hand back`}
                </Button>
              </div>
            </div>
          ))
        : null}

      {canOperate
        ? pendingApprovals.map((approval) => {
            const resolving = resolvingApprovalIds.has(approval.approvalId);
            return (
              <div
                key={approval.approvalId}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-xs"
              >
                <div className="min-w-0">
                  <div className="font-medium text-foreground">
                    {gt`Allow agent to open ${{ origin: approval.origin }}?`}
                  </div>
                  <div className="truncate text-2xs text-muted-foreground">{approval.url}</div>
                </div>
                <div className="flex items-center gap-1.5">
                  <Button
                    size="xs"
                    disabled={resolving}
                    onClick={() => void decide(approval, "allow-thread")}
                  >
                    {gt`Allow`}
                  </Button>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={resolving}
                    onClick={() => void decide(approval, "allow-always")}
                  >
                    {gt`Always`}
                  </Button>
                  <Button
                    size="xs"
                    variant="destructive-outline"
                    disabled={resolving}
                    onClick={() => void decide(approval, "deny")}
                  >
                    {gt`Deny`}
                  </Button>
                </div>
              </div>
            );
          })
        : null}

      {liveViewOpen && activeEntry ? (
        <ExternalBrowserLiveViewport
          environmentId={threadRef.environmentId}
          clientId={activeEntry.host.clientId}
          hostLabel={activeEntry.host.label}
          tab={activeEntry.tab}
        />
      ) : null}
    </div>
  );
}
