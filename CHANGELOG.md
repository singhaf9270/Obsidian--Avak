# Avak Changelog

## [1.0.8] - 2026-12-07

### ✨ New Features
- **What's New & Updates Modal:** Automatically opens after installation or updates, displaying clean release notes directly from GitHub.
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
