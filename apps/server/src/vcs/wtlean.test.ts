// Temporary Windows check for #56559. Never merge.
import * as CP from "node:child_process";
import { it } from "vitest";
it("edge cases", { timeout: 600_000 }, () => {
  for (const file of ["wt-lean.ts"]) {
  const out = CP.spawnSync(process.execPath, [file], { encoding: "utf8" });
  console.log(`${out.stdout}\n${out.stderr}`.split("\n").filter((l) => /LIMIT|Error/.test(l)).join("\n"));
  if (out.status !== 0) throw new Error(`${file} exit ${out.status}`);
  }
});
