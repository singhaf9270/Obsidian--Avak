<div align="center">

# Avak for Obsidian

**100% Offline, Privacy-First Live Dictation & Audio Transcription for Obsidian (Desktop & Mobile)**

[English](README.md) · [فارسی (Persian)](README-FA.md) · [Changelog](CHANGELOG.md) · [Releases](https://github.com/singhaf9270/Obsidian--Avak/releases)

</div>

---

## Table of Contents

- [Overview & Architecture](#overview--architecture)
- [Supported Languages](#supported-languages)
- [Installation & First-Time Setup](#installation--first-time-setup)
- [Complete User Guide](#complete-user-guide)
  - [1. Live Voice Dictation Everywhere](#1-live-voice-dictation-everywhere)
  - [2. Audio File Transcription & Time-Range Selector](#2-audio-file-transcription--time-range-selector)
  - [3. Long Audio Files (50+ Minutes)](#3-long-audio-files-50-minutes)
  - [4. Crash Recovery & Resume](#4-crash-recovery--resume)
  - [5. Meeting Audio Recording](#5-meeting-audio-recording)
  - [6. Persian Calendar & Custom Frontmatter](#6-persian-calendar--custom-frontmatter)
  - [7. Processing Modes & Built-in Benchmark](#7-processing-modes--built-in-benchmark)
  - [8. Offline Model & Memory Management](#8-offline-model--memory-management)
  - [9. Tips for Mobile Users](#9-tips-for-mobile-users)
- [Settings Reference](#settings-reference)
- [Commands & Hotkeys](#commands--hotkeys)
- [Developer API (`window.AvakAPI`)](#developer-api-windowavakapi)
- [FAQ & Troubleshooting](#faq--troubleshooting)
- [Support & License](#support--license)

---

## Overview & Architecture

**Avak** brings fast, completely offline speech-to-text directly inside Obsidian on both **Desktop (macOS, Windows, Linux)** and **Mobile (Android, iOS)**.

- **100% Offline & Private:** All speech recognition runs locally on your device. No audio or text is ever sent to external servers, and no API keys or subscriptions are required.
- **WebAssembly Engine in a Web Worker:** Powered by [TinyASR](https://github.com/dkaraush/tinyasr) and **Silero VAD** running inside a dedicated Web Worker so Obsidian's UI stays smooth and responsive.
- **Local Model Caching:** Language packs download once and are cached in browser storage (`IndexedDB`) for instant offline use afterward.

---

## Supported Languages

In addition to **Persian**, **English**, and **Bilingual Persian + English (`en-fa`)**, Avak supports the following offline language packs:

| Language Pack | Supported Languages | Approx. Size |
| :--- | :--- | :---: |
| **Persian / English (`en-fa`)** | Persian (`fa`), English (`en`), Bilingual (`en-fa`) | ~30 MB |
| **Arabic (`ar`)** | Arabic (`ar`) | ~31 MB |
| **French / German (`fr-de`)** | French (`fr`), German (`de`) | ~32 MB |
| **Turkish / Azerbaijani (`tr-az`)** | Turkish (`tr`), Azerbaijani (`az`) | ~31 MB |
| **English / Russian / Ukrainian (`en-ru-uk`)** | Russian (`ru`), Ukrainian (`uk`) | ~33 MB |
| **Spanish / Italian / Portuguese (`en-es-it-pt`)** | Spanish (`es`), Italian (`it`), Portuguese (`pt`) | ~32 MB |
| **Chinese (`zh`)** | Chinese (`zh`) | ~37 MB |
| **Hindi / Marathi / Urdu (`hi-mr-ur`)** | Hindi (`hi`), Marathi (`mr`), Urdu (`ur`) | ~32 MB |
| **Polish / Czech / Slovak (`pl-cs-sk`)** | Polish (`pl`), Czech (`cs`), Slovak (`sk`) | ~32 MB |
| **Indonesian / Malay (`id-ms`)** | Indonesian (`id`), Malay (`ms`) | ~31 MB |
| **Uzbek (`uz`)** & **Khmer (`en-km`)** | Uzbek (`uz`), Khmer (`km`) | ~30–34 MB |

---

## Installation & First-Time Setup

### Method 1: Manual Installation (Recommended)
1. Visit the [Releases](https://github.com/singhaf9270/Obsidian--Avak/releases) page and download the latest `main.js`, `styles.css`, and `manifest.json`.
2. Inside your Obsidian vault, open `.obsidian/plugins/` and create a folder named `voice-type`.
3. Copy `main.js`, `styles.css`, and `manifest.json` into `.obsidian/plugins/voice-type/`.
4. Reload Obsidian, go to **Settings → Community Plugins**, and enable **Avak**.

### Method 2: Using BRAT
1. Install and enable the **BRAT** community plugin in Obsidian.
2. Open BRAT settings, click **Add Beta plugin**, and enter:
   ```text
   https://github.com/singhaf9270/Obsidian--Avak
   ```
3. Enable **Avak** under **Community Plugins**.

### First-Time Offline Asset Download
On your very first recording or audio file transcription:
- Avak automatically downloads the TinyASR WebAssembly engine (~1.5 MB), Silero VAD (~1.8 MB), and your selected language pack (~30 MB).
- A **floating download progress bar** displays the active asset name, downloaded MB, and percentage progress.
- Once finished, a confirmation notice appears and Avak works 100% offline.

---

## Complete User Guide

### 1. Live Voice Dictation Everywhere

Avak offers two live dictation modes (configurable in Settings):

#### A) Direct Auto-Insert Mode (Default — Fastest)
1. Click inside any Markdown note—or any text field such as **Frontmatter Properties**, **note title**, **search bar**, or **modals**.
2. Click the **Avak microphone icon** in the left ribbon (or tap any text field if auto-show is enabled).
3. **Click the floating red mic button once** and speak—text types live right at your cursor.
4. **Click again** to stop and finalize.
5. **Hold (long-press)** the floating mic button for ~0.5s to turn it into an `×` button and dismiss it.

#### B) Preview & Confirm Mode
Turn **OFF** *Direct dictation into note* in Settings to see a live preview panel with a timer and an optional **Save audio** toggle. Click `✓` to insert into your note or `×` to discard.

---

### 2. Audio File Transcription & Time-Range Selector

Avak supports `.wav`, `.mp3`, `.m4a`, `.aac`, `.ogg`, `.webm`, and `.flac` files offline.

1. Click the **Avak audio file icon** in the left ribbon (or run **Transcribe audio file**).
2. Choose an audio file or **drag and drop** it into the picker.
3. **Select a Time Range (Optional):**
   - Drag the start/end handles on the **dual-handle slider** to trim the audio.
   - Drag the highlighted middle bar to shift the entire window along the timeline.
   - Use Arrow keys (`Shift + Arrow` for 10s steps) for fine adjustments, or type timestamps (e.g. `01:30` to `04:00`) directly.
   - Click ▶ to preview playback strictly within the selected range.
4. Click **Transcribe**:
   - **Auto-insert ON (default):** The modal closes immediately and a compact floating progress bar runs in the background. Switch tabs freely—Avak inserts the final transcript into your original pinned note when finished.
   - **Auto-insert OFF:** The transcript stays in the modal preview box for manual editing, copying, or inserting.

---


### 2.5. Batch / Multi-File Transcription (New in v1.1.4)

Transcribe multiple audio and video files sequentially in one go:
1. Click the file transcription icon or run **Batch transcribe multiple audio / video files** from the Command Palette.
2. Select multiple files at once, **drag & drop** a batch of files, click **+ Add more**, or queue multiple files from the **From Vault** picker.
3. Reorder files with `↑` / `↓` and choose your output mode:
   - **Insert sequentially into active note (with headings) + auto-save:** Inserts each file under a clean `### Filename` heading in your target note while also saving individual backup notes in `Avak/`.
   - **Save each file as its own separate note only:** Leaves your active note untouched and saves a dedicated Markdown note (with frontmatter & audio link) per file in `Avak/`.
4. Click **Transcribe N files** — if one file fails to decode, Avak logs the warning and continues seamlessly with the remaining queue.

---

### 3. Long Audio Files (50+ Minutes)

To keep long lectures, podcasts, and meetings completely stable:
- Files longer than **3 minutes** are automatically split into **3-minute segments**.
- Between segments, the WebAssembly session is cleanly closed and reset to free memory and prevent OOM crashes.
- The background progress bar displays the active part (e.g. `Part 2/17 · 03:40 / 50:00`).
- Audio resampling to 16 kHz mono uses the browser's native `OfflineAudioContext` off the main thread so Obsidian never freezes.

---

### 4. Crash Recovery & Resume

Avak periodically saves progress checkpoints and partial transcripts during file transcription:
- If Obsidian closes, crashes, or you stop mid-file, the transcribed text up to that timestamp is automatically saved as a backup note in your `Avak` folder.
- Re-opening **Transcribe audio file** displays a **recovery banner** with the exact stop timestamp.
- Click **Restore partial text** to recover the text, or select the same file and click **Resume from MM:SS** to automatically set the slider start point to the exact stop marker.

---

### 5. Meeting Audio Recording

Enable **Save audio file while transcribing** in Settings (or toggle **Save audio** in the preview bar) to record a compact 16 kHz mono `.wav` file alongside your live transcript (saved by default to `Avak/Audio`).

---

### 6. Persian Calendar & Custom Frontmatter

Avak automatically saves transcripts as Markdown notes in your `Avak` folder with customizable YAML frontmatter.
- Integrates natively with the **Persian Calendar** plugin API (with built-in Jalali fallback if not installed).
- Click variable chips in Settings to build your own template:

| Variable | Output |
| :--- | :--- |
| `{{date}}` | Active date (Jalali or Gregorian based on settings) |
| `{{jalali_date}}` | Jalali date (e.g., `1405-09-16`) |
| `{{jalali_year}}` / `{{jalali_month}}` / `{{jalali_day}}` | Jalali year, month, day |
| `{{jalali_month_name}}` / `{{jalali_month_name_en}}` | Persian or English Jalali month name |
| `{{season}}` / `{{season_en}}` | Season name (Persian or English) |
| `{{gregorian_date}}` | Gregorian date (e.g., `2026-12-07`) |
| `{{hijri_date}}` | Hijri date (Iran or Umm al-Qura basis) |
| `{{time}}` / `{{datetime}}` | Time or full date + time |
| `{{holiday}}` / `{{events}}` | Holiday boolean (`true`/`false`) & calendar events |
| `{{source}}` / `{{language}}` | Source (`live` or filename) & recognition language |

---

### 7. Processing Modes & Built-in Benchmark

- **Performance (Default):** Maximum transcription speed.
- **Balanced:** Adaptive pacing based on chunk execution time to reduce sustained CPU load and heat on very long files.
- **Benchmark Report:** After each file transcription, Settings displays total time, **RTF** (Real-Time Factor), decode time, average/max chunk time, resampler type, and peak JS heap usage.

---

### 8. Offline Model & Memory Management

- Under **Offline asset management** in Settings, inspect cached model sizes and delete unused language packs or clear all offline assets.
- **Auto-release RAM after idle** (default: `2` minutes) automatically unloads the WebAssembly engine from RAM when idle.

---

### 9. Tips for Mobile Users

- Set **Record button position** to **Fixed bottom-right** or **Fixed bottom-left** for easy thumb reach.
- Keep **Release engine memory on mobile** turned **OFF** (default) so consecutive dictations start instantly without reloading the model each time (the 2-minute idle timer still frees RAM automatically).
- Live capture uses a pre-allocated **Ring Buffer** and queue backpressure with instant flush on stop to keep typing responsive and stop instantaneous on phones.

---

## Settings Reference

| Setting | Description |
| :--- | :--- |
| **Updates / Guide (top corner)** | Open the What's New changelog modal or jump directly to the full user guide. |
| **Interface language** | Switch plugin UI between Persian (`فارسی`) and English. |
| **Recognition language** | Choose your speech recognition language pack (downloads on first use). |
| **Direct dictation into note** | Type directly at cursor without a confirmation box (default: ON). |
| **Auto-insert audio file transcript** | Transcribe files in the background and insert directly into the pinned note (default: ON). |
| **Record button position** | Float near the cursor or stay fixed in the bottom-right / bottom-left corner. |
| **Work everywhere in Obsidian** | Enable voice input in Properties, note titles, search bars, and modals. |
| **Auto-show mic button on text fields** | Automatically show the floating mic button when focusing text inputs. |
| **Auto-save transcripts** | Save every transcript as a Markdown note in your vault (default: `Avak`). |
| **Save audio file while transcribing** | Save a local `.wav` recording alongside live transcription (default: `Avak/Audio`). |
| **Audio file processing mode** | `Performance` for maximum speed; `Balanced` for adaptive CPU pacing. |
| **Auto-release RAM after idle** | Minutes of inactivity before unloading the engine from RAM (`0` = immediate). |
| **Persian Calendar & Frontmatter** | Configure Jalali/Gregorian dates, Persian digits, Hijri basis, and YAML templates. |

---

## Commands & Hotkeys

Assign custom hotkeys in **Settings → Hotkeys**:

| Command | Action |
| :--- | :--- |
| **Avak: Start / Stop Avak dictation** | Open the recorder or start/stop live dictation |
| **Avak: Transcribe audio file** | Open the audio file transcription modal |
| **Avak: Show Avak What's New & Updates** | Open the changelog modal and check for updates |

---

## Developer API (`window.AvakAPI`)

Other Obsidian plugins can embed Avak's offline speech-to-text directly:

```js
const avak = window.AvakAPI;

// 1. Open a quick dictation modal and await the final text
const spokenText = await avak.dictate({
  language: "en-fa",
  title: "Quick Voice Note",
});

// 2. Attach a mic button next to any <input>, <textarea>, or contenteditable
const micHandle = avak.attachToInput(myInputElement, {
  mode: "cursor", // "append" | "replace" | "cursor"
  language: "en",
  onTranscript: (liveText, fullValue) => console.log(liveText),
  onStop: (finalSpoken, fullValue) => console.log("Done:", fullValue),
});
// Clean up when unmounting:
// micHandle.destroy();

// 3. Programmatic audio file transcription
const text = await avak.transcribeFile(fileObj, {
  language: "en",
  range: { start: 10, end: 120 }, // optional (seconds)
  onProgress: (p) => console.log(`${p.percent}%`),
});

// 4. Transcribe an audio file stored in the vault
const vaultText = await avak.transcribeVaultFile("Avak/Audio/sample.wav");

// 5. Subscribe to events
const unsub = avak.on("complete", (result) => {
  console.log(result.text, result.savedNotePath);
});
```

---

## FAQ & Troubleshooting

- **Model download fails on first use:**
  Models download from `raw.githubusercontent.com`. Ensure your internet connection or outbound firewall allows Obsidian to reach GitHub. Once cached, Avak works completely offline.
- **Microphone is not detected:**
  Verify that **Obsidian** has Microphone permission enabled in your OS privacy settings (macOS, Windows, Android, or iOS).
- **"Unsupported or damaged audio file" error:**
  Make sure the file is not corrupted and uses a standard format (`MP3`, `M4A`, `WAV`, `OGG`, `AAC`, `WebM`, `FLAC`).
- **Changelog modal doesn't show the latest edit:**
  Click the refresh (`↻`) icon in the top corner of the What's New modal to fetch the latest `CHANGELOG.md` from GitHub.

---


## Development & Modular Build

Avak's source code is organized into modular ES Modules under `src/` and bundled into `main.js` using `esbuild`:

```bash
# Install build dependencies
npm install

# Build production bundle (outputs main.js)
npm run build

# Development watch mode
npm run dev
```

---

## Support & License

- **Tutorials & Updates:** [Telegram (@obsidiantut)](https://t.me/obsidiantut) · [YouTube (@obsidiantut)](https://youtube.com/@obsidiantut) · [Bale (@obsidiantut)](https://ble.ir/obsidiantut)
- **Support Development:** [Reymit](https://ble.ir/obsidiandonate/)
- **License:** **GPL-3.0-or-later**. Powered by [TinyASR](https://github.com/dkaraush/tinyasr).
