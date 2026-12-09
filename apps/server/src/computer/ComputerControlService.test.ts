import { describe, expect, it } from "vite-plus/test";
import * as NodeZlib from "node:zlib";

import { evaluateSurfacePolicy, checkHardDeny } from "../surface/SurfacePolicy.ts";
import { encodeSurfaceMediaRecord } from "../surface/SurfaceMediaHub.ts";
import {
  detectSolidBlackPng,
  filterUserFacingApps,
  isLikelyBrowserAppName,
} from "./ComputerControlService.ts";
import {
  SURFACE_MEDIA_ENVELOPE_HEADER_BYTES,
  SURFACE_MEDIA_ENVELOPE_META_BYTES,
  SURFACE_MEDIA_RECORD_TYPE,
} from "@t3tools/contracts";

function makeMinimalRgbPng(
  width: number,
  height: number,
  rgb: readonly [number, number, number],
): Uint8Array {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0;
    for (let x = 0; x < width; x++) {
      raw[y * stride + 1 + x * 3] = rgb[0];
      raw[y * stride + 1 + x * 3 + 1] = rgb[1];
      raw[y * stride + 1 + x * 3 + 2] = rgb[2];
    }
  }
  const idat = NodeZlib.deflateSync(raw);

  const chunk = (type: string, data: Buffer) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 4, "ascii");
    data.copy(out, 8);
    // CRC not checked by detectSolidBlackPng.
    out.writeUInt32BE(0, 8 + data.length);
    return out;
  };

  return Buffer.concat([
    signature,
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

describe("SurfacePolicy", () => {
  it("hard-denies T3 Code windows, password managers, system settings, and browser internal origins even in full-access", () => {
    expect(checkHardDeny("computer", "com.t3tools.t3code")).not.toBeNull();
    expect(checkHardDeny("computer", "T3 Code")).not.toBeNull();
    expect(checkHardDeny("computer", "1Password")).not.toBeNull();
    expect(checkHardDeny("computer", "com.apple.keychainaccess")).not.toBeNull();
    expect(checkHardDeny("computer", "com.apple.systemsettings")).not.toBeNull();
    expect(checkHardDeny("browser", "https://app.t3.codes/settings")).not.toBeNull();
    expect(checkHardDeny("browser", "chrome://settings")).not.toBeNull();
    expect(
      checkHardDeny(
        "browser",
        "http://localhost:3773/chat",
        undefined,
        new Set(["http://localhost:3773"]),
      ),
    ).not.toBeNull();

    const decision = evaluateSurfacePolicy({
      provenance: { kind: "local-person" },
      runtimeMode: "full-access",
      surface: "computer",
      target: "T3 Code",
      tier: "act",
      grants: [],
    });
    expect(decision.decision).toBe("deny");
    expect(decision.hardDeny).toBe(true);
  });

  it("fails closed for unattended runs unless an explicit always grant covers the target and tier", () => {
    const denied = evaluateSurfacePolicy({
      provenance: { kind: "scheduled" },
      runtimeMode: "full-access",
      surface: "computer",
      target: "Calculator",
      tier: "act",
      grants: [],
    });
    expect(denied.decision).toBe("deny");

    const allowed = evaluateSurfacePolicy({
      provenance: { kind: "scheduled" },
      runtimeMode: "approval-required",
      surface: "computer",
      target: "Calculator",
      tier: "act",
      grants: [
        {
          id: "g1",
          surface: "computer",
          target: "calculator",
          tier: "full",
          scope: "always",
          createdAt: "2026-12-09T00:00:00.000Z",
        },
      ],
    });
    expect(allowed.decision).toBe("allow");
    expect(allowed.grantId).toBe("g1");
  });

  it("gates peer-linked runs on destination allowRemoteComputerControl", () => {
    const blocked = evaluateSurfacePolicy({
      provenance: { kind: "peer", linkOrigin: "peer-1", remoteAllowed: false },
      runtimeMode: "full-access",
      surface: "computer",
      target: "Figma",
      tier: "act",
      grants: [],
    });
    expect(blocked.decision).toBe("deny");

    const ask = evaluateSurfacePolicy({
      provenance: { kind: "peer", linkOrigin: "peer-1", remoteAllowed: true },
      runtimeMode: "full-access",
      surface: "computer",
      target: "Figma",
      tier: "act",
      grants: [],
    });
    expect(ask.decision).toBe("ask");
  });
});

describe("SurfaceMediaHub framing", () => {
  it("encodes versioned length-delimited binary headers accurately", () => {
    const payload = new Uint8Array([1, 2, 3, 4, 5]);
    const encoded = encodeSurfaceMediaRecord(SURFACE_MEDIA_RECORD_TYPE.image, 7, 234567n, payload);
    expect(encoded.byteLength).toBe(SURFACE_MEDIA_ENVELOPE_HEADER_BYTES + payload.byteLength);
    const view = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength);
    expect(view.getUint32(0, false)).toBe(SURFACE_MEDIA_ENVELOPE_META_BYTES + payload.byteLength);
    expect(view.getUint8(4)).toBe(SURFACE_MEDIA_RECORD_TYPE.image);
    expect(view.getUint32(5, false)).toBe(7);
    expect(view.getBigUint64(9, false)).toBe(234567n);
    expect(Array.from(encoded.subarray(SURFACE_MEDIA_ENVELOPE_HEADER_BYTES))).toEqual([
      1, 2, 3, 4, 5,
    ]);
  });
});

describe("ComputerControlService helpers", () => {
  it("filters Linux /proc daemon noise while keeping windowed GUI apps and desktop launchers", () => {
    const filtered = filterUserFacingApps(
      [
        { name: "systemd", pid: 1 },
        { name: "kworker/0:1", pid: 12 },
        { name: "chrome_crashpad_handler", pid: 99 },
        { name: "Calculator", launchPath: "/usr/share/applications/org.gnome.Calculator.desktop" },
        { name: "Figma", pid: 404 },
      ],
      [{ windowId: "100", title: "Design", appName: "Figma", pid: 404 }],
      "linux",
    );
    expect(filtered.map((app) => app.name)).toEqual(["Figma", "Calculator"]);
    expect(filtered[0]?.windowCount).toBe(1);
  });

  it("detects 100% solid-black uncomposited X11 PNGs without false-positiving non-black frames", () => {
    const black = makeMinimalRgbPng(32, 32, [0, 0, 0]);
    const darkUi = makeMinimalRgbPng(32, 32, [18, 18, 22]);
    expect(detectSolidBlackPng(black)).toBe(true);
    expect(detectSolidBlackPng(darkUi)).toBe(false);
  });

  it("identifies browser app names for smart preview_* routing hints", () => {
    expect(isLikelyBrowserAppName("Google Chrome")).toBe(true);
    expect(isLikelyBrowserAppName("Firefox")).toBe(true);
    expect(isLikelyBrowserAppName("Safari")).toBe(true);
    expect(isLikelyBrowserAppName("Calculator")).toBe(false);
  });
});
