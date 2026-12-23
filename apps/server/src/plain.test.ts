// @ts-nocheck -- throwaway e2e proof
import * as FS from "node:fs"; import * as P from "node:path"; import { it } from "vite-plus/test";
import { out, sleep } from "./e2eSrv.ts"; import * as D from "./e2eDesk.ts"; import * as K from "./e2eKit.ts"; import * as W from "./e2eWs.ts"; import * as M from "./e2eMore.ts";
const L = K.LABEL;
it("a plain folder named with --track becomes a repository later", async () => {
  D.os(); W.dropGitEnv(); const [claude] = await Promise.all([K.claudeExe(), Promise.resolve().then(() => D.build(L))]);
  const root = K.tmp("plain"), files = (n) => ({ [`.claude/skills/${n}-claude-skill/SKILL.md`]: K.skill(`${n}-claude-skill`, `MARK-${n}-claude`) });
  const api = await K.api(), user = P.join(root, "user"); for (const d of ["Roaming", "Local"]) FS.mkdirSync(P.join(user, "AppData", d), { recursive: true });
  const env = { ...api.env(root), USERPROFILE: user, HOME: user, APPDATA: P.join(user, "AppData", "Roaming"), LOCALAPPDATA: P.join(user, "AppData", "Local") };
  const make = (name, n) => { const dir = K.repo(P.join(root, name), files("root")), sub = P.join(dir, "tools", `${n} lib`); for (const [f, s] of Object.entries(files(n))) { FS.mkdirSync(P.dirname(P.join(sub, f)), { recursive: true }); FS.writeFileSync(P.join(sub, f), s); } return { dir, sub, n }; };
  const one = make("Plain Repo", "plain"), two = make("Archived Repo", "named");
  const a = await D.launch(root, { providerInstances: K.claudeSettings(claude) }, env), { page } = a, threads = {}; let fresh = false; page.setDefaultTimeout(15_000); let ws;
  const go = async (n) => { await a.go(`#/${a.environmentId}/${threads[n]}`); await sleep(1500); };
  const pick = async (n) => { await go(n); const e = page.locator('[contenteditable="true"]').filter({ visible: true }).last(); await e.click(); await page.keyboard.press("Control+A"); await page.keyboard.press("Delete"); await page.keyboard.type("$"); await sleep(3500); return (await page.locator("[data-composer-item-id]").allInnerTexts()).map((x) => /(root|named|plain)-claude-skill/.exec(x)?.[0]).filter(Boolean); };
  const clear = async () => { await page.keyboard.press("Escape"); await page.keyboard.press("Control+A"); await page.keyboard.press("Delete"); await sleep(200); };
  const saved = (dir) => { const r = M.db(a.home)("select * from projection_projects").find((r) => String(r.workspace_root).toLowerCase() === FS.realpathSync.native(dir).toLowerCase()); return Object.entries(r ?? {}).filter(([k]) => /folder/i.test(k)).map(([k, v]) => `${k}=${String(v).replaceAll(JSON.stringify(root).slice(1, -1), "<root>")}`).join(" "); };
  const look = async (when) => { for (const p of [one, two]) await K.part(page, `${when}-${p.n}`, async () => { const s = await pick(p.n); out(`${L} RESULT ${when}, ${P.basename(p.dir)}: listed ${JSON.stringify(s)} | ${saved(p.dir)}`); await K.shot(page, `${when.replaceAll(" ", "-")}-${p.n}`); await clear(); const n0 = api.reqs.length; await K.say(page, `$${p.n}-claude-skill please`); await K.until(() => api.reqs.length > n0, 40_000, "request"); await sleep(3500); out(`${L} RESULT ${when}, ${P.basename(p.dir)}: skill text reached the model ${api.reqs.slice(n0).some((x) => x.raw.includes(`MARK-${p.n}-claude`))}, fresh thread ${fresh || when.startsWith("before")}`); }); };
  try {
    out(`${L} ${K.must(a.home, ["project", "add", one.dir, "--track", one.sub]).trim().replaceAll(root, "<root>")}`); out(`${L} ${K.must(a.home, ["project", "add", two.dir, "--track", two.sub]).trim().replaceAll(root, "<root>")}`);
    await a.onboarded(); await K.size(a, 1200, 800); const b = page.getByRole("button", { name: "Start", exact: true }).filter({ visible: true }); if (await b.count()) { await K.until(() => b.first().isEnabled(), 40_000); await b.first().click(); await sleep(2000); }
    ws = await W.connect(a.home, a.state().origin); const projectId = W.projectId(a.home, FS.realpathSync.native(two.dir));
    await ws.call("projects.mutate", { type: "project.update", commandId: W.uid(), projectId, archived: true }); await sleep(1000); out(`${L} archived, then: ${K.must(a.home, ["project", "add", two.dir, "--track", two.sub]).trim().replaceAll(root, "<root>")}`);
    for (const p of [one, two]) threads[p.n] = await K.start(a.home, p.dir, "Say hello"); await sleep(6000);
    await look("before git init");
    for (const p of [one, two]) { K.git(p.sub, "init", "-q", "-b", "main"); K.git(p.sub, "add", "."); K.git(p.sub, "commit", "-qm", "init"); } out(`${L} git init in both folders`);
    // A new repository nobody added: once it is stored as found, a scan after git init has run.
    for (const p of [one, two]) K.repo(P.join(p.dir, "vendor", "scan-proof"));
    const scanned = (d) => saved(d).includes("scan-proof"); for (let i = 0; i < 8 && !(scanned(one.dir) && scanned(two.dir)); i++) { await sleep(16_000); for (const p of [one, two]) await K.start(a.home, p.dir, "Say hello"); await page.reload(); await sleep(5000); }
    out(`${L} RESULT scan ran after git init: ${scanned(one.dir)} ${scanned(two.dir)} | ${saved(one.dir)} | ${saved(two.dir)}`);
    for (const p of [one, two]) threads[p.n] = await K.start(a.home, p.dir, "Say hello"); await sleep(8000); fresh = true;
    await look("after git init"); out(`${L} done`);
  } finally { ws?.close(); await a.close(); api.close(); }
}, 1_200_000);
