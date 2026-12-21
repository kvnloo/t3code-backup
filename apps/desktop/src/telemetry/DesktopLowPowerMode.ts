import type { HostPowerSnapshot } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { Message, systemBus, Variant, type MessageBus } from "dbus-next";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

type LowPowerMode = HostPowerSnapshot["lowPowerMode"];
const PROBE_TIMEOUT_MS = 1_500;

const makeLinux = Effect.fnUntraced(function* (connect: () => MessageBus) {
  const fs = yield* FileSystem.FileSystem;
  let bus: MessageBus | undefined;
  const disconnect = () => {
    const current = bus;
    bus = undefined;
    current?.disconnect();
  };
  yield* Effect.addFinalizer(() => Effect.sync(disconnect));

  const activeProfile = Effect.tryPromise({
    try: async () => {
      if (!bus) {
        const connection = connect();
        connection.on("error", () => {
          if (bus === connection) disconnect();
        });
        bus = connection;
      }
      const connection = bus;
      for (const name of ["org.freedesktop.UPower.PowerProfiles", "net.hadess.PowerProfiles"]) {
        const reply = await connection
          .call(
            new Message({
              destination: name,
              path: "/" + name.replaceAll(".", "/"),
              interface: "org.freedesktop.DBus.Properties",
              member: "Get",
              signature: "ss",
              body: [name, "ActiveProfile"],
            }),
          )
          .catch(() => null);
        const profile = reply?.body[0];
        if (profile instanceof Variant && typeof profile.value === "string") return profile.value;
        if (bus !== connection) break;
      }
      return "";
    },
    catch: () => undefined,
  }).pipe(
    // dbus-next retains pending reply handlers until a reply arrives.
    Effect.onInterrupt(() => Effect.sync(disconnect)),
    Effect.timeout(PROBE_TIMEOUT_MS),
    Effect.orElseSucceed(() => ""),
  );

  return Effect.gen(function* (): Effect.fn.Return<LowPowerMode> {
    switch (yield* activeProfile) {
      case "power-saver":
        return "true";
      case "balanced":
      case "performance":
        return "false";
    }
    const fallback = yield* fs.readFileString("/sys/firmware/acpi/platform_profile").pipe(
      Effect.timeout(PROBE_TIMEOUT_MS),
      Effect.orElseSucceed(() => ""),
    );
    // Only low-power denotes battery saving. Quiet and cool are separate thermal profiles.
    const value = fallback.trim();
    return value === "" ? "unknown" : value === "low-power" ? "true" : "false";
  });
});

const readMac = Effect.fnUntraced(
  function* (spawner: ChildProcessSpawner.ChildProcessSpawner["Service"]) {
    const handle = yield* spawner.spawn(
      ChildProcess.make("/usr/bin/pmset", ["-g"], {
        stdin: "ignore",
        stderr: "ignore",
        killSignal: "SIGKILL",
      }),
    );
    const [stdout, exitCode] = yield* Effect.all(
      [handle.stdout.pipe(Stream.decodeText(), Stream.mkString), handle.exitCode],
      { concurrency: "unbounded" },
    );
    if (exitCode !== 0) return "unknown" as const;
    const mode =
      /\blowpowermode\s+([01])\b/i.exec(stdout)?.[1] ??
      /\bpowermode\s+([012])\b/i.exec(stdout)?.[1];
    const result: LowPowerMode = mode === undefined ? "unknown" : mode === "1" ? "true" : "false";
    return result;
  },
  Effect.scoped,
  Effect.timeout(PROBE_TIMEOUT_MS),
  Effect.orElseSucceed(() => "unknown" as const),
);

type LoadKoffi = () => Promise<Pick<typeof import("koffi"), "load">>;

const makeWindows = Effect.fnUntraced(function* (loadKoffi: LoadKoffi) {
  // Electron exposes battery power, but not Windows battery saver. Bind once
  // and read SystemStatusFlag from SYSTEM_POWER_STATUS without PowerShell.
  const powerStatus = yield* Effect.cached(
    Effect.tryPromise({
      try: async () => {
        const koffi = await loadKoffi();
        return koffi
          .load("kernel32.dll")
          .func("__stdcall", "GetSystemPowerStatus", "int32", ["void *"]);
      },
      catch: () => undefined,
    }),
  );
  return powerStatus.pipe(
    Effect.flatMap((getPowerStatus) =>
      Effect.tryPromise({
        try: () =>
          new Promise<LowPowerMode>((resolve, reject) => {
            const status = Buffer.alloc(12);
            getPowerStatus.async(status, (error: unknown, ok: number) => {
              if (error) reject(error);
              else {
                const flag = ok ? status.readUInt8(3) : -1;
                resolve(flag === 1 ? "true" : flag === 0 ? "false" : "unknown");
              }
            });
          }),
        catch: () => undefined,
      }),
    ),
    Effect.timeout(PROBE_TIMEOUT_MS),
    Effect.orElseSucceed(() => "unknown" as const),
  );
});

export const make = Effect.fnUntraced(function* (
  options: {
    readonly connect?: () => MessageBus;
    readonly loadKoffi?: LoadKoffi;
  } = {},
) {
  switch (yield* HostProcess.Platform) {
    case "linux":
      return yield* makeLinux(options.connect ?? systemBus);
    case "darwin":
      return readMac(yield* ChildProcessSpawner.ChildProcessSpawner);
    case "win32":
      return yield* makeWindows(options.loadKoffi ?? (() => import("koffi")));
    default:
      return Effect.succeed("unknown" as const);
  }
});
