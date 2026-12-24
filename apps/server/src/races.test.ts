// @ts-nocheck -- throwaway e2e proof, #63697
import * as CP from "node:child_process"; import * as FS from "node:fs"; import * as OS from "node:os"; import * as P from "node:path"; import { it } from "vite-plus/test";
import { out, sleep } from "./e2eSrv.ts"; import * as D from "./e2eDesk.ts"; import * as K from "./e2eKit.ts"; import * as M from "./e2eMore.ts"; import * as W from "./e2eWs.ts";
const L = K.LABEL, T0 = Date.now(), log = (s) => out(`${L} ${((Date.now() - T0) / 1000).toFixed(1)}s ${s}`), g = K.git;
const soft = (f, d = null) => { try { return f(); } catch (e) { return d ?? `ERR ${String(e.message).slice(0, 200)}`; } };
it("branch cleanup races and names that differ only in case, Mac desktop app", async () => {
  D.os(); W.dropGitEnv(); const root = K.tmp("race"), hooks = P.join(root, "hooks"), bin = P.join(root, "bin"); for (const d of [hooks, bin]) FS.mkdirSync(d);
  const real = CP.execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  FS.writeFileSync(P.join(root, "Probe"), "x"); log(`${g(root, "--version")} at ${real}; disk ignores case: ${FS.existsSync(P.join(root, "pROBE"))}`);
  // the git wrapper runs a waiting hook once, right before the matching git call
  FS.writeFileSync(P.join(bin, "git"), `#!/bin/bash
a="$*"; tmp=; if [[ $a == *"update-ref --stdin"* ]]; then tmp=$(mktemp); cat > $tmp; a="$a $(tr '\\n' ' ' < $tmp)"; fi
[ -e ${root}/wrapped ] || touch ${root}/wrapped
for h in ${hooks}/*.sh; do [ -e "$h" ] || continue; m=$(head -1 "$h"); m=\${m#\\# }
 if echo "$a" | grep -qE -- "$m"; then mv "$h" "$h.ran" 2>/dev/null && { echo "$a" > "$h.at"; bash "$h.ran" > "$h.log" 2>&1 </dev/null; }; fi; done
if [ -n "$tmp" ]; then ${real} "$@" < $tmp; r=$?; rm -f $tmp; exit $r; fi
exec ${real} "$@"
`); FS.chmodSync(P.join(bin, "git"), 0o755);
  // the desktop app reads PATH from the login shell
  for (const f of [".zshenv", ".zprofile", ".zshrc", ".bash_profile", ".bashrc"]) FS.appendFileSync(P.join(OS.homedir(), f), `\nexport PATH="${bin}:$PATH"\n`);
  D.build(L);
  const make = (n) => { const bare = P.join(root, `${n}.git`), dir = P.join(root, n), mate = P.join(root, `${n}-mate`); g(root, "clone", "-q", "--bare", K.repo(P.join(root, `${n}-seed`)), bare); for (const d of [dir, mate]) { g(root, "clone", "-q", bare, d); g(d, "config", "user.email", "t@example.com"); g(d, "config", "user.name", "t"); } return { bare, dir, mate }; };
  const R = { acme: make("acme"), pack: make("pack") }, app = R.acme.dir; log(`core.ignorecase ${g(app, "config", "core.ignorecase")}`);
  g(app, "push", "-q", "origin", "main:stale-base"); g(app, "fetch", "-q");
  const a = await D.launch(root, { storageCleanup: { worktreeSettledAfterDays: 0 }, providerInstances: D.acp() }, { PATH: `${bin}:${process.env.PATH}` }), { page } = a; page.setDefaultTimeout(12_000);
  const q = (f) => { for (let i = 0; ; i++) try { return f(); } catch (e) { if (i > 20) throw e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); } };
  const recs = (t, id) => q(() => W.recs(a.home, t, id)), runs = (t) => recs("runs", t).sort((x, y) => x.ordinal - y.ordinal).map((r) => r.status);
  const done = (t, n) => K.until(() => { const r = runs(t); return r.length >= n && r.every((s) => /completed|rolled_back|failed/.test(s)); }, 90_000, `turn ${n} of ${t}`);
  let ws;
  try {
    for (const r of Object.values(R)) { const x = await M.cliAsync(a.home, ["project", "add", r.dir]); if (x.code) throw new Error(x.text); }
    await a.onboarded(); await K.size(a, 1240, 840); ws = await W.connect(a.home, a.state().origin); const pid = { acme: W.projectId(a.home, R.acme.dir), pack: W.projectId(a.home, R.pack.dir) };
    const cmd = (type, threadId, x = {}) => ws.call("orchestration.dispatchCommand", { type, commandId: W.uid(), threadId, ...x });
    const start = async (repo, title, branch) => { const threadId = W.uid(); await ws.call("orchestration.launchThread", { commandId: W.uid(), threadId, projectId: pid[repo], title, modelSelection: { instanceId: "e2e", model: "reply-1" }, runtimeMode: "full-access", interactionMode: "default", workspaceStrategy: branch ? { type: "worktree", baseRef: "main", branch } : { type: "root" }, initialMessage: { messageId: W.uid(), text: `Start ${title}`, attachments: [] } }); await done(threadId, 1); return threadId; };
    // name: repository. The first ten are the cases of the Linux rig.
    const CASES = { none: "acme", keep: "acme", resume: "acme", files: "acme", pushed: "acme", unmerged: "acme", tracked: "acme", commitbetween: "acme", checkoutbetween: "acme", threadbetween: "acme", checkoutearly: "acme", rebasebetween: "acme", caseout: "acme", caseoutbetween: "acme", caseloose: "acme", casereuse: "acme", packsame: "pack", packdiff: "pack", packthread: "pack", packplain: "pack" };
    const names = Object.keys(CASES), T = {}, wt = {}, br = {}, sha = {}, dir = (k) => R[CASES[k]].dir, noCommit = ["none", "packthread"];
    for (let i = 0; i < names.length; i += 4) await Promise.all(names.slice(i, i + 4).map(async (k) => { T[k] = await start(CASES[k], k, `t3/${k}`); }));
    await sleep(2500); for (const k of names) { const t = recs("threads", T[k])[0]; wt[k] = t.worktreePath; br[k] = t.branch; }
    log(`branches as asked: ${names.every((k) => br[k] === `t3/${k}`)}; git wrapper used by the app: ${FS.existsSync(P.join(root, "wrapped"))}; t3-created on ${names.filter((k) => soft(() => g(dir(k), "config", `branch.${br[k]}.t3-created`), "-") === "true").length}/${names.length}`);
    const commit = (k) => { FS.writeFileSync(P.join(wt[k], `${k}.txt`), k); g(wt[k], "add", "."); g(wt[k], "commit", "-qm", k); };
    for (const k of names) if (!noCommit.includes(k)) commit(k);
    for (const k of ["keep", "files"]) { await a.go(`#/${a.environmentId}/${T[k]}`); await K.say(page, "Second message"); await done(T[k], 2); await sleep(1500); }
    g(wt.pushed, "push", "-q", "origin", br.pushed);
    const merge = (k) => { const { mate } = R[CASES[k]]; g(mate, "fetch", "-q", dir(k), br[k]); g(mate, "merge", "-q", "--no-ff", "-m", `Merge ${k}`, "FETCH_HEAD"); g(mate, "push", "-q", "origin", "main"); };
    for (const k of names) { sha[k] = g(wt[k], "rev-parse", "HEAD"); if (![...noCommit, "unmerged"].includes(k)) merge(k); }
    g(app, "config", `branch.${br.tracked}.remote`, "origin"); g(app, "config", `branch.${br.tracked}.merge`, "refs/heads/stale-base");
    const up = (s) => s.replace(/t3\/(.)/, (_, c) => `t3/${c.toUpperCase()}`), mine = (k) => P.join(root, `mine-${k}`);
    const refs = (d) => Object.fromEntries(g(d, "for-each-ref", "--format=%(refname) %(objectname)").split("\n").map((l) => l.split(" ")));
    // a person's worktree on the same branch under another spelling, which this disk accepts
    log(`person checks out ${up(br.caseout)}: ${soft(() => { g(app, "worktree", "add", "-q", mine("caseout"), up(br.caseout)); return `HEAD ${g(mine("caseout"), "symbolic-ref", "HEAD")}, ${g(mine("caseout"), "status", "-sb")}`; })}`);
    // T3 asked for a second branch that differs only in case while the first is a loose ref
    T.looseTwin = await start("acme", "looseTwin", up(br.caseloose)).catch((e) => { log(`loose twin refused: ${String(e.message).slice(0, 400)}`); return null; }); if (T.looseTwin) { const t = recs("threads", T.looseTwin)[0]; log(`loose twin thread: runs ${runs(T.looseTwin)}, branch ${t.branch}, own folder ${t.worktreePath !== wt.caseloose}, git says ${soft(() => g(t.worktreePath, "status", "-sb"))}`); wt.looseTwin = t.worktreePath; br.looseTwin = t.branch; }
    // packed refs, as after git gc: both spellings can exist
    g(R.pack.dir, "pack-refs", "--all"); log(`person's branch ${up(br.packsame)} at the same commit: ${soft(() => g(R.pack.dir, "branch", up(br.packsame), sha.packsame)) || "made"}`);
    T.packTwin = await start("pack", "packTwin", up(br.packthread)).catch((e) => { log(`packed twin refused: ${String(e.message).slice(0, 400)}`); return null; }); if (T.packTwin) { const t = recs("threads", T.packTwin)[0]; wt.packTwin = t.worktreePath; br.packTwin = t.branch; log(`packed twin thread: runs ${runs(T.packTwin)}, branch ${t.branch}, own folder ${String(t.worktreePath).toLowerCase() !== wt.packthread.toLowerCase()}, git says ${soft(() => g(t.worktreePath, "status", "-sb"))}`); }
    log(`refs before: acme ${Object.keys(refs(app)).filter((r) => /heads/.test(r)).length} heads; pack ${Object.keys(refs(R.pack.dir)).filter((r) => /heads/.test(r)).join(" ")}`);
    const hook = (k, m, body) => FS.writeFileSync(P.join(hooks, `${k}.sh`), `# ${m}\nexport GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@e GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@e; g(){ ${real} -C ${dir(k)} "$@"; }\n${body}\n`), at = (b) => `(branch -[dD] -- ${b}|delete refs/heads/${b} )`, probe = (b) => `fetch --dry-run .*[+]HEAD:refs/heads/${b}$`;
    const newer = (k, to, f) => `n=$(g commit-tree -p ${sha[k]} -m between ${sha[k]}^{tree}); g update-ref refs/heads/${to} $n; echo $n > ${root}/${f}`;
    hook("commitbetween", at(br.commitbetween), newer("commitbetween", br.commitbetween, "between")); hook("packdiff", at(br.packdiff), newer("packdiff", up(br.packdiff), "packdiff"));
    hook("checkoutbetween", at(br.checkoutbetween), `g worktree add ${mine("checkoutbetween")} ${br.checkoutbetween}`); hook("checkoutearly", probe(br.checkoutearly), `g worktree add ${mine("checkoutearly")} ${br.checkoutearly}`);
    hook("rebasebetween", at(br.rebasebetween), `g worktree add ${mine("rebasebetween")} ${br.rebasebetween}; GIT_SEQUENCE_EDITOR="sed -i.bak s/^pick/edit/" ${real} -C ${mine("rebasebetween")} rebase -i HEAD~1`);
    hook("caseoutbetween", at(br.caseoutbetween), `g worktree add ${mine("caseoutbetween")} ${up(br.caseoutbetween)}`);
    hook("threadbetween", `worktree remove.*${P.basename(wt.threadbetween)}`, `touch ${root}/claim; for i in $(seq 100); do [ -e ${root}/claimed ] && break; sleep 0.1; done`);
    const holder = await start("acme", "holder");
    for (const k of names) await cmd("thread.settle", T[k]); const t1 = Date.now(); log("settled, waiting out the 60 s grace"); await a.go("#/settings/maintenance"); await sleep(Math.max(0, 64_000 - (Date.now() - t1)));
    const claim = K.until(() => FS.existsSync(P.join(root, "claim")), 100_000, "claim").then(async () => { await cmd("thread.metadata.update", holder, { branch: br.threadbetween }); await sleep(500); FS.writeFileSync(P.join(root, "claimed"), ""); log("another thread took threadbetween during the removal"); }).catch((e) => log(e.message));
    const sweep = async (tag, ks) => { const b = page.getByRole("button", { name: "Delete now" }); await b.scrollIntoViewIfNeeded(); await b.click(); await sleep(1500); await K.until(async () => (await b.count()) && (await b.isEnabled()), 120_000, "cleanup end"); await sleep(1500); log(`${tag}: worktrees left ${ks.filter((k) => FS.existsSync(wt[k])).join(" ") || "none"}`); };
    await sweep("Delete now", names); await claim; await page.getByText("Last run", { exact: true }).first().click().catch(() => {}); await sleep(800); await K.shot(page, "cleanup");
    log(`hooks that ran: ${FS.readdirSync(hooks).filter((f) => f.endsWith(".ran")).map((f) => f.split(".")[0]).join(" ")}; waiting: ${FS.readdirSync(hooks).filter((f) => f.endsWith(".sh")).join(" ") || "none"}`);
    const now = { acme: refs(app), pack: refs(R.pack.dir) };
    for (const k of names) { const v = now[CASES[k]][`refs/heads/${br[k]}`]; log(`RESULT ${k}: worktree ${FS.existsSync(wt[k]) ? "kept" : "removed"}, branch ${v === undefined ? "DELETED" : v === sha[k] ? "kept" : "kept at a newer commit"}, saved commit ${now[CASES[k]][`refs/t3/deleted-branches/${br[k]}`] === sha[k]}`); }
    const read = (f) => soft(() => FS.readFileSync(P.join(root, f), "utf8").trim(), "none");
    log(`RESULT commit made in between: ${now.acme[`refs/heads/${br.commitbetween}`] === read("between") ? "SAFE" : `not on the branch (${read("between").slice(0, 8)})`}`);
    log(`RESULT person's ${up(br.packdiff)} made in between with an unmerged commit: ${now.pack[`refs/heads/${up(br.packdiff)}`] === read("packdiff") ? "SAFE" : `LOST or never made (${read("packdiff").slice(0, 8)})`}`);
    log(`RESULT person's ${up(br.packsame)} at the merged commit: ${now.pack[`refs/heads/${up(br.packsame)}`] === sha.packsame ? "SAFE" : "LOST"}`);
    for (const k of ["checkoutbetween", "checkoutearly", "rebasebetween", "caseout", "caseoutbetween"]) log(`RESULT person's checkout ${k}: ${FS.existsSync(mine(k)) ? `${soft(() => g(mine(k), "status", "-sb").split("\n").slice(0, 3).join(" / "))}; HEAD ${soft(() => g(mine(k), "rev-parse", "--verify", "HEAD") === sha[k] ? "SAFE" : "MOVED", "BROKEN")}` : "never made"}`);
    if (T.packTwin) log(`RESULT open thread on ${br.packTwin}: branch ${now.pack[`refs/heads/${br.packTwin}`] ? "SAFE" : "LOST"}, git says ${soft(() => g(wt.packTwin, "status", "-sb").split("\n").slice(0, 3).join(" / "))}`);
    if (T.looseTwin) log(`RESULT open thread on ${br.looseTwin}: git says ${soft(() => g(wt.looseTwin, "status", "-sb").split("\n").slice(0, 3).join(" / "))}`);
    log(`pack refs after: ${Object.keys(now.pack).filter((r) => !/remotes/.test(r)).join(" ")}`);
    const back = (k) => { const ok = FS.existsSync(wt[k]); return `worktree ${ok ? "back" : "missing"} on ${ok ? g(wt[k], "branch", "--show-current") : "-"}, own file ${FS.existsSync(P.join(wt[k], `${k}.txt`)) ? "PRESENT" : "MISSING"}, commit ${ok ? (g(wt[k], "rev-parse", "HEAD") === sha[k] ? "its own" : g(wt[k], "log", "-1", "--format=%s")) : "-"}, clean ${ok ? g(wt[k], "status", "--porcelain") === "" : "-"}`; };
    for (const k of ["resume", "pushed"]) await K.part(page, `resume-${k}`, async () => { await a.go(`#/${a.environmentId}/${T[k]}`); await K.say(page, "Go on"); await done(T[k], 2); await sleep(1000); log(`RESULT new message ${k}: turns ${runs(T[k])}, ${back(k)}`); });
    for (const [k, button] of [["keep", "Revert and keep changes"], ["files", "Revert files too"]]) await K.part(page, `rewind-${k}`, async () => { await a.go(`#/${a.environmentId}/${T[k]}`); await sleep(1500); await page.getByText("Second message").first().hover(); await page.getByRole("button", { name: "Edit from here" }).last().click(); await sleep(500); await page.getByRole("button", { name: button }).click(); await K.until(() => runs(T[k]).includes("rolled_back"), 60_000, "rewind"); await sleep(2500); log(`RESULT edit from here, ${button}: turns ${runs(T[k])}, ${back(k)}`); await K.shot(page, `rewind-${k}`); });
    // the name of a cleaned-up branch is used again with another spelling, then cleaned up too
    await K.part(page, "casereuse", async () => { T.again = await start("acme", "again", up(br.casereuse)); const t = recs("threads", T.again)[0]; wt.again = t.worktreePath; br.again = t.branch; CASES.again = "acme"; commit("again"); sha.again = g(wt.again, "rev-parse", "HEAD"); merge("again"); await cmd("thread.settle", T.again); await a.go("#/settings/maintenance"); await sleep(64_000); await sweep("second Delete now", ["again"]); const r = refs(app); log(`after reuse as ${br.again}: ${Object.entries(r).filter(([n]) => /casereuse/i.test(n)).map(([n, v]) => `${n}=${v === sha.casereuse ? "first" : v === sha.again ? "second" : "other"}`).join(" ") || "no refs"}`);
      await a.go(`#/${a.environmentId}/${T.casereuse}`); await K.say(page, "Go on"); await done(T.casereuse, 2); await sleep(1000); log(`RESULT first thread after its name was reused in another case: ${back("casereuse")}; its commit still in Git ${soft(() => g(app, "cat-file", "-t", sha.casereuse))}, on origin/main ${soft(() => { g(app, "fetch", "-q"); g(app, "merge-base", "--is-ancestor", sha.casereuse, "origin/main"); return true; })}`); });
    log(`server warnings: ${a.log().split("\n").filter((l) => /deleteShippedBranch|storage cleanup/i.test(l) && /warn|error|fail/i.test(l)).slice(0, 4).join(" // ").slice(0, 900) || "none"}`);
  } catch (e) { log(`STOPPED ${String(e.stack ?? e).slice(0, 1200)}`); await K.shot(page, "stopped").catch(() => {}); throw e; } finally { ws?.close(); await a.close(); log("done"); }
}, 900_000);
