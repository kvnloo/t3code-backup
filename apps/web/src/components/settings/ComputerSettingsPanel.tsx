import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  type ComputerApprovalDecision,
  type CuaInstallStatus,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useGT } from "gt-react";
import {
  CheckIcon,
  DownloadIcon,
  HandIcon,
  PlayIcon,
  RefreshCwIcon,
  RotateCwIcon,
  ShieldAlertIcon,
  SquareIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { isElectron } from "~/env";
import { readLocalApi } from "~/localApi";
import { isLocalEnvironmentDisabled } from "~/localEnvironment";
import { computerEnvironment, useComputerSnapshot } from "~/state/computer";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { ScopedSwitch } from "./ScopedSwitch";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import {
  SurfaceGrantsSection,
  SurfaceRoutingStrip,
  SurfaceStatusCard,
  type SurfaceStatusTone,
} from "./SurfaceSettingsChrome";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

const formatBytes = (bytes: number): string => {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

const resolveInstallSummary = (
  connected: boolean,
  hasSnapshot: boolean,
  enabled: boolean,
  running: boolean,
  install: CuaInstallStatus | undefined,
  failure: string | undefined,
  gt: ReturnType<typeof useGT>,
): {
  readonly tone: SurfaceStatusTone;
  readonly badge: string;
  readonly description: string;
  readonly progress?: { readonly current: number; readonly total: number; readonly label: string };
} => {
  if (!connected) {
    return {
      tone: "off",
      badge: gt`Disconnected`,
      description: gt`Connect to this environment to manage Computer Use.`,
    };
  }
  if (!hasSnapshot) {
    return {
      tone: "installing",
      badge: gt`Connecting`,
      description: gt`Checking Computer Use status…`,
    };
  }
  if (install?.state === "downloading") {
    const current = install.downloadedBytes ?? 0;
    const total = install.totalBytes ?? 0;
    return {
      tone: "installing",
      badge: gt`Downloading`,
      description: gt`Downloading the desktop driver…`,
      ...(total > 0
        ? {
            progress: {
              current,
              total,
              label: `${formatBytes(current)} / ${formatBytes(total)}`,
            },
          }
        : {}),
    };
  }
  if (install?.state === "extracting") {
    return {
      tone: "installing",
      badge: gt`Installing`,
      description: gt`Finishing installation…`,
      progress: { current: 100, total: 100, label: gt`Finishing setup…` },
    };
  }
  if (install?.state === "unsupported") {
    return {
      tone: "attention",
      badge: gt`Unsupported`,
      description: install.detail ?? gt`Not available on this platform yet.`,
    };
  }
  if (failure || install?.state === "error") {
    return {
      tone: "attention",
      badge: gt`Needs attention`,
      description: failure ?? install?.detail ?? gt`Desktop driver could not start.`,
    };
  }
  if (!enabled) {
    return {
      tone: "off",
      badge:
        install?.state === "bundled"
          ? gt`Bundled · Off`
          : install?.state === "installed"
            ? gt`Installed · Off`
            : gt`Off`,
      description: gt`Turn on Computer Use below to let agents see and control desktop apps.`,
    };
  }
  if (running) {
    return {
      tone: "ready",
      badge: install?.state === "bundled" ? gt`Ready · Bundled` : gt`Ready`,
      description: gt`Agents can view and control approved desktop apps. Watch or take over anytime.`,
    };
  }
  if (install?.state === "not-installed") {
    return {
      tone: "installing",
      badge: gt`Preparing`,
      description: gt`Setting up desktop control in the background…`,
    };
  }
  return {
    tone: "ready",
    badge: install?.state === "bundled" ? gt`Bundled · Standby` : gt`Ready · Standby`,
    description: gt`Ready. Starts when an agent uses an app or you open the live view.`,
  };
};

export function ComputerSettingsPanel() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const scope = useSettingsScope();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const environmentId = scope.environment?.environmentId ?? null;
  const isLocalPrimary =
    environmentId !== null &&
    environmentId === primaryEnvironmentId &&
    !isLocalEnvironmentDisabled();
  const snapshot = useComputerSnapshot(environmentId);
  const canConfigure = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);

  const installDriver = useAtomCommand(computerEnvironment.install, { reportFailure: false });
  const controlComputer = useAtomCommand(computerEnvironment.control, { reportFailure: false });
  const resolveApproval = useAtomCommand(computerEnvironment.resolveApproval, {
    reportFailure: false,
  });

  const [openingPane, setOpeningPane] = useState<"screen-recording" | "accessibility" | null>(null);
  const [restartingDriver, setRestartingDriver] = useState(false);
  const [macPermissions, setMacPermissions] = useState<{
    readonly screenRecording: boolean | null;
    readonly accessibility: boolean | null;
  }>({ screenRecording: null, accessibility: null });
  const [busyInstall, setBusyInstall] = useState(false);
  const [busyControl, setBusyControl] = useState(false);
  const [busyApprovalId, setBusyApprovalId] = useState<string | null>(null);

  const enabled = settings.enableCua;
  const allowRemote = settings.allowRemoteComputerControl;
  const host = snapshot?.host;
  const control = snapshot?.control;
  const pendingApprovals = snapshot?.pendingApprovals ?? [];
  const grants = snapshot?.grants ?? [];
  const recentJournal = snapshot?.recentJournal ?? [];

  const summary = resolveInstallSummary(
    environmentId !== null,
    snapshot !== null,
    enabled,
    host?.running === true,
    host?.install,
    host?.failure,
    gt,
  );

  const isLocalMacDesktop = host?.platform === "darwin" && isElectron && isLocalPrimary;
  const isInstalling =
    busyInstall || host?.install?.state === "downloading" || host?.install?.state === "extracting";

  // Check real macOS TCC permissions via Electron desktopBridge when viewing local macOS settings.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Polls native Electron TCC permission state on mount and focus.
  useEffect(() => {
    if (!isLocalMacDesktop || !window.desktopBridge?.checkSystemPermission) return;
    let cancelled = false;
    const refresh = async () => {
      try {
        const [screenRecording, accessibility] = await Promise.all([
          window.desktopBridge!.checkSystemPermission("screen-recording"),
          window.desktopBridge!.checkSystemPermission("accessibility"),
        ]);
        if (!cancelled) {
          setMacPermissions({
            screenRecording: Boolean(screenRecording),
            accessibility: Boolean(accessibility),
          });
        }
      } catch {
        // Ignore bridge errors on older desktop shells.
      }
    };
    void refresh();
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", onFocus);
    };
  }, [isLocalMacDesktop]);

  const handleInstall = async (reinstall = false) => {
    if (environmentId === null || busyInstall) return;
    setBusyInstall(true);
    const result = await installDriver({ environmentId, input: { reinstall } });
    setBusyInstall(false);
    if (result._tag === "Success") {
      const nextHost = result.value;
      if (
        nextHost.failure ||
        nextHost.install?.state === "error" ||
        nextHost.install?.state === "unsupported"
      ) {
        toastManager.add({
          type: "error",
          title: gt`Could not install Cua Driver`,
          description:
            nextHost.failure ?? nextHost.install?.detail ?? gt`Check your platform or connection.`,
        });
      } else {
        toastManager.add({
          type: "success",
          title: reinstall ? gt`Cua Driver reinstalled` : gt`Cua Driver ready`,
        });
      }
    } else if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not install Cua Driver`,
        description: String(squashAtomCommandFailure(result)),
      });
    }
  };

  const handleOpenMacPane = async (pane: "screen-recording" | "accessibility") => {
    const api = readLocalApi();
    if (!api) return;
    setOpeningPane(pane);
    await api.shell.openSystemSettings(pane).catch(() => undefined);
    setOpeningPane(null);
  };

  const handleRestartDesktopDriver = async () => {
    if (!window.desktopBridge?.restartCuaDriver || restartingDriver) return;
    setRestartingDriver(true);
    const restarted = await window.desktopBridge
      .restartCuaDriver()
      .then(() => true)
      .catch(() => false);
    setRestartingDriver(false);
    toastManager.add(
      restarted
        ? { type: "success", title: gt`Cua Driver restarted` }
        : { type: "error", title: gt`Could not restart Cua Driver` },
    );
  };

  const handleControl = async (action: "take" | "release" | "stop") => {
    if (environmentId === null || busyControl) return;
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
    if (environmentId === null || busyApprovalId !== null) return;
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

  const activeTargetLabel = control?.activeApp
    ? `${control.activeApp}${control.activeWindowTitle ? ` (${control.activeWindowTitle})` : ""}`
    : null;

  return (
    <SettingsPageContainer>
      <SurfaceRoutingStrip active="computer" />

      <SurfaceStatusCard
        surface="computer"
        tone={summary.tone}
        badgeLabel={summary.badge}
        title={gt`Computer Use`}
        description={summary.description}
        progress={summary.progress}
        action={
          snapshot !== null &&
          host?.install?.state !== "bundled" &&
          host?.install?.state !== "unsupported" ? (
            <Button
              size="xs"
              variant={host?.install?.state === "installed" ? "outline" : "default"}
              disabled={!canConfigure || isInstalling}
              onClick={() => void handleInstall(host?.install?.state === "installed")}
            >
              {host?.install?.state === "installed" ? (
                <>
                  <RefreshCwIcon className="size-3.5" />
                  <span>{gt`Repair / Reinstall`}</span>
                </>
              ) : (
                <>
                  <DownloadIcon className="size-3.5" />
                  <span>{gt`Install`}</span>
                </>
              )}
            </Button>
          ) : null
        }
      />

      <SettingsSection
        title={gt`Desktop control`}
        description={gt`Let agents see and control native apps on this machine.`}
      >
        <SettingsRow
          {...searchableSetting("computer-enable")}
          serverScoped
          settingKeys={["enableCua"]}
          title={gt`Enable Computer Use`}
          description={gt`Let agents interact with desktop apps. Websites still use the browser.`}
          resetAction={
            enabled !== DEFAULT_SERVER_SETTINGS.enableCua ? (
              <SettingResetButton
                ariaLabel={gt`Reset Computer Use`}
                onClick={() =>
                  void updateSettings({ enableCua: DEFAULT_SERVER_SETTINGS.enableCua })
                }
              />
            ) : null
          }
          control={
            <ScopedSwitch
              settingKeys={["enableCua"]}
              checked={enabled}
              disabled={!canConfigure}
              onCheckedChange={(checked) => {
                void updateSettings({ enableCua: checked });
              }}
              aria-label={gt`Enable Computer Use`}
            />
          }
        />

        <SettingsRow
          {...searchableSetting("computer-remote-control")}
          serverScoped
          settingKeys={["allowRemoteComputerControl"]}
          title={gt`Allow linked environments`}
          description={gt`Let agents on your other T3 machines control apps here, using your local approvals.`}
          resetAction={
            allowRemote !== DEFAULT_SERVER_SETTINGS.allowRemoteComputerControl ? (
              <SettingResetButton
                ariaLabel={gt`Reset linked environment computer control`}
                onClick={() =>
                  void updateSettings({
                    allowRemoteComputerControl: DEFAULT_SERVER_SETTINGS.allowRemoteComputerControl,
                  })
                }
              />
            ) : null
          }
          control={
            <ScopedSwitch
              settingKeys={["allowRemoteComputerControl"]}
              checked={allowRemote}
              disabled={!canConfigure || !enabled}
              onCheckedChange={(checked) => {
                void updateSettings({ allowRemoteComputerControl: checked });
              }}
              aria-label={gt`Allow linked environments`}
            />
          }
        />

        {isLocalMacDesktop ? (
          <SettingsRow
            {...searchableSetting("computer-macos-permissions")}
            title={gt`macOS permissions`}
            description={gt`Required by macOS so T3 Code can view and control app windows.`}
            control={
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  size="xs"
                  variant={macPermissions.screenRecording === true ? "secondary" : "outline"}
                  disabled={openingPane !== null}
                  onClick={() => void handleOpenMacPane("screen-recording")}
                >
                  <ShieldAlertIcon className="size-3.5" />
                  <span>
                    {macPermissions.screenRecording === true
                      ? gt`Screen Recording · OK`
                      : gt`Screen Recording`}
                  </span>
                </Button>
                <Button
                  size="xs"
                  variant={macPermissions.accessibility === true ? "secondary" : "outline"}
                  disabled={openingPane !== null}
                  onClick={() => void handleOpenMacPane("accessibility")}
                >
                  <ShieldAlertIcon className="size-3.5" />
                  <span>
                    {macPermissions.accessibility === true
                      ? gt`Accessibility · OK`
                      : gt`Accessibility`}
                  </span>
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={restartingDriver}
                  onClick={() => void handleRestartDesktopDriver()}
                  aria-label={gt`Restart Cua Driver`}
                >
                  <RotateCwIcon className="size-3.5" />
                </Button>
              </div>
            }
          />
        ) : null}
      </SettingsSection>

      {pendingApprovals.length > 0 ? (
        <SettingsSection
          title={gt`Pending approvals`}
          description={gt`An agent is waiting for your approval before interacting with these apps.`}
        >
          {pendingApprovals.map((approval) => (
            <SettingsRow
              key={approval.approvalId}
              title={approval.appName}
              description={approval.actionSummary}
              control={
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    size="xs"
                    variant="default"
                    disabled={!canOperate || busyApprovalId !== null}
                    onClick={() => void handleApproval(approval.approvalId, "allow-thread")}
                  >
                    <CheckIcon className="size-3.5" />
                    <span>{gt`Allow for thread`}</span>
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
                    <span>{gt`Deny`}</span>
                  </Button>
                </div>
              }
            />
          ))}
        </SettingsSection>
      ) : null}

      {enabled ? (
        <SettingsSection
          title={gt`Live control`}
          description={gt`You always have priority. Take control anytime to step in.`}
        >
          <SettingsRow
            title={
              control?.pausedByHandoff
                ? gt`Your turn`
                : control?.controller === "agent"
                  ? gt`Agent driving`
                  : control?.controller === "you"
                    ? gt`You're in control`
                    : gt`Idle`
            }
            description={
              control?.pausedByHandoff
                ? (control.handoffReason ?? gt`Paused for handoff.`)
                : activeTargetLabel
                  ? gt`Active: ${{ target: activeTargetLabel }}`
                  : gt`No app is being controlled right now.`
            }
            control={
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
              </div>
            }
          />
        </SettingsSection>
      ) : null}

      <SurfaceGrantsSection
        environmentId={environmentId}
        surface="computer"
        grants={grants}
        title={gt`App permissions`}
        description={gt`Apps agents are allowed to control on this machine.`}
        emptyMessage={gt`No approved apps yet. You'll be asked the first time an agent uses an app.`}
      />

      {recentJournal.length > 0 ? (
        <SettingsSection
          title={gt`Recent activity`}
          description={gt`Recent desktop actions run on this machine.`}
        >
          {recentJournal.slice(0, 10).map((entry) => (
            <SettingsRow
              key={entry.id}
              title={`${entry.targetLabel ?? entry.target} · ${entry.summary}`}
              description={entry.error ?? entry.timestamp}
              control={
                <Badge variant={entry.ok ? "success" : "destructive"} size="sm">
                  {entry.ok ? gt`OK` : gt`Blocked`}
                </Badge>
              }
            />
          ))}
        </SettingsSection>
      ) : null}
    </SettingsPageContainer>
  );
}
