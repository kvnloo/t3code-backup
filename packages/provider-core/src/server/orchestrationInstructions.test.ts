import { assert, describe, it } from "@effect/vitest";

import {
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  t3CodeOrchestrationInstructions,
  t3CodeOrchestrationSections,
  t3AcpPromptWithInstructions,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

describe("T3 device instructions", () => {
  it("lists typed delegate roles in every variant and prefers them only with a configured target", () => {
    const ROLE_BULLET = "delegate_task({ task, role })";
    const ROLE_ENTRIES = [
      "  - `explorer`: read-only codebase search, tracing, and discovery",
      "  - `implementer`: writing code, editing files, and implementing changes",
      "  - `verifier`: running tests, builds, linters, and checking runtime behavior",
      "  - `reviewer`: code review, diff audits, and finding bugs or regressions",
      "  - `advisor`: architecture, design trade-offs, and planning without editing files",
    ];
    const PREFER_ROLES = "Prefer `role` over an explicit `target`";
    const NO_NATIVE = "Never use built-in/native subagent tools";
    const assertRoles = (text: string) => {
      assert.include(text, ROLE_BULLET);
      for (const entry of ROLE_ENTRIES) {
        assert.include(text, entry);
      }
      assert.include(text, NO_NATIVE);
    };

    const withTarget = t3CodeOrchestrationSections(true).join("\n");
    assertRoles(withTarget);
    assert.include(withTarget, 'isolation:"worktree"');
    assert.include(withTarget, "Settings go in `target.options`");
    assert.include(withTarget, "not needed when delegating by `role` or default target alone");
    assert.include(withTarget, PREFER_ROLES);
    assert.notInclude(withTarget, "use your native tool");

    const withoutTarget = t3CodeOrchestrationSections(false).join("\n");
    assertRoles(withoutTarget);
    assert.notInclude(withoutTarget, PREFER_ROLES);
    assert.notInclude(withoutTarget, "use your native tool");

    // System prompt: default and configured variants.
    assertRoles(t3OrchestrationSystemPrompt(true, false) ?? "");
    assert.notInclude(t3OrchestrationSystemPrompt(true, false) ?? "", PREFER_ROLES);
    assertRoles(t3OrchestrationSystemPrompt(true, false, true) ?? "");
    assert.include(t3OrchestrationSystemPrompt(true, false, true) ?? "", PREFER_ROLES);

    // Prompt-injection path: default and configured variants.
    const promptWith = (configuredDelegationTarget: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Review.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        orchestrationDelivered: false,
        configuredDelegationTarget,
        deviceInstructionsDelivered: false,
      });
    assertRoles(promptWith(false));
    assert.notInclude(promptWith(false), PREFER_ROLES);
    assertRoles(promptWith(true));
    assert.include(promptWith(true), PREFER_ROLES);

    // ACP instructions: default and configured variants.
    const acpWith = (configuredDelegationTarget: boolean) =>
      t3AcpPromptWithInstructions({
        prompt: "Delegate review.",
        state: {
          interactionMode: "default",
          hasT3Mcp: true,
          hasDeviceTools: false,
          configuredDelegationTarget,
        },
      });
    assertRoles(acpWith(false));
    assert.notInclude(acpWith(false), PREFER_ROLES);
    assertRoles(acpWith(true));
    assert.include(acpWith(true), PREFER_ROLES);
  });

  it("reach OpenCode and Cursor only when the session holds device access", () => {
    assert.include(t3OrchestrationSystemPrompt(true, true), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(t3OrchestrationSystemPrompt(true, false), "## T3 Code devices");
    assert.isUndefined(t3OrchestrationSystemPrompt(false, true));

    const firstRun = (hasDeviceTools: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools,
        orchestrationDelivered: false,
        deviceInstructionsDelivered: false,
      });
    assert.include(firstRun(true), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(firstRun(false), "## T3 Code devices");

    const laterRun = (deviceInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: true,
        orchestrationDelivered: true,
        deviceInstructionsDelivered,
      });
    assert.include(laterRun(false), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(laterRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(laterRun(true), "Check the login screen.");

    // A provider's own guidance reaches a conversation that already had the rest.
    const providerRun = (providerInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");

    // Blank providerInstructions must not leave trailing blank lines inside the instruction block.
    const blankProviderRun = t3OrchestrationPrompt({
      prompt: "Check the login screen.",
      hasT3Mcp: true,
      hasDeviceTools: true,
      orchestrationDelivered: true,
      deviceInstructionsDelivered: false,
      providerInstructions: "   ",
    });
    assert.equal(
      blankProviderRun,
      `<t3_code_orchestration_instructions>${T3_CODE_DEVICE_TOOL_INSTRUCTIONS.trim()}</t3_code_orchestration_instructions>\n\n<user_request>\nCheck the login screen.\n</user_request>`,
    );
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = { interactionMode: "default", hasT3Mcp: true, hasDeviceTools: false } as const;
    const withDevices = t3AcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    assert.include(withDevices, T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "## T3 Code devices");
    const withProxy = t3AcpPromptWithInstructions({
      prompt: "Render a chart.",
      state: { ...state, toolExposure: "deferred-proxy" },
    });
    assert.include(withProxy, "including `delegate_task`");
    assert.include(withProxy, "tool_call({ name, arguments })");
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "tool_call(");
  });

  it("re-emits ACP instructions when configuredDelegationTarget toggles mid-thread", () => {
    const baseState = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      configuredDelegationTarget: false,
    } as const;
    assert.equal(
      t3AcpPromptWithInstructions({
        prompt: "Unchanged.",
        state: baseState,
        previousState: { interactionMode: "default", hasT3Mcp: true, hasDeviceTools: false },
      }),
      "Unchanged.",
    );

    const enabled = t3AcpPromptWithInstructions({
      prompt: "Delegate review.",
      state: { ...baseState, configuredDelegationTarget: true },
      previousState: baseState,
    });
    assert.include(enabled, "<t3_code_instructions>");
    assert.include(enabled, "Prefer `role` over an explicit `target`");

    const disabled = t3AcpPromptWithInstructions({
      prompt: "Back to parent model.",
      state: baseState,
      previousState: { ...baseState, configuredDelegationTarget: true },
    });
    assert.include(disabled, "<t3_code_instructions>");
    assert.notInclude(disabled, "Prefer `role` over an explicit `target`");
    assert.include(disabled, "Never use built-in/native subagent tools");
  });

  it("lists custom roles with descriptions, omits disabled built-in roles, and handles empty role lists", () => {
    const custom = t3CodeOrchestrationInstructions(true, [
      { id: "implementer", description: "writing code and edits" },
      { id: "reviewer", description: "auditing diffs" },
      { id: "security", description: null },
    ]);
    assert.include(custom, "  - `implementer`: writing code and edits");
    assert.include(custom, "  - `reviewer`: auditing diffs");
    assert.include(custom, "  - `security`");
    assert.notInclude(custom, "`security`:");
    assert.notInclude(custom, "`explorer`");

    const none = t3CodeOrchestrationInstructions(false, []);
    assert.include(none, "delegate_task({ task })");
    assert.notInclude(none, "pick a typed `role`:");

    const configuredNone = t3CodeOrchestrationInstructions(true, []);
    assert.include(configuredNone, "delegate_task({ task })");
    assert.include(
      configuredNone,
      "omit `target` unless the user asks for a specific provider, model, or `target.options`",
    );
    assert.notInclude(configuredNone, "pick a typed `role`:");

    const baseState = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      delegateRoles: [
        { id: "implementer", description: "writing code" },
        { id: "reviewer", description: "auditing diffs" },
      ],
    } as const;
    const updated = t3AcpPromptWithInstructions({
      prompt: "Run security audit.",
      state: {
        ...baseState,
        delegateRoles: [
          ...baseState.delegateRoles,
          { id: "security", description: "audit auth boundaries" },
        ],
      },
      previousState: baseState,
    });
    assert.include(updated, "<t3_code_instructions>");
    assert.include(updated, "  - `security`: audit auth boundaries");

    const descUpdated = t3AcpPromptWithInstructions({
      prompt: "Review with updated description.",
      state: {
        ...baseState,
        delegateRoles: [
          { id: "implementer", description: "writing code" },
          { id: "reviewer", description: "deep security & regression audits" },
        ],
      },
      previousState: baseState,
    });
    assert.include(descUpdated, "<t3_code_instructions>");
    assert.include(descUpdated, "deep security & regression audits");
  });

  it("keeps every role id discoverable when descriptions overflow the role budget", () => {
    const roles = Array.from({ length: 6 }, (_, index) => ({
      id: `role-${index}`,
      description: "x".repeat(160),
    }));
    const instructions = t3CodeOrchestrationInstructions(false, roles);
    const [delegationSection] = t3CodeOrchestrationSections(false, roles);
    for (const role of roles) assert.include(instructions, `  - \`${role.id}\``);
    assert.include(instructions, "  - `role-0`: ");
    assert.notInclude(instructions, "(+1 more)");
    assert.isBelow(new TextEncoder().encode(delegationSection!).byteLength, 4_000);
  });
});
