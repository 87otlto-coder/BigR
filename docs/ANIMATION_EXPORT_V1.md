# BigR native animation export — M2

**Status:** Draft implementation on \`feat/m2-native-animation-gif\`, stacked on M1. This milestone adds a native GIF89a encoder to the external \`bigr.export.cli.v1\` adapter. It does not add audio, scene composition, indexed-palette conversion, video, or game-specific interpretation.

## Responsibility boundary

An extractor supplies a validated \`bigr.asset.v1\` animation package. The package already carries:

- Fixed canvas dimensions and optional original \`sourceCanvas\`.
- Ordered frames, including repeated A/B/A states.
- Per-frame RGBA raster, x/y placement and positive \`durationMs\`.
- Optional source placement, frame IDs and JSON metadata.
- Asset and animation provenance, plus SHA-256 payload evidence.

BigR preserves frame order and duration evidence. It does not infer missing frames, deduplicate repeated frames, derive game timing, run SCUMM scripts, animate actors, scroll cameras, cycle palettes, or composite game-specific layers.

## CLI

\`\`\`powershell
node .\\bin\\bigr-export.mjs capabilities
node .\\bin\\bigr-export.mjs validate --input "F:\\path\\to\\animation-package"
node .\\bin\\bigr-export.mjs render --input "F:\\path\\to\\animation-package" --output "F:\\path\\to\\NEW-gif" --format gif
node .\\bin\\bigr-export.mjs render --input "F:\\path\\to\\animation-package" --output "F:\\path\\to\\NEW-gif-4x" --format gif --scale 4
\`\`\`

\`--format png\` remains the default for backwards compatibility with M1 raster packages. \`--format gif\` requires an animation package. GIF output is \`animation.gif\` plus \`result.json\`; PNG output remains \`image.png\` plus \`result.json\`.

## Rendering model

- One input animation frame becomes one full-canvas GIF image descriptor.
- The frame raster is placed at its supplied x/y coordinate on a transparent fixed canvas.
- The same uniform positive integer nearest-neighbour scale applies to canvas, frame raster and placement.
- Frames outside the canvas are rejected; clipping is not implicit.
- Each GIF frame has its own local RGB color table. No cross-frame palette guessing or dithering occurs.
- At most 256 opaque RGB colors are accepted per frame when the animation has no transparency; at most 255 opaque colors plus the reserved transparent index when transparency is present.
- Alpha values must be exactly 0 or 255. Partial alpha is rejected because GIF cannot represent it without an explicit matte/compositing policy.
- Primary masks are rejected; evidence masks are validated and recorded as uncomposited warnings.
- Frames are emitted in source order and never deduplicated.
- GIF disposal is restore-to-background between full-canvas frames; the transparent background index is reserved consistently when transparency is present.

## Timing policy

The package stores positive integer \`durationMs\` per frame. GIF stores delays in centiseconds (10 ms).

BigR quantizes **cumulative timeline boundaries** to the nearest 10 ms, then stores the difference between adjacent quantized boundaries. This bounds accumulated rounding drift and preserves the rounded total duration. Example: four 15 ms source frames encode as 20, 10, 20, 10 ms (total 60 ms), rather than four independently rounded 20 ms delays (total 80 ms).

\`result.json\` records each original duration, encoded duration and quantization error, plus source and encoded total durations. No 30/60 FPS conversion or missing-duration inference occurs. An individual frame that would quantize to zero, or exceed GIF's 65,535-centisecond per-frame delay, is rejected rather than silently changed.

## Safety limits

- Canvas dimensions: at most 65,535 on either axis (GIF89a field width).
- Canvas pixels: 4,000,000.
- Total full-canvas frame pixels per animation: 64,000,000.
- Frames: 10,000.
- Encoded GIF bytes: 256 MiB.
- Input package retains the existing P1 512 MiB payload limit and SHA-256 checks.
- Output directories must not exist; output is staged in a temporary sibling and atomically renamed.
- Input package files are never modified.

## Not included

- Audio, audio/video synchronization, MP4/WebM, FFmpeg integration.
- Indexed8-to-RGBA palette conversion.
- Partial-alpha matte selection or arbitrary alpha compositing.
- Cross-frame delta rectangle optimization.
- Layers, actor composition, foreground occlusion or camera movement.
- Palette cycling or animation reconstruction from game events.

These remain explicit future capabilities. The extractor is the only authority for game-specific interpretation and timing.
