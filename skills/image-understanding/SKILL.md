---
name: image-understanding
description: Image understanding for models without native vision. Use when read cannot attach an image inline and you need to analyze screenshots, charts, diagrams, or extract text from image files.
---

# image-understanding

## What

Use this skill when `read` cannot attach an image inline — either because the active model lacks native vision (`read` returned a downgrade message) or because the target is an HTTP(S) URL or a local image format `read` does not handle directly (e.g., TIFF/HEIC/AVIF/ICO, or rendered SVG).

It runs a small CLI that sends images to the MiniMax Anthropic-compatible Messages API (model: `MiniMax-M3`) and returns text analysis.

## Command Summary

- `<skill-dir>` is the directory containing this `SKILL.md` file.

```bash
<skill-dir>/scripts/image-understanding-cli --prompt <text> (--image <path-or-url>)... [--json]
```

## Parameter Reference

| Parameter | Required | Description |
| --- | --- | --- |
| `--prompt` | yes | What to analyze (describe, OCR, find errors, interpret a chart, etc.) |
| `--image` | yes | Local path or HTTP(S) URL; repeatable, 1–30 images per call (max 10 MiB / 10 MB per local image) |
| `--json` | no | Print the full API response as JSON instead of plain text |

## Usage Notes

- `--image` supports absolute paths, paths relative to the current working directory, and HTTP/HTTPS URLs. Pass `--image` multiple times for multi-image analysis (up to 30 images per call; each local image must be at most 10 MiB / 10 MB after conversion).
- Native formats: JPEG/PNG/GIF/WEBP. Other local formats (BMP/TIFF/HEIC/AVIF/SVG/ICO...) are converted to PNG automatically via Pillow or ImageMagick (using the first frame for multi-frame images).
- When triggered by a `read` downgrade message, pass its `absolutePath` value; otherwise pass the local file path or HTTP(S) URL directly. For multi-image or non-native-format calls via `shell`, consider setting `timeout_seconds` to at least `180` (matching the CLI's API request timeout).
- `--prompt` should be specific; vague prompts produce vague answers.

## Template Examples

### Describe the image

```bash
<skill-dir>/scripts/image-understanding-cli \
  --prompt "Describe the main content of this image" \
  --image "/path/to/screenshot.png"
```

### OCR / extract text

```bash
<skill-dir>/scripts/image-understanding-cli \
  --prompt "Extract all visible text" \
  --image "/path/to/screenshot.png"
```

### Error screenshot

```bash
<skill-dir>/scripts/image-understanding-cli \
  --prompt "Identify error messages and likely causes" \
  --image "/path/to/error.png"
```

### Compare multiple images

```bash
<skill-dir>/scripts/image-understanding-cli \
  --prompt "Compare these two screenshots and list the differences" \
  --image "/path/to/before.png" \
  --image "/path/to/after.png"
```

## Dependencies

See `scripts/README.md`: requires Python 3.10+ (standard library) and `MINIMAX_API_KEY`; Pillow or ImageMagick are only needed for converting non-native image formats.
