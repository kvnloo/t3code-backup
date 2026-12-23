// @ts-nocheck -- throwaway e2e proof
import * as FS from "node:fs"; import * as Zlib from "node:zlib"; import * as P from "node:path"; import { it } from "vite-plus/test";
import { out, sleep } from "./e2eSrv.ts"; import * as D from "./e2eDesk.ts"; import * as K from "./e2eKit.ts"; import * as W from "./e2eWs.ts"; import * as M from "./e2eMore.ts";
const L = K.LABEL;
it("steers sent while a worktree is prepared", async () => {
  D.os(); const [exe] = await Promise.all([K.claudeExe(), Promise.resolve().then(() => D.build(L))]);
  const root = K.tmp("steer"), shop = K.repo(P.join(root, "shop"), { ".claude/skills/review-auth/SKILL.md": K.skill("review-auth", "REVIEWMARK check the auth code.") });
  FS.writeFileSync(P.join(shop, ".git", "hooks", "post-checkout"), '#!/bin/sh\n[ "$3" = 1 ] && [ -f .git ] && sleep 14\nexit 0\n');
  const png = P.join(root, "form.png"); const ch = (t, d) => { const b = Buffer.concat([Buffer.from(t), d]), l = Buffer.alloc(4), c = Buffer.alloc(4); l.writeUInt32BE(d.length); c.writeUInt32BE(Zlib.crc32(b)); return Buffer.concat([l, b, c]); }; const hd = Buffer.alloc(13); hd.writeUInt32BE(200, 0); hd.writeUInt32BE(120, 4); hd[8] = 8; hd[9] = 2; FS.writeFileSync(png, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), ch("IHDR", hd), ch("IDAT", Zlib.deflateSync(Buffer.alloc((200 * 3 + 1) * 120, 0))), ch("IEND", Buffer.alloc(0))]));
  const api = await K.api(); const a = await D.launch(root, { providerInstances: K.claudeSettings(exe) }, api.env(root)); const { page } = a;
  try {
    K.must(a.home, ["project", "add", shop]); await a.onboarded(); await a.go("#/"); await K.size(a); await sleep(1500);
    for (const [name, steers] of [["plain", ["also check the signup form", "then update the readme"]], ["skill", ["also check the signup form", "$review-auth session handling"]], ["none", []]]) await K.part(page, name, async () => {
      const n0 = api.reqs.length; await page.getByRole("button", { name: /^New thread/ }).first().click(); await sleep(1500);
      const m = page.locator('button[role="combobox"]').filter({ hasText: "Current checkout" }).filter({ visible: true }).first(); if (await m.count()) { await m.click(); await sleep(500); await page.getByRole("option", { name: /New worktree/ }).first().click(); await sleep(500); await page.keyboard.press("Escape"); }
      await K.say(page, "Fix the login form"); await sleep(2500);
      for (const [i, s] of steers.entries()) { if (name === "plain" && i === 1) { await page.locator('form[data-chat-composer-form] input[type="file"]').first().setInputFiles(png); await sleep(2500); await K.shot(page, "plain-attached"); out(`${L} file inputs ${await page.locator('input[type="file"]').count()}, attachment shown ${await page.getByRole("button", { name: /form\.png/ }).count()}`); } await K.say(page, s); await sleep(800); }
      out(`${L} ${name} requests before the worktree is ready: ${api.reqs.length - n0}; screen ${await K.tail(page, 330)}`); await K.shot(page, `${name}-preparing`);
      await K.until(() => api.reqs.length > n0, 60_000, "first request"); await sleep(11_000);
      for (const [i, r] of api.reqs.slice(n0).entries()) out(`${L} ${name} request ${i + 1}: images ${r.images}, skill text ${r.said.includes("REVIEWMARK")}, ${JSON.stringify(r.said.slice(0, 260))}`);
      await K.shot(page, `${name}-after`); out(`${L} ${name} screen ${await K.tail(page, 420)}`);
    });
  } finally { await a.close(); api.close(); }
}, 900_000);
