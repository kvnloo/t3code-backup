import {
  AuthOrchestrationOperateScope,
  type ComputerApprovalDecision,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useGT } from "gt-react";
import { CheckIcon, MonitorIcon, PlayIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { computerEnvironment, useComputerSnapshot } from "~/state/computer";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";

/** Shown above the composer only when an agent needs your approval or explicitly hands off to you. */
export function ComputerThreadBanner({
  environmentId,
  threadId,
  onOpenComputerPanel,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly onOpenComputerPanel?: () => void;
}) {
  const gt = useGT();
  const snapshot = useComputerSnapshot(environmentId);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const controlComputer = useAtomCommand(computerEnvironment.control, { reportFailure: false });
  const resolveApproval = useAtomCommand(computerEnvironment.resolveApproval, {
    reportFailure: false,
  });
  const [busyControl, setBusyControl] = useState(false);
  const [busyApprovalId, setBusyApprovalId] = useState<string | null>(null);

  if (!snapshot?.enabled) return null;

  const approvals = snapshot.pendingApprovals.filter(
    (item) => item.threadId === undefined || item.threadId === threadId,
  );
  const control = snapshot.control;
  const agentHandoffHere =
    control.pausedByHandoff &&
    control.pausedBy === "agent" &&
    (control.activeThreadId === undefined || control.activeThreadId === threadId);

  if (approvals.length === 0 && !agentHandoffHere) return null;

  const handleRelease = async () => {
    if (busyControl) return;
    setBusyControl(true);
    const result = await controlComputer({ environmentId, input: { action: "release" } });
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

  return (
    <div className="space-y-2 rounded-xl border border-border/80 bg-card/80 px-3 py-2">
      {approvals.map((approval) => (
        <div
          key={approval.approvalId}
          className="flex flex-wrap items-center justify-between gap-2"
        >
          <div className="flex min-w-0 items-center gap-2">
            <MonitorIcon className="size-3.5 shrink-0 text-warning" />
            <div className="min-w-0 text-xs">
              <span className="font-medium text-foreground">
                {gt`Allow computer access to ${{ app: approval.appName }}?`}
              </span>{" "}
              <span className="text-muted-foreground">{approval.actionSummary}</span>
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

      {agentHandoffHere ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <Badge size="sm" variant="warning">
              {gt`Your turn`}
            </Badge>
            <span className="truncate text-xs text-muted-foreground">
              {control.handoffReason ?? gt`Paused for handoff`}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            {onOpenComputerPanel ? (
              <Button size="xs" variant="ghost" onClick={onOpenComputerPanel}>
                <MonitorIcon className="size-3.5" />
                <span>{gt`Open`}</span>
              </Button>
            ) : null}
            <Button
              size="xs"
              variant="outline"
              disabled={!canOperate || busyControl}
              onClick={() => void handleRelease()}
            >
              <PlayIcon className="size-3.5" />
              <span>{gt`Hand back`}</span>
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
