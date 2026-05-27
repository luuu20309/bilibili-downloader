# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

A Chrome/Edge browser extension (Manifest V3) that adds download buttons to Bilibili video pages. Supports downloading video and audio streams in DASH format, with a generated `.bat` script for FFmpeg merging.

## Architecture

- **`manifest.json`** — Manifest V3 config. Permissions: `activeTab`, `declarativeNetRequest`. Host permissions cover `bilibili.com`, `bilivideo.com`, `hdslb.com`.
- **`content.js`** — Content script injected on `bilibili.com/video/*` and `bilibili.com/bangumi/*`. Handles: injecting the download button into the toolbar, fetching video info via Bilibili API (`/x/player/pagelist`, `/x/player/playurl`), parsing DASH streams, downloading streams, and generating merge scripts. Uses an IIFE with a `__biliDownloaderLoaded` guard to prevent double-injection.
- **`content.css`** — Styles for the injected download button and download panel overlay.
- **`background.js`** — Service worker. Acts as a message relay for downloads using `chrome.downloads.download()`. Listens for `download` and `downloadBlob` actions from content script.
- **`popup.html` / `popup.js`** — Extension popup. Shows connection status, detects current Bilibili video tab, and can trigger the content script's download panel.
- **`rules.json`** — Declarative net request rule that sets `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` on bilibili.com pages. Required for `SharedArrayBuffer` which `mp4-muxer` depends on.

## Key Technical Details

- **No build system** — Pure vanilla JS, no bundler, no npm, no transpilation. Edit files directly and reload the extension.
- **DASH format** — Bilibili serves video and audio as separate `.m4s` streams. The extension downloads both and provides a `.bat` file that calls `ffmpeg -i video.mp4 -i audio.m4a -c copy output.mp4`.
- **mp4-muxer** — Loaded dynamically from `unpkg.com` CDN at runtime (not bundled). Used for in-browser MP4 muxing via `EncodedVideoChunk`/`EncodedAudioChunk` APIs.
- **fMP4 parsing** — `content.js` contains a custom ISO BMFF (fMP4) box parser (`readBox`, `findBox`, `findBoxRecursive`, `extractSamples`, `parseTrafBox`) for extracting raw samples from DASH segments.
- **URL pattern** — BV IDs are extracted from the URL path via regex: `/video\/(BV\w+)/`.

## Development

### Loading the extension
1. Open `edge://extensions/` (or `chrome://extensions/`)
2. Enable "Developer mode"
3. Click "Load unpacked" and select this directory
4. Generate icons first by opening `generate-icons.html` in a browser

### Testing changes
- Edit files, then click the reload button on the extension card in `edge://extensions/`
- Navigate to a Bilibili video page (e.g., `https://www.bilibili.com/video/BVxxxxxx`)
- The download button should appear in the video toolbar area

### No tests or linting
There is no test suite, linter, or CI configured. Validation is manual — load the extension and test on live Bilibili pages.
