import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseFrontIndex } from "@pixel-point/aval-format";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { compileProjectFile } from "../src/compile/project-compiler.js";
import { encodeCanonicalRgbaPng } from "../src/compile/png.js";

const HAS_H264 = hasEncoder("libx264");
const HAS_H265 = hasEncoder("libx265");

describe.skipIf(!(HAS_H264 && HAS_H265))(
  "parallel codec lanes with shared unit staging",
  () => {
    let directory = "";
    let projectPath = "";
    let outputPath = "";

    beforeAll(async () => {
      directory = await mkdtemp(join(tmpdir(), "aval-parallel-lanes-"));
      projectPath = join(directory, "motion.json");
      outputPath = join(directory, "motion");
      const framesPath = join(directory, "frames");
      await mkdir(framesPath);
      for (let frame = 0; frame < 6; frame += 1) {
        const rgba = new Uint8Array(64 * 32 * 4);
        for (let pixel = 0; pixel < 64 * 32; pixel += 1) {
          const offset = pixel * 4;
          rgba[offset] = 16 + frame * 32;
          rgba[offset + 1] = (pixel + frame * 7) & 0xff;
          rgba[offset + 2] = 224 - frame * 24;
          rgba[offset + 3] = 255;
        }
        await writeFile(
          join(framesPath, `frame-${String(frame).padStart(4, "0")}.png`),
          encodeCanonicalRgbaPng({ width: 64, height: 32, rgba })
        );
      }
      await writeFile(projectPath, JSON.stringify({
        projectVersion: "1.0",
        alpha: "opaque",
        canvas: {
          width: 64,
          height: 32,
          fit: "contain",
          pixelAspect: [1, 1],
          colorSpace: "srgb"
        },
        frameRate: { numerator: 6, denominator: 1 },
        sources: [{
          id: "render",
          type: "png-sequence",
          directory: "frames",
          prefix: "frame-",
          digits: 4,
          suffix: ".png",
          firstNumber: 0,
          frameCount: 6
        }],
        encodings: [
          {
            codec: "h264",
            preset: "veryfast",
            renditions: [{ id: "video.main", width: 64, height: "auto", crf: 30 }]
          },
          {
            codec: "h265",
            preset: "ultrafast",
            threads: 4,
            renditions: [{ id: "video.main", width: 64, height: "auto", crf: 32 }]
          }
        ],
        units: [{
          id: "idle.body",
          kind: "body",
          source: "render",
          range: [0, 6],
          playback: "finite",
          ports: []
        }],
        initialState: "idle",
        states: [{ id: "idle", bodyUnit: "idle.body" }],
        edges: [],
        bindings: []
      }, null, 2));
    });

    afterAll(async () => {
      if (directory !== "") await rm(directory, { recursive: true, force: true });
    });

    it("publishes every codec asset from concurrent lanes", async () => {
      const result = await compileProjectFile({ projectPath, outputPath });
      expect(result.assets.map(({ codec }) => codec)).toEqual(["h264", "h265"]);
      for (const codec of ["h264", "h265"]) {
        const assetBytes = new Uint8Array(
          await readFile(join(outputPath, `${codec}.avl`))
        );
        expect(parseFrontIndex(assetBytes).manifest).toMatchObject({
          formatVersion: "1.1",
          codec
        });
      }
    });

    it("produces byte-identical h264 output across repeated compiles", async () => {
      const first = await compileProjectFile({
        projectPath,
        outputPath: join(directory, "run-a")
      });
      const second = await compileProjectFile({
        projectPath,
        outputPath: join(directory, "run-b")
      });
      const assetA = first.assets.find(({ codec }) => codec === "h264");
      const assetB = second.assets.find(({ codec }) => codec === "h264");
      expect(assetA?.bytes).toEqual(assetB?.bytes);
    });
  }
);

function hasEncoder(name: string): boolean {
  const result = spawnSync("ffmpeg", ["-hide_banner", "-encoders"], {
    encoding: "utf8"
  });
  return result.status === 0 && result.stdout.includes(name);
}
