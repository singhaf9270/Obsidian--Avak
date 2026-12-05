# Avak

Offline speech-to-text for Obsidian with live dictation, range-based audio-file transcription, meeting audio recording, and direct Markdown note saving.

## Public API for plugin developers

Avak exposes a versioned API so other Obsidian plugins can add offline voice dictation to their own text fields. Integrating plugins do not need to bundle a speech-recognition engine.

- [API documentation and integration examples](API.md)
- [TypeScript declarations](avak-api.d.ts)

The public API is available from the installed plugin instance at `app.plugins.plugins["voice-type"].api`. It currently supports standard editable `input` fields and `textarea` elements.
