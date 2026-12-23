// @ts-nocheck -- throwaway e2e proof
import * as FS from "node:fs"; import * as Http from "node:http"; import * as P from "node:path";
/** Local stand-in for the OpenAI Responses API. Logs each request's model, can refuse one, can answer with a shell call. */
export async function oai({ shell = () => null } = {}) {
  const reqs = [], refused = new Set(); let n = 0;
  const s = Http.createServer((q, r) => { let b = ""; q.on("data", (d) => (b += d)).on("end", () => {
    let j = {}; try { j = JSON.parse(b); } catch {}
    const J = (c, o) => { r.writeHead(c, { "content-type": "application/json" }); r.end(JSON.stringify(o)); };
    if (q.method !== "POST" || !/\/responses/.test(q.url)) return J(200, { models: [], data: [] });
    const input = j.input ?? [], texts = input.filter((x) => x.role === "user").map((x) => (x.content ?? []).map((y) => y.text ?? "").join("\n"));
    const last = texts.at(-1) ?? "", compact = /CHECKPOINT COMPACTION|handoff summary/i.test(last), agent = (j.tools ?? []).length > 2 || compact;
    const e0 = { tier: j.service_tier ?? null, effort: j.reasoning?.effort ?? null, t: Date.now(), url: q.url, model: j.model, compact, agent, refused: refused.has(j.model), last, all: JSON.stringify(input), tools: (j.tools ?? []).map((t) => t.name ?? t.type) }; reqs.push(e0);
    if (refused.has(j.model)) return J(401, { error: { message: `Invalid API key for ${j.model}`, type: "invalid_request_error", code: "invalid_api_key" } });
    const cmd = agent && !compact ? shell(last, input) : null, id = `resp_${++n}`; let item;
    if (cmd) { const t = (j.tools ?? []).find((x) => /^(shell_command|exec_command|shell)$/.test(x.name)); const k = t?.name === "exec_command" ? { cmd } : t?.name === "shell" ? { command: ["powershell.exe", "-NoProfile", "-Command", cmd] } : { command: cmd }; item = { type: "function_call", id: `fc_${n}`, call_id: `call_${n}`, name: t?.name ?? "shell_command", arguments: JSON.stringify(k) }; }
    else item = { type: "message", id: `m_${n}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: compact ? "SUMMARY-MARK the user sent short test messages." : "Done.", annotations: [] }] };
    r.writeHead(200, { "content-type": "text/event-stream" }); const e = (type, d) => r.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`);
    e("response.created", { response: { id } }); e("response.output_item.done", { output_index: 0, item }); e("response.completed", { response: { id, output: [item], usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 15 } } }); r.end();
  }); });
  await new Promise((res) => s.listen(0, "127.0.0.1", res)); const url = `http://127.0.0.1:${s.address().port}`;
  return { reqs, refused, url, close: () => s.close(), home: (root, model) => { const h = P.join(root, "codex"); FS.mkdirSync(h, { recursive: true }); FS.writeFileSync(P.join(h, "auth.json"), '{"OPENAI_API_KEY":"placeholder"}'); FS.writeFileSync(P.join(h, "config.toml"), `model = "${model}"\nmodel_provider = "local"\n[model_providers.local]\nname = "local"\nbase_url = "${url}/v1"\nwire_api = "responses"\nenv_key = "OPENAI_API_KEY"\nsupports_websockets = false\nrequest_max_retries = 0\nstream_max_retries = 0\n`); return h; } };
}
export const codexInst = (exe, home, models) => ({ codex: { driver: "codex", enabled: true, config: { enabled: true, binaryPath: exe, homePath: home, customModels: models } } });
