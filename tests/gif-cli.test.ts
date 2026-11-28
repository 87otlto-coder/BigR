import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalManifestJson, packageAsset } from "../src/index.ts";
import type { Animation, SourceAsset } from "../src/index.ts";

const CLI = "bin/bigr-export.mjs";
type Run = { status: number | null; stdout: string; stderr: string };
function run(...args: string[]): Run {
  const response = spawnSync(process.execPath, [CLI, ...args], { cwd: process.cwd(), encoding: "utf8" });
  if (response.error) throw response.error;
  return response;
}
function json(text: string): Record<string, any> { return JSON.parse(text); }
async function fixture(parent: string, animation: Animation, id = "synthetic_animation"): Promise<string> {
  const dir = join(parent, "package");
  mkdirSync(join(dir, "data"), { recursive: true });
  const pkg = await packageAsset({ kind: "animation", animation }, id);
  writeFileSync(join(dir, "manifest.json"), canonicalManifestJson(pkg.manifest));
  for (const [filename, bytes] of Object.entries(pkg.blobs)) writeFileSync(join(dir, filename), bytes);
  return dir;
}
function rgba(width: number, height: number, pixels: number[]): Animation["frames"][number]["raster"] {
  return { width, height, format: "rgba8", pixels: Uint8Array.from(pixels) };
}
function animation(frames: Animation["frames"], width = 2, height = 1): Animation {
  return { canvas: { width, height }, frames, provenance: { source: "synthetic-test-only" } };
}
function read16(data: Uint8Array, offset: number): number {
  return data[offset]! | (data[offset + 1]! << 8);
}
function decodeLzw(data: Uint8Array, minimumCodeSize: number): number[] {
  const min = Math.max(2, minimumCodeSize);
  const clear = 1 << min;
  const end = clear + 1;
  let codeSize = min + 1;
  let next = end + 1;
  let bit = 0;
  let dictionary: number[][] = [];
  const reset = () => {
    dictionary = Array.from({ length: clear }, (_, index) => [index]);
    codeSize = min + 1;
    next = end + 1;
  };
  const readCode = () => {
    let value = 0;
    for (let i = 0; i < codeSize; i++) {
      const at = bit + i;
      value |= (((data[at >> 3] ?? 0) >> (at & 7)) & 1) << i;
    }
    bit += codeSize;
    return value;
  };
  reset();
  const output: number[] = [];
  let previous: number[] | undefined;
  while (bit + codeSize <= data.length * 8) {
    const code = readCode();
    if (code === clear) {
      reset();
      previous = undefined;
      continue;
    }
    if (code === end) break;
    let entry: number[];
    if (dictionary[code] !== undefined) entry = dictionary[code]!;
    else if (code === next && previous !== undefined) entry = [...previous, previous[0]!];
    else throw new Error("Invalid GIF LZW code " + code);
    output.push(...entry);
    if (previous !== undefined && next < 4096) {
      dictionary[next++] = [...previous, entry[0]!];
      if (next === (1 << codeSize) && codeSize < 12) codeSize++;
    }
    previous = entry;
  }
  return output;
}
interface DecodedFrame {
  delayCentiseconds: number;
  disposal: number;
  transparent: boolean;
  width: number;
  height: number;
  rgba: Uint8Array;
}
function decodeGif(bytes: Uint8Array): { width: number; height: number; frames: DecodedFrame[]; loop: boolean } {
  assert.equal(new TextDecoder().decode(bytes.subarray(0, 6)), "GIF89a");
  const width = read16(bytes, 6), height = read16(bytes, 8);
  const screenPacked = bytes[10]!;
  let offset = 13;
  if (screenPacked & 0x80) offset += 3 * (1 << ((screenPacked & 7) + 1));
  let gce = { delay: 0, disposal: 0, transparent: false, index: 0 };
  let loop = false;
  const frames: DecodedFrame[] = [];
  while (offset < bytes.length) {
    const marker = bytes[offset++]!;
    if (marker === 0x3b) break;
    if (marker === 0x21) {
      const label = bytes[offset++]!;
      if (label === 0xf9) {
        assert.equal(bytes[offset++], 4);
        const packed = bytes[offset++]!;
        const delay = read16(bytes, offset); offset += 2;
        const index = bytes[offset++]!;
        assert.equal(bytes[offset++], 0);
        gce = { delay, disposal: (packed >> 2) & 7, transparent: (packed & 1) !== 0, index };
      } else {
        let blocks: number[] = [];
        while (true) {
          const size = bytes[offset++]!;
          if (size === 0) break;
          blocks.push(...bytes.subarray(offset, offset + size));
          offset += size;
        }
        if (label === 0xff && new TextDecoder().decode(Uint8Array.from(blocks)).includes("NETSCAPE2.0")) {
          loop = true;
        }
      }
      continue;
    }
    assert.equal(marker, 0x2c, "unexpected GIF block");
    const left = read16(bytes, offset), top = read16(bytes, offset + 2);
    const frameWidth = read16(bytes, offset + 4), frameHeight = read16(bytes, offset + 6);
    const packed = bytes[offset + 8]!; offset += 9;
    let palette: Uint8Array;
    if (packed & 0x80) {
      const size = 3 * (1 << ((packed & 7) + 1));
      palette = bytes.subarray(offset, offset + size);
      offset += size;
    } else throw new Error("Expected a local color table");
    const minCodeSize = bytes[offset++]!;
    const blocks: number[] = [];
    while (true) {
      const size = bytes[offset++]!;
      if (size === 0) break;
      blocks.push(...bytes.subarray(offset, offset + size));
      offset += size;
    }
    const indexes = decodeLzw(Uint8Array.from(blocks), minCodeSize);
    assert.equal(indexes.length, frameWidth * frameHeight);
    const rgbaBytes = new Uint8Array(frameWidth * frameHeight * 4);
    for (let i = 0; i < indexes.length; i++) {
      const index = indexes[i]!;
      const p = i * 4;
      if (gce.transparent && index === gce.index) {
        rgbaBytes[p + 3] = 0;
      } else {
        rgbaBytes[p] = palette[index * 3]!;
        rgbaBytes[p + 1] = palette[index * 3 + 1]!;
        rgbaBytes[p + 2] = palette[index * 3 + 2]!;
        rgbaBytes[p + 3] = 255;
      }
    }
    assert.equal(left, 0);
    assert.equal(top, 0);
    frames.push({
      delayCentiseconds: gce.delay, disposal: gce.disposal, transparent: gce.transparent,
      width: frameWidth, height: frameHeight, rgba: rgbaBytes,
    });
    gce = { delay: 0, disposal: 0, transparent: false, index: 0 };
  }
  return { width, height, frames, loop };
}

test("M2 capabilities advertise native GIF animation without removing M1 PNG", () => {
  const response = run("capabilities");
  assert.equal(response.status, 0, response.stderr);
  const info = json(response.stdout);
  assert.deepEqual(info.render.supportedKinds, ["raster", "animation"]);
  assert.deepEqual(info.render.outputFormats, ["png", "gif"]);
  assert.equal(info.render.animation.timingResolutionMs, 10);
  assert.equal(info.render.animation.alpha, "only 0 or 255; partial alpha is rejected");
  assert.ok(info.unavailable.includes("audio"));
});

test("M2 exports ordered RGBA frames, binary transparency and cumulative source timing", async () => {
  const parent = mkdtempSync(join(tmpdir(), "bigr-m2-gif-"));
  try {
    const source = animation([
      { x: 0, y: 0, durationMs: 15, id: "red-green-a", raster: rgba(2, 1, [255, 0, 0, 255, 0, 255, 0, 255]) },
      { x: 0, y: 0, durationMs: 15, id: "blue-transparent-b", raster: rgba(2, 1, [0, 0, 255, 255, 0, 0, 0, 0]) },
      { x: 0, y: 0, durationMs: 15, id: "red-green-a-repeat", raster: rgba(2, 1, [255, 0, 0, 255, 0, 255, 0, 255]) },
      { x: 0, y: 0, durationMs: 15, id: "blue-transparent-b-repeat", raster: rgba(2, 1, [0, 0, 255, 255, 0, 0, 0, 0]) },
    ]);
    const input = await fixture(parent, source);
    const validation = run("validate", "--input", input);
    assert.equal(validation.status, 0, validation.stderr);
    assert.equal(json(validation.stdout).kind, "animation");
    assert.equal(json(validation.stdout).pngRenderable, false);
    const output = join(parent, "gif");
    const rendered = run("render", "--input", input, "--output", output, "--format", "gif");
    assert.equal(rendered.status, 0, rendered.stderr);
    const result = json(rendered.stdout);
    assert.equal(result.output.format, "gif");
    assert.deepEqual([result.output.width, result.output.height], [2, 1]);
    assert.equal(result.output.frameCount, 4);
    assert.equal(result.animation.sourceDurationMs, 60);
    assert.equal(result.animation.encodedDurationMs, 60);
    assert.deepEqual(result.animation.frames.map((f: any) => f.encodedDurationMs), [20, 10, 20, 10]);
    assert.deepEqual(result.animation.frames.map((f: any) => f.id), [
      "red-green-a", "blue-transparent-b", "red-green-a-repeat", "blue-transparent-b-repeat",
    ]);
    const gif = decodeGif(readFileSync(join(output, "animation.gif")));
    assert.equal(gif.loop, true);
    assert.deepEqual([gif.width, gif.height], [2, 1]);
    assert.equal(gif.frames.length, 4);
    assert.deepEqual(gif.frames.map(f => f.delayCentiseconds), [2, 1, 2, 1]);
    assert.ok(gif.frames.every(f => f.disposal === 2 && f.transparent));
    assert.deepEqual([...gif.frames[0]!.rgba], [255, 0, 0, 255, 0, 255, 0, 255]);
    assert.deepEqual([...gif.frames[1]!.rgba], [0, 0, 255, 255, 0, 0, 0, 0]);
    assert.deepEqual(gif.frames[0]!.rgba, gif.frames[2]!.rgba);
    assert.deepEqual(gif.frames[1]!.rgba, gif.frames[3]!.rgba);
    const repeated = join(parent, "gif-repeat");
    const repeatResult = run("render", "--input", input, "--output", repeated, "--format", "gif");
    assert.equal(repeatResult.status, 0, repeatResult.stderr);
    assert.deepEqual(readFileSync(join(repeated, "animation.gif")), readFileSync(join(output, "animation.gif")));
    assert.deepEqual(readFileSync(join(repeated, "result.json")), readFileSync(join(output, "result.json")));
    assert.deepEqual(readdirSync(output).sort(), ["animation.gif", "result.json"]);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("M2 applies uniform nearest scaling to the canvas and frame placement", async () => {
  const parent = mkdtempSync(join(tmpdir(), "bigr-m2-scale-"));
  try {
    const source = animation([
      { x: 1, y: 0, durationMs: 40, raster: rgba(1, 1, [20, 40, 60, 255]) },
    ]);
    const input = await fixture(parent, source);
    const output = join(parent, "scaled");
    const rendered = run("render", "--input", input, "--output", output, "--format", "gif", "--scale", "4");
    assert.equal(rendered.status, 0, rendered.stderr);
    const gif = decodeGif(readFileSync(join(output, "animation.gif")));
    assert.deepEqual([gif.width, gif.height], [8, 4]);
    assert.equal(gif.frames.length, 1);
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 8; x++) {
        const p = (y * 8 + x) * 4;
        if (x >= 4) assert.deepEqual([...gif.frames[0]!.rgba.subarray(p, p + 4)], [20, 40, 60, 255]);
        else assert.deepEqual([...gif.frames[0]!.rgba.subarray(p, p + 4)], [0, 0, 0, 0]);
      }
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("M2 preserves a full 256-color opaque frame and grows the GIF LZW dictionary", async () => {
  const parent = mkdtempSync(join(tmpdir(), "bigr-m2-lzw-"));
  try {
    const pixels: number[] = [];
    for (let i = 0; i < 256; i++) pixels.push(i, 255 - i, (i * 17) & 255, 255);
    const source = animation([
      { x: 0, y: 0, durationMs: 100, raster: rgba(16, 16, pixels) },
    ], 16, 16);
    const input = await fixture(parent, source);
    const output = join(parent, "colors");
    const rendered = run("render", "--input", input, "--output", output, "--format", "gif");
    assert.equal(rendered.status, 0, rendered.stderr);
    const gif = decodeGif(readFileSync(join(output, "animation.gif")));
    assert.equal(gif.frames.length, 1);
    assert.deepEqual([...gif.frames[0]!.rgba], pixels);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("M2 refuses partial alpha, masks, indexed frames, excess colors, clipping and unrepresentable timing", async () => {
  const invalid: Array<[string, Animation]> = [
    ["partial alpha", animation([{ x: 0, y: 0, durationMs: 20, raster: rgba(1, 1, [1, 2, 3, 128]) }], 1, 1)],
    ["indexed", animation([{ x: 0, y: 0, durationMs: 20, raster: { width: 1, height: 1, format: "indexed8", pixels: Uint8Array.of(0) } }], 1, 1)],
    ["clipping", animation([{ x: 1, y: 0, durationMs: 20, raster: rgba(2, 1, [1, 2, 3, 255, 4, 5, 6, 255]) }], 2, 1)],
    ["sub-centisecond", animation([{ x: 0, y: 0, durationMs: 4, raster: rgba(1, 1, [1, 2, 3, 255]) }], 1, 1)],
    ["long delay", animation([{ x: 0, y: 0, durationMs: 655360, raster: rgba(1, 1, [1, 2, 3, 255]) }], 1, 1)],
  ];
  const parent = mkdtempSync(join(tmpdir(), "bigr-m2-reject-"));
  try {
    for (const [label, source] of invalid) {
      const caseDir = join(parent, label.replaceAll(" ", "-"));
      mkdirSync(caseDir);
      const input = await fixture(caseDir, source);
      const output = join(caseDir, "output");
      const rendered = run("render", "--input", input, "--output", output, "--format", "gif");
      assert.equal(rendered.status, 3, label + ": " + rendered.stderr);
      assert.equal(json(rendered.stderr).error.code, "UNSUPPORTED_FEATURE");
      assert.equal(readdirSync(caseDir).includes("output"), false);
    }
    const maskParent = join(parent, "mask");
    mkdirSync(maskParent);
    const maskAnimation = animation([{
      x: 0, y: 0, durationMs: 20,
      raster: { ...rgba(1, 1, [1, 2, 3, 255]), mask: Uint8Array.of(255) },
    }], 1, 1);
    const maskInput = await fixture(maskParent, maskAnimation);
    const maskOutput = join(maskParent, "output");
    const maskResult = run("render", "--input", maskInput, "--output", maskOutput, "--format", "gif");
    assert.equal(maskResult.status, 3);
    assert.match(json(maskResult.stderr).error.message, /primary mask/i);
    const colorParent = join(parent, "257-colors");
    mkdirSync(colorParent);
    const colors: number[] = [];
    for (let i = 0; i < 257; i++) colors.push(i & 255, (i >> 8) & 255, (i * 3) & 255, 255);
    const colorInput = await fixture(colorParent, animation([
      { x: 0, y: 0, durationMs: 20, raster: rgba(257, 1, colors) },
    ], 257, 1));
    const colorOutput = join(colorParent, "output");
    const colorResult = run("render", "--input", colorInput, "--output", colorOutput, "--format", "gif");
    assert.equal(colorResult.status, 3);
    assert.match(json(colorResult.stderr).error.message, /opaque colors/);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("M2 rejects GIF for raster packages and keeps PNG default behaviour", async () => {
  const parent = mkdtempSync(join(tmpdir(), "bigr-m2-compat-"));
  try {
    const source: SourceAsset = {
      kind: "raster",
      raster: { width: 1, height: 1, format: "rgba8", pixels: Uint8Array.from([9, 8, 7, 255]) },
    };
    const dir = join(parent, "package");
    mkdirSync(join(dir, "data"), { recursive: true });
    const pkg = await packageAsset(source, "synthetic_raster");
    writeFileSync(join(dir, "manifest.json"), canonicalManifestJson(pkg.manifest));
    for (const [name, bytes] of Object.entries(pkg.blobs)) writeFileSync(join(dir, name), bytes);
    const gifOut = join(parent, "gif");
    const wrong = run("render", "--input", dir, "--output", gifOut, "--format", "gif");
    assert.equal(wrong.status, 3);
    assert.equal(json(wrong.stderr).error.code, "UNSUPPORTED_FEATURE");
    const pngOut = join(parent, "png");
    const png = run("render", "--input", dir, "--output", pngOut);
    assert.equal(png.status, 0, png.stderr);
    assert.ok(readFileSync(join(pngOut, "image.png")).length > 0);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
