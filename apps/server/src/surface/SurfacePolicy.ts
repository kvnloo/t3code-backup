import {
  type ProjectId,
  type RuntimeMode,
  type SurfaceAccessTier,
  SurfaceGrant,
  type SurfaceGrantScope,
  type SurfaceJournalEntry,
  type SurfaceKind,
  type SurfacePolicyDecision,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";

export type SurfaceProvenance =
  | { readonly kind: "local-person" }
  | { readonly kind: "peer"; readonly linkOrigin: string; readonly remoteAllowed: boolean }
  | { readonly kind: "workflow" }
  | { readonly kind: "scheduled" }
  | { readonly kind: "external-client" };

export interface SurfacePolicyInput {
  readonly provenance: SurfaceProvenance;
  readonly runtimeMode: RuntimeMode;
  readonly maxRuntimeMode?: RuntimeMode | undefined;
  readonly surface: SurfaceKind;
  readonly target: string;
  readonly targetLabel?: string | undefined;
  readonly tier: SurfaceAccessTier;
  readonly threadId?: ThreadId | undefined;
  readonly projectId?: ProjectId | undefined;
  readonly grants: ReadonlyArray<SurfaceGrant>;
  readonly ownOrigins?: ReadonlySet<string> | undefined;
}

const TIER_RANK: Readonly<Record<SurfaceAccessTier, number>> = {
  view: 1,
  act: 2,
  full: 3,
};

const HARD_DENY_APP_PATTERNS: ReadonlyArray<{ readonly pattern: RegExp; readonly label: string }> =
  [
    {
      pattern: /^(?:com\.t3tools\.t3code(?:\..+)?|t3[\s-]?code(?:\s+\(dev\))?)$/i,
      label: "T3 Code cannot drive its own window (prevents self-approval loops).",
    },
    {
      pattern:
        /(?:1password|bitwarden|keychain\s*access|com\.apple\.keychainaccess|keepass|dashlane|lastpass|proton\s*pass|gnome-keyring|seahorse)/i,
      label: "Password managers and system keychains are always protected.",
    },
    {
      pattern:
        /(?:com\.apple\.systempreferences|com\.apple\.systemsettings|system\s+settings|system\s+preferences|loginwindow|screensaverengine|lockapp|consent\.exe|credentialuibroker|polkit|gcr-prompter|gnome-screensaver)/i,
      label: "System security, lock screens, and privacy settings cannot be controlled by agents.",
    },
  ];

const HARD_DENY_BROWSER_PREFIXES = [
  "chrome://",
  "chrome-extension://",
  "edge://",
  "brave://",
  "vivaldi://",
  "opera://",
  "about:",
  "moz-extension://",
  "safari-extension://",
  "safari-web-extension://",
];

const HARD_DENY_BROWSER_HOSTS = new Set(["app.t3.codes"]);

export const normalizeSurfaceTarget = (surface: SurfaceKind, raw: string): string => {
  const trimmed = raw.trim();
  if (surface === "browser") {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return parsed.origin.toLowerCase();
      }
      return trimmed.toLowerCase();
    } catch {
      return trimmed.toLowerCase();
    }
  }
  return trimmed.toLowerCase();
};

export const checkHardDeny = (
  surface: SurfaceKind,
  rawTarget: string,
  targetLabel?: string,
  ownOrigins?: ReadonlySet<string>,
): string | null => {
  const normalized = normalizeSurfaceTarget(surface, rawTarget);
  if (surface === "browser") {
    for (const prefix of HARD_DENY_BROWSER_PREFIXES) {
      if (normalized.startsWith(prefix)) {
        return `Browser internal pages (${prefix}) are always protected.`;
      }
    }
    try {
      const parsed = new URL(normalized);
      if (HARD_DENY_BROWSER_HOSTS.has(parsed.hostname.toLowerCase())) {
        return "T3 Code web origins are always protected to prevent self-approval loops.";
      }
      if (ownOrigins?.has(parsed.origin.toLowerCase())) {
        return "This T3 Code server origin is always protected to prevent self-approval loops.";
      }
    } catch {
      // Non-URL origin string; keep checking label below.
    }
    return null;
  }

  const candidates = [rawTarget.trim(), targetLabel?.trim() ?? ""].filter(
    (value) => value.length > 0,
  );
  for (const candidate of candidates) {
    for (const rule of HARD_DENY_APP_PATTERNS) {
      if (rule.pattern.test(candidate)) {
        return rule.label;
      }
    }
  }
  return null;
};

const grantMatches = (
  grant: SurfaceGrant,
  input: Pick<SurfacePolicyInput, "surface" | "target" | "tier" | "threadId" | "projectId">,
): boolean => {
  if (grant.surface !== input.surface) return false;
  if (
    normalizeSurfaceTarget(grant.surface, grant.target) !==
    normalizeSurfaceTarget(input.surface, input.target)
  ) {
    return false;
  }
  if (TIER_RANK[grant.tier] < TIER_RANK[input.tier]) return false;
  if (grant.scope === "always") return true;
  if (grant.scope === "project") {
    return input.projectId !== undefined && grant.projectId === input.projectId;
  }
  return input.threadId !== undefined && grant.threadId === input.threadId;
};

/** Pure destination-evaluated access policy shared across Browser, Computer, and Device surfaces. */
export const evaluateSurfacePolicy = (input: SurfacePolicyInput): SurfacePolicyDecision => {
  const hardDeny = checkHardDeny(input.surface, input.target, input.targetLabel, input.ownOrigins);
  if (hardDeny !== null) {
    return { decision: "deny", reason: hardDeny, hardDeny: true };
  }

  const standingGrant = input.grants.find(
    (grant) => grant.scope === "always" && grantMatches(grant, input),
  );
  if (standingGrant !== undefined) {
    return {
      decision: "allow",
      reason: `Allowed by standing ${standingGrant.tier} grant.`,
      grantId: standingGrant.id,
    };
  }

  // Unattended runs (workflows, scheduled tasks, external MCP clients) fail closed without a standing grant.
  if (
    input.provenance.kind === "workflow" ||
    input.provenance.kind === "scheduled" ||
    input.provenance.kind === "external-client"
  ) {
    return {
      decision: "deny",
      reason: `Unattended ${input.provenance.kind} runs require an explicit standing grant for this target.`,
    };
  }

  if (input.provenance.kind === "peer" && !input.provenance.remoteAllowed) {
    return {
      decision: "deny",
      reason: "Remote computer control from linked environments is disabled on this machine.",
    };
  }

  const scopedGrant = input.grants.find((grant) => grantMatches(grant, input));
  if (scopedGrant !== undefined) {
    return {
      decision: "allow",
      reason: `Allowed by ${scopedGrant.scope} ${scopedGrant.tier} grant.`,
      grantId: scopedGrant.id,
    };
  }

  const fullAccessPermitted =
    input.maxRuntimeMode === undefined || input.maxRuntimeMode === "full-access";
  if (
    input.provenance.kind === "local-person" &&
    input.runtimeMode === "full-access" &&
    fullAccessPermitted &&
    input.tier !== "full"
  ) {
    return {
      decision: "allow",
      reason: "Allowed automatically in full-access mode.",
    };
  }

  return {
    decision: "ask",
    reason: `Approval required for ${input.tier} access to ${input.targetLabel ?? input.target}.`,
  };
};

const PersistedGrantsFile = Schema.Struct({
  version: Schema.Literal(1),
  grants: Schema.Array(SurfaceGrant),
});

const decodePersistedGrants = Schema.decodeUnknownSync(Schema.fromJsonString(PersistedGrantsFile));
const encodePersistedGrants = Schema.encodeSync(Schema.fromJsonString(PersistedGrantsFile));

const MAX_JOURNAL_ENTRIES = 200;

export class SurfacePolicyService extends Context.Service<
  SurfacePolicyService,
  {
    readonly evaluate: (
      input: Omit<SurfacePolicyInput, "grants" | "ownOrigins">,
    ) => Effect.Effect<SurfacePolicyDecision>;
    readonly grant: (input: {
      readonly surface: SurfaceKind;
      readonly target: string;
      readonly targetLabel?: string | undefined;
      readonly tier: SurfaceAccessTier;
      readonly scope: SurfaceGrantScope;
      readonly threadId?: ThreadId | undefined;
      readonly projectId?: ProjectId | undefined;
    }) => Effect.Effect<SurfaceGrant>;
    readonly revoke: (grantId: string) => Effect.Effect<boolean>;
    readonly listGrants: Effect.Effect<ReadonlyArray<SurfaceGrant>>;
    readonly recordJournal: (
      entry: Omit<SurfaceJournalEntry, "id" | "timestamp">,
    ) => Effect.Effect<SurfaceJournalEntry>;
    readonly recentJournal: (options?: {
      readonly surface?: SurfaceKind | undefined;
      readonly threadId?: ThreadId | undefined;
      readonly limit?: number | undefined;
    }) => Effect.Effect<ReadonlyArray<SurfaceJournalEntry>>;
    readonly registerOwnOrigin: (origin: string) => Effect.Effect<void>;
  }
>()("t3/surface/SurfacePolicy/SurfacePolicyService") {}

export const make = Effect.fn("SurfacePolicyService.make")(function* (options: {
  readonly baseDir: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const grantsPath = path.join(options.baseDir, "surface-grants.json");

  const initialGrants = yield* fs.readFileString(grantsPath).pipe(
    Effect.flatMap((raw) =>
      Effect.try({
        try: () => decodePersistedGrants(raw).grants,
        catch: () => "invalid-grants-file" as const,
      }),
    ),
    Effect.orElseSucceed((): ReadonlyArray<SurfaceGrant> => []),
  );

  const grantsRef = yield* Ref.make<ReadonlyArray<SurfaceGrant>>(initialGrants);
  const journalRef = yield* Ref.make<ReadonlyArray<SurfaceJournalEntry>>([]);
  const ownOriginsRef = yield* Ref.make<ReadonlySet<string>>(new Set());

  const persistAlwaysGrants = Effect.fn("SurfacePolicyService.persistAlwaysGrants")(
    function* (grants: ReadonlyArray<SurfaceGrant>) {
      const alwaysGrants = grants.filter((grant) => grant.scope === "always");
      const content = encodePersistedGrants({ version: 1, grants: alwaysGrants });
      const tmpSuffix = yield* random.uuidV4();
      const tmpPath = `${grantsPath}.${tmpSuffix}.tmp`;
      yield* fs.makeDirectory(options.baseDir, { recursive: true });
      yield* fs.writeFileString(tmpPath, content);
      yield* fs.rename(tmpPath, grantsPath);
    },
    Effect.catch((cause) =>
      Effect.logWarning("Failed to persist surface grants.", { cause: String(cause) }),
    ),
  );

  return SurfacePolicyService.of({
    evaluate: Effect.fn("SurfacePolicyService.evaluate")(function* (input) {
      const grants = yield* Ref.get(grantsRef);
      const ownOrigins = yield* Ref.get(ownOriginsRef);
      return evaluateSurfacePolicy({ ...input, grants, ownOrigins });
    }),
    grant: Effect.fn("SurfacePolicyService.grant")(function* (input) {
      const normalized = normalizeSurfaceTarget(input.surface, input.target);
      const id = yield* random.uuidV4();
      const now = yield* DateTime.now;
      const entry: SurfaceGrant = {
        id,
        surface: input.surface,
        target: normalized,
        ...(input.targetLabel !== undefined ? { targetLabel: input.targetLabel } : {}),
        tier: input.tier,
        scope: input.scope,
        ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
        ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
        createdAt: DateTime.formatIso(now),
      };
      const updated = yield* Ref.updateAndGet(grantsRef, (current) => {
        const filtered = current.filter(
          (existing) =>
            !(
              existing.surface === entry.surface &&
              existing.target === entry.target &&
              existing.scope === entry.scope &&
              existing.threadId === entry.threadId &&
              existing.projectId === entry.projectId
            ),
        );
        return [...filtered, entry];
      });
      if (entry.scope === "always") {
        yield* persistAlwaysGrants(updated);
      }
      return entry;
    }),
    revoke: Effect.fn("SurfacePolicyService.revoke")(function* (grantId) {
      let removed = false;
      let removedAlways = false;
      const updated = yield* Ref.updateAndGet(grantsRef, (current) =>
        current.filter((grant) => {
          if (grant.id !== grantId) return true;
          removed = true;
          if (grant.scope === "always") removedAlways = true;
          return false;
        }),
      );
      if (removedAlways) {
        yield* persistAlwaysGrants(updated);
      }
      return removed;
    }),
    listGrants: Ref.get(grantsRef),
    recordJournal: Effect.fn("SurfacePolicyService.recordJournal")(function* (entry) {
      const id = yield* random.uuidV4();
      const now = yield* DateTime.now;
      const full: SurfaceJournalEntry = {
        ...entry,
        id,
        timestamp: DateTime.formatIso(now),
      };
      yield* Ref.update(journalRef, (current) => {
        const next = [full, ...current];
        return next.length > MAX_JOURNAL_ENTRIES ? next.slice(0, MAX_JOURNAL_ENTRIES) : next;
      });
      return full;
    }),
    recentJournal: Effect.fn("SurfacePolicyService.recentJournal")(function* (options) {
      const entries = yield* Ref.get(journalRef);
      const filtered = entries.filter((entry) => {
        if (options?.surface !== undefined && entry.surface !== options.surface) return false;
        if (options?.threadId !== undefined && entry.threadId !== options.threadId) return false;
        return true;
      });
      return filtered.slice(0, options?.limit ?? 40);
    }),
    registerOwnOrigin: Effect.fn("SurfacePolicyService.registerOwnOrigin")(function* (origin) {
      yield* Ref.update(ownOriginsRef, (current) => {
        const next = new Set(current);
        next.add(origin.trim().toLowerCase());
        return next;
      });
    }),
  });
});

export const layer = Layer.effect(
  SurfacePolicyService,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    return yield* make({ baseDir: config.baseDir });
  }),
);
