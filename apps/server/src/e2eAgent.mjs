import readline from "node:readline"; import crypto from "node:crypto"; import fs from "node:fs"; import path from "node:path"; const hold = process.argv[2];
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const models = ["reply-1", "work-600", "cancel-1", "toolcancel-1", "ask-1", "late-1"].map((id) => ({ modelId: id, name: id })); const sessions = new Map(); const waiting = new Map(); let next = 1000;
const ask = (method, params) => new Promise((r) => { const id = next++; waiting.set(id, r); send({ id, method, params }); });
const up = (sessionId, update) => send({ method: "session/update", params: { sessionId, update } });
async function handle({ method, params = {} }) {
  switch (method) {
    case "initialize": return { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: {} }, authMethods: [], agentInfo: { name: "e2e", version: "1" } };
    case "session/new": case "session/load": case "session/resume": { const sessionId = method === "session/new" ? crypto.randomUUID() : String(params.sessionId); sessions.set(sessionId, { model: "reply-1" }); return { ...(method === "session/new" ? { sessionId } : {}), models: { currentModelId: "reply-1", availableModels: models } }; }
    case "session/set_model": sessions.get(params.sessionId).model = params.modelId; return {};
    case "session/prompt": { const id = params.sessionId, s = sessions.get(id); s.cancelled = false; const [kind, n] = s.model.split("-"); const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      if (kind === "late") { const n = (s.turns = (s.turns ?? 0) + 1); const toolCallId = crypto.randomUUID(); up(id, { sessionUpdate: "tool_call", toolCallId, title: "npm run deploy", kind: "execute", status: "pending", rawInput: { command: "npm run deploy" } }); await wait(500); up(id, { sessionUpdate: "tool_call_update", toolCallId, status: "completed", content: [{ type: "content", content: { type: "text", text: "deployed" } }] }); up(id, { sessionUpdate: "agent_message_chunk", messageId: crypto.randomUUID(), content: { type: "text", text: `Deploy part ${n} is running.` } });
        const go = path.join(hold, `go${n}`); while (!fs.existsSync(go) && !fs.existsSync(path.join(hold, "end"))) await wait(100); fs.rmSync(go, { force: true }); return { stopReason: "cancelled" }; }
      if (kind === "cancel") { await wait(1500); return { stopReason: "cancelled" }; }
      if (kind === "toolcancel" || kind === "ask") { const toolCallId = crypto.randomUUID(); const call = { toolCallId, title: "npm run deploy", kind: "execute", status: "pending", rawInput: { command: "npm run deploy" } }; up(id, { sessionUpdate: "tool_call", ...call }); await wait(800);
        if (kind === "ask") { const a = await ask("session/request_permission", { sessionId: id, toolCall: call, options: [{ optionId: "yes", name: "Allow once", kind: "allow_once" }, { optionId: "no", name: "Reject", kind: "reject_once" }] }); if (a?.outcome?.optionId !== "yes") return { stopReason: "cancelled" }; }
        up(id, { sessionUpdate: "tool_call_update", toolCallId, status: "completed", content: [{ type: "content", content: { type: "text", text: "deployed" } }] }); await wait(1200); return { stopReason: "cancelled" }; }
      const messageId = crypto.randomUUID(); for (let i = 1; i <= +n && !s.cancelled; i++) { up(id, { sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text: `Step ${i} of ${n}. ` } }); if (+n > 1) await wait(250); }
      return { stopReason: s.cancelled ? "cancelled" : "end_turn" }; }
    default: return {};
  }
}
readline.createInterface({ input: process.stdin }).on("line", (line) => { let m; try { m = JSON.parse(line); } catch { return; } if (m.method === undefined) { waiting.get(m.id)?.(m.result); waiting.delete(m.id); return; } if (m.id === undefined) { if (m.method === "session/cancel") { const s = sessions.get(m.params?.sessionId); if (s) s.cancelled = true; } return; } handle(m).then((result) => send({ id: m.id, result }), (e) => send({ id: m.id, error: { code: -32603, message: String(e) } })); });
