// @ts-nocheck -- throwaway e2e proof
import { it } from "vite-plus/test";
it("who is asked", async () => { process.env.E2E_ONLY ??= "a,b,c"; await import("./e2eCase.ts"); }, 1_200_000);
