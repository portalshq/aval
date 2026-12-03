import { mkdtemp, open, rm, statfs } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

import type { VideoRenditionGeometry } from "@pixel-point/aval-format";

import { throwIfAborted } from "../cancellation.js";
import { CompilerError } from "../diagnostics.js";
import type { RawYuv420FrameSource } from "../ffmpeg/video-encode-unit.js";
import type { Rational } from "../model.js";
import type { FrameStageTask } from "./frame-stage-worker.js";
import { convertRgba16ToYuv420 } from "./rgba16-to-yuv420.js";
import { resolveConcurrency } from "./task-pool.js";
import { composeVideoSurfaceRgba16 } from "./video-surface-rgba16.js";

const DISK_HEADROOM_BYTES = 64 * 1024 * 1024;

export interface VideoYuvUnitSpool {
  readonly source: Readonly<RawYuv420FrameSource>;
  readonly frameCount: number;
  readonly cleanup: () => Promise<void>;
}

export interface WriteVideoYuvUnitSpoolInput {
  readonly geometry: Readonly<VideoRenditionGeometry>;
  readonly frameRate: Readonly<Rational>;
  readonly bitDepth: 8 | 10;
  readonly frames: readonly Uint16Array[];
  readonly temporaryRoot?: string;
  readonly signal?: AbortSignal;
  /**
   * Frame staging worker count. Frames are composed and converted with the
   * exact serial functions inside worker_threads and positional-written into
   * the spool, so output is byte-identical regardless of concurrency. 1 keeps
   * the legacy serial loop; AVAL_STAGE_WORKERS overrides when unset.
   */
  readonly concurrency?: number;
}

/** Write complete visible RGBA16 frames into a private codec-neutral YUV spool. */
export async function writeVideoYuvUnitSpool(
  input: Readonly<WriteVideoYuvUnitSpoolInput>
): Promise<Readonly<VideoYuvUnitSpool>> {
  throwIfAborted(input.signal);
  validate(input);
  const bytesPerSample = input.bitDepth === 10 ? 2 : 1;
  const frameBytes = checkedProduct(
    input.geometry.codedWidth,
    input.geometry.codedHeight,
    3
  ) / 2 * bytesPerSample;
  if (!Number.isSafeInteger(frameBytes)) {
    throw invalid("YUV spool geometry is not 4:2:0 aligned");
  }
  const totalBytes = checkedProduct(frameBytes, input.frames.length);
  const root = input.temporaryRoot ?? tmpdir();
  await requireDisk(root, totalBytes);
  const directory = await createDirectory(root);
  const path = join(directory, input.bitDepth === 10 ? "unit-10.yuv" : "unit-8.yuv");
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  let complete = false;
  try {
    handle = await open(path, "wx", 0o600);
    const workers = resolveStageWorkers(input);
    if (workers > 1 && input.frames.length > 1) {
      await stageFramesInWorkers(path, input, frameBytes, workers);
    } else {
      for (const frame of input.frames) {
        throwIfAborted(input.signal);
        const surface = composeVideoSurfaceRgba16(frame, input.geometry);
        const yuv = convertRgba16ToYuv420(surface, {
          width: input.geometry.codedWidth,
          height: input.geometry.codedHeight,
          bitDepth: input.bitDepth
        });
        if (yuv.byteLength !== frameBytes) {
          throw new CompilerError(
            "IO_FAILED",
            "YUV spool frame byte count changed"
          );
        }
        await writeAll(handle, yuv, input.signal);
      }
    }
    await handle.sync();
    await handle.close();
    handle = undefined;
    complete = true;
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  if (!complete) {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    throw new CompilerError("IO_FAILED", "YUV spool did not complete");
  }
  return Object.freeze({
    source: Object.freeze({
      path,
      width: input.geometry.codedWidth,
      height: input.geometry.codedHeight,
      bitDepth: input.bitDepth,
      frameRate: Object.freeze({ ...input.frameRate }),
      frameBytes
    }),
    frameCount: input.frames.length,
    cleanup: () => cleanup(directory)
  });
}

function validate(input: Readonly<WriteVideoYuvUnitSpoolInput>): void {
  if (typeof input !== "object" || input === null) {
    throw invalid("YUV spool input must be an object");
  }
  if (input.bitDepth !== 8 && input.bitDepth !== 10) {
    throw invalid("YUV spool bit depth must be 8 or 10");
  }
  if (!Array.isArray(input.frames) || input.frames.length < 1) {
    throw invalid("YUV spool requires at least one frame");
  }
  if (
    !Number.isSafeInteger(input.frameRate?.numerator) ||
    !Number.isSafeInteger(input.frameRate?.denominator) ||
    input.frameRate.numerator < 1 ||
    input.frameRate.denominator < 1
  ) {
    throw invalid("YUV spool frame rate must be a positive rational");
  }
  const visible = input.geometry?.visibleColorRect;
  const expectedLength = visible === undefined
    ? -1
    : checkedProduct(visible[2], visible[3], 4);
  for (const frame of input.frames) {
    if (!(frame instanceof Uint16Array) || frame.length !== expectedLength) {
      throw invalid("RGBA16 frame length does not match the visible geometry");
    }
  }
}

async function createDirectory(root: string): Promise<string> {
  try {
    return await mkdtemp(join(root, "aval-video-yuv-"));
  } catch (cause) {
    throw new CompilerError("IO_FAILED", "Could not create private YUV spool", {
      cause
    });
  }
}

async function requireDisk(root: string, bytes: number): Promise<void> {
  try {
    const filesystem = await statfs(root);
    const available = BigInt(filesystem.bavail) * BigInt(filesystem.bsize);
    if (available < BigInt(bytes) + BigInt(DISK_HEADROOM_BYTES)) {
      throw new CompilerError(
        "SOURCE_LIMIT",
        "Insufficient temporary disk space for the YUV spool"
      );
    }
  } catch (error) {
    if (error instanceof CompilerError) throw error;
    throw new CompilerError("IO_FAILED", "Could not inspect YUV spool storage", {
      cause: error
    });
  }
}

const SOURCE_IS_TYPESCRIPT = import.meta.url.endsWith(".ts");
const SIBLING_EXTENSION = SOURCE_IS_TYPESCRIPT ? ".ts" : ".js";

/** Worker entry: compiled sibling in dist, type-stripped source under vitest. */
function workerModule(): URL {
  return new URL(
    `./frame-stage-worker${SIBLING_EXTENSION}`,
    import.meta.url
  );
}

/** Module URLs the worker imports: compiled siblings or source under vitest. */
function siblingModuleUrl(name: string): string {
  return new URL(`${name}${SIBLING_EXTENSION}`, import.meta.url).href;
}

function resolveStageWorkers(
  input: Readonly<WriteVideoYuvUnitSpoolInput>
): number {
  const fallback = Math.min(availableParallelism(), 8);
  const requested = resolveConcurrency(
    process.env.AVAL_STAGE_WORKERS,
    input.concurrency ?? fallback
  );
  return Math.max(1, Math.min(requested, input.frames.length));
}

/**
 * Fan frames across workers by contiguous chunk. Each frame is sliced so it
 * owns a private ArrayBuffer — frames decoded by extractRgba16Range are views
 * over one shared stdout buffer and cannot be transferred individually.
 */
async function stageFramesInWorkers(
  path: string,
  input: Readonly<WriteVideoYuvUnitSpoolInput>,
  frameBytes: number,
  workers: number
): Promise<void> {
  const chunkSize = Math.ceil(input.frames.length / workers);
  const tasks: Promise<void>[] = [];
  for (let start = 0; start < input.frames.length; start += chunkSize) {
    throwIfAborted(input.signal);
    tasks.push(
      runStageWorker(
        {
          path,
          geometry: input.geometry,
          bitDepth: input.bitDepth,
          frames: input.frames
            .slice(start, start + chunkSize)
            .map((frame) => frame.slice()),
          startIndex: start,
          frameBytes,
          modules: {
            surface: siblingModuleUrl("./video-surface-rgba16"),
            convert: siblingModuleUrl("./rgba16-to-yuv420")
          }
        },
        input.signal
      )
    );
  }
  await Promise.all(tasks);
}

function runStageWorker(
  task: Readonly<FrameStageTask>,
  signal?: AbortSignal
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const worker = new Worker(workerModule(), {
      workerData: task,
      transferList: task.frames.map(
        (frame) => frame.buffer as ArrayBuffer
      ),
      ...(SOURCE_IS_TYPESCRIPT
        ? {
            execArgv: [
              "--experimental-strip-types",
              "--import",
              new URL("./strip-types-hooks.mjs", import.meta.url).href
            ]
          }
        : {})
    });
    const onAbort = (): void => {
      void worker.terminate();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const settle = (error?: unknown): void => {
      signal?.removeEventListener("abort", onAbort);
      if (error === undefined) {
        resolve();
      } else {
        reject(error instanceof Error ? error : new CompilerError(
          "IO_FAILED",
          "YUV frame stage worker failed",
          { cause: error }
        ));
      }
    };
    worker.once("message", (message: { type?: string; message?: string }) => {
      if (message?.type === "done") {
        settle();
      } else {
        settle(new CompilerError(
          "IO_FAILED",
          `YUV frame stage worker failed: ${String(message?.message)}`
        ));
      }
    });
    worker.once("error", settle);
    worker.once("exit", (code) => {
      if (code !== 0) {
        settle(new CompilerError(
          "IO_FAILED",
          `YUV frame stage worker exited with code ${String(code)}`
        ));
      }
    });
  });
}

async function writeAll(
  handle: Awaited<ReturnType<typeof open>>,
  bytes: Uint8Array,
  signal?: AbortSignal
): Promise<void> {
  let offset = 0;
  while (offset < bytes.byteLength) {
    throwIfAborted(signal);
    const result = await handle.write(bytes, offset, bytes.byteLength - offset);
    if (result.bytesWritten < 1) {
      throw new CompilerError("IO_FAILED", "YUV spool write made no progress");
    }
    offset += result.bytesWritten;
  }
}

async function cleanup(directory: string): Promise<void> {
  try {
    await rm(directory, { recursive: true, force: true });
  } catch (cause) {
    throw new CompilerError("IO_FAILED", "Could not remove private YUV spool", {
      cause
    });
  }
}

function checkedProduct(...values: number[]): number {
  let result = 1;
  for (const value of values) {
    result *= value;
    if (!Number.isSafeInteger(result) || result < 0) {
      throw invalid("YUV spool size exceeds the safe integer range");
    }
  }
  return result;
}

function invalid(message: string): CompilerError {
  return new CompilerError("INPUT_INVALID", message, { phase: "pixel-pipeline" });
}
