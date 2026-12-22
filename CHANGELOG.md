# Avak Plugin — Changelog

## [1.1.5] - 2026-12-22

### ✨ New Features
- **Batch / Multi-File Audio & Video Transcription:** Select multiple audio/video files at once from your device, drag & drop a group of files, append additional files with **+ Add more**, or queue multiple files from your Vault picker.
- **Interactive Queue Management & Dual Output Modes:** Reorder queued files (`↑`/`↓`), remove individual items, and choose between **inserting sequentially into the active note (with per-file headings) + auto-saving individual notes** or **saving each file strictly as its own separate note in the Avak folder**.
- **Resilient Background Batch Progress:** Floating progress bar tracks overall and per-file progress (`[2/5] filename · %`) with full Pause/Resume & Stop support, automatically continuing to the next file if an individual file fails to decode.
- **Batch Command & Developer API:** Added a dedicated *Batch transcribe multiple audio / video files* command in the Command Palette plus `window.AvakAPI.transcribeFiles()` and `transcribeVaultFiles()` methods for third-party plugins.

### 🧱 Architecture & Repository
- **Modular ES Modules + esbuild Architecture:** Refactored the entire plugin into 55 clean, acyclic modules under `src/` (`constants`, `utils`, `core`, `audio`, `engine`, `sync`, `editor`, `ui`, `api`) with split settings tabs, `esbuild` production bundling, and a GitHub Actions auto-release workflow.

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
- **Copy External Audio to Vault (`Copy to Vault`):** Automatically copies external audio/video files into your Vault audio folder (`Avak/Audio`) without creating duplicates — ideal for desktop-to-mobile sync.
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
- **Fixed Scroll Jump on Timestamp Tap:** Preserves note scroll position when tapping or clicking `[MM:SS]` markers on both mobile and desktop.
- **Auto-Hide Mobile Floating Overlays in Settings:** Prevents the floating mic button, mini player, and progress bars from overlapping Settings, sidebars, and non-note views on mobile.
- **Fixed Settings Scroll Reset:** Preserves scroll position when toggling conditional options (such as voice commands, frontmatter, or folder filters) across all settings tabs.
- **Fixed Mobile Mic Positioning with Keyboard:** Corrected floating mic synchronization when `workEverywhere` is disabled.
- **Fixed Invalid `/` Path in macOS Frontmatter:** Handled empty normalized paths properly and added `webUtils.getPathForFile` support for external files on newer Obsidian versions.
- **Prevented Inserting Text Over Frontmatter:** Ensures text is always inserted after the closing YAML delimiter (`---`) rather than inside or above frontmatter.

---

## [1.1.1] - 2026-12-10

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
- **Fixed UI Conflicts:** Resolved several unexpected UI behaviors when using Avak alongside other Obsidian plugins.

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
