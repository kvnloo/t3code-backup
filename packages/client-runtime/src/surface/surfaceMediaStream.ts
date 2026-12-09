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

/**
 * Stateful incremental parser for T3's versioned binary surface-media framing:
 * `u32be recordLength | u8 recordType | u32be generation | u64be timestampUs | payload`
 */
export class SurfaceMediaRecordParser {
  private buffer = new Uint8Array(0);

  push(chunk: Uint8Array): ReadonlyArray<DecodedSurfaceMediaRecord> {
    if (chunk.byteLength === 0) return [];
    const merged = new Uint8Array(this.buffer.byteLength + chunk.byteLength);
    merged.set(this.buffer, 0);
    merged.set(chunk, this.buffer.byteLength);
    this.buffer = merged;

    const records: DecodedSurfaceMediaRecord[] = [];
    let offset = 0;

    while (offset + SURFACE_MEDIA_ENVELOPE_HEADER_BYTES <= this.buffer.byteLength) {
      const view = new DataView(
        this.buffer.buffer,
        this.buffer.byteOffset + offset,
        this.buffer.byteLength - offset,
      );
      const recordLength = view.getUint32(0, false);
      if (recordLength < SURFACE_MEDIA_ENVELOPE_META_BYTES) {
        // Corrupt framing; reset buffer cleanly.
        this.buffer = new Uint8Array(0);
        return records;
      }
      const totalBytes = 4 + recordLength;
      if (offset + totalBytes > this.buffer.byteLength) break;

      const type = view.getUint8(4) as SurfaceMediaRecordType;
      const generation = view.getUint32(5, false);
      const timestampUs = view.getBigUint64(9, false);
      const payloadLength = recordLength - SURFACE_MEDIA_ENVELOPE_META_BYTES;
      const payloadStart = offset + SURFACE_MEDIA_ENVELOPE_HEADER_BYTES;
      const payload = this.buffer.slice(payloadStart, payloadStart + payloadLength);
      records.push({ type, generation, timestampUs, payload });
      offset += totalBytes;
    }

    if (offset > 0) {
      this.buffer = this.buffer.slice(offset);
    }
    return records;
  }
}

export interface SurfaceMediaStreamCallbacks {
  readonly onConfig?: (config: SurfaceMediaConfig, generation: number) => void;
  readonly onFrame?: (frame: ImageBitmap | VideoFrame, generation: number) => void;
  readonly onStatus?: (status: SurfaceMediaStatus, generation: number) => void;
  readonly onEnd?: (detail: string) => void;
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
  options?: { readonly signal?: AbortSignal | undefined },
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
        if (
          !decoderConfigured ||
          decoder === null ||
          decoder.state !== "configured" ||
          record.generation !== activeGeneration
        ) {
          if (
            record.type === SURFACE_MEDIA_RECORD_TYPE.keyframe &&
            currentConfig !== null &&
            pendingAvccDescription !== null
          ) {
            configureAvccDecoder(currentConfig, pendingAvccDescription);
          } else {
            return;
          }
        }
        if (decoder === null || decoder.decodeQueueSize > SOFT_DECODE_QUEUE) return;
        const chunk = new EncodedVideoChunk({
          type: record.type === SURFACE_MEDIA_RECORD_TYPE.keyframe ? "key" : "delta",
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
        const bytes = new Uint8Array(record.payload.byteLength);
        bytes.set(record.payload);
        const blob = new Blob([bytes], { type: mimeType });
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
        credentials: "include",
        signal: controller.signal,
      });
      if (!response.ok || !response.body) {
        throw new Error(`Media stream failed with HTTP ${response.status}.`);
      }
      const reader = response.body.getReader();
      const parser = new SurfaceMediaRecordParser();
      for (;;) {
        const { done, value } = await reader.read();
        if (done || closed) break;
        if (value) {
          for (const record of parser.push(value)) {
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
