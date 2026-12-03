import { closeSync, openSync, writeSync } from "node:fs";
import { isMainThread, parentPort, workerData } from "node:worker_threads";

import type { VideoRenditionGeometry } from "@pixel-point/aval-format";

/** File URLs the main thread resolves for the worker (dist .js or src .ts). */
export interface FrameStageModules {
  readonly surface: string;
  readonly convert: string;
}

/**
 * One chunk of the unit staging job: compose+dilate+convert runs the exact
 * same functions as the serial path, then frames land at absolute byte
 * offsets so concurrent workers can never interleave.
 */
export interface FrameStageTask {
  readonly path: string;
  readonly geometry: Readonly<VideoRenditionGeometry>;
  readonly bitDepth: 8 | 10;
  readonly frames: readonly Uint16Array[];
  readonly startIndex: number;
  readonly frameBytes: number;
  readonly modules: FrameStageModules;
}

export interface FrameStageStage {
  compose(frame: Uint16Array): Uint16Array;
  convert(
    rgba: Uint16Array,
    options: Readonly<{
      width: number;
      height: number;
      bitDepth: 8 | 10;
    }>
  ): Uint8Array;
}

/** Stage a frame range into an existing spool file via positional writes. */
export function runFrameStageTask(
  task: Readonly<FrameStageTask>,
  stage: Readonly<FrameStageStage>
): void {
  const handle = openSync(task.path, "r+");
  try {
    for (const [index, frame] of task.frames.entries()) {
      const surface = stage.compose(frame);
      const yuv = stage.convert(surface, {
        width: task.geometry.codedWidth,
        height: task.geometry.codedHeight,
        bitDepth: task.bitDepth
      });
      if (yuv.byteLength !== task.frameBytes) {
        throw new Error("YUV spool frame byte count changed");
      }
      let written = 0;
      const offset = (task.startIndex + index) * task.frameBytes;
      while (written < yuv.byteLength) {
        written += writeSync(
          handle,
          yuv,
          written,
          yuv.byteLength - written,
          offset + written
        );
      }
    }
  } finally {
    closeSync(handle);
  }
}

if (!isMainThread) {
  const task = workerData as FrameStageTask;
  try {
    const [surfaceModule, convertModule] = await Promise.all([
      import(task.modules.surface) as Promise<{
        composeVideoSurfaceRgba16(
          frame: Uint16Array,
          geometry: Readonly<VideoRenditionGeometry>
        ): Uint16Array;
      }>,
      import(task.modules.convert) as Promise<{
        convertRgba16ToYuv420(
          rgba: Uint16Array,
          options: Readonly<{
            width: number;
            height: number;
            bitDepth: 8 | 10;
          }>
        ): Uint8Array;
      }>
    ]);
    const compose = surfaceModule.composeVideoSurfaceRgba16;
    const convert = convertModule.convertRgba16ToYuv420;
    runFrameStageTask(task, {
      compose: (frame) => compose(frame, task.geometry),
      convert
    });
    parentPort?.postMessage({ type: "done" });
  } catch (error) {
    parentPort?.postMessage({
      type: "error",
      message: error instanceof Error ? error.message : String(error)
    });
  }
}
