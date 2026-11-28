import { scaleAnimationNearest } from "./scale.ts";
import type { Animation, IntegerScale, ScaledAnimation } from "./types.ts";

export const MAX_GIF_CANVAS_PIXELS = 4_000_000;
export const MAX_GIF_TOTAL_FRAME_PIXELS = 64_000_000;
export const MAX_GIF_FRAMES = 10_000;
export const MAX_GIF_BYTES = 256 * 1024 * 1024;

export interface GifFrameTiming {
  index: number;
  id?: string;
  sourceDurationMs: number;
  encodedDurationMs: number;
  quantizationErrorMs: number;
  x: number;
  y: number;
  width: number;
  height: number;
  sourcePlacement: { x: number; y: number; width: number; height: number };
}
export interface GifEncoding {
  bytes: Uint8Array;
  width: number;
  height: number;
  frameCount: number;
  sourceDurationMs: number;
  encodedDurationMs: number;
  timing: GifFrameTiming[];
  warnings: string[];
}

interface PreparedFrame {
  indices: Uint8Array;
  palette: Uint8Array;
  tableBits: number;
  transparent: boolean;
  delayCentiseconds: number;
}
interface Timing { delays: number[]; sourceTotalMs: number; encodedTotalMs: number; }

function positiveInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(label + " must be a positive safe integer");
}
function little16(value: number): Uint8Array {
  return Uint8Array.of(value & 255, (value >>> 8) & 255);
}
function ascii(value: string): Uint8Array {
  return Uint8Array.from([...value], character => character.charCodeAt(0));
}
function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  if (!Number.isSafeInteger(total) || total > MAX_GIF_BYTES) {
    throw new RangeError("GIF output exceeds MAX_GIF_BYTES (" + MAX_GIF_BYTES + ")");
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) { output.set(part, offset); offset += part.length; }
  return output;
}
function timingFor(animation: ScaledAnimation): Timing {
  let elapsed = 0;
  let previousCentiseconds = 0;
  const delays: number[] = [];
  for (const [index, frame] of animation.frames.entries()) {
    positiveInteger(frame.durationMs, "frame " + index + ".durationMs");
    elapsed += frame.durationMs;
    if (!Number.isSafeInteger(elapsed)) throw new RangeError("animation total duration exceeds safe integer range");
    // GIF stores delay in 10 ms centiseconds. Quantize cumulative boundaries,
    // not each frame independently, so rounding error does not accumulate.
    const boundary = Math.round(elapsed / 10);
    const delay = boundary - previousCentiseconds;
    if (delay < 1) {
      throw new RangeError("frame " + index + " is too short for GIF's 10 ms timing resolution");
    }
    if (delay > 65_535) {
      throw new RangeError("frame " + index + " exceeds GIF's 655,350 ms per-frame delay limit");
    }
    delays.push(delay);
    previousCentiseconds = boundary;
  }
  return { delays, sourceTotalMs: elapsed, encodedTotalMs: previousCentiseconds * 10 };
}
function paletteTable(colors: number[], transparent: boolean): { bytes: Uint8Array; bits: number } {
  const entries = colors.length + (transparent ? 1 : 0);
  const size = Math.max(2, 2 ** Math.ceil(Math.log2(Math.max(2, entries))));
  const bits = Math.log2(size);
  const table = new Uint8Array(size * 3);
  let offset = transparent ? 3 : 0; // palette index zero is reserved for transparency.
  for (const color of colors) {
    table[offset++] = (color >>> 16) & 255;
    table[offset++] = (color >>> 8) & 255;
    table[offset++] = color & 255;
  }
  return { bytes: table, bits };
}
function prepareFrame(
  frame: ScaledAnimation["frames"][number],
  canvasWidth: number,
  canvasHeight: number,
  animationHasTransparency: boolean,
  delayCentiseconds: number,
  frameIndex: number,
): PreparedFrame {
  const raster = frame.raster;
  if (raster.format !== "rgba8") {
    throw new TypeError("frame " + frameIndex + " must be rgba8; indexed palette conversion belongs to the extractor");
  }
  if (raster.mask !== undefined) {
    throw new TypeError("frame " + frameIndex + " has a primary mask with undefined compositing semantics");
  }
  if (frame.x < 0 || frame.y < 0 ||
      frame.x + raster.width > canvasWidth || frame.y + raster.height > canvasHeight) {
    throw new RangeError("frame " + frameIndex + " extends outside the animation canvas; clipping is not implicit");
  }

  const colors: number[] = [];
  const colorIndices = new Map<number, number>();
  let frameHasTransparency = frame.x !== 0 || frame.y !== 0 ||
    raster.width !== canvasWidth || raster.height !== canvasHeight;

  for (let pixel = 0; pixel < raster.width * raster.height; pixel++) {
    const offset = pixel * 4;
    const alpha = raster.pixels[offset + 3]!;
    if (alpha === 0) {
      frameHasTransparency = true;
      continue;
    }
    if (alpha !== 255) {
      throw new TypeError("frame " + frameIndex + " contains partial alpha; GIF supports binary transparency only");
    }
    const color = (raster.pixels[offset]! << 16) |
      (raster.pixels[offset + 1]! << 8) | raster.pixels[offset + 2]!;
    if (!colorIndices.has(color)) {
      colorIndices.set(color, colors.length);
      colors.push(color);
    }
  }
  if (frameHasTransparency && !animationHasTransparency) {
    throw new Error("internal GIF transparency preflight mismatch");
  }
  const limit = animationHasTransparency ? 255 : 256;
  if (colors.length > limit) {
    throw new RangeError("frame " + frameIndex + " has " + colors.length +
      " opaque colors; GIF supports at most " + limit +
      (animationHasTransparency ? " plus transparency" : " without transparency"));
  }

  const { bytes: palette, bits: tableBits } = paletteTable(colors, animationHasTransparency);
  const indices = new Uint8Array(canvasWidth * canvasHeight);
  const base = animationHasTransparency ? 1 : 0;
  for (let y = 0; y < raster.height; y++) {
    for (let x = 0; x < raster.width; x++) {
      const source = (y * raster.width + x) * 4;
      const destination = (frame.y + y) * canvasWidth + frame.x + x;
      if (raster.pixels[source + 3] === 0) {
        indices[destination] = 0;
      } else {
        const color = (raster.pixels[source]! << 16) |
          (raster.pixels[source + 1]! << 8) | raster.pixels[source + 2]!;
        indices[destination] = colorIndices.get(color)! + base;
      }
    }
  }
  return { indices, palette, tableBits, transparent: animationHasTransparency, delayCentiseconds };
}

function lzw(indices: Uint8Array, minimumCodeSize: number): Uint8Array {
  const minSize = Math.max(2, minimumCodeSize);
  const clearCode = 1 << minSize;
  const endCode = clearCode + 1;
  const dictionary = new Map<number, number>();
  const output: number[] = [];
  let codeSize = minSize + 1;
  let nextCode = endCode + 1;
  let bitBuffer = 0;
  let bitCount = 0;

  const writeCode = (code: number): void => {
    bitBuffer |= code << bitCount;
    bitCount += codeSize;
    while (bitCount >= 8) {
      output.push(bitBuffer & 255);
      bitBuffer >>>= 8;
      bitCount -= 8;
    }
  };

  writeCode(clearCode);
  let prefix = indices[0]!;
  for (let i = 1; i < indices.length; i++) {
    const symbol = indices[i]!;
    const key = prefix * 256 + symbol;
    const found = dictionary.get(key);
    if (found !== undefined) {
      prefix = found;
      continue;
    }
    writeCode(prefix);
    if (nextCode < 4096) {
      dictionary.set(key, nextCode++);
      if (nextCode > (1 << codeSize) && codeSize < 12) codeSize++;
    } else {
      writeCode(clearCode);
      dictionary.clear();
      codeSize = minSize + 1;
      nextCode = endCode + 1;
    }
    prefix = symbol;
  }
  writeCode(prefix);
  writeCode(endCode);
  if (bitCount > 0) output.push(bitBuffer & 255);
  return Uint8Array.from(output);
}

function subBlocks(data: Uint8Array): Uint8Array[] {
  const blocks: Uint8Array[] = [];
  for (let offset = 0; offset < data.length; offset += 255) {
    const size = Math.min(255, data.length - offset);
    blocks.push(Uint8Array.of(size), data.subarray(offset, offset + size));
  }
  blocks.push(Uint8Array.of(0));
  return blocks;
}

function gifBytes(
  width: number, height: number, frames: PreparedFrame[],
): Uint8Array {
  const globalBackground = Uint8Array.of(0, 0, 0, 0, 0, 0);
  const parts: Uint8Array[] = [
    ascii("GIF89a"),
    little16(width), little16(height),
    // Global two-entry table. Index zero is the logical transparent background.
    Uint8Array.of(0xf0, 0, 0),
    globalBackground,
    // Infinite loop extension.
    Uint8Array.of(0x21, 0xff, 0x0b),
    ascii("NETSCAPE2.0"),
    Uint8Array.of(0x03, 0x01, 0x00, 0x00, 0x00),
  ];
  for (const frame of frames) {
    const packedControl = (2 << 2) | (frame.transparent ? 1 : 0); // restore to background.
    parts.push(
      Uint8Array.of(0x21, 0xf9, 0x04, packedControl),
      little16(frame.delayCentiseconds),
      Uint8Array.of(0, 0), // transparent index zero; block terminator.
      Uint8Array.of(0x2c),
      little16(0), little16(0), little16(width), little16(height),
      Uint8Array.of(0x80 | (frame.tableBits - 1)), // per-frame local color table.
      frame.palette,
      Uint8Array.of(Math.max(2, frame.tableBits)),
      ...subBlocks(lzw(frame.indices, frame.tableBits)),
    );
  }
  parts.push(Uint8Array.of(0x3b));
  return concat(parts);
}

/**
 * Encode a game-independent BigR animation as GIF89a.
 *
 * Timing is represented in GIF's 10 ms units using cumulative-boundary
 * rounding. No frame is deduplicated or assigned an inferred duration.
 * RGBA alpha must be binary; palette conversion, mask interpretation,
 * clipping and compositing between successive source frames are not guessed.
 */
export function encodeAnimationGif(
  source: Animation,
  scale: IntegerScale = { x: 1 },
): GifEncoding {
  const animation = scaleAnimationNearest(source, scale);
  positiveInteger(animation.canvas.width, "animation.canvas.width");
  positiveInteger(animation.canvas.height, "animation.canvas.height");
  if (animation.canvas.width > 65_535 || animation.canvas.height > 65_535) {
    throw new RangeError("GIF canvas dimensions cannot exceed 65,535 pixels per axis");
  }
  const canvasPixels = animation.canvas.width * animation.canvas.height;
  if (canvasPixels > MAX_GIF_CANVAS_PIXELS) {
    throw new RangeError("GIF canvas exceeds MAX_GIF_CANVAS_PIXELS (" + MAX_GIF_CANVAS_PIXELS + ")");
  }
  if (animation.frames.length > MAX_GIF_FRAMES) {
    throw new RangeError("GIF exceeds MAX_GIF_FRAMES (" + MAX_GIF_FRAMES + ")");
  }
  const totalFramePixels = canvasPixels * animation.frames.length;
  if (!Number.isSafeInteger(totalFramePixels) || totalFramePixels > MAX_GIF_TOTAL_FRAME_PIXELS) {
    throw new RangeError("GIF total frame pixels exceed MAX_GIF_TOTAL_FRAME_PIXELS (" +
      MAX_GIF_TOTAL_FRAME_PIXELS + ")");
  }
  const timing = timingFor(animation);
  // Determine transparency across the whole animation so every frame reserves
  // the same logical transparent background index, including disposal frames.
  let animationHasTransparency = false;
  for (const frame of animation.frames) {
    if (frame.x !== 0 || frame.y !== 0 ||
        frame.raster.width !== animation.canvas.width ||
        frame.raster.height !== animation.canvas.height) animationHasTransparency = true;
    if (frame.raster.format !== "rgba8") {
      throw new TypeError("all GIF animation frames must be rgba8");
    }
    if (frame.raster.mask !== undefined) {
      throw new TypeError("primary masks cannot be interpreted as GIF alpha");
    }
    for (let offset = 3; offset < frame.raster.pixels.length; offset += 4) {
      const alpha = frame.raster.pixels[offset]!;
      if (alpha !== 0 && alpha !== 255) {
        throw new TypeError("GIF supports only alpha values 0 and 255; partial alpha requires an explicit matte");
      }
      if (alpha === 0) animationHasTransparency = true;
    }
  }
  const prepared: PreparedFrame[] = [];
  const warnings = new Set<string>();
  for (const [index, frame] of animation.frames.entries()) {
    if (frame.raster.evidenceMasks && Object.keys(frame.raster.evidenceMasks).length) {
      warnings.add("Evidence masks were validated but not composited into GIF frames");
    }
    prepared.push(prepareFrame(
      frame, animation.canvas.width, animation.canvas.height,
      animationHasTransparency, timing.delays[index]!, index,
    ));
  }
  const bytes = gifBytes(animation.canvas.width, animation.canvas.height, prepared);
  const timingRows: GifFrameTiming[] = animation.frames.map((frame, index) => {
    const encodedDurationMs = timing.delays[index]! * 10;
    return {
      index,
      ...(frame.id === undefined ? {} : { id: frame.id }),
      sourceDurationMs: frame.durationMs,
      encodedDurationMs,
      quantizationErrorMs: encodedDurationMs - frame.durationMs,
      x: frame.x, y: frame.y, width: frame.raster.width, height: frame.raster.height,
      sourcePlacement: { ...frame.sourcePlacement },
    };
  });
  return {
    bytes,
    width: animation.canvas.width,
    height: animation.canvas.height,
    frameCount: animation.frames.length,
    sourceDurationMs: timing.sourceTotalMs,
    encodedDurationMs: timing.encodedTotalMs,
    timing: timingRows,
    warnings: [...warnings],
  };
}
