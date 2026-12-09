import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  ComputerInputEvent,
  SURFACE_MEDIA_ENVELOPE_HEADER_BYTES,
  SURFACE_MEDIA_ENVELOPE_META_BYTES,
  SURFACE_MEDIA_RECORD_TYPE,
  SurfaceMediaConfig,
  type SurfaceMediaRecordType,
  SurfaceMediaStatus,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { authenticateMediaRequest } from "../auth/http.ts";
import { requestUrl } from "../requestUrl.ts";

const MAX_SUBSCRIBER_QUEUE = 6;
const TEXT_ENCODER = new TextEncoder();
const decodeInputEvent = Schema.decodeUnknownSync(Schema.fromJsonString(ComputerInputEvent));
const encodeMediaConfig = Schema.encodeSync(Schema.fromJsonString(SurfaceMediaConfig));
const encodeMediaStatus = Schema.encodeSync(Schema.fromJsonString(SurfaceMediaStatus));
const encodeMediaEnd = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ detail: Schema.String })),
);

export function encodeSurfaceMediaRecord(
  type: SurfaceMediaRecordType,
  generation: number,
  timestampUs: bigint,
  payload: Uint8Array,
): Uint8Array {
  const recordLength = SURFACE_MEDIA_ENVELOPE_META_BYTES + payload.byteLength;
  const frame = new Uint8Array(SURFACE_MEDIA_ENVELOPE_HEADER_BYTES + payload.byteLength);
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  view.setUint32(0, recordLength, false);
  view.setUint8(4, type);
  view.setUint32(5, generation >>> 0, false);
  view.setBigUint64(9, timestampUs < 0n ? 0n : timestampUs, false);
  frame.set(payload, SURFACE_MEDIA_ENVELOPE_HEADER_BYTES);
  return frame;
}

const nowUs = () => BigInt(Math.round(performance.now() * 1000));

interface StreamSlot {
  generation: number;
  lastConfig: Uint8Array | null;
  lastDescription: Uint8Array | null;
  lastKeyframeOrImage: Uint8Array | null;
  lastStatus: Uint8Array | null;
  readonly subscribers: Set<Queue.Queue<Uint8Array>>;
  readonly onSubscriberCountChanged: Set<(count: number) => void>;
  inputHandler: ((event: ComputerInputEvent) => Effect.Effect<void>) | null;
}

const makeSlot = (): StreamSlot => ({
  generation: 1,
  lastConfig: null,
  lastDescription: null,
  lastKeyframeOrImage: null,
  lastStatus: null,
  subscribers: new Set(),
  onSubscriberCountChanged: new Set(),
  inputHandler: null,
});

/**
 * Dedicated binary media streaming hub shared by Computer Use and External Browser.
 * Keeps continuous video/image frames completely off the main `/ws` RPC transport.
 */
export class SurfaceMediaHub extends Context.Service<
  SurfaceMediaHub,
  {
    readonly publishConfig: (streamId: string, config: SurfaceMediaConfig) => Effect.Effect<number>;
    readonly publishAvccDescription: (
      streamId: string,
      generation: number,
      description: Uint8Array,
    ) => Effect.Effect<void>;
    readonly publishAvccFrame: (
      streamId: string,
      generation: number,
      keyframe: boolean,
      accessUnit: Uint8Array,
      timestampUs?: bigint,
    ) => Effect.Effect<void>;
    readonly publishImageFrame: (
      streamId: string,
      config: SurfaceMediaConfig,
      bytes: Uint8Array,
      timestampUs?: bigint,
    ) => Effect.Effect<void>;
    readonly publishStatus: (streamId: string, status: SurfaceMediaStatus) => Effect.Effect<void>;
    readonly endStream: (streamId: string, detail?: string) => Effect.Effect<void>;
    readonly subscriberCount: (streamId: string) => Effect.Effect<number>;
    readonly onSubscribers: (
      streamId: string,
      listener: (count: number) => void,
    ) => Effect.Effect<() => void>;
    readonly registerInputHandler: (
      streamId: string,
      handler: (event: ComputerInputEvent) => Effect.Effect<void>,
    ) => Effect.Effect<() => void>;
    readonly dispatchInput: (streamId: string, event: ComputerInputEvent) => Effect.Effect<boolean>;
    readonly subscribe: (streamId: string) => Stream.Stream<Uint8Array>;
  }
>()("t3/surface/SurfaceMediaHub") {}

export const make = Effect.fn("SurfaceMediaHub.make")(function* () {
  yield* Effect.void;
  const slots = new Map<string, StreamSlot>();

  const getOrCreateSlot = (streamId: string): StreamSlot => {
    let slot = slots.get(streamId);
    if (slot === undefined) {
      slot = makeSlot();
      slots.set(streamId, slot);
    }
    return slot;
  };

  const broadcast = (slot: StreamSlot, packet: Uint8Array, isDelta = false) =>
    Effect.forEach(
      Array.from(slot.subscribers),
      (queue) =>
        Effect.gen(function* () {
          const size = yield* Queue.size(queue);
          if (size >= MAX_SUBSCRIBER_QUEUE) {
            // Never drop arbitrary H.264 deltas mid-GOP; reset slow subscribers cleanly to latest config/keyframe.
            if (isDelta) {
              yield* Queue.clear(queue);
              if (slot.lastConfig !== null) yield* Queue.offer(queue, slot.lastConfig);
              if (slot.lastDescription !== null) yield* Queue.offer(queue, slot.lastDescription);
              if (slot.lastKeyframeOrImage !== null) {
                yield* Queue.offer(queue, slot.lastKeyframeOrImage);
              }
              return;
            }
            yield* Queue.take(queue).pipe(Effect.ignore);
          }
          yield* Queue.offer(queue, packet);
        }),
      { discard: true },
    );

  const notifySubscribers = (slot: StreamSlot) => {
    const count = slot.subscribers.size;
    for (const listener of slot.onSubscriberCountChanged) {
      try {
        listener(count);
      } catch {
        // Subscriber listeners are best-effort signals.
      }
    }
  };

  const maybeCleanupSlot = (streamId: string, slot: StreamSlot) => {
    if (
      slot.subscribers.size === 0 &&
      slot.onSubscriberCountChanged.size === 0 &&
      slot.inputHandler === null &&
      slot.lastConfig === null
    ) {
      slots.delete(streamId);
    }
  };

  return SurfaceMediaHub.of({
    publishConfig: Effect.fn("SurfaceMediaHub.publishConfig")(function* (streamId, config) {
      const slot = getOrCreateSlot(streamId);
      slot.generation += 1;
      const packet = encodeSurfaceMediaRecord(
        SURFACE_MEDIA_RECORD_TYPE.config,
        slot.generation,
        nowUs(),
        TEXT_ENCODER.encode(encodeMediaConfig(config)),
      );
      slot.lastConfig = packet;
      slot.lastDescription = null;
      slot.lastKeyframeOrImage = null;
      yield* broadcast(slot, packet);
      return slot.generation;
    }),

    publishAvccDescription: Effect.fn("SurfaceMediaHub.publishAvccDescription")(
      function* (streamId, generation, description) {
        const slot = getOrCreateSlot(streamId);
        const packet = encodeSurfaceMediaRecord(
          SURFACE_MEDIA_RECORD_TYPE.description,
          generation,
          nowUs(),
          description,
        );
        slot.lastDescription = packet;
        yield* broadcast(slot, packet);
      },
    ),

    publishAvccFrame: Effect.fn("SurfaceMediaHub.publishAvccFrame")(
      function* (streamId, generation, keyframe, accessUnit, timestampUs) {
        const slot = getOrCreateSlot(streamId);
        const packet = encodeSurfaceMediaRecord(
          keyframe ? SURFACE_MEDIA_RECORD_TYPE.keyframe : SURFACE_MEDIA_RECORD_TYPE.delta,
          generation,
          timestampUs ?? nowUs(),
          accessUnit,
        );
        if (keyframe) {
          slot.lastKeyframeOrImage = packet;
        }
        yield* broadcast(slot, packet, !keyframe);
      },
    ),

    publishImageFrame: Effect.fn("SurfaceMediaHub.publishImageFrame")(
      function* (streamId, config, bytes, timestampUs) {
        const slot = getOrCreateSlot(streamId);
        const configJson = encodeMediaConfig(config);
        const configBytes = TEXT_ENCODER.encode(configJson);
        const needsNewConfig =
          slot.lastConfig === null ||
          slot.lastConfig.byteLength !==
            SURFACE_MEDIA_ENVELOPE_HEADER_BYTES + configBytes.byteLength;
        if (needsNewConfig) {
          slot.generation += 1;
          const configPacket = encodeSurfaceMediaRecord(
            SURFACE_MEDIA_RECORD_TYPE.config,
            slot.generation,
            nowUs(),
            configBytes,
          );
          slot.lastConfig = configPacket;
          slot.lastDescription = null;
          yield* broadcast(slot, configPacket);
        }
        const framePacket = encodeSurfaceMediaRecord(
          SURFACE_MEDIA_RECORD_TYPE.image,
          slot.generation,
          timestampUs ?? nowUs(),
          bytes,
        );
        slot.lastKeyframeOrImage = framePacket;
        yield* broadcast(slot, framePacket);
      },
    ),

    publishStatus: Effect.fn("SurfaceMediaHub.publishStatus")(function* (streamId, status) {
      const slot = getOrCreateSlot(streamId);
      const packet = encodeSurfaceMediaRecord(
        SURFACE_MEDIA_RECORD_TYPE.status,
        slot.generation,
        nowUs(),
        TEXT_ENCODER.encode(encodeMediaStatus(status)),
      );
      slot.lastStatus = packet;
      yield* broadcast(slot, packet);
    }),

    endStream: Effect.fn("SurfaceMediaHub.endStream")(function* (streamId, detail) {
      const slot = slots.get(streamId);
      if (slot === undefined) return;
      const packet = encodeSurfaceMediaRecord(
        SURFACE_MEDIA_RECORD_TYPE.end,
        slot.generation,
        nowUs(),
        TEXT_ENCODER.encode(encodeMediaEnd({ detail: detail ?? "Stream ended." })),
      );
      slot.lastConfig = null;
      slot.lastDescription = null;
      slot.lastKeyframeOrImage = null;
      slot.lastStatus = null;
      yield* broadcast(slot, packet);
      maybeCleanupSlot(streamId, slot);
    }),

    subscriberCount: Effect.fn("SurfaceMediaHub.subscriberCount")(function* (streamId) {
      yield* Effect.void;
      return slots.get(streamId)?.subscribers.size ?? 0;
    }),

    onSubscribers: Effect.fn("SurfaceMediaHub.onSubscribers")(function* (streamId, listener) {
      yield* Effect.void;
      const slot = getOrCreateSlot(streamId);
      slot.onSubscriberCountChanged.add(listener);
      return () => {
        slot.onSubscriberCountChanged.delete(listener);
        maybeCleanupSlot(streamId, slot);
      };
    }),

    registerInputHandler: Effect.fn("SurfaceMediaHub.registerInputHandler")(
      function* (streamId, handler) {
        yield* Effect.void;
        const slot = getOrCreateSlot(streamId);
        slot.inputHandler = handler;
        return () => {
          if (slot.inputHandler === handler) {
            slot.inputHandler = null;
          }
          maybeCleanupSlot(streamId, slot);
        };
      },
    ),

    dispatchInput: Effect.fn("SurfaceMediaHub.dispatchInput")(function* (streamId, event) {
      const slot = slots.get(streamId);
      if (slot?.inputHandler === null || slot === undefined) return false;
      yield* slot.inputHandler(event);
      return true;
    }),

    subscribe: (streamId) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const queue = yield* Queue.bounded<Uint8Array>(MAX_SUBSCRIBER_QUEUE + 4);
          const slot = getOrCreateSlot(streamId);
          // Seed joining subscriber immediately with current config, codec description, latest keyframe/image, and status.
          if (slot.lastConfig !== null) yield* Queue.offer(queue, slot.lastConfig);
          if (slot.lastDescription !== null) yield* Queue.offer(queue, slot.lastDescription);
          if (slot.lastKeyframeOrImage !== null)
            yield* Queue.offer(queue, slot.lastKeyframeOrImage);
          if (slot.lastStatus !== null) yield* Queue.offer(queue, slot.lastStatus);

          slot.subscribers.add(queue);
          notifySubscribers(slot);

          return Stream.fromQueue(queue).pipe(
            Stream.ensuring(
              Effect.sync(() => {
                slot.subscribers.delete(queue);
                notifySubscribers(slot);
                maybeCleanupSlot(streamId, slot);
              }).pipe(Effect.andThen(Queue.shutdown(queue))),
            ),
          );
        }),
      ),
  });
});

export const layer = Layer.effect(SurfaceMediaHub, make());

export const surfaceMediaRoutesLayer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const hub = yield* SurfaceMediaHub;

    yield* router.add(
      "GET",
      "/api/surface-media/stream",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        yield* authenticateMediaRequest(AuthOrchestrationReadScope);
        const url = requestUrl(request);
        const streamId = Option.isSome(url)
          ? url.value.searchParams.get("streamId")?.trim()
          : undefined;
        if (!streamId) {
          return HttpServerResponse.text("Missing streamId query parameter.", { status: 400 });
        }
        return HttpServerResponse.stream(hub.subscribe(streamId), {
          status: 200,
          contentType: "application/octet-stream",
          headers: {
            "cache-control": "no-store, no-transform",
            "x-content-type-options": "nosniff",
          },
        });
      }),
    );

    yield* router.add(
      "GET",
      "/api/surface-media/input",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        yield* authenticateMediaRequest(AuthOrchestrationOperateScope);
        const url = requestUrl(request);
        const streamId = Option.isSome(url)
          ? url.value.searchParams.get("streamId")?.trim()
          : undefined;
        if (!streamId) {
          return HttpServerResponse.text("Missing streamId query parameter.", { status: 400 });
        }
        if (request.headers.upgrade?.toLowerCase() !== "websocket") {
          return HttpServerResponse.text("Expected WebSocket upgrade.", { status: 426 });
        }
        const socket = yield* request.upgrade;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const reader = yield* socket.reader;
            const handleChunk = Effect.fnUntraced(function* (chunk: Uint8Array | string) {
              const raw = typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
              const event = yield* Effect.try({
                try: () => decodeInputEvent(raw),
                catch: () => "invalid" as const,
              }).pipe(Effect.option);
              if (Option.isSome(event)) {
                yield* hub.dispatchInput(streamId, event.value).pipe(Effect.ignore);
              }
            });
            return yield* reader.pull.pipe(
              Effect.flatMap((chunks) => Effect.forEach(chunks, handleChunk, { discard: true })),
              Effect.forever,
            );
          }),
        ).pipe(Effect.ignore);
        return HttpServerResponse.empty();
      }),
    );
  }),
);
