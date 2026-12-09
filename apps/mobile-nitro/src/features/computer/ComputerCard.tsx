import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type {
  ComputerApprovalDecision,
  ComputerApprovalRequest,
  ComputerControlAction,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { computerEnvironment, useComputerSnapshot } from "../../state/computer.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";

const ROW = { flexDirection: "row", flexWrap: "wrap", gap: 8 } as const;

/** Above the composer when Computer Use is active or waiting for user approval. */
export function ComputerCard(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const { environmentId, threadId } = props;
  const theme = useTheme();
  const m = useMessages();
  const snapshot = useComputerSnapshot(environmentId);
  const canOperate = useAtomValue(computerEnvironment.control.permissionAtom(environmentId));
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
    await runAtomCommand(appAtomRegistry, computerEnvironment.control, {
      environmentId,
      input: { action },
    });
    setBusyControl(false);
  };

  const decide = async (approval: ComputerApprovalRequest, decision: ComputerApprovalDecision) => {
    if (resolvingId !== null) return;
    setResolvingId(approval.approvalId);
    await runAtomCommand(appAtomRegistry, computerEnvironment.resolveApproval, {
      environmentId,
      input: { approvalId: approval.approvalId, decision },
    });
    setResolvingId(null);
  };

  return (
    <View
      layout={{ gap: 12, padding: 12, borderWidth: 1 }}
      style={{
        background: theme.screen,
        borderColor: needsUser ? `${theme.warningForeground}40` : theme.border,
        cornerRadius: 12,
      }}
    >
      {approvals.map((approval) => (
        <View key={approval.approvalId} layout={{ gap: 8 }}>
          <Text
            fontSize={14}
            fontWeight="medium"
            color={needsUser ? theme.warningForeground : theme.foreground}
            numberOfLines={2}
          >
            {m(msg`Allow computer access to ${{ app: approval.appName }}?`)}
          </Text>
          <Text fontSize={12} color={theme.muted} numberOfLines={2}>
            {approval.actionSummary}
          </Text>
          <View layout={ROW}>
            <Button
              label={m(msg("Allow"))}
              compact
              tone="primary"
              disabled={resolvingId !== null}
              onPress={() => void decide(approval, "allow-thread")}
            />
            <Button
              label={m(msg("Always"))}
              compact
              disabled={resolvingId !== null}
              onPress={() => void decide(approval, "allow-always")}
            />
            <Button
              label={m(msg("Deny"))}
              compact
              tone="danger"
              disabled={resolvingId !== null}
              onPress={() => void decide(approval, "deny")}
            />
          </View>
        </View>
      ))}

      {activeHere ? (
        <View layout={{ gap: 8 }}>
          <Text
            fontSize={14}
            fontWeight="medium"
            color={needsUser ? theme.warningForeground : theme.foreground}
            numberOfLines={1}
          >
            {state.pausedByHandoff
              ? m(msg`Your turn on desktop`)
              : state.controller === "you"
                ? m(msg`You're in control`)
                : m(msg`Agent using computer`)}
          </Text>
          <Text fontSize={12} color={theme.muted} numberOfLines={2}>
            {state.pausedByHandoff
              ? (state.handoffReason ?? m(msg`Paused for handoff.`))
              : (state.activeApp ?? m(msg`Desktop`))}
          </Text>
          <View layout={ROW}>
            {userHoldsControl ? (
              <Button
                label={m(msg("Hand back"))}
                compact
                tone="primary"
                disabled={busyControl}
                onPress={() => void sendControl("release")}
              />
            ) : (
              <Button
                label={m(msg("Take control"))}
                compact
                disabled={busyControl}
                onPress={() => void sendControl("take")}
              />
            )}
            <Button
              label={m(msg("Stop"))}
              compact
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
