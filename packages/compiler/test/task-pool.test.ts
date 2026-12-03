import { describe, expect, it } from "vitest";

import { CompilerError } from "../src/diagnostics.js";
import {
  createTaskPool,
  resolveConcurrency
} from "../src/compile/task-pool.js";

describe("bounded task pool", () => {
  it("never exceeds the concurrency limit", async () => {
    const pool = createTaskPool(2);
    let active = 0;
    let peak = 0;
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        pool.schedule(async () => {
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((resolve) => setTimeout(resolve, 5));
          active -= 1;
          return index;
        })
      )
    );
    expect(peak).toBe(2);
    expect(results).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  it("runs queued tasks in FIFO order", async () => {
    const pool = createTaskPool(1);
    const order: number[] = [];
    await Promise.all(
      Array.from({ length: 5 }, (_, index) =>
        pool.schedule(async () => {
          order.push(index);
        })
      )
    );
    expect(order).toEqual([0, 1, 2, 3, 4]);
  });

  it("propagates task rejection without stalling the queue", async () => {
    const pool = createTaskPool(1);
    const failure = new Error("task failed");
    const results = await Promise.allSettled([
      pool.schedule(() => Promise.reject(failure)),
      pool.schedule(() => Promise.resolve("second"))
    ]);
    expect(results[0]).toMatchObject({ status: "rejected", reason: failure });
    expect(results[1]).toMatchObject({ status: "fulfilled", value: "second" });
  });

  it("rejects non-positive concurrency", () => {
    for (const concurrency of [0, -1, 1.5, Number.NaN]) {
      expect(() => createTaskPool(concurrency)).toThrow(CompilerError);
    }
  });
});

describe("resolveConcurrency", () => {
  it("returns the fallback for absent, blank, or invalid overrides", () => {
    expect(resolveConcurrency(undefined, 3)).toBe(3);
    expect(resolveConcurrency("  ", 3)).toBe(3);
    expect(resolveConcurrency("abc", 3)).toBe(3);
    expect(resolveConcurrency("0", 3)).toBe(3);
    expect(resolveConcurrency("-2", 3)).toBe(3);
  });

  it("parses valid positive overrides", () => {
    expect(resolveConcurrency("1", 3)).toBe(1);
    expect(resolveConcurrency("8", 3)).toBe(8);
  });
});
