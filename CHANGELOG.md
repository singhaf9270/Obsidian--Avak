# Avak Plugin — Changelog
## [1.2.5] - 2027-01-01

### 🛠 Final Review Warnings Cleanup
- Cleared all remaining `@typescript-eslint/no-unsafe-*` warnings from the community plugin review (`125` total issues in 1.2.4). The root cause was the inherited `Plugin.settings` type shadowing the plugin's own settings: `AvakPlugin` now declares `settings` as `AvakSettings`, which makes every settings access type-safe across `src/main.js`.
- Corrected the `isEditableDomElement()` JSDoc return type from a type guard to `boolean` (a non-editable element can still be an `HTMLElement`), removing the last unsafe call warnings in `src/main.js` and `src/ui/recorder/inline-recorder.js`.
- Typed the word-timing sanitization tuples in `src/sync/timing-store.js` as `AvakWordTuple[]` and typed file-history/session-media cleanup values, removing the remaining unsafe return/assignment warnings.
- Removed the deprecated `display()` settings-tab warning by moving the empty `getSettingDefinitions()` override into a small base class (`AvakCustomSettingsTab`), so Obsidian 1.13+ keeps rendering Avak's custom tabbed settings UI without triggering the deprecated-`display()` rule.
- No functional changes: TinyASR v10 language handling (`fa`, `en`, bilingual option), the discard-confirmation modal, and the `avak-play` protocol handler are unchanged and regression-tested.
- The streaming model download (`fetch()` + `response.body.getReader()` with `requestUrl()` fallback) is intentionally kept so large offline models keep downloading on mobile; the single remaining `obsidianmd` `fetch` suggestion in `src/engine/model-manager.js` is a deliberate trade-off.

## [1.2.4] - 2027-01-01

### 🐛 Fixes
- Hardened `tinyasr_session_new failed` across all offline languages: TinyASR v10 accepts exactly one language code per session, so the bilingual `en-fa` option now sends `fa` instead of the rejected `fa,en` list; the worker picks the matching language from the model's own language list, calls `tinyasr_session_new` with the ABI that matches the loaded WebAssembly build (v10 and older cached builds), retries once with the model's first language, and reports the attempted language, model languages, wasm version and engine error text in any failure (for example `tinyasr_session_new failed (lang=fa, model=[en,fa], wasm=10: …)`).
- Self-healing offline assets: cached `.tzf`/`.wasm` files are validated (magic header, non-empty size), corrupted or empty cached files are dropped and downloaded again, a model that does not include the selected language (or fails to load) is replaced once automatically, and if `tinyasr_session_new` fails the UI now shows a clear Persian/English message with details.

### 🛠 Type-Safety Cleanup
- Applied the `no-unsafe-*` cleanup across the source (`src/**/*.js`, `src/types.d.ts`): replaced unsafe member access and `any` flows with typed narrowings and explicit casts. No functional changes.
- The release workflow now sets `generate_release_notes: true` so each GitHub release includes release notes.

## [1.2.3] - 2027-01-01

### 🐛 Fixes
- Fixed offline language-model downloads on mobile: `downloadAndStore()` in `src/engine/model-manager.js` now streams model files with `fetch()` and `response.body.getReader()`, reporting real chunk-by-chunk progress instead of buffering the whole file through Capacitor/WebView IPC in a single `requestUrl()` call. If `fetch()` throws (CORS/network quirk), it falls back to `requestUrl()` cleanly.
- The cancel (`×`) button in the recording bar is now moved to the opposite end from the pause/stop buttons and asks for confirmation before discarding: a bilingual modal («لغو و پاک کردن این ضبط؟» / "Discard this recording?") with a safe primary «ادامه ضبط» / "Keep recording" button and a destructive `mod-warning` «لغو و پاک کردن» / "Discard" button. Rapid double-taps cannot open duplicate modals.

## [1.2.2] - 2027-01-01

### 🛠 Type Cleanup & Remaining Review Warnings
- Completed the JSDoc type annotations across the JavaScript source (`/** @type ... */`, `@param`, `@returns`, `@typedef` and narrowed types in `src/types.d.ts`) and enabled `strictNullChecks` in `jsconfig.json`, to clear the remaining `typescript-eslint` `no-unsafe-*` warnings from the community plugin review.
- Replaced unsafe `any` access with typed narrowings in folder/file lookups (`"children" in file`, typed `vault` lookups), API error handling, and sync tuple parsing (`src/sync/subtitle-formats.js`). No functional changes.

## [1.2.1] - 2027-01-01

### 🛠 JavaScript Type-Checking Prep & Large-Video Live Subtitles
- Added `src/types.d.ts` (ambient declarations for the plugin's internal types and Obsidian/CodeMirror extensions), enabled `allowJs` and included `src/**/*.d.ts` in `jsconfig.json`, and added JSDoc type annotations across the JavaScript source to prepare the codebase for JavaScript type checking and the `typescript-eslint` `no-unsafe-*` review warnings.
- Added a zero-Node, same-origin Blob look-ahead decoder for live subtitles on large videos: when a video is above the in-memory decode limit (desktop 200 MB / mobile 60 MB) or its codec is rejected by `decodeAudioData`, the audio is streamed from a user-selected local copy through a Blob URL with a hidden video element, a 20-second look-ahead PCM queue, and ground-truth time mapping instead of loading the whole video into RAM.
## [1.2.0] - 2027-01-01

### 🛠 Community Plugin Review & Build
- Removed every Node-only dependency from `src/engine/recognition-manager.js` — `fs`, `child_process` (ffmpeg), and the local HTTP range proxy — together with the related changes across 16 other files. Media files are now decoded with `decodeMediaFileToPcm16k` + `startMediaPcmPump` (`vault.readBinary` + Web Audio) for files up to 200 MB on desktop / 60 MB on mobile, and with `mediaCapture` (`MediaElementCapture`) for larger files. This removes the Node filesystem-access and shell-execution warnings from the Obsidian review scan; the remaining review findings are `typescript-eslint` `no-unsafe-*` warnings in the JavaScript source.
- Added `package-lock.json` and switched all three GitHub Actions workflows to `npm ci --no-audit --no-fund`.
- The release workflow now generates GitHub Artifact Attestations (build provenance) for `main.js`, `manifest.json`, and `styles.css` with `actions/attest-build-provenance@v2` (`id-token: write`, `attestations: write`).
## [1.1.17] - 2027-01-01

### 🎨 CSS Cleanup
- Rewrote the CSS fallback declarations that duplicated properties next to `color-mix()` values as `@supports` blocks in `styles.css` (word and sentence highlight colors, and the video subtitle cue background). The legacy fallback colors stay in the base rules for older renderers, browsers that support `color-mix()` get the same appearance as before, and the duplicate-property warnings are gone.

## [1.1.16] - 2027-01-01

### 🔒 Security Hardening
- Hardened the local desktop byte-range audio proxy (`startRangeProxyStream` in `src/engine/recognition-manager.js`):
  - Removed the wildcard `Access-Control-Allow-Origin: *` header. The proxy now echoes only an allowlisted origin (`app://obsidian.md`, `capacitor://localhost`, `http://localhost`, `https://localhost`) and sets `Vary: Origin`; requests without an `Origin` header receive no CORS headers at all.
  - Removed the weak `Math.random()` fallback for the proxy URL token. The token is now generated with `crypto.randomBytes(32)` (64 hex characters); if `crypto` is unavailable the proxy refuses to start (fail closed) instead of falling back to a predictable token.
  - Only regular files are served: if the media path is a directory or any other non-file, the proxy now answers `404`.
  - HTTP methods other than `GET`, `HEAD`, and `OPTIONS` are rejected with `405 Method Not Allowed`.
- Hardened the ffmpeg fallback stream decoder (`src/engine/recognition-manager.js`):
  - `findFfmpegBinary` accepts an explicit path (`ffmpegPath` / `FFMPEG_PATH` or system paths) only when it points to a regular file, not a directory.
  - `startFfmpegRollingStream` normalizes the media path with `path.resolve`, verifies it is a regular file, and passes `-protocol_whitelist file,pipe` to ffmpeg before `-i` so a media file cannot pull in network protocols or be interpreted as a command-line flag.
- `loadDesktopFileBuffer` (`src/utils/media.js`) now verifies the path is a regular file before reading it (regular files outside the vault are still read as before).

### 🛡 Release Trust
- The release workflow now generates GitHub Artifact Attestations (build provenance) for `main.js`, `manifest.json`, and `styles.css` using `actions/attest-build-provenance@v2`, with `id-token: write` and `attestations: write` permissions.

### ✅ Compatibility
- No features were removed: ffmpeg decoding, the local byte-range proxy, and desktop file loading work as before.

## [1.1.15] - 2027-01-01

### 🐛 Fixes
- Fixed the `Action "avak-play" is already registered as a handler.` error that prevented the plugin from loading or updating in Obsidian. The legacy `obsidian://avak-play` timestamp handler is now registered defensively: if a stale `avak-play` handler is still present from an earlier plugin load (for example after an interrupted load or a plugin reload/update), Avak replaces it and retries instead of aborting `onload()`. The handler is also explicitly unregistered in `onunload()`.
- No functional or user-facing behavior changes.

## [1.1.14] - 2027-01-01

### 🛠 Community Plugins Review Fixes
- Replaced the remaining direct static inline-style assignments with Obsidian's `setCssStyles()` helper so the plugin passes the `obsidianmd/no-static-styles-assignment` review rule:
  - `src/engine/recognition-manager.js`: the hidden proxy `<video>` element created for system-audio capture now applies its off-screen positioning through `setCssStyles()`.
  - `src/ui/player/embedded-audio.js`: the subtitle buffer progress bar reset now uses `setCssStyles()` instead of assigning `style.left` / `style.width` directly.
- Removed an unnecessary escape character in the audio-token regular expression in `src/core/calendar-frontmatter.js`.
- No functional or user-facing behavior changes.

## [1.1.13] - 2027-01-01

### ✨ New Features
- **System Audio Transcription:** Added a dedicated command to capture audio from a selected browser tab, window, or system screen share and send its audio track directly to Avak's existing live recognition pipeline. The microphone is not used for this mode.
- **System Audio Capture Setting:** Added an on/off toggle in Settings → Engine & Models to show or hide the system/screen audio transcription command. Disabling it leaves normal microphone recording unchanged.
- **TinyASR Engine & Model Updates:** Added checks against the upstream TinyASR asset tree for the WebAssembly engine, VAD, and selected language model, with manual safe replacement from Settings → Engine & Models.
- **Safe Asset Replacement:** Existing cached assets remain intact until the replacement file has downloaded and decompressed successfully.

### 🛠 Compatibility Notes
- System audio capture depends on the operating system, Chromium/Electron version, permissions, and whether the selected share source exposes an audio track. The capture picker may offer tab audio only, or system audio for a full-screen share.

## [1.1.12] - 2026-12-24

- Generate video subtitles in 12-second slices around the current playback position instead of requesting a 90-second section.
- Trigger the next subtitle slice from video time updates and follow the current playhead when recognition falls behind, rather than continuing through the entire movie from the beginning.
- Fix video source resolution so embedded vault videos are recognized consistently by the subtitle generator.
- Show a readable per-video subtitle language selector on the custom video player, including when a source cannot be resolved.
- Queue subtitle generation for the newly selected language when the language is changed during an active transcription.
- Improve subtitle selector sizing and contrast.
- Align release metadata and validate tag, manifest, package, and minimum Obsidian version before publishing.

## [1.1.9] - 2026-12-24

### ✨ New Features

- **Target Note Picker in File Transcriber (Open or Closed Notes):** Added a "Target note" selector with quick vault-wide fuzzy search inside the audio/video transcription modal; transcripts and audio frontmatter paths are appended directly to the chosen note even if it is currently closed.
- **Offline Video Subtitles (TinyASR):** Added a `CC` button to Avak's custom embedded video player to generate fully offline subtitles using the built-in TinyASR engine (no internet or API required), with automatic RTL detection for Persian text and time-synced display/auto-hide for each cue.
- **True Fullscreen Video with Subtitles:** Unified the video element, subtitle overlay, and playback controls inside a single container (`.vt-video-stage`) so subtitles remain visible and properly positioned when resizing or entering fullscreen mode.

### ⚙️ Settings & UI Improvements

- **Video Subtitle Customization:** Added a dedicated subtitle settings section in the Audio & Review tab, including enable/disable toggle, font size, text color, background color and opacity, bottom offset, and time offset (delay/advance in seconds) with instant live updates on open players.

## [1.1.7] - 2026-12-22

### 🛠 Compatibility & Review Fixes
- Updated the declared minimum Obsidian version to 1.13.0 to match the APIs used by the plugin.
- Replaced direct progress-bar width styling with Obsidian's `setCssStyles()` helper.
- Applied the Community Plugins review fixes merged into the main branch.

---

## [1.1.5] - 2026-12-22

### ✨ New Features
- **Batch / Multi-File Audio & Video Transcription:** Select multiple audio/video files at once from your device, drag & drop a group of files, append additional files with **+ Add more**, or queue multiple files from your Vault picker.
- **Interactive Queue Management & Dual Output Modes:** Reorder queued files (`↑`/`↓`), remove individual items, and choose between **inserting sequentially into the active note (with per-file headings) + auto-saving individual notes** or **saving each file strictly as its own separate note in the Avak folder**.
- **Resilient Background Batch Progress:** Floating progress bar tracks overall and per-file progress (`[2/5] filename · %`) with full Pause/Resume & Stop support, automatically continuing to the next file if an individual file fails to decode.
- **Batch Command & Developer API:** Added a dedicated *Batch transcribe multiple audio / video files* command in the Command Palette plus `window.AvakAPI.transcribeFiles()` and `transcribeVaultFiles()` methods for third-party plugins.

### 🧱 Architecture & Repository
- **Modular ES Modules + esbuild Architecture:** Refactored the entire plugin into 55 clean, acyclic modules under `src/` (`constants`, `utils`, `core`, `audio`, `engine`, `sync`, `editor`, `api`, `ui`) with split settings tabs, `esbuild` production bundling, and a GitHub Actions auto-release workflow.

---

## [1.1.3] - 2026-12-21

### ✨ New Features
- **Custom Avak Media Player for Embedded Audio & Video (`![[01.mp3]]` & `![[01.mp4]]`):** Replaces Obsidian's default embed player in both Live Preview and Reading View with Avak's minimalist, full-width player (toggleable in Settings → Audio & Review).
- **Full-Width Interactive Seekbar:** Dedicated full-width timeline with hover time preview for precise scrubbing across long recordings and videos.
- **Direct Timestamp Stamp from Embedded Player:** Added a "Stamp" button directly on the embedded player to insert `[MM:SS]` at the editor cursor and automatically link the media file to the note.
- **Full Video Support & Audio Review Handoff:** Play embedded videos with click-to-toggle playback, double-click or button for fullscreen, playback speed (`0.75×`–`2×`), mute toggle, collapsible video preview in the floating mini player, and quick handoff buttons to Audio Review and File Transcriber.
- **Compact Language Picker in File Transcriber Modal:** Quickly switch the transcription language for the current file directly from the modal header without opening settings.
- **External Plugin API Auto-Save Control:** Added an "Auto-save notes for external plugin API calls" toggle in Settings (off by default) so external plugins using `AvakAPI` don't automatically create notes in Avak's folder unless enabled.
- **Max Recent Notes Limit for Avak Folder:** Added a configurable retention cap (`0` = unlimited) in Settings to keep only the N newest transcript notes and automatically move the oldest note to trash once the limit is exceeded.

### ⚙️ Settings & UI Improvements
- **Minimalist, Uncluttered Player Controls:** Unified both the embedded media player and floating review mini player with a clean, balanced 3-zone control bar and full-width seekbar.

### 🛠 Bug Fixes & Stability
- **Fixed Asymmetric File Transcriber Modal:** Resolved the right-side spacing and alignment issue in RTL layouts using a dedicated symmetric modal shell (`vt-file-shell`) with an integrated minimalist close button in the header.

---

## [1.1.2] - 2026-12-10

### ✨ New Features
- **Live Audio-Synced Text Highlight (Telegram-style):** Real-time word-by-word or sentence-by-sentence highlighting in both Live Preview and Reading View without adding any markup to your note, featuring 7 theme-adaptive colors and quick mode/color toggle buttons inside the mini player.
- **Standalone Audio Review Player:** Open the review player directly from the command palette, note three-dot menu, or editor context menu in any note (even notes without timestamps).
- **Live Timestamp Stamp During Playback:** Added a "Stamp" button in the mini player header and a dedicated command (bindable to a hotkey) to insert `[MM:SS]` at the cursor during review without losing editor focus.
- **Folder Filter (Exclude or Include Specific Folders):** Disable Avak in selected folders (`Exclude`) or restrict it to specific folders (`Include`), with full support for subfolders and Vault root notes (`/`).
- **Avak Icon in Mobile Toolbar:** Adds Avak's mic button directly to Obsidian's mobile keyboard toolbar (with live recording indicator and a toggle in settings), plus icons for all commands for easy customization.

### 🎧 Audio Management & Frontmatter
- **Frontmatter Audio Linking & Auto-Read:** Automatically saves Vault audio links as `[[path/to/file]]` and external desktop files as clickable `file:///...` links in the `audio` property (customizable in settings) and reads them by default during playback.
- **Copy External Audio to Vault (`Copy to Vault`):** Automatically copies external audio/video files into the user's Vault audio folder (`Avak/Audio`) without creating duplicates — ideal for desktop-to-mobile sync.
- **File History & Vault Media Picker:** Keeps a history of up to 30 recent audio/video files alongside a searchable Vault media picker with clean file cards showing extension badges, size, duration, and source.
- **Collapsible Compact Mini Player:** Collapse the floating mini player into a sleek single-line strip with a quick play/pause button.

### ⚙️ Settings & UI Improvements
- **Tabbed Settings Layout:** Reorganized all plugin settings into 5 clean tabs (`General`, `Audio & Review`, `Frontmatter`, `Engine & Models`, and `Folders & About`) with a full-width bar on desktop and smooth horizontal scrolling on mobile.
- **Minimal Frontmatter Studio:** Side-by-side YAML template editor and live preview (stacked on mobile), segmented preset switcher, `{{audio}}` variable support (auto-omitted when no audio is attached), and an expandable "More" drawer for extra calendar variables.
- **Smart Floating Stack Layout:** Automatically stacks the mini player, background file progress bar, and model download bar without overlapping on desktop and mobile.

### ⚡ Performance & Mobile
- **Restored Persian Dictation Accuracy on Mobile:** Re-enabled `noiseSuppression` on mobile while keeping low-latency capture (`echoCancellation: false`), and increased the Worker queue ceiling to `1.5s` to prevent dropping short syllables under CPU spikes.
- **Full Mobile Keyboard Compatibility:** Automatically adapts the mini player, file progress bar, and transcription modals to the mobile keyboard height and toolbar.

### 🛠 Bug Fixes & Stability
- **Fixed Scroll Jump on Timestamp Tap:** Preserves note scroll position when tapping or clicking `[MM:SS]` markers on both desktop and mobile.
- **Auto-Hide Mobile Floating Overlays in Settings:** Prevents the floating mic button, mini player, and progress bars from overlapping Settings, sidebars, and non-note views on mobile.
- **Fixed Settings Scroll Reset:** Preserves scroll position when toggling conditional options (such as voice commands, frontmatter, or folder filters) across all settings tabs.
- **Fixed Mobile Mic Positioning with Keyboard:** Corrected floating mic synchronization when `workEverywhere` is disabled.
- **Fixed Invalid `/` Path in macOS Frontmatter:** Handled empty normalized paths properly and added `webUtils.getPathForFile` support for external files on newer Obsidian versions.
- **Prevented Inserting Text Over Frontmatter:** Ensures text is always inserted after the closing YAML delimiter (`---`) rather than inside or above frontmatter.

---

## [1.1.1] - 2026-12-10

### ⚡ Performance Improvements & Optimization
- **Faster Live Speech-to-Text:** Optimized audio processing and speech recognition to reduce latency and display recognized words faster while speaking.
- **Optimized Mobile Audio Processing:** Improved the performance of AudioWorklet, Worker, and WebAssembly to reduce processing overhead and provide smoother recording sessions.
- **Optimized Text Updates:** Reduced unnecessary editor operations during text insertion and revision to prevent cursor jumping and UI slowdowns.
- **Smarter Model Memory Management:** Improved engine retention in mobile memory to reduce startup time when resuming recording.

### 📱 Mobile UI Improvements
- **Fixed Floating Microphone Position:** Improved floating microphone behavior to prevent unwanted movement while scrolling, typing, or navigating the cursor.
- **Improved Keyboard Awareness:** Enhanced microphone and recording control positioning when the mobile keyboard opens or closes, making better use of the visible screen area.
- **Improved Recording Controls:** Refined the mobile recording control bar and made recording actions more accessible while preventing controls from being hidden behind the keyboard.
- **Improved Text Preview Positioning:** Fixed the positioning and behavior of the text preview and confirmation controls during typing.

### 🔌 API & Third-Party Plugin Compatibility
- **Improved Microphone Management During API Usage:** Prevented Avak's floating microphone from appearing unexpectedly inside other plugins that use the Avak API for recording or speech-to-text.
- **More Accurate API Input Detection:** Improved detection of input fields connected through `attachToInput` and their integration with the recording workflow.
- **Prevented UI Conflicts:** Refined floating microphone visibility and state management when using API methods such as `startRecording` and `dictate`.

### 🕒 Timestamp Improvements
- **Fixed Timestamp Display in Persian and English:** Improved RTL and LTR text direction handling to prevent numbers and timestamp markers from appearing in the wrong order.
- **Fixed Bracket and Timestamp Formatting:** Resolved formatting issues involving brackets and timestamp markers in Persian text.
- **Consistent Timestamp Rendering:** Improved the appearance and readability of timestamps in mixed Persian and English content.

### 🛠 Fixes & Stability
- **Fixed Cursor Position Issues:** Improved synchronization between text insertion and cursor position changes during keyboard interactions.
- **Improved Long Recording Stability:** Refined audio processing queue management and speech recognition engine state handling for more reliable recording sessions.
- **Fixed UI Conflicts:** Resolved several unexpected UI behaviors when using Avak alongside other plugins.

---

## [1.1.0] - 2026-12-09

### ✨ New Features
- **Video-to-text transcription support:** Added support for selecting and dragging-and-dropping video files (`MP4`, `MOV`, `M4V`, `WebM`, `MKV`) alongside audio files for offline speech-to-text transcription.
- **Video range preview playback:** Used a `<video>` element when reading media duration and previewing selected time ranges on the range slider for video files.

### 🛠 Improvements & Fixes
- **Resolved CSS lint warnings:** Removed `!important` declarations in `styles.css` using higher selector specificity and the `.is-top` class, and replaced `.notice:has(.vt-notice)` with `.vt-notice-host`.
- **Updated UI labels and messages:** Aligned titles, buttons, status messages, and format error prompts for both audio and video files.

---

## [1.0.9] - 2026-12-07

### ✨ New Features
- **Pause & Resume Support:** Added pause and resume for live dictation and audio file transcription without losing context.
- **Live Insertion During Audio File Transcription:** Streams committed sentences directly into the target note in real time.
- **Cross-Vault Session Detection & Remote Stop:** Detects if a recording or transcription is already running in another open vault.
- **Redesigned Notices & Confirmation Modal:** Polished, theme-aware notices and a redesigned confirmation modal.

### ⚡ Performance & Optimization
- **True Balanced Processing Mode:** Added adaptive pacing between audio chunks to reduce sustained CPU load.

### 🛠 Fixes
- **Fixed 3-Minute Segment Stop Bug:** Verifies and reloads the WebAssembly engine before each segment for reliable long-file transcription.

---

## [1.0.8] - 2026-12-07

### ✨ New Features
- **What's New & Updates Modal:** Automatically opens after installation or updates, rendering release notes from the repository changelog.
- **Quick Settings Corner Actions:** Added Updates and Guide buttons in Avak Settings.
- **Direct Auto-Insert Without Confirmation:** Inserts transcribed text directly at the cursor.
- **Crash Recovery & Resume:** Saves progress checkpoints and partial transcripts for recovery.

### ⚡ Performance & Optimization
- **Long Audio File Stability:** Splits long recordings into segments to prevent memory crashes.
- **Off-Main-Thread Resampling:** Uses `OfflineAudioContext` for resampling without freezing the UI.
- **Mobile Speed & Responsiveness:** Added Ring Buffer capture, queue backpressure, and idle memory caching.
- **Processing Modes & Built-in Benchmark:** Added Performance and Balanced modes plus processing metrics.

### 🛠 Fixes
- **First-Time Download Progress Bar:** Displays model download progress.
- **Interactive Time-Range Selector:** Added a dual-handle slider with range-only preview playback.

---

## [1.0.4] - 2026-12-01

### ✨ New Features
- **Persian Calendar & Frontmatter Integration:** Native support for the Persian Calendar plugin API and customizable YAML frontmatter templates.
- **Work Everywhere in Obsidian:** Voice dictation inside Frontmatter Properties, note titles, search bars, and modals.
