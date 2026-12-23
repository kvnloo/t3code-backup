// @ts-nocheck -- throwaway e2e proof
import * as CP from "node:child_process";
import * as FS from "node:fs";
import * as Module from "node:module";
import * as OS from "node:os";
import * as P from "node:path";
import { out, put, sleep } from "./e2eSrv.ts";
export const repo = P.join(import.meta.dirname, "../../.."), desktop = P.join(repo, "apps/desktop"), server = P.join(repo, "apps/server");
const req = Module.createRequire(P.join(desktop, "package.json"));
export const pw = () => req("playwright-core");
export const electronExe = () => req("electron");
export const sh = (cmd, args, opt = {}) => { const r = CP.spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 1 << 28, cwd: repo, ...opt }); if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} -> ${r.status} ${String(r.stdout).slice(-3000)} ${String(r.stderr).slice(-3000)}`); return r.stdout; };
export const build = (label) => { const t = Date.now(); const env = { ...process.env }; delete env.VITEST; delete env.NODE_ENV; sh("vp", ["run", "--filter", "@t3tools/desktop", "ensure:electron"], { shell: true, env }); sh("vp", ["run", "build:desktop"], { shell: true, env }); out(`${label} desktop build ${Math.round((Date.now() - t) / 1000)} s`); };
export const png = async (name, buf) => { const s = buf.toString("base64"); const n = Math.ceil(s.length / 3000); for (let i = 0; i < n; i++) { put(`E2EPNG ${name} ${i} ${n} ${s.slice(i * 3000, (i + 1) * 3000)}\n`); if (i % 20 === 19) await sleep(20); } };
export const cleanEnv = (extra = {}) => { const env = { ...process.env, T3CODE_TELEMETRY_ENABLED: "0", DO_NOT_TRACK: "1", ...extra }; for (const k of ["VITEST", "NODE_ENV", "ELECTRON_RUN_AS_NODE", "NODE_OPTIONS", "T3CODE_PORT", "T3CODE_HOST"]) if (!(k in extra)) delete env[k]; return env; };
export const deskCli = (home, args, timeout = 120_000) => CP.spawnSync(process.execPath, [P.join(server, "src/bin.ts"), ...args, "--base-dir", home], { encoding: "utf8", env: cleanEnv(), cwd: P.dirname(home), timeout });
export async function launch(root, settings, extra = {}, executablePath) {
  const home = P.join(root, "home"), ud = P.join(home, "userdata"); FS.mkdirSync(ud, { recursive: true });
  if (settings) FS.writeFileSync(P.join(ud, "settings.json"), JSON.stringify(settings));
  const runtime = P.join(ud, "server-runtime.json"); FS.rmSync(runtime, { force: true });
  const app = await pw()._electron.launch({ executablePath: executablePath ?? electronExe(), args: ["--use-mock-keychain", ...(executablePath ? [] : ["dist-electron/main.cjs"])], cwd: executablePath ? P.dirname(executablePath) : desktop, env: cleanEnv({ T3CODE_HOME: home, T3CODE_DESKTOP_USER_DATA_DIR: P.join(root, "ud"), T3CODE_DISABLE_AUTO_UPDATE: "true", ...extra }), timeout: 120_000 });
  let log = ""; app.process().stdout?.on("data", (d) => (log += d)); app.process().stderr?.on("data", (d) => (log += d));
  const page = await app.firstWindow({ timeout: 120_000 });
  for (let i = 0; !FS.existsSync(runtime); i++) { if (i > 480) throw new Error(`no backend: ${log.slice(-3000)}`); await sleep(250); }
  await page.waitForFunction(() => !!window.desktopBridge); await sleep(1500);
  const state = () => JSON.parse(FS.readFileSync(runtime, "utf8"));
  const { environmentId } = await (await fetch(`${state().origin}/.well-known/t3/environment`)).json();
  const onboarded = async () => { await page.evaluate(async () => { const now = (await window.desktopBridge.getClientSettings()) ?? {}; await window.desktopBridge.setClientSettings({ ...now, onboardingCompletedAt: new Date().toISOString() }); }); await page.reload(); await sleep(3000); };
  return { app, page, home, state, environmentId, onboarded, log: () => log, go: async (h) => { await page.evaluate((h) => { location.hash = h; }, h); await sleep(1500); }, close: () => Promise.race([app.close().catch(() => {}), sleep(15_000)]) };
}
export const acp = (md, ctl) => ({ e2e: { driver: "acpRegistry", displayName: "E2E", enabled: true, config: { source: "local", commandPath: process.execPath, commandArgs: [P.join(import.meta.dirname, "e2eAgent.mjs"), md ?? "", ctl ?? ""] } } });
export async function startThread(home, proj, title) {
  const p = deskCli(home, ["project", "add", proj]); if (p.status !== 0) throw new Error(p.stdout + p.stderr);
  let r; for (let i = 0; i < 25; i++) { r = deskCli(home, ["thread", "start", proj, title, "--title", title, "--provider", "e2e", "--model", "reply-1", "--wait", "--json"]); if (r.status === 0) return JSON.parse(r.stdout).threadId; await sleep(1000); }
  throw new Error(r.stdout + r.stderr);
}
export const os = () => out(`os macOS ${CP.execFileSync("sw_vers", ["-productVersion"], { encoding: "utf8" }).trim()} ${OS.arch()} node ${process.version}`);

export const LABEL = FS.readFileSync(P.join(import.meta.dirname, "e2eLabel.txt"), "utf8").trim();
export const until = async (f, ms = 40_000, what = "") => { const t = Date.now(); while (Date.now() - t < ms) { const v = await f(); if (v) return v; await sleep(200); } if (what) throw new Error(`timed out: ${what}`); return null; };
export const file = async (name, path) => png(name, FS.readFileSync(path));
export const shot = async (page, n) => png(`${LABEL}-${n}`, await page.screenshot());
export const gitRepo = (dir, files = {}) => { FS.mkdirSync(dir, { recursive: true }); const g = (...a) => sh("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...a], { cwd: dir }); g("init", "-q", "-b", "main"); for (const [n, t] of Object.entries({ "README.md": "# acme\n", ...files })) { FS.mkdirSync(P.dirname(P.join(dir, n)), { recursive: true }); FS.writeFileSync(P.join(dir, n), t); } g("add", "."); g("commit", "-qm", "init"); return dir; };
export const tmp = (n) => FS.mkdtempSync(P.join(FS.realpathSync.native(OS.tmpdir()), `e2e-${n}-`));
/** Runs one named part; a stop is printed with a screenshot and does not end the others. */
export const part = async (page, name, f) => { try { await f(); } catch (e) { out(`${LABEL} STOPPED ${name}: ${String(e.stack ?? e).slice(0, 1200)}`); try { await shot(page, `stopped-${name}`); } catch {} } };
/** Tools the scripted agent calls through T3's own MCP endpoint while its HOLD turn runs. */
export const agentCtl = async (ctl) => { const port = await until(() => FS.existsSync(ctl) && FS.readFileSync(ctl, "utf8"), 60_000, "agent control port"); return async (tool, args = {}) => { const t = performance.now(); const r = await (await fetch(`http://127.0.0.1:${port}/`, { method: "POST", body: JSON.stringify({ tool, args }) })).json(); return { ms: Math.round(performance.now() - t), ...r }; }; };

/** Starts a thread on the scripted agent (or another instance) and returns its id. */
export const thread = async (home, proj, msg, title, provider = "e2e", model = "reply-1", ...x) => { let r; for (let i = 0; i < 30; i++) { r = deskCli(home, ["thread", "start", proj, msg, "--title", title, "--provider", provider, "--model", model, "--json", ...x]); const id = r.stdout.match(/"threadId":\s*"([^"]+)/)?.[1]; if (id) return id; await sleep(1000); } throw new Error(r.stdout + r.stderr); };
export const addProject = (home, proj) => { const r = deskCli(home, ["project", "add", proj]); if (r.status) throw new Error(r.stdout + r.stderr); };
export const client = (page, patch) => page.evaluate(async (patch) => { const now = (await window.desktopBridge.getClientSettings()) ?? {}; await window.desktopBridge.setClientSettings({ ...now, onboardingCompletedAt: new Date().toISOString(), ...patch }); }, patch);
/** Real mouse through macOS: points are [x, y] in screen points. */
export const drag = (points, stepDelay = 0.05) => { const r = CP.spawnSync("osascript", ["-l", "JavaScript", "-e", `ObjC.import("CoreGraphics"); const pts=${JSON.stringify(points)}; const ev=(t,p)=>{ $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent($(), t, $.CGPointMake(p[0],p[1]), $.kCGMouseButtonLeft)); delay(${stepDelay}); }; ev($.kCGEventMouseMoved, pts[0]); delay(0.4); ev($.kCGEventLeftMouseDown, pts[0]); delay(0.2); for (const p of pts.slice(1)) ev($.kCGEventLeftMouseDragged, p); delay(0.2); ev($.kCGEventLeftMouseUp, pts[pts.length-1]);`], { encoding: "utf8", timeout: 60_000 }); if (r.status) throw new Error(`drag: ${r.stderr}`); };
export const screen = async (name, width = 1100) => { const f = P.join(OS.tmpdir(), `${name}.png`); CP.spawnSync("screencapture", ["-x", f]); if (!FS.existsSync(f)) { out(`no screen capture for ${name}`); return; } CP.spawnSync("sips", ["-Z", String(width), f]); await file(`${LABEL}-${name}`, f); };
/** Declines the "find devices on local networks" prompt, which covers the app and takes its keys on an unlocked runner. */
export const declineNetwork = () => { const r = CP.spawnSync("osascript", ["-e", `tell application "System Events"
repeat with p in (every process whose name is "UserNotificationCenter")
repeat with w in windows of p
repeat with b in (buttons of w)
if name of b starts with "Don" then
click b
return "declined"
end if
end repeat
end repeat
end repeat
return "no prompt"
end tell`], { encoding: "utf8", timeout: 20_000 }); return `${r.status} ${(r.stdout + r.stderr).trim().slice(0, 200)}`; };
