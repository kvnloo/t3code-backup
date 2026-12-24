const fs = require("node:fs"), f = process.env.E2E_HOOK; const say = (s) => { try { fs.appendFileSync(f + ".log", s + "\n"); } catch {} };
if (f && process.type === "browser") {
  for (const n of ["stdout", "stderr"]) { const s = process[n]; let kind = "?"; try { const st = fs.fstatSync(s.fd); kind = st.isFile() ? "file" : st.isCharacterDevice() ? "char device" : st.isFIFO() ? "pipe" : "other"; } catch (e) { kind = "fstat " + e.code; } say(`${n} is ${s.constructor.name} fd ${s.fd} tty ${!!s.isTTY} ${kind}`); s.prependListener("error", (e) => say(`${n} ERROR ${e.code} errno ${e.errno} ${e.syscall}`)); }
  setInterval(() => { for (const n of ["stdout", "stderr"]) if (fs.existsSync(`${f}.${n}`)) { try { fs.renameSync(`${f}.${n}`, `${f}.${n}.used`); process[n].write("a line from the check\n", (e) => say(`${n} write ${e ? e.code : "ok"}`)); } catch (e) { say(`${n} write threw ${e.code}`); } } }, 200);
  for (const s of ["SIGHUP", "SIGINT", "SIGTERM"]) say(`${s} listeners at start ${process.listenerCount(s)}`);
  process.on("exit", (c) => say(`exit ${c}`));
}
