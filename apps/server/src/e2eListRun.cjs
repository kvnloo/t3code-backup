const cp = require("node:child_process"), fs = require("node:fs"), path = require("node:path"); const [dir, cmd, ...args] = process.argv.slice(2);
if (fs.existsSync(path.join(dir, "fail"))) process.exit(1);
const n = fs.readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n").length;
const t = Date.now(), r = cp.spawnSync(cmd, args, { maxBuffer: 1 << 26, env: { ...process.env, NODE_OPTIONS: "" } }); fs.appendFileSync(path.join(dir, "took"), `${Date.now() - t}\n`);
const end = () => { process.stdout.write(r.stdout, () => process.exit(r.status ?? 1)); };
const say = (x) => fs.appendFileSync(path.join(dir, "log"), x + "\n");
if (fs.existsSync(path.join(dir, "overlap"))) { const root = fs.readFileSync(path.join(dir, "overlap"), "utf8"), has = (v) => fs.existsSync(path.join(root, v)), lines = () => fs.readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n").length; let since = 0; const i = setInterval(() => { const ok = n === 1 ? lines() >= 2 : !has("0.164.0") && !has("0.165.0"); if (ok && !since) since = Date.now(); if ((since && Date.now() - since > 700) || Date.now() - t > 8500) { clearInterval(i); say(`list ${n} answered after ${Date.now() - t} ms, 0.164.0 ${has("0.164.0") ? "there" : "gone"}, condition met ${ok}`); end(); } }, 50); }
else if (!fs.existsSync(path.join(dir, "hold"))) end(); else { fs.writeFileSync(path.join(dir, "at"), ""); const s = Date.now(), i = setInterval(() => { if (fs.existsSync(path.join(dir, "go")) || Date.now() - s > 7500) { clearInterval(i); end(); } }, 50); }
