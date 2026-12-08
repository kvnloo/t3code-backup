import { randomUUID } from "../lib/utils";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { threadGroups } from "@t3tools/client-runtime/state/thread-groups";
import { filterVisibleThreadListThreads } from "@t3tools/client-runtime/state/thread-list";
import { isListedThreadLineage, type ThreadGroup, type ThreadGroupRule } from "@t3tools/contracts";
import { lastPathSegment, threadMatchesGroupRule } from "@t3tools/shared/threadGroupRule";
import { T, useGT, useMessages } from "gt-react";
import { ListTreeIcon } from "lucide-react";
import { useState } from "react";
import { create } from "zustand";

import {
  readEnvironmentThreadGroupsEnabled,
  readThreadShells,
  useThreadShells,
  useDelegatedUnderParent,
} from "../state/entities";
import { orchestrationEnvironment } from "../state/orchestration";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogPanel,
  DialogFooter,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { Textarea } from "./ui/textarea";
import { Switch } from "./ui/switch";
import { toastManager } from "./ui/toast";

type Thread = EnvironmentThreadShell;
type Request =
  | { kind: "add"; threads: readonly Thread[] }
  | { kind: "rename" | "dissolve" | "rule"; threads: readonly Thread[]; group: ThreadGroup };

const useRequest = create<{ request: Request | null }>(() => ({ request: null }));
export function openThreadGroupDialog(request: Request) {
  useRequest.setState({ request });
}

function close() {
  useRequest.setState({ request: null });
}

export function ThreadGroupDialogHost() {
  const request = useRequest((s) => s.request);
  return request ? <ThreadGroupDialog request={request} /> : null;
}

type GroupChange = {
  readonly thread: Thread;
  readonly group: ThreadGroup | null;
  readonly rule?: ThreadGroupRule | null;
  readonly byRule?: true;
};

/** The changes that take each grouped thread out of its group. */
export function ungrouped(threads: readonly Thread[]): GroupChange[] {
  return threads.flatMap((thread) => (thread.group ? [{ thread, group: null }] : []));
}

/**
 * The groups a menu offers for `threads`, by name: each group that does not hold all of them.
 * Null when a thread's machine has Thread groups off, so the menu has no group items.
 */
export function joinableGroups(threads: readonly Thread[]): ThreadGroup[] | null {
  if (!threads.every((thread) => readEnvironmentThreadGroupsEnabled(thread.environmentId)))
    return null;
  return [...threadGroups(filterVisibleThreadListThreads(readThreadShells())).values()]
    .map((members) => members[0]!.group!)
    .filter((group) => threads.some((thread) => thread.group?.id !== group.id))
    .toSorted((a, b) => a.name.localeCompare(b.name));
}

/**
 * Moves threads into or out of groups, each on its own environment. A thread that changed group
 * since the caller read it keeps its newer group.
 */
export function useSetThreadGroups() {
  const gt = useGT();
  const m = useMessages();
  const setGroup = useOrchestrationCommand(threadEnvironment.setGroup, { reportFailure: false });
  return async (changes: readonly GroupChange[]) => {
    const results = await Promise.all(
      changes.map(({ thread, group, rule, byRule }) =>
        setGroup({
          environmentId: thread.environmentId,
          input: {
            threadId: thread.id,
            group,
            expectedGroup: thread.group ?? null,
            ...(rule === undefined ? {} : { rule }),
            ...(byRule ? { byRule } : {}),
          },
        }),
      ),
    );
    const failed = results.find((result) => result._tag === "Failure");
    if (failed) {
      toastManager.add({
        type: "error",
        title: gt`Some threads could not be updated`,
        description:
          thrownErrorMessage(squashAtomCommandFailure(failed), m) ??
          gt`Check the connection and try again.`,
      });
    }
  };
}

/**
 * The changes that file each ungrouped listed thread whose branch or worktree matches the rule of
 * the group's copy on its own machine, with Thread groups on. A topic rule needs the title model,
 * so it adds none. Threads an agent started join the group of the thread that started them.
 */
export function relatedThreadChanges(
  members: readonly Thread[],
  threads: readonly Thread[],
): GroupChange[] {
  // Oldest first, so each machine keeps its most recently active copy's rule, as the server does.
  const groupOn = new Map(
    members
      .toSorted((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt))
      .flatMap((member) =>
        member.group?.rule?.branches || member.group?.rule?.worktrees
          ? [[member.environmentId, member.group] as const]
          : [],
      ),
  );
  return threads.flatMap((thread) => {
    const group = groupOn.get(thread.environmentId);
    return group &&
      !thread.group &&
      thread.archivedAt === null &&
      thread.source.createdBy !== "agent" &&
      isListedThreadLineage(thread.lineage) &&
      thread.delegatedFrom === null &&
      thread.workflowRun === null &&
      readEnvironmentThreadGroupsEnabled(thread.environmentId) &&
      threadMatchesGroupRule(group.rule, thread)
      ? [{ thread, group, rule: group.rule ?? null, byRule: true as const }]
      : [];
  });
}

/** The rule a group shows: its own, or the worktree folder or branch that all its members share. */
function groupRuleDraft(rule: ThreadGroupRule | undefined, members: readonly Thread[]) {
  if (rule) return rule;
  const shared = (values: readonly (string | null)[]) =>
    values[0] && values.every((value) => value === values[0]) ? [values[0]] : undefined;
  const worktrees = shared(
    members.map((thread) => thread.worktreePath && lastPathSegment(thread.worktreePath)),
  );
  // Only a worktree is prefilled: a shared branch may be the default one, which would collect
  // every new thread on it, in every project.
  return worktrees ? { worktrees } : {};
}

// One pattern per line: a comma is a valid character in a branch or folder name.
const patterns = (text: string) => {
  const list = [...new Set(text.split("\n").map((pattern) => pattern.trim()))].filter(Boolean);
  return list.length > 0 ? list : undefined;
};
// The contract allows 16 patterns per list; more is marked invalid instead of cut.
const tooManyPatterns = (text: string) => (patterns(text)?.length ?? 0) > 16;

function ThreadGroupDialog({ request }: { request: Request }) {
  const gt = useGT();
  const m = useMessages();
  const shells = useThreadShells();
  const all = filterVisibleThreadListThreads(shells, {
    delegatedUnderParent: useDelegatedUnderParent(),
  });
  const groups = [...threadGroups(all).values()].map((members) => members[0]!.group!);
  const [name, setName] = useState(request.kind === "rename" ? request.group.name : "");
  // The rule the server files by: the most recently active copy that has one, on its machine.
  const ruleSource = request.threads
    .filter((thread) => thread.group?.rule)
    .toSorted((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0];
  const draftRule =
    request.kind === "rule" ? groupRuleDraft(ruleSource?.group?.rule, request.threads) : {};
  const [branches, setBranches] = useState(draftRule.branches?.join("\n") ?? "");
  const [worktrees, setWorktrees] = useState(draftRule.worktrees?.join("\n") ?? "");
  const [topic, setTopic] = useState(draftRule.topic === true);
  const [busy, setBusy] = useState(false);
  const setGroups = useSetThreadGroups();
  const setGroupRule = useOrchestrationCommand(orchestrationEnvironment.setGroupRule, {
    reportFailure: false,
  });
  const removing = request.kind === "dissolve";
  // Typing an existing name joins that group. Two groups with one name are hard to tell apart.
  const namedGroup =
    request.kind === "add"
      ? groups.find((g) => g.name.toLowerCase() === name.trim().toLowerCase())
      : undefined;

  const apply = async (target: ThreadGroup | null) => {
    setBusy(true);
    // A rename or ungroup covers every member, including threads a filter or the archive hides.
    const targets =
      request.kind === "add"
        ? request.threads
        : shells.filter((thread) => thread.group?.id === request.group.id);
    await setGroups(targets.map((thread) => ({ thread, group: target })));
    close();
  };

  // Each machine's server sets the rule on its members there, also ones this client has not loaded.
  const applyRule = async (groupId: string, rule: ThreadGroupRule | null) => {
    setBusy(true);
    const results = await Promise.all(
      [
        ...new Set(
          // Archived members count: a machine whose members are all archived still keeps a rule.
          shells
            .filter((thread) => thread.group?.id === groupId)
            .map((thread) => thread.environmentId),
        ),
      ].map((environmentId) => setGroupRule({ environmentId, input: { groupId, rule } })),
    );
    const result = results.find((each) => each._tag === "Failure");
    if (result?._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Some threads could not be updated`,
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ??
          gt`Check the connection and try again.`,
      });
    }
    close();
  };

  const title =
    request.kind === "rename"
      ? gt`Rename group`
      : request.kind === "rule"
        ? gt`Collect new threads`
        : removing
          ? gt`Ungroup threads`
          : gt`Add to group`;
  const submit = () => {
    if (busy) return;
    if (removing) return void apply(null);
    if (request.kind === "rule") {
      if (tooManyPatterns(branches) || tooManyPatterns(worktrees)) return;
      const rule = {
        ...(patterns(branches) ? { branches: patterns(branches) } : {}),
        ...(patterns(worktrees) ? { worktrees: patterns(worktrees) } : {}),
        ...(topic ? { topic } : {}),
      };
      return void applyRule(request.group.id, Object.keys(rule).length > 0 ? rule : null);
    }
    if (!name.trim()) return;
    void apply(
      request.kind === "rename"
        ? { ...request.group, name: name.trim() }
        : (namedGroup ?? { id: randomUUID(), name: name.trim() }),
    );
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogPopup className="sm:max-w-md">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <span className="flex items-center gap-2">
                <ListTreeIcon className="size-4" />
                {title}
              </span>
            </DialogTitle>
            {removing ? (
              <DialogDescription>
                <T>Threads stay in their current lists.</T>
              </DialogDescription>
            ) : request.kind === "rule" ? (
              <DialogDescription>
                <T>
                  New threads on this machine join the group when their branch or worktree matches.
                  Use * as a wildcard and put each pattern on its own line. By topic lets the title
                  model file a thread whose subject fits the group.
                </T>
              </DialogDescription>
            ) : null}
          </DialogHeader>
          <DialogPanel>
            {request.kind === "rule" ? (
              <div className="flex flex-col gap-3">
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="thread-group-rule-branches">
                    <T>Branches</T>
                  </Label>
                  <Textarea
                    id="thread-group-rule-branches"
                    autoFocus
                    rows={2}
                    placeholder="feature/login-*"
                    value={branches}
                    aria-invalid={tooManyPatterns(branches) || undefined}
                    onChange={(event) => setBranches(event.target.value)}
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="thread-group-rule-worktrees">
                    <T>Worktrees</T>
                  </Label>
                  <Textarea
                    id="thread-group-rule-worktrees"
                    rows={2}
                    placeholder="login-*"
                    value={worktrees}
                    aria-invalid={tooManyPatterns(worktrees) || undefined}
                    onChange={(event) => setWorktrees(event.target.value)}
                  />
                </div>
                <div className="flex items-center gap-2">
                  <Label htmlFor="thread-group-rule-topic" className="flex-1">
                    <T>By topic</T>
                  </Label>
                  <Switch id="thread-group-rule-topic" checked={topic} onCheckedChange={setTopic} />
                </div>
              </div>
            ) : removing ? null : (
              <Input
                aria-label={gt`Group name`}
                autoFocus
                placeholder={gt`Group name`}
                value={name}
                maxLength={80}
                onChange={(event) => setName(event.target.value)}
              />
            )}
            {request.kind === "add" && groups.length > 0 ? (
              <div className="mt-3 flex flex-col">
                {groups
                  .filter(
                    (g) =>
                      request.threads.some((t) => t.group?.id !== g.id) &&
                      g.name.toLowerCase().includes(name.trim().toLowerCase()),
                  )
                  .map((g) => (
                    <button
                      key={g.id}
                      type="button"
                      disabled={busy}
                      onClick={() => void apply(g)}
                      className="flex h-9 cursor-pointer items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-accent"
                    >
                      <ListTreeIcon className="size-4 shrink-0 text-muted-foreground" />
                      <span className="truncate">{g.name}</span>
                    </button>
                  ))}
              </div>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={close}>
              <T>Cancel</T>
            </Button>
            <Button
              type="submit"
              disabled={
                busy ||
                (request.kind === "rule"
                  ? tooManyPatterns(branches) || tooManyPatterns(worktrees)
                  : !removing && !name.trim())
              }
            >
              {removing
                ? title
                : request.kind === "rename" || request.kind === "rule"
                  ? gt`Save`
                  : namedGroup
                    ? gt`Add to group`
                    : gt`Create group`}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
