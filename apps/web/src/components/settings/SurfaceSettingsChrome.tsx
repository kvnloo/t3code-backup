import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type SurfaceGrant,
  type SurfaceKind,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { msg, useGT, useMessages, type Msg } from "gt-react";
import {
  AlertCircleIcon,
  CheckCircle2Icon,
  GlobeIcon,
  Loader2Icon,
  MonitorIcon,
  ShieldCheckIcon,
  SmartphoneIcon,
  Trash2Icon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { cn } from "../../lib/utils";
import { computerEnvironment } from "../../state/computer";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";

export type SurfaceStatusTone = "ready" | "installing" | "attention" | "off";

export interface SurfaceStatusCardProps {
  readonly surface: SurfaceKind;
  readonly tone: SurfaceStatusTone;
  readonly badgeLabel: string;
  readonly title: string;
  readonly description: string;
  readonly progress?:
    | { readonly current: number; readonly total: number; readonly label: string }
    | undefined;
  readonly action?: ReactNode;
}

const SURFACE_ICONS = {
  browser: GlobeIcon,
  computer: MonitorIcon,
  device: SmartphoneIcon,
} as const;

const BADGE_VARIANTS: Readonly<
  Record<SurfaceStatusTone, "success" | "info" | "warning" | "secondary">
> = {
  ready: "success",
  installing: "info",
  attention: "warning",
  off: "secondary",
};

/** Standardized top-of-page readiness & automatic-setup banner shared by Browser, Computer, and Devices. */
export function SurfaceStatusCard({
  surface,
  tone,
  badgeLabel,
  title,
  description,
  progress,
  action,
}: SurfaceStatusCardProps) {
  const Icon = SURFACE_ICONS[surface];
  const percent =
    progress && progress.total > 0
      ? Math.min(100, Math.max(0, Math.round((progress.current / progress.total) * 100)))
      : null;

  return (
    <div className="rounded-xl border border-border/80 bg-card/60 px-4 py-3.5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-background">
            <Icon className="size-4 text-foreground" />
          </div>
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-medium text-foreground">{title}</h2>
              <Badge variant={BADGE_VARIANTS[tone]} size="sm">
                {tone === "installing" ? (
                  <Loader2Icon className="size-3 animate-spin" />
                ) : tone === "ready" ? (
                  <CheckCircle2Icon className="size-3" />
                ) : tone === "attention" ? (
                  <AlertCircleIcon className="size-3" />
                ) : null}
                <span>{badgeLabel}</span>
              </Badge>
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">{description}</p>
          </div>
        </div>
        {action ? <div className="flex shrink-0 items-center gap-2">{action}</div> : null}
      </div>
      {percent !== null && progress ? (
        <div className="mt-3 space-y-1.5">
          <div className="flex items-center justify-between text-2xs text-muted-foreground">
            <span>{progress.label}</span>
            <span className="tabular-nums">{percent}%</span>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
            <div
              className="h-full rounded-full bg-primary transition-[width] duration-200"
              style={{ width: `${percent}%` }}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** Compact 3-surface switcher strip showing the clean separation across Browser, Computer, and Devices. */
export function SurfaceRoutingStrip({ active }: { readonly active: SurfaceKind }) {
  const gt = useGT();
  const items: ReadonlyArray<{
    readonly surface: SurfaceKind;
    readonly to: "/settings/browser" | "/settings/computer" | "/settings/devices";
    readonly label: string;
    readonly scope: string;
  }> = [
    {
      surface: "browser",
      to: "/settings/browser",
      label: gt`Browser`,
      scope: gt`Web pages & tabs`,
    },
    {
      surface: "computer",
      to: "/settings/computer",
      label: gt`Computer`,
      scope: gt`Native desktop apps`,
    },
    {
      surface: "device",
      to: "/settings/devices",
      label: gt`Devices`,
      scope: gt`iOS & Android simulators`,
    },
  ];

  return (
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
      {items.map((item) => {
        const Icon = SURFACE_ICONS[item.surface];
        const isCurrent = item.surface === active;
        return (
          <Link
            key={item.surface}
            to={item.to}
            replace
            className={cn(
              "flex items-center gap-2.5 rounded-xl border px-3 py-2.5 text-left transition-colors",
              isCurrent
                ? "border-primary/40 bg-primary/5 text-foreground"
                : "border-border/70 bg-card/40 text-muted-foreground hover:border-border hover:bg-card/80 hover:text-foreground",
            )}
          >
            <Icon className="size-4 shrink-0" />
            <div className="min-w-0">
              <div className="truncate text-xs font-medium text-foreground">{item.label}</div>
              <div className="truncate text-2xs text-muted-foreground">{item.scope}</div>
            </div>
          </Link>
        );
      })}
    </div>
  );
}

const TIER_LABELS: Readonly<Record<SurfaceGrant["tier"], string | Msg>> = {
  view: msg("View"),
  act: msg("Act"),
  full: msg("Full"),
};

const SCOPE_LABELS: Readonly<Record<SurfaceGrant["scope"], string | Msg>> = {
  always: msg("Always"),
  project: msg("Project"),
  thread: msg("Thread"),
};

export function SurfaceGrantsSection({
  environmentId,
  surface,
  grants,
  title,
  description,
  emptyMessage,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly surface: SurfaceKind;
  readonly grants: ReadonlyArray<SurfaceGrant>;
  readonly title: string;
  readonly description: string;
  readonly emptyMessage: string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const revokeGrant = useAtomCommand(computerEnvironment.revokeGrant, { reportFailure: false });
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const filtered = grants.filter((grant) => grant.surface === surface);

  const handleRevoke = async (grant: SurfaceGrant) => {
    if (environmentId === null || revokingId !== null) return;
    setRevokingId(grant.id);
    const result = await revokeGrant({ environmentId, input: { grantId: grant.id } });
    setRevokingId(null);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Permission revoked`,
        description: grant.targetLabel ?? grant.target,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Could not revoke permission`,
      });
    }
  };

  return (
    <SettingsSection title={title} description={description}>
      {filtered.length === 0 ? (
        <SettingsRow title={gt`No saved permissions`} description={emptyMessage} />
      ) : (
        filtered.map((grant) => (
          <SettingsRow
            key={grant.id}
            title={grant.targetLabel ?? grant.target}
            description={
              grant.targetLabel && grant.targetLabel !== grant.target ? grant.target : undefined
            }
            control={
              <div className="flex items-center gap-1.5">
                <Badge variant="outline" size="sm">
                  {messages(TIER_LABELS[grant.tier])}
                </Badge>
                <Badge variant="secondary" size="sm">
                  {messages(SCOPE_LABELS[grant.scope])}
                </Badge>
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={!canOperate || revokingId !== null}
                  onClick={() => void handleRevoke(grant)}
                  aria-label={gt`Revoke permission`}
                >
                  <Trash2Icon className="size-3.5" />
                </Button>
              </div>
            }
          />
        ))
      )}

      <SettingsRow
        title={gt`Always protected`}
        description={
          surface === "browser"
            ? gt`T3 Code origins (app.t3.codes and this server), browser internal pages (chrome://, about:, extensions), and unattended runs without a standing grant are always blocked.`
            : gt`T3 Code's own windows, password managers, system keychains, lock screens, UAC prompts, and system privacy settings can never be controlled by agents.`
        }
        control={
          <Badge variant="outline" size="sm">
            <ShieldCheckIcon className="size-3" />
            <span>{gt`Enforced by host`}</span>
          </Badge>
        }
      />
    </SettingsSection>
  );
}
