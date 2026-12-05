# Avak Public API

Avak provides an opt-in API for other Obsidian plugins. It lets an integrating plugin add speech dictation to its own text fields without bundling or managing a speech-recognition engine.

## Built-in integration with Karobar

Karobar detects Avak API version 3 or later automatically. Once both plugins are enabled, Karobar attaches microphone buttons to its supported text fields. No additional code is required in Karobar by the user. See the [Karobar repository](https://github.com/singhaf9270/Obsidian-Karobar) for details.

## Getting the API

Avak's Obsidian plugin ID remains `voice-type` for compatibility, although its display name is **Avak**.

```ts
const avakPlugin = this.app.plugins.plugins["voice-type"];
const avak = avakPlugin?.api;

if (!avak || avak.version < 3) {
  new Notice("Please install or update Avak.");
  return;
}
```

The API is exposed as `plugin.api`. Check its version before using it. Avak also exposes the same object at `window.AvakPlugins?.avak`; the plugin-instance property is preferred for integrations.

## Option 1: Attach a microphone button to a field

This is the simplest integration. Avak creates a small button immediately after the input unless you provide your own button.

```ts
const voiceField = avak.attachToInput(textarea, {
  language: "fa",
  title: "Start voice typing",
  stopTitle: "Stop voice typing",
  onTranscript: (text) => {
    // Optional: receive the current transcript.
  },
  onError: (error) => {
    console.error("Avak:", error);
  },
});

// In your plugin's onunload():
voiceField.destroy();
```

You can supply an existing button:

```ts
const voiceField = avak.attachToInput(searchInput, {
  button: myMicButton,
  language: "en",
});

this.register(() => voiceField.destroy());
```

The returned controller provides:

- `start()`: start dictation into the attached field.
- `stop()`: stop and finalize the current dictation.
- `cancel()`: cancel dictation and restore the field's original value.
- `destroy()`: remove the click listener and remove the button if Avak created it.

## Option 2: Control dictation yourself

Use this when your plugin already has its own microphone button or custom controls.

```ts
await avak.startDictation({
  target: textarea,
  language: "fa",
  onTranscript: (text) => {
    // Called with the current committed + interim transcript.
  },
  onStateChange: (state) => {
    // "recording" or "idle"
  },
  onError: (error) => {
    console.error(error);
  },
});

// When the user presses Stop:
const result = await avak.stopDictation();
console.log(result?.text);

// Or cancel instead of keeping the dictated text:
await avak.cancelDictation();
```

If `target` is omitted, Avak only reports the transcript through `onTranscript`; it does not insert text into a field.

## Supported targets and behavior

- Standard editable `textarea` elements.
- Standard editable `input` elements with type `text`, `search`, `url`, `tel`, or `email`.
- Disabled and read-only fields are rejected.
- The selected text is replaced; otherwise dictated text is inserted at the current caret.
- During dictation, interim and committed text is updated in the target field.
- Cancelling restores the field value that was present when dictation began.
- Avak dispatches a bubbling `input` event after updating the value so ordinary input listeners can react.

Custom editors, rich-text surfaces, contenteditable elements, and framework-controlled fields with non-standard value handling are not guaranteed to work through this adapter. For those, use your plugin's own editor adapter and the transcript callback, or contact the Avak maintainer about adding a dedicated integration.

## API reference

| Method | Description |
|---|---|
| `startDictation(options)` | Start speech recognition; optionally insert into a supported input/textarea. |
| `stopDictation(options?)` | Stop and return the final transcription result. |
| `cancelDictation()` | Cancel the current recording and restore the target's original value. |
| `attachToInput(element, options?)` | Attach a microphone button and return a controller. |
| `isRecording()` | Return whether audio capture is active. |
| `getState()` | Return the recognition engine state. |
| `getSettings()` | Return a copy of Avak's settings. |
| `transcribeFile(file, options?)` | Transcribe an audio File or Blob. |
| `cancelFileTranscription()` | Cancel audio-file transcription. |
| `releaseMemory()` | Release the loaded recognition engine from memory. |

Avak emits these workspace events for plugin integrations:

- `avak:api-ready`: emitted after the public API has been published; the API object is passed as the event payload.
- `avak:api-unavailable`: emitted when Avak is unloading and its public API is about to be removed.
- `avak:state-change`: emitted with `{ state, language }` when recording starts or stops.

The older `voice-type:state-change` event is retained for compatibility.

## Notes for integrators

- Avak must be installed and enabled.
- Microphone permission is requested by the host when dictation starts.
- Only one Avak recording session can run at a time.
- Always call the returned controller's `destroy()` method when your view or plugin is unloaded.
- The API is currently version `3`. Check `api.version` before using it.
