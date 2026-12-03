import { CompilerError } from "../diagnostics.js";

/**
 * Bounded FIFO executor for independent async tasks. Tasks scheduled beyond
 * the concurrency limit queue in order and start as running tasks settle.
 */
export interface TaskPool {
  readonly concurrency: number;
  schedule<T>(task: () => Promise<T>): Promise<T>;
}

/** Create a FIFO task pool that runs at most `concurrency` tasks at once. */
export function createTaskPool(concurrency: number): Readonly<TaskPool> {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new CompilerError(
      "INPUT_INVALID",
      "Task pool concurrency must be a positive integer"
    );
  }
  let active = 0;
  const queue: (() => void)[] = [];
  const schedule = <T>(task: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const run = (): void => {
        active += 1;
        task()
          .then(resolve, reject)
          .finally(() => {
            active -= 1;
            const next = queue.shift();
            if (next !== undefined) {
              next();
            }
          });
      };
      if (active < concurrency) {
        run();
      } else {
        queue.push(run);
      }
    });
  return Object.freeze({ concurrency, schedule });
}

/** Parse an optional env-provided concurrency override with a safe default. */
export function resolveConcurrency(
  override: string | undefined,
  fallback: number
): number {
  if (override === undefined || override.trim() === "") {
    return fallback;
  }
  const parsed = Number.parseInt(override, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return fallback;
  }
  return parsed;
}
