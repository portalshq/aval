import { describe, expect, it, vi } from "vitest";

import { createUnitStageCache } from "../src/compile/unit-stage-cache.js";
import type { UnitStageFactoryResult } from "../src/compile/unit-stage-cache.js";

function stagedFactory(
  tag: string,
  extra?: { cleanup?: () => Promise<void> }
): () => Promise<UnitStageFactoryResult> {
  return async () =>
    Object.freeze({
      staged: Object.freeze({
        source: Object.freeze({
          path: `/tmp/spool-${tag}.yuv`,
          width: 4,
          height: 4,
          bitDepth: 8 as const,
          frameRate: Object.freeze({ numerator: 24, denominator: 1 }),
          frameBytes: 24
        }),
        frameCount: 1,
        firstFrame: new Uint16Array(16),
        extractionArguments: Object.freeze(["-i", `src-${tag}`])
      }),
      cleanup: extra?.cleanup ?? (async () => undefined)
    });
}

describe("shared unit stage cache", () => {
  it("runs the factory once for concurrent identical keys", async () => {
    const cache = createUnitStageCache(2);
    const factory = vi.fn(stagedFactory("u1"));
    const [first, second, third] = await Promise.all([
      cache.get("key-a", factory),
      cache.get("key-a", factory),
      cache.get("key-a", factory)
    ]);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(first).toBe(second);
    expect(second).toBe(third);
    expect(first.source.path).toBe("/tmp/spool-u1.yuv");
    await cache.disposeAll();
  });

  it("stages different keys independently", async () => {
    const cache = createUnitStageCache(2);
    const factoryA = vi.fn(stagedFactory("a"));
    const factoryB = vi.fn(stagedFactory("b"));
    const [a, b] = await Promise.all([
      cache.get("key-a", factoryA),
      cache.get("key-b", factoryB)
    ]);
    expect(factoryA).toHaveBeenCalledTimes(1);
    expect(factoryB).toHaveBeenCalledTimes(1);
    expect(a.source.path).not.toBe(b.source.path);
    await cache.disposeAll();
  });

  it("bounds staging factories to the configured concurrency", async () => {
    const cache = createUnitStageCache(1);
    let active = 0;
    let peak = 0;
    const tracking = (tag: string) => async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return stagedFactory(tag)();
    };
    await Promise.all(
      ["a", "b", "c"].map((tag) => cache.get(tag, tracking(tag)))
    );
    expect(peak).toBe(1);
    await cache.disposeAll();
  });

  it("propagates factory rejection to every waiter", async () => {
    const cache = createUnitStageCache(2);
    const failure = new Error("extraction failed");
    const factory = vi.fn(() => Promise.reject(failure));
    const results = await Promise.allSettled([
      cache.get("key-a", factory),
      cache.get("key-a", factory)
    ]);
    for (const result of results) {
      expect(result).toMatchObject({ status: "rejected", reason: failure });
    }
    expect(factory).toHaveBeenCalledTimes(1);
    await cache.disposeAll();
  });

  it("disposes every staged spool exactly once", async () => {
    const cache = createUnitStageCache(2);
    const cleanups = [vi.fn(async () => undefined), vi.fn(async () => undefined)];
    await cache.get("key-a", stagedFactory("a", { cleanup: cleanups[0] }));
    await cache.get("key-b", stagedFactory("b", { cleanup: cleanups[1] }));
    await cache.get("key-a", stagedFactory("a", { cleanup: cleanups[0] }));
    await cache.disposeAll();
    for (const cleanup of cleanups) {
      expect(cleanup).toHaveBeenCalledTimes(1);
    }
  });

  it("surfaces cleanup failures from disposeAll", async () => {
    const cache = createUnitStageCache(2);
    const failure = new Error("rm failed");
    await cache.get(
      "key-a",
      stagedFactory("a", {
        cleanup: () => Promise.reject(failure)
      })
    );
    await expect(cache.disposeAll()).rejects.toThrow(
      "Could not remove every private YUV spool"
    );
  });
});
