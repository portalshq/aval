# Compiler

The CLI supports `compile`, `dev`, `inspect`, `validate`, and `unpack`.
Project schema `1.0` produces one wire-format `1.1` file per requested codec.

```sh
npx @pixel-point/aval-compiler compile motion.json --out dist/motion
npx @pixel-point/aval-compiler inspect dist/motion/av1.avl
npx @pixel-point/aval-compiler validate dist/motion/av1.avl
```

Inputs are strict JSON projects and author-sized video or PNG sequences. The
compiler normalizes timing, creates independently decodable video units,
validates exact geometry and alpha policy, and atomically publishes the whole
codec bundle. Packed-alpha renditions include a bounded witness verified by
decoding the exact emitted unit; compilation fails if the emitted pixels cannot
support that proof. An
AVAL contains no embedded poster, static image, or host fallback bytes.
Build reports record the resolved FFmpeg/FFprobe fingerprints and quality
results. In explicit projects, visual-seam heuristic misses are reported for
review while author-selected source pixels remain unchanged. Temporary paths do
not enter compiled bytes.

## Parallel project compilation

Project compilation runs one lane per requested codec concurrently. Lanes share
the same in-flight unit extraction and YUV spool when the unit, rendition size,
derived geometry, and bit depth match. A codec that needs different padding or
alignment gets a separate spool. Spools remain available until all lanes finish
and are then cleaned up.

Frame staging runs the existing JavaScript RGBA16 composition and YUV conversion
functions in Node.js `worker_threads`; it does not substitute FFmpeg filters or
change the pixel math. Workers write each frame to its fixed offset in the spool,
so scheduling order does not change the staged bytes.

| Environment variable | Default | Controls |
| --- | --- | --- |
| `AVAL_STAGE_WORKERS` | `min(availableParallelism(), 8)` | Frame workers per unit, capped at frame count. `1` uses serial staging. |
| `AVAL_STAGE_CONCURRENCY` | `2` | Maximum distinct unit-stage jobs active across codec lanes. |

These limits apply to staging only: codec lanes and their FFmpeg encoders still
run concurrently. The two settings multiply the number of active staging
workers, and worker input frames are copied into transferable buffers. On a
memory-constrained host, lower both values, for example:

```sh
AVAL_STAGE_WORKERS=2 AVAL_STAGE_CONCURRENCY=1 \
  npx @pixel-point/aval-compiler compile motion.json --out dist/motion
```

This reduces staging parallelism but does not serialize codec lanes. Encoder
thread limits remain controlled by each encoding's project options.

On the same local machine and encoding settings, one 191-frame packed-alpha
unit compiled to AV1, VP9, H.265, and H.264 in 9m24s with the stock
`@pixel-point/aval-compiler@1.1.0` and 2m12s with parallel codec lanes, shared
staging, and worker-thread conversion (about 4.3x faster). All four output
`.avl` SHA-256 hashes matched. This is a single workload and machine-specific
measurement, not a general duration guarantee.

The focused regression tests are:

```sh
npx vitest run --config vitest.m9.config.ts \
  packages/compiler/test/task-pool.test.ts \
  packages/compiler/test/unit-stage-cache.test.ts \
  packages/compiler/test/video-yuv-spool.test.ts \
  packages/compiler/test/parallel-codec-lanes.test.ts
```

The codec-lane integration test requires FFmpeg with `libx264` and `libx265`;
it is skipped when either encoder is unavailable.

Project `1.0` renditions use CRF. H.264/H.265 expose allowlisted presets, VP9
exposes deadline/CPU controls, and AV1 exposes 8/10-bit, CPU, tile, row-MT, and
thread controls. Direct input requires `--codec` and lowers through the same
one-codec bundle pipeline; arbitrary FFmpeg arguments are not accepted.

New H.264 renditions are always 8-bit 4:2:0 Constrained Baseline and use the
canonical `avc1.42E0xx` codec string. The compiler selects the lowest supported
level that admits the macroblock dimensions, exact rational macroblock rate,
one-reference DPB, and the configured MaxBR/CPB limits. It applies the
compatibility restrictions after the requested preset: one reference, closed
GOPs, no B-pictures, CABAC, weighted prediction, or 8×8 transform, exact crop,
and BT.709 limited-range signalling. The selected level's MaxBR and CPB limits
are emitted as FFmpeg `-maxrate` and `-bufsize`; CRF 0 and renditions outside
the bounded level table fail compilation.

The current permanent compatibility rows are:

| Coded rendition | Frame rate | Emitted codec |
| --- | --- | --- |
| 48×112 | 30 fps | `avc1.42E00B` |
| 512×512 | 24 fps | `avc1.42E01E` |
| 640×368 | 24 fps | `avc1.42E01E` |
| 1280×720 | 24 fps | `avc1.42E01F` |

The format accepts only the compiler's Constrained Baseline H.264 profile.
High-profile declarations are rejected at the asset boundary.

See [preparing video and authoring states](compiler/authoring-video-and-states.md)
for accepted files, timing and alpha requirements, half-open ranges, a complete
multi-state project, exact no-downscale sizing behavior, and consumer code.

FFmpeg, FFprobe, libx264, libx265, libvpx-vp9, and libaom-av1 are caller-owned
tools. Codec patent/licensing obligations are not bundled or cleared by this
project. Use a reviewed local toolchain and obtain legal review for production
distribution.

See the [`motion.json` format and options](project/1.0.md) and
[wire format 1.1](format/1.1.md) for the exact authoring and payload contracts.
