import {
  SURFACE_MEDIA_ENVELOPE_HEADER_BYTES,
  SURFACE_MEDIA_ENVELOPE_META_BYTES,
  SURFACE_MEDIA_RECORD_TYPE,
  type ComputerInputEvent,
  type SurfaceMediaConfig,
  type SurfaceMediaRecordType,
  type SurfaceMediaStatus,
} from "@t3tools/contracts";

export interface DecodedSurfaceMediaRecord {
  readonly type: SurfaceMediaRecordType;
  readonly generation: number;
  readonly timestampUs: bigint;
  readonly payload: Uint8Array;
}

const TEXT_DECODER = new TextDecoder();
const MAX_RECORD_BYTES = 16 * 1024 * 1024;
const INITIAL_BUFFER_CAPACITY = 64 * 1024;

/**
 * Stateful incremental parser for T3's versioned binary surface-media framing:
 * `u32be recordLength | u8 recordType | u32be generation | u64be timestampUs | payload`
 *
 * Uses a geometrically growing reusable backing buffer so fragmented large frames never
 * suffer quadratic copying.
 */
export class SurfaceMediaRecordParser {
  private buffer = new Uint8Array(INITIAL_BUFFER_CAPACITY);
  private length = 0;

  push(chunk: Uint8Array): ReadonlyArray<DecodedSurfaceMediaRecord> {
    if (chunk.byteLength === 0) return [];
    this.append(chunk);

    const records: DecodedSurfaceMediaRecord[] = [];
    const view = new DataView(this.buffer.buffer, this.buffer.byteOffset, this.length);
    let offset = 0;

    while (offset + SURFACE_MEDIA_ENVELOPE_HEADER_BYTES <= this.length) {
      const recordLength = view.getUint32(offset, false);
      if (recordLength < SURFACE_MEDIA_ENVELOPE_META_BYTES || recordLength > MAX_RECORD_BYTES) {
        // Corrupt or oversized framing; reset buffer cleanly.
        this.length = 0;
        return records;
      }
      const totalBytes = 4 + recordLength;
      if (offset + totalBytes > this.length) break;

      const type = view.getUint8(offset + 4) as SurfaceMediaRecordType;
      const generation = view.getUint32(offset + 5, false);
      const timestampUs = view.getBigUint64(offset + 9, false);
      const payloadLength = recordLength - SURFACE_MEDIA_ENVELOPE_META_BYTES;
      const payloadStart = offset + SURFACE_MEDIA_ENVELOPE_HEADER_BYTES;
      const payload = this.buffer.slice(payloadStart, payloadStart + payloadLength);
      records.push({ type, generation, timestampUs, payload });
      offset += totalBytes;
    }

    if (offset > 0) {
      const remaining = this.length - offset;
      if (remaining > 0) {
        this.buffer.copyWithin(0, offset, this.length);
      }
      this.length = remaining;
      if (remaining === 0 && this.buffer.byteLength > INITIAL_BUFFER_CAPACITY * 4) {
        this.buffer = new Uint8Array(INITIAL_BUFFER_CAPACITY);
      }
    }
    return records;
  }

  private append(chunk: Uint8Array): void {
    const needed = this.length + chunk.byteLength;
    if (needed > this.buffer.byteLength) {
      let nextCapacity = Math.max(INITIAL_BUFFER_CAPACITY, this.buffer.byteLength);
      while (nextCapacity < needed) {
        nextCapacity *= 2;
      }
      const next = new Uint8Array(nextCapacity);
      next.set(this.buffer.subarray(0, this.length), 0);
      this.buffer = next;
    }
    this.buffer.set(chunk, this.length);
    this.length = needed;
  }
}

export interface SurfaceMediaStreamCallbacks {
  readonly onConfig?: (config: SurfaceMediaConfig, generation: number) => void;
  readonly onFrame?: (frame: ImageBitmap | VideoFrame, generation: number) => void;
  readonly onStatus?: (status: SurfaceMediaStatus, generation: number) => void;
  readonly onEnd?: (detail: string) => void;
  readonly onUnauthorized?: () => void;
  readonly onError?: (error: Error) => void;
}

const SOFT_DECODE_QUEUE = 8;

/**
 * Connects to `/api/surface-media/stream` over streaming fetch and decodes either:
 * - H.264 AVCC access units via WebCodecs `VideoDecoder` (`optimizeForLatency: true`), or
 * - JPEG/PNG still/watch frames via `createImageBitmap`.
 */
export function connectSurfaceMediaStream(
  url: string,
  callbacks: SurfaceMediaStreamCallbacks,
  options?: {
    readonly signal?: AbortSignal | undefined;
    readonly credentials?: RequestCredentials | undefined;
  },
): () => void {
  const controller = new AbortController();
  const signal = options?.signal;
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });

  let closed = false;
  let currentConfig: SurfaceMediaConfig | null = null;
  let activeGeneration = 0;
  let decoder: VideoDecoder | null = null;
  let decoderConfigured = false;
  let awaitingKeyframe = true;
  let pendingAvccDescription: Uint8Array | null = null;

  const closeDecoder = () => {
    if (decoder !== null) {
      try {
        decoder.close();
      } catch {
        // Ignore already-closed decoder.
      }
      decoder = null;
      decoderConfigured = false;
      awaitingKeyframe = true;
    }
  };

  const configureAvccDecoder = (config: SurfaceMediaConfig, description: Uint8Array) => {
    closeDecoder();
    if (typeof VideoDecoder === "undefined") return;
    const nextDecoder = new VideoDecoder({
      output: (frame) => {
        if (closed) {
          frame.close();
          return;
        }
        callbacks.onFrame?.(frame, activeGeneration);
      },
      error: (err) => {
        awaitingKeyframe = true;
        callbacks.onError?.(err instanceof Error ? err : new Error(String(err)));
      },
    });
    nextDecoder.configure({
      codec: config.codecProfile ?? "avc1.42E01F",
      codedWidth: config.width,
      codedHeight: config.height,
      description,
      optimizeForLatency: true,
    });
    decoder = nextDecoder;
    decoderConfigured = true;
    awaitingKeyframe = true;
  };

  const handleRecord = async (record: DecodedSurfaceMediaRecord) => {
    if (closed) return;
    switch (record.type) {
      case SURFACE_MEDIA_RECORD_TYPE.config: {
        try {
          const parsed = JSON.parse(TEXT_DECODER.decode(record.payload)) as SurfaceMediaConfig;
          currentConfig = parsed;
          activeGeneration = record.generation;
          pendingAvccDescription = null;
          closeDecoder();
          callbacks.onConfig?.(parsed, record.generation);
        } catch {
          // Ignore malformed config JSON.
        }
        return;
      }
      case SURFACE_MEDIA_RECORD_TYPE.description: {
        pendingAvccDescription = record.payload;
        if (currentConfig !== null && currentConfig.codec === "h264") {
          configureAvccDecoder(currentConfig, record.payload);
        }
        return;
      }
      case SURFACE_MEDIA_RECORD_TYPE.keyframe:
      case SURFACE_MEDIA_RECORD_TYPE.delta: {
        const isKey = record.type === SURFACE_MEDIA_RECORD_TYPE.keyframe;
        if (
          !decoderConfigured ||
          decoder === null ||
          decoder.state !== "configured" ||
          record.generation !== activeGeneration
        ) {
          if (isKey && currentConfig !== null && pendingAvccDescription !== null) {
            configureAvccDecoder(currentConfig, pendingAvccDescription);
          } else {
            return;
          }
        }
        if (decoder === null) return;
        if (decoder.decodeQueueSize > SOFT_DECODE_QUEUE) {
          awaitingKeyframe = true;
          return;
        }
        if (awaitingKeyframe && !isKey) return;
        if (isKey) awaitingKeyframe = false;
        const chunk = new EncodedVideoChunk({
          type: isKey ? "key" : "delta",
          timestamp: Number(record.timestampUs),
          data: record.payload,
        });
        decoder.decode(chunk);
        return;
      }
      case SURFACE_MEDIA_RECORD_TYPE.image: {
        if (typeof createImageBitmap === "undefined") return;
        const mimeType =
          currentConfig?.mimeType ?? (currentConfig?.codec === "jpeg" ? "image/jpeg" : "image/png");
        const blob = new Blob([record.payload as BlobPart], { type: mimeType });
        try {
          const bitmap = await createImageBitmap(blob);
          if (closed) {
            bitmap.close();
            return;
          }
          callbacks.onFrame?.(bitmap, record.generation);
        } catch {
          // Skip corrupt or aborted frame.
        }
        return;
      }
      case SURFACE_MEDIA_RECORD_TYPE.status: {
        try {
          const status = JSON.parse(TEXT_DECODER.decode(record.payload)) as SurfaceMediaStatus;
          callbacks.onStatus?.(status, record.generation);
        } catch {
          // Ignore malformed status JSON.
        }
        return;
      }
      case SURFACE_MEDIA_RECORD_TYPE.end: {
        let detail = "Stream ended.";
        try {
          const parsed = JSON.parse(TEXT_DECODER.decode(record.payload)) as { detail?: string };
          if (parsed.detail) detail = parsed.detail;
        } catch {
          // Keep default detail.
        }
        callbacks.onEnd?.(detail);
        return;
      }
    }
  };

  void (async () => {
    try {
      // @effect-diagnostics-next-line globalFetch:off -- Browser streaming ReadableStream reader outside Effect runtime.
      const response = await fetch(url, {
        method: "GET",
        credentials: options?.credentials ?? "omit",
        signal: controller.signal,
      });
      if (response.status === 401 || response.status === 403) {
        callbacks.onUnauthorized?.();
        return;
      }
      if (!response.ok || !response.body) {
        throw new Error(`Media stream failed with HTTP ${response.status}.`);
      }
      const reader = response.body.getReader();
      const parser = new SurfaceMediaRecordParser();
      for (;;) {
        const { done, value } = await reader.read();
        if (done || closed) break;
        if (value) {
          const batch = parser.push(value);
          // Decode only the newest independent still image if multiple arrived in one chunk.
          let lastImageIndex = -1;
          for (let i = batch.length - 1; i >= 0; i--) {
            if (batch[i]!.type === SURFACE_MEDIA_RECORD_TYPE.image) {
              lastImageIndex = i;
              break;
            }
          }
          for (let i = 0; i < batch.length; i++) {
            const record = batch[i]!;
            if (record.type === SURFACE_MEDIA_RECORD_TYPE.image && i !== lastImageIndex) {
              continue;
            }
            await handleRecord(record);
          }
        }
      }
    } catch (error) {
      if (!closed && !controller.signal.aborted) {
        callbacks.onError?.(error instanceof Error ? error : new Error(String(error)));
      }
    } finally {
      closeDecoder();
    }
  })();

  return () => {
    closed = true;
    signal?.removeEventListener("abort", onAbort);
    controller.abort();
    closeDecoder();
  };
}

export interface SurfaceMediaInputChannel {
  readonly send: (event: ComputerInputEvent) => void;
  readonly close: () => void;
}

export function openSurfaceMediaInputChannel(wsUrl: string): SurfaceMediaInputChannel {
  const socket = new WebSocket(wsUrl);
  return {
    send: (event) => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(event));
      }
    },
    close: () => {
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
        socket.close();
      }
    },
  };
}
