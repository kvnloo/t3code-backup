import * as NodeEvents from "node:events";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { type Message, type MessageBus, Variant } from "dbus-next";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopLowPowerMode from "./DesktopLowPowerMode.ts";

const noSpawn = ChildProcessSpawner.make(() => Effect.die("unexpected subprocess"));
const modern = "org.freedesktop.UPower.PowerProfiles";
const legacy = "net.hadess.PowerProfiles";

class FakeBus extends NodeEvents.EventEmitter {
  readonly calls: Message[] = [];
  closed = false;
  readonly profiles: Record<string, string | Promise<string>>;
  constructor(profiles: FakeBus["profiles"]) {
    super();
    this.profiles = profiles;
  }
  async call(message: Message) {
    this.calls.push(message);
    const profile = await this.profiles[message.destination ?? ""];
    if (!profile) throw new Error("service unavailable");
    return { body: [new Variant("s", profile)] };
  }
  disconnect() {
    this.closed = true;
  }
}

function linux(bus: FakeBus, fallback?: string) {
  return DesktopLowPowerMode.make({ connect: () => bus as unknown as MessageBus }).pipe(
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provide(
      FileSystem.layerNoop(
        fallback === undefined
          ? {}
          : {
              readFileString: (path) => {
                assert.equal(path, "/sys/firmware/acpi/platform_profile");
                return Effect.succeed(fallback);
              },
            },
      ),
    ),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
  );
}

function mac(output: string, exitCode = 0, hang = false) {
  const code = ChildProcessSpawner.ExitCode(exitCode);
  const spawner = ChildProcessSpawner.make(() =>
    hang
      ? Effect.never
      : Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            stdout: Stream.make(new TextEncoder().encode(output)),
            stderr: Stream.empty,
            all: Stream.empty,
            exitCode: Effect.succeed(code),
            exitStatus: Effect.succeed({ _tag: "Exited", code }),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            stdin: Sink.drain,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void),
          }),
        ),
  );
  return DesktopLowPowerMode.make().pipe(
    Effect.provideService(HostProcess.Platform, "darwin"),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.provide(FileSystem.layerNoop({})),
    Effect.flatten,
  );
}

describe("DesktopLowPowerMode", () => {
  it.effect("reads ActiveProfile over the system bus and releases the connection", () =>
    Effect.gen(function* () {
      const bus = new FakeBus({ [modern]: "power-saver", [legacy]: "balanced" });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const read = yield* linux(bus);
          assert.equal(yield* read, "true");
          bus.profiles[modern] = "performance";
          assert.equal(yield* read, "false");
          assert.deepEqual(
            bus.calls.map((call) => call.destination),
            [modern, modern],
          );
          const [query] = bus.calls;
          assert.equal(query?.path, "/org/freedesktop/UPower/PowerProfiles");
          assert.equal(query?.interface, "org.freedesktop.DBus.Properties");
          assert.equal(query?.member, "Get");
          assert.deepEqual(query?.body, [modern, "ActiveProfile"]);
          assert.isFalse(bus.closed);
        }),
      );
      assert.isTrue(bus.closed);
    }),
  );

  it.effect("uses the legacy daemon before ACPI and distinguishes quiet from low-power", () =>
    Effect.gen(function* () {
      const bus = new FakeBus({ [legacy]: "balanced" });
      assert.equal(yield* yield* linux(bus, "low-power"), "false");
      assert.deepEqual(
        bus.calls.map((call) => call.path),
        ["/org/freedesktop/UPower/PowerProfiles", "/net/hadess/PowerProfiles"],
      );
      assert.deepEqual(bus.calls[1]?.body, [legacy, "ActiveProfile"]);
      for (const [value, expected] of [
        ["low-power\n", "true"],
        ["quiet", "false"],
        ["balanced-performance", "false"],
        [" ", "unknown"],
        [undefined, "unknown"],
      ] as const) {
        const read = yield* linux(new FakeBus({}), value);
        assert.equal(yield* read, expected);
      }
    }),
  );

  it.effect("abandons a stalled bus before falling back to ACPI", () =>
    Effect.gen(function* () {
      const bus = new FakeBus({ [modern]: Promise.withResolvers<string>().promise });
      const read = yield* linux(bus, "low-power");
      const result = yield* read.pipe(Effect.forkScoped);
      yield* TestClock.adjust(1500);
      assert.equal(yield* Fiber.join(result), "true");
      assert.isTrue(bus.closed);
    }),
  );

  it.effect("prefers lowpowermode and recognizes automatic, low and high powermode", () =>
    Effect.gen(function* () {
      for (const [settings, expected] of [
        [" sleep 1\n LowPowerMode   1\n", "true"],
        ["powermode 1\nlowpowermode 0", "false"],
        ["powermode 0", "false"],
        ["powermode 1", "true"],
        ["powermode 2", "false"],
        ["lowpowermode 10", "unknown"],
        ["sleep 1", "unknown"],
      ] as const)
        assert.equal(yield* mac(settings), expected);
      assert.equal(yield* mac("lowpowermode 1", 1), "unknown");
      const stalled = yield* mac("", 0, true).pipe(Effect.forkScoped);
      yield* TestClock.adjust(1500);
      assert.equal(yield* Fiber.join(stalled), "unknown");
    }),
  );

  it.effect("binds GetSystemPowerStatus once and reads only SystemStatusFlag on success", () =>
    Effect.gen(function* () {
      let loads = 0;
      let flag = 1;
      let success = 1;
      const read = yield* DesktopLowPowerMode.make({
        loadKoffi: async () => {
          loads++;
          return {
            load: () => ({
              func: (_abi: string, name: string) => {
                assert.equal(name, "GetSystemPowerStatus");
                return {
                  async(status: Buffer, done: (error: null, ok: number) => void) {
                    assert.equal(status.length, 12);
                    status.fill(255);
                    status[3] = flag;
                    done(null, success);
                  },
                };
              },
            }),
          } as unknown as typeof import("koffi");
        },
      }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provide(FileSystem.layerNoop({})),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
      );
      assert.equal(yield* read, "true");
      flag = 0;
      assert.equal(yield* read, "false");
      success = 0;
      assert.equal(yield* read, "unknown");
      assert.equal(loads, 1);
    }),
  );
});
