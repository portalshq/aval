// Resolve hook for worker_threads running the TypeScript sources under
// --experimental-strip-types: the codebase's nodenext convention writes
// ".js" specifiers that mean the sibling ".ts" file in source trees.
// Loaded inside workers via --import only when the compiler itself runs
// from TypeScript (e.g. vitest); never used by the compiled dist.
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.endsWith(".js") && context.parentURL?.endsWith(".ts")) {
      const candidate = new URL(
        `${specifier.slice(0, -3)}.ts`,
        context.parentURL
      );
      if (existsSync(fileURLToPath(candidate))) {
        return next(candidate.href, context);
      }
    }
    return next(specifier, context);
  }
});
