import { CompilerError } from "../diagnostics.js";
import type { RawYuv420FrameSource } from "../ffmpeg/video-encode-unit.js";
import { createTaskPool } from "./task-pool.js";

/**
 * A staged unit is the codec-neutral pipeline midpoint: the RGBA16 extraction
 * plus packed-alpha YUV spool whose bytes depend only on the unit, rendition
 * geometry, and bit depth — never on the codec. All codec lanes therefore
 * share one staged spool per key instead of re-staging identically.
 */
export interface StagedUnit {
  readonly source: Readonly<RawYuv420FrameSource>;
  readonly frameCount: number;
  /** First RGBA16 frame, retained for packed-alpha witness candidate selection. */
  readonly firstFrame: Uint16Array;
  /** Ordered argv of the extraction that produced this spool. */
  readonly extractionArguments: readonly string[];
}

/** Factory result pairing the staged unit with its private spool cleanup. */
export interface UnitStageFactoryResult {
  readonly staged: Readonly<StagedUnit>;
  readonly cleanup: () => Promise<void>;
}

export interface UnitStageCache {
  get(
    key: string,
    factory: () => Promise<Readonly<UnitStageFactoryResult>>
  ): Promise<Readonly<StagedUnit>>;
  disposeAll(): Promise<void>;
}

/**
 * Memoize staged units by caller-computed key. The first caller for a key runs
 * the factory inside a bounded staging pool; every caller for the same key —
 * including other codec lanes — awaits the in-flight job. All spools stay on
 * disk until disposeAll, which runs once the whole bundle compile settles.
 */
export function createUnitStageCache(
  stagingConcurrency: number
): Readonly<UnitStageCache> {
  const pool = createTaskPool(stagingConcurrency);
  const staged = new Map<string, Promise<Readonly<UnitStageFactoryResult>>>();
  return Object.freeze({
    get(key: string, factory: () => Promise<Readonly<UnitStageFactoryResult>>) {
      const existing = staged.get(key);
      if (existing !== undefined) {
        return existing.then(({ staged: value }) => value);
      }
      const created = pool.schedule(factory);
      staged.set(key, created);
      return created.then(({ staged: value }) => value);
    },
    async disposeAll() {
      const owners = await Promise.allSettled([...staged.values()]);
      staged.clear();
      const failures: unknown[] = [];
      for (const owner of owners) {
        if (owner.status !== "fulfilled") {
          continue;
        }
        try {
          await owner.value.cleanup();
        } catch (cause) {
          failures.push(cause);
        }
      }
      const first = failures[0];
      if (first !== undefined) {
        throw new CompilerError(
          "IO_FAILED",
          "Could not remove every private YUV spool",
          { cause: first }
        );
      }
    }
  });
}
