# Image Deduplicator

[简体中文](./README.md) | English

Find duplicate images in Serpent by perceptual hash and keep the sharpest, highest-resolution copy. Duplicates are only moved to trash after you review the preview.

## Features

- **Selection mode**: right-click selected images → "图片去重：选中图片".
- **Library mode**: workspace menu → "图片去重：扫描整个库", with a scan settings dialog and a background Job with progress and cancellation.
- **Duplicate detection**: 64-bit pHash from a 256x256 grayscale decode; configurable Hamming distance threshold (default 8) catches resized, recompressed, and lightly edited copies.
- **Incremental scanning**: local revision-keyed features (dimensions, sharpness, pHash and SHA-256) avoid reading and decoding unchanged managed images. Identical bytes share a decode within a scan. Linked or revision-less assets are read again; unavailable/corrupt caches fall back to fresh analysis. The full-library dialog can bypass old cache entries, and preview reports cache hits, exact reuses and decodes.
- **Exact-only mode**: match identical file bytes by SHA-256 rather than visually similar images.
- **Clarity ranking**: pixel count first, then Laplacian variance (sharpness) on the normalized 256x256 image, then file size. The best image in each group is kept.
- **Safe deletion**: preview dialog shows thumbnails for every duplicate group with resolution, clarity score, and hash distance, and each image can be checked or unchecked (with select-all / invert). The clearest image in each group is always kept; unchecking a blurry duplicate preserves it. Images load through Serpent's native library media URLs; hovering a thumbnail opens a cursor-following dual magnifier that shows the kept and dropped full-resolution images at the same relative position, with mouse-wheel zoom from 1.5× to 8× and a plain #fff page background. Confirming calls `assets.moveToTrash` only for checked duplicates in groups whose kept image is also checked, so everything is recoverable from Serpent's trash. Selected assets and their keepers are rechecked for content changes before trashing.

## Runtime and permissions

`runtime.mode` is `unrestricted`. This plugin runs in a local Node.js utility process and spawns the host-provided FFmpeg/ffprobe binaries to decode images. It has direct Node capability; the declared permissions are Serpent API capability gates and user risk disclosure, **not** a sandbox boundary around Node code. It makes no network requests, stores only disposable features (no image bytes, names or paths) in the host-provided local user-scope plugin directory, bounded to 30,000 entries/12 MiB per library, and bundles no native modules, third-party binaries, or npm dependencies.

Declared permissions: `library.read`, `asset.read`, `content.read`, `trash.write`, `media.binaries`, `storage.read`, `ui.dialogs`, `ui.notify`, `job.manage`, `data.files` (local cache).

Supported formats: JPG/JPEG, PNG, WebP, BMP, GIF (first frame), AVIF, TIFF, subject to the host FFmpeg build. Linked assets are excluded by default and can be enabled in settings.

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `similarity-threshold` | 8 | Max pHash Hamming distance; lower is stricter |
| `min-pixels` | 0 | Skip images below this pixel count |
| `max-image-bytes` | 20 | Skip images larger than this many MB |
| `workers` | 3 | Concurrent decode subprocesses |
| `include-linked` | false | Include linked assets |
| `use-cache` | true | Use the local incremental feature cache |
| `exact-only` | false | Only match identical file bytes (SHA-256) |

## Supported platforms

`any` — pure JavaScript with no bundled native binaries. Runs on `darwin-arm64`, `darwin-x64`, `win32-x64`, `win32-arm64`, `linux-x64`, and `linux-arm64` using Serpent's bundled FFmpeg/ffprobe.

## Installation

Requires Serpent 0.4.1 or later. Review the new local plugin data permission when upgrading.

Install from **Settings → Plugins → Plugin Community**, or go to **Advanced Install** and paste `https://github.com/SodaCodeSave/Serpent-Plugin-ImageDeduplicator`, or download `com.serpent.image-dedup-*-any.zip` from the [latest Release](https://github.com/SodaCodeSave/Serpent-Plugin-ImageDeduplicator/releases/latest) and select **Local ZIP**. Trust and enable the plugin in plugin settings before use.

Release ZIPs contain flat relative POSIX paths and ship with `SHA256SUMS`. No `npm install` or build step is required.

## Development tests

Run `node --test tests/dedup.test.js` with Node.js 20+ and FFmpeg/ffprobe on Linux (or set `FFMPEG` and `FFPROBE` to their executable paths). Optional Chromium preview regression: `CHROMIUM=/path/to/chromium python tests/preview-fixture.py` with Python Playwright installed. The test suite uses synthetic images, not a real library.

## License

MIT
