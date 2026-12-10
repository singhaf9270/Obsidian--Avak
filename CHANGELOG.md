# Avak Plugin — Changelog

## [1.1.9] - 1405/09/19

### ⚡ Performance Improvements & Optimization
- **Faster Live Speech-to-Text:** Optimized audio processing and speech recognition to reduce latency and display recognized words faster while speaking.
- **Optimized Mobile Audio Processing:** Improved the performance of AudioWorklet, Worker, and WebAssembly to reduce processing overhead and provide smoother speech recognition on mobile devices.
- **Optimized Text Updates:** Reduced unnecessary editor operations during text insertion and revision to prevent cursor jumping and UI slowdowns.
- **Smarter Model Memory Management:** Improved speech recognition engine retention in mobile memory to reduce startup time when resuming recording.

### 📱 Mobile UI Improvements
- **Fixed Floating Microphone Position:** Improved floating microphone behavior to prevent unwanted movement while scrolling, typing, or navigating the cursor.
- **Improved Keyboard Awareness:** Enhanced microphone and recording control positioning when the mobile keyboard opens or closes, making better use of the visible screen area.
- **Improved Recording Controls:** Refined the mobile recording control bar and made recording actions more accessible while preventing controls from being hidden behind the keyboard.
- **Improved Text Preview Positioning:** Fixed the positioning and behavior of the text preview and confirmation controls during typing.

### 🔌 API & Third-Party Plugin Compatibility
- **Improved Microphone Management During API Usage:** Prevented Avak's floating microphone from appearing unexpectedly inside other plugins that use the Avak API for recording or speech-to-text.
- **More Accurate API Input Detection:** Improved detection of input fields connected through `attachToInput` and their integration with the recording workflow.
- **Prevented UI Conflicts:** Refined floating microphone visibility and state management when using API methods such as `startRecording` and `dictate` from other plugins.

### 🕒 Timestamp Improvements
- **Fixed Timestamp Display in Persian and English:** Improved RTL and LTR text direction handling to prevent numbers and timestamp markers from appearing in the wrong order.
- **Fixed Bracket and Timestamp Formatting:** Resolved formatting issues involving brackets and timestamp markers in Persian text.
- **Consistent Timestamp Rendering:** Improved the appearance and readability of timestamps in mixed Persian and English content.

### 🛠 Fixes & Stability
- **Fixed Cursor Position Issues:** Improved synchronization between text insertion and cursor position changes during keyboard interactions.
- **Improved Long Recording Stability:** Refined audio processing queue management and speech recognition engine state handling for more reliable recording sessions.
- **Fixed UI Conflicts:** Resolved several unexpected UI behaviors when using Avak alongside other Obsidian plugins.## [1.1.0] - 2026-12-09

### ✨ New Features
* **Video-to-text transcription support:** Added support for selecting and dragging-and-dropping video files (`MP4`, `MOV`, `M4V`, `WebM`, `MKV`) alongside audio files for offline speech-to-text transcription.
* **Video range preview playback:** Used a `<video>` element when reading media duration and previewing selected time ranges on the range slider for video files.

### 🛠 Improvements & Fixes
* **Resolved CSS lint warnings:** Removed `!important` declarations in `styles.css` using higher selector specificity and the `.is-top` class, and replaced `.notice:has(.vt-notice)` with `.vt-notice-host`.
* **Updated UI labels and messages:** Aligned titles, buttons, status messages, and format error prompts for both audio and video files.
## [1.0.9] - 2026-12-07

### ✨ New Features
- **Pause & Resume Support:** Pause and resume both live dictation and audio file transcription (in both the floating bar and modal) without losing context.
- **Live Insertion During Audio File Transcription:** Background file transcription now streams committed sentences directly into the pinned target note in real time.
- **Cross-Vault Session Detection & Remote Stop:** Detects if a recording or transcription is already running in another open Obsidian vault and prompts to stop it remotely before starting a new session.
- **Redesigned Notices & Confirmation Modal:** Polished, theme-aware corner notices with status icons and accent borders, plus a redesigned confirmation dialog.

### ⚡ Performance & Optimization
- **True `Balanced` Processing Mode:** Applied real adaptive pacing between audio chunks to noticeably reduce sustained CPU load and heat compared to `Performance` mode.

### 🛠 Fixes
- **Fixed 3-Minute Segment Stop Bug:** Automatically verifies and reloads the WebAssembly engine before each 3-minute segment so 50+ minute files transcribe smoothly without interruption.

---

## [1.0.8] - 2026-12-07

### ✨ New Features
- **What's New & Updates Modal:** Automatically opens after installation or updates, rendering clean release notes directly from the repository changelog.
- **Quick Settings Corner Actions:** Added minimalist **Updates** and **Guide** pill buttons in the top corner of Avak Settings.
- **Direct Auto-Insert Without Confirmation:** Transcribed text from both live dictation and audio files inserts directly at the cursor in the target note while file transcription runs smoothly in the background.
- **Crash Recovery & Resume:** Automatically saves progress checkpoints and partial transcripts so you can restore text and resume from the exact stop timestamp if interrupted.

### ⚡ Performance & Optimization
- **Long Audio File Stability (50+ min):** Automatically splits audio files longer than 3 minutes into 3-minute segments, resetting the WebAssembly session between parts to prevent memory crashes.
- **Off-Main-Thread Resampling:** Uses native `OfflineAudioContext` for 16 kHz resampling and mono mixing without freezing the Obsidian UI.
- **Mobile Speed & Responsiveness:** Added Ring Buffer audio capture, live queue backpressure with instant stop flush, and idle memory caching between recordings.
- **Processing Modes & Built-in Benchmark:** Added **Performance** and **Balanced** modes plus RTF, decode time, and JS heap metrics in Settings.

### 🛠 Fixes
- **First-Time Download Progress Bar:** Displays active model name, downloaded MB, and percentage progress on initial setup.
- **Interactive Time-Range Selector:** Upgraded dual-handle slider with draggable time window and range-only audio preview playback.

---

## [1.0.4] - 2026-12-01

### ✨ New Features
- **Persian Calendar & Frontmatter Integration:** Native support for the Persian Calendar plugin API and customizable YAML frontmatter templates.
- **Work Everywhere in Obsidian:** Voice dictation inside Frontmatter Properties, note titles, search bars, and modals.
