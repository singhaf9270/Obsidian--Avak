# Avak

Offline speech-to-text for Obsidian with live dictation, range-based audio-file transcription, meeting audio recording, and direct Markdown note saving.

## Built-in integration: Karobar

Avak includes a built-in integration with [Karobar](https://github.com/singhaf9270/Obsidian-Karobar), the Things-inspired task and project manager for Obsidian.

When Avak and Karobar are both installed and enabled, Karobar automatically detects Avak's public API and adds microphone controls beside supported text fields. You can dictate task titles, notes, tags, project and area details, quick-entry fields, and search queries without writing integration code or changing Karobar's source.

In Karobar, the integration can be enabled or disabled in **Settings → Karobar → Avak voice typing**. This integration requires Avak API version 3 or later. Other plugin developers can use the same public API through the [API guide](API.md).

## Public API for plugin developers

Avak exposes a versioned API so other Obsidian plugins can add offline voice dictation to their own text fields. Integrating plugins do not need to bundle a speech-recognition engine.

- [API documentation and integration examples](API.md)
- [TypeScript declarations](avak-api.d.ts)

The public API is available from the installed plugin instance at `app.plugins.plugins["voice-type"].api`. It currently supports standard editable `input` fields and `textarea` elements.
