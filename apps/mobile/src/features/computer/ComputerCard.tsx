import { useAtomValue } from "@effect/atom-react";
import type {
  ComputerApprovalDecision,
  ComputerApprovalRequest,
  ComputerControlAction,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { cn } from "../../lib/cn";
import { computerEnvironment, useComputerSnapshot } from "../../state/computer";
import { useAtomCommand } from "../../state/use-atom-command";

/** Above the composer when Computer Use is driving native apps or waiting for user approval. */
export function ComputerCard(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const { environmentId, threadId } = props;
  const gt = useGT();
  const snapshot = useComputerSnapshot(environmentId);
  const canOperate = useAtomValue(computerEnvironment.control.permissionAtom(environmentId));
  const control = useAtomCommand(computerEnvironment.control);
  const resolveApproval = useAtomCommand(computerEnvironment.resolveApproval);
  const [busyControl, setBusyControl] = useState(false);
  const [resolvingId, setResolvingId] = useState<string | null>(null);

  if (!canOperate || !snapshot?.enabled) return null;

  const approvals = snapshot.pendingApprovals.filter(
    (item) => item.threadId === undefined || item.threadId === threadId,
  );
  const state = snapshot.control;
  const userHoldsControl = state.controller === "you" || state.pausedByHandoff;
  const activeHere =
    (userHoldsControl &&
      (state.activeThreadId === undefined || state.activeThreadId === threadId)) ||
    (state.activeThreadId === threadId && state.controller === "agent");

  if (approvals.length === 0 && !activeHere) return null;

  const needsUser = userHoldsControl || approvals.length > 0;

  const sendControl = async (action: ComputerControlAction) => {
    if (busyControl) return;
    setBusyControl(true);
    await control({ environmentId, input: { action } });
    setBusyControl(false);
  };

  const decide = async (approval: ComputerApprovalRequest, decision: ComputerApprovalDecision) => {
    if (resolvingId !== null) return;
    setResolvingId(approval.approvalId);
    await resolveApproval({
      environmentId,
      input: { approvalId: approval.approvalId, decision },
    });
    setResolvingId(null);
  };

  return (
    <View
      accessibilityRole="alert"
      className={cn(
        "mx-4 mb-2 gap-3 rounded-2xl border px-3.5 py-3",
        needsUser ? "border-warning-border bg-warning" : "border-border bg-card",
      )}
    >
      {approvals.map((approval) => (
        <View key={approval.approvalId} className="gap-2">
          <View>
            <Text
              className={cn(
                "font-t3-medium text-sm",
                needsUser ? "text-warning-foreground" : "text-foreground",
              )}
              numberOfLines={2}
            >
              {gt`Allow computer access to ${{ app: approval.appName }}?`}
            </Text>
            <Text className="text-xs text-foreground-muted" numberOfLines={2}>
              {approval.actionSummary}
            </Text>
          </View>
          <View className="flex-row flex-wrap gap-2">
            <Button
              label={gt`Allow`}
              size="compact"
              tone="primary"
              disabled={resolvingId !== null}
              onPress={() => void decide(approval, "allow-thread")}
            />
            <Button
              label={gt`Always`}
              size="compact"
              disabled={resolvingId !== null}
              onPress={() => void decide(approval, "allow-always")}
            />
            <Button
              label={gt`Deny`}
              size="compact"
              tone="danger"
              disabled={resolvingId !== null}
              onPress={() => void decide(approval, "deny")}
            />
          </View>
        </View>
      ))}

      {activeHere ? (
        <View className="gap-2">
          <View>
            <Text
              className={cn(
                "font-t3-medium text-sm",
                needsUser ? "text-warning-foreground" : "text-foreground",
              )}
              numberOfLines={1}
            >
              {state.pausedByHandoff
                ? gt`Your turn on desktop`
                : state.controller === "you"
                  ? gt`You're in control`
                  : gt`Agent using computer`}
            </Text>
            <Text className="text-xs text-foreground-muted" numberOfLines={2}>
              {state.pausedByHandoff
                ? (state.handoffReason ?? gt`Paused for handoff.`)
                : (state.activeApp ?? gt`Desktop`)}
            </Text>
          </View>
          <View className="flex-row flex-wrap gap-2">
            {userHoldsControl ? (
              <Button
                label={gt`Hand back`}
                size="compact"
                tone="primary"
                disabled={busyControl}
                onPress={() => void sendControl("release")}
              />
            ) : (
              <Button
                label={gt`Take control`}
                size="compact"
                disabled={busyControl}
                onPress={() => void sendControl("take")}
              />
            )}
            <Button
              label={gt`Stop`}
              size="compact"
              tone="danger"
              disabled={busyControl}
              onPress={() => void sendControl("stop")}
            />
          </View>
        </View>
      ) : null}
    </View>
  );
}
