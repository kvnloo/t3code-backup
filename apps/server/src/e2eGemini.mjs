// Local stand-in for the Gemini API. Logs what agy declares and answers with a tool call when it can.
import http from "node:http"; import fs from "node:fs";
const log = process.argv[2]; const put = (o) => fs.appendFileSync(log, JSON.stringify({ t: Date.now(), ...o }) + "\n");
const models = ["gemini-4-neon", "gemini-4-carbon", "gemini-3.5-flash"].map((n) => ({ name: `models/${n}`, displayName: n, version: "1", inputTokenLimit: 1000000, outputTokenLimit: 65536, supportedGenerationMethods: ["generateContent", "countTokens", "streamGenerateContent"] }));
http.createServer((q, s) => { let b = ""; q.on("data", (d) => (b += d)); q.on("end", () => {
  const u = q.url; let j = {}; try { j = JSON.parse(b); } catch {}
  const json = (o) => { s.setHeader("content-type", "application/json"); s.end(JSON.stringify(o)); };
  if (/GenerateContent/i.test(u)) {
    const decl = (j.tools ?? []).flatMap((t) => t.functionDeclarations ?? []); const call = decl.find((d) => d.name === "call_mcp_tool");
    const users = (j.contents ?? []).filter((c) => c.role === "user"); const last = j.contents?.at(-1); const answered = last?.parts?.some((p) => p.functionResponse);
    const all = JSON.stringify(j); const ask = /list_store/.test(JSON.stringify(last ?? {})) && !answered;
    const servers = /<mcp_servers>[\s\S]*?<\/mcp_servers>/.exec([...(j.systemInstruction?.parts ?? []), ...(j.contents ?? []).flatMap((c) => c.parts ?? [])].map((p) => p.text ?? "").join("\n"))?.[0] ?? "";
    put({ kind: "generate", u: u.replace(/key=[^&]*/, "key=x"), tools: decl.length, callMcp: !!call, zword: /zword/.test(servers), servers: servers.slice(0, 500), ask, answered: answered ? JSON.stringify(last).slice(0, 600) : null, schema: call && ask ? JSON.stringify(call.parameters ?? call.parametersJsonSchema).slice(0, 900) : null, contents: j.contents?.length, bytes: all.length });
    let part;
    if (ask && call) { const sc = call.parameters ?? call.parametersJsonSchema ?? {}; const args = {}; for (const [k, v] of Object.entries(sc.properties ?? {})) { if (/server/i.test(k)) args[k] = "zword"; else if (/tool.*name|^name$/i.test(k)) args[k] = "list_store"; else if (/arg/i.test(k)) args[k] = /string/i.test(v.type ?? "") ? "{}" : {}; else if ((sc.required ?? []).includes(k)) args[k] = /bool/i.test(v.type) ? false : /int|num/i.test(v.type) ? 1 : "list store"; } part = { functionCall: { name: "call_mcp_tool", args } }; }
    else part = { text: answered ? "The store has 3 items." : ask ? "call_mcp_tool is not available." : "OK" };
    const r = { candidates: [{ content: { role: "model", parts: [part] }, finishReason: "STOP", index: 0 }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 }, modelVersion: "gemini-4-neon", responseId: "r" + Date.now() };
    if (/stream/i.test(u)) { s.setHeader("content-type", "text/event-stream"); s.end(`data: ${JSON.stringify(r)}\r\n\r\n`); } else json(r);
    return;
  }
  put({ kind: "other", m: q.method, u: u.replace(/key=[^&]*/, "key=x") });
  if (/countTokens/.test(u)) return json({ totalTokens: 10 });
  const one = /models\/([^?:/]+)(\?|$)/.exec(u); if (one) return json(models.find((m) => m.name === `models/${one[1]}`) ?? { ...models[0], name: `models/${one[1]}` });
  if (/models/.test(u)) return json({ models }); json({});
}); }).listen(0, "127.0.0.1", function () { console.log(`PORT ${this.address().port}`); });
