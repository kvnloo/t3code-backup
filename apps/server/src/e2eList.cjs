// Preloaded into the server: runs the real process list behind a wrapper that can wait or fail.
const cp = require("node:child_process"), fs = require("node:fs"), path = require("node:path"); const dir = process.env.E2E_LIST;
if (dir) {
  const real = cp.spawn; cp.spawn = function (cmd, args, opts) {
    if (Array.isArray(args) && args.some((a) => /Win32_Process/.test(a) && /ExpandProperty CommandLine|ExecutablePath/.test(a))) { fs.appendFileSync(path.join(dir, "calls"), Date.now() + "\n"); return real.call(this, process.execPath, [path.join(__dirname, "e2eListRun.cjs"), dir, cmd, ...args], { ...opts, shell: false }); }
    return real.apply(this, arguments);
  };
  // Holds the switch to a new release while a file asks for it.
  const rename = fs.rename; fs.rename = function (a, b, cb) { if (!String(b).endsWith("active.json") || !fs.existsSync(path.join(dir, "cancel"))) return rename.call(fs, a, b, cb); fs.writeFileSync(path.join(dir, "activating"), ""); setTimeout(() => rename.call(fs, a, b, cb), 2500); };
  require("node:module").syncBuiltinESMExports();
}
