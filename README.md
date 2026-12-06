# Avak — Offline Speech-to-Text for Obsidian

\<p align="center">   \<strong>Your voice, your notes, your device.\</strong> \</p>

Avak is a privacy-focused, fully offline speech-to-text plugin for [Obsidian](https://obsidian.md/), designed for both desktop and mobile.

Powered by [TinyASR](https://github.com/dkaraush/tinyasr), WebAssembly, and Silero VAD, Avak transforms speech into text directly on your device — without cloud services, external transcription APIs, subscriptions, or API keys.

Beyond personal dictation, Avak provides a public JavaScript API that allows other Obsidian plugins to integrate voice input, audio transcription, and recording capabilities into their own interfaces.

**No cloud. No external servers. Just your voice and your vault.**

---

## Features

### 1. Live Voice Dictation

- Convert speech into text in real time.
- Insert recognized text directly at the editor cursor.
- Automatically handle partial and finalized speech.
- Start and stop recording using the floating microphone.
- Work with supported text inputs throughout Obsidian.
- Choose between direct insertion and preview-based confirmation.

### 2. Audio File Transcription

Convert existing audio recordings into Markdown text without uploading them anywhere.

Supported formats:

- WAV
- MP3
- M4A
- AAC
- OGG
- WebM
- FLAC

Additional capabilities:

- Select a specific start and end time.
- Monitor transcription progress.
- View the transcript while processing.
- Insert the result into the active note.
- Save the completed transcript automatically.

### 3. Meeting Recording

Avak can record audio while performing live transcription.

- Save meeting audio as WAV.
- Store recordings in a configurable vault folder.
- Keep the audio and transcript locally.
- Use recording and transcription together.

### 4. Automatic Markdown Saving

Automatically save recognized text as individual Markdown files.

- Choose your preferred destination folder.
- Generate filenames based on date and time.
- Add customizable YAML frontmatter.
- Preserve transcripts as ordinary Markdown files.

### 5. Persian Calendar Integration

Avak supports advanced date metadata when working with the Persian Calendar plugin.

Available calendar information includes:

- Jalali date
- Gregorian date
- Hijri date
- Persian month names
- Seasons
- Holidays
- Calendar events
- Localized numbers

The plugin can also operate without the Persian Calendar plugin, using the built-in Persian calendar fallback for date conversion.

### 6. Multiple Languages

Avak supports multiple speech recognition languages, including:

| Language          | Code    |
| ----------------- | ------- |
| Persian           | `fa`    |
| English           | `en`    |
| Persian + English | `en-fa` |
| Arabic            | `ar`    |
| German            | `de`    |
| French            | `fr`    |
| Spanish           | `es`    |
| Italian           | `it`    |
| Portuguese        | `pt`    |
| Russian           | `ru`    |
| Ukrainian         | `uk`    |
| Turkish           | `tr`    |
| Azerbaijani       | `az`    |
| Chinese           | `zh`    |
| Hindi             | `hi`    |
| Marathi           | `mr`    |
| Urdu              | `ur`    |
| Polish            | `pl`    |
| Czech             | `cs`    |
| Slovak            | `sk`    |
| Indonesian        | `id`    |
| Malay             | `ms`    |
| Uzbek             | `uz`    |
| Khmer             | `km`    |

Some languages share the same underlying model package.

### 7. Memory Management

Speech recognition models can consume significant memory.

Avak includes several mechanisms to manage resources:

- Automatic engine unloading after inactivity.
- Configurable idle timeout.
- Automatic memory release on mobile devices.
- Cached model management.
- Individual language-pack deletion.
- Complete offline asset cleanup.

---

## Privacy and Offline Architecture

Avak is designed around local processing.

Speech recognition runs using:

- TinyASR
- WebAssembly
- Web Workers
- Silero Voice Activity Detection (VAD)
- IndexedDB for locally cached recognition assets

The first time you use a recognition language, Avak downloads the required engine assets and language model.

These assets are stored locally in IndexedDB.

After downloading the required assets, speech recognition works offline.

**Your microphone audio is not uploaded to an external transcription server.**

Internet access is only needed when downloading recognition assets for the first time or when obtaining assets that are not already cached.

---

## Installation

### Community Plugins

When available in the Obsidian Community Plugins directory:

1. Open Settings.
2. Go to Community Plugins.
3. Search for Avak.
4. Install and enable the plugin.

### Manual Installation

1. Download the latest release files:

   - `main.js`
   - `manifest.json`
   - `styles.css`

2. Create the following directory inside your vault:

   `.obsidian/plugins/voice-type/`

3. Copy the three files into this directory.

4. Restart or reload Obsidian.

5. Enable Avak under Settings → Community Plugins.

### Using BRAT

1. Install the BRAT plugin.

2. Open BRAT settings.

3. Select Add Beta Plugin.

4. Enter:

   `https://github.com/singhaf9270/Obsidian--Avak`

5. Install and enable Avak.

---

## First-Time Setup

On the first use, Avak downloads the recognition engine, voice activity detection assets, and the selected language model.

The download size depends on the selected language and required assets.

Once downloaded, these assets remain cached locally.

You can manage downloaded assets from:

**Settings → Avak → Offline Asset Management**

---

## How to Use

### Live Dictation

1. Open a Markdown note.
2. Place the cursor where you want the text to appear.
3. Click the microphone icon.
4. Start speaking.
5. Click the microphone again to finish.

When Direct Dictation is enabled, recognized speech is inserted directly into the note.

### Preview Mode

If you prefer reviewing your speech before inserting it:

1. Disable Direct Dictation in settings.
2. Start recording.
3. Review the generated transcript.
4. Confirm or cancel the result.

### Audio Transcription

1. Select the audio transcription command or ribbon icon.
2. Choose a local audio file.
3. Optionally select a specific time range.
4. Start transcription.
5. Review the result and save or insert it.

---

## Settings

| Setting                     | Description                            |
| --------------------------- | -------------------------------------- |
| Interface Language          | English or Persian interface           |
| Recognition Language        | Select the speech recognition language |
| Direct Dictation            | Insert text immediately or use preview |
| Microphone Position         | Cursor, bottom-right, or bottom-left   |
| Automatic Transcript Saving | Save transcripts as Markdown files     |
| Transcript Folder           | Choose the destination folder          |
| Meeting Audio Recording     | Save recordings as WAV                 |
| Audio Folder                | Choose the audio destination           |
| Automatic Memory Release    | Unload recognition resources on mobile |
| Idle Timeout                | Configure automatic engine unloading   |
| Calendar Type               | Jalali or Gregorian                    |
| Persian Numerals            | Use Persian digits in metadata         |
| Hijri Calendar Basis        | Iran or Umm al-Qura                    |
| Frontmatter                 | Enable or disable YAML metadata        |
| Frontmatter Template        | Customize saved-note properties        |

---

# Developer Documentation

## Public API

Avak exposes a public JavaScript API so other Obsidian plugins can integrate its speech recognition capabilities.

This makes Avak more than a standalone dictation tool: it can also serve as a shared voice-input engine for the Obsidian plugin ecosystem.

### Accessing the API

Avak keeps its original plugin ID:

`voice-type`

You can access the API through Obsidian's plugin manager:

```javascript
const avak = this.app.plugins
  .getPlugin("voice-type")?.api;

if (!avak) {
  new Notice("Avak is not installed or enabled.");
  return;
}
```

The API is also exposed through global references:

```javascript
window.AvakAPI
window.AvakPlugins?.avak
window.VoiceTypePlugins?.["voice-type"]
```

**Recommended:** Use the Obsidian plugin manager rather than relying on global variables.

### API Version

Current API version: `3`

```javascript
console.log(avak.version);
```

### Available Methods

| Method                      | Description                             |
| --------------------------- | --------------------------------------- |
| `isRecording()`             | Check whether recording is active       |
| `isRecorderOpen()`          | Check whether the Avak recorder is open |
| `getState()`                | Get the recognition engine state        |
| `getSettings()`             | Retrieve current settings               |
| `getLanguages()`            | Retrieve available languages            |
| `startRecording()`          | Start voice recording                   |
| `stopRecording()`           | Stop recording and retrieve transcript  |
| `cancelRecording()`         | Cancel the current recording            |
| `toggleRecording()`         | Toggle recording                        |
| `dictate()`                 | Open a dedicated dictation modal        |
| `attachToInput()`           | Attach a microphone to an input element |
| `openRecorder()`            | Open the Avak recorder                  |
| `closeRecorder()`           | Close the recorder                      |
| `openFileTranscriber()`     | Open the audio transcription interface  |
| `transcribeFile()`          | Transcribe a JavaScript File            |
| `transcribeVaultFile()`     | Transcribe an audio file from the vault |
| `cancelFileTranscription()` | Cancel file transcription               |
| `insertAtCursor()`          | Insert text at the active cursor        |
| `releaseMemory()`           | Release recognition engine resources    |
| `on()`                      | Subscribe to Avak events                |

### Example 1: Basic Dictation

```javascript
const avak = this.app.plugins
  .getPlugin("voice-type")?.api;

if (!avak) return;

await avak.startRecording({
  language: "fa",

  onTranscript: (text) => {
    console.log("Transcript:", text);
  },

  onStateChange: (state) => {
    console.log("Recording state:", state);
  },

  onError: (error) => {
    console.error(error);
  }
});
```

Stop recording:

```javascript
const result = await avak.stopRecording();

console.log(result.text);
```

### Example 2: Attach a Microphone to an Input

One of the most useful API features is `attachToInput()`.

It allows other plugins to add a voice-input button to their own text fields.

```javascript
const avak = this.app.plugins
  .getPlugin("voice-type")?.api;

if (!avak) return;

const input = document.createElement("textarea");

const voiceInput = avak.attachToInput(input, {
  language: "fa",
  mode: "append",

  onTranscript: (text, value) => {
    console.log("Recognized:", text);
    console.log("Input:", value);
  },

  onStart: () => {
    console.log("Recording started");
  },

  onStop: (text, value) => {
    console.log("Recording finished:", text);
  }
});
```

The returned object provides:

```javascript
voiceInput.start();
voiceInput.stop();
voiceInput.toggle();
voiceInput.isRecording();
voiceInput.destroy();
```

Always call `destroy()` when the input component is removed to clean up its microphone button and event listeners.

#### Input Modes

| Mode      | Behavior                                      |
| --------- | --------------------------------------------- |
| `append`  | Append recognized speech to the existing text |
| `replace` | Replace the existing text                     |
| `cursor`  | Insert speech at the current cursor position  |

Example:

```javascript
avak.attachToInput(input, {
  language: "fa",
  mode: "cursor"
});
```

The `cursor` mode supports standard input and textarea selection positions.

For contenteditable elements, insertion behavior falls back to append-style handling.

Additional options:

- `buttonContainer`: Custom container for the microphone button.
- `buttonClass`: Additional CSS class.
- `uiLanguage`: Button interface language.
- `language`: Recognition language.
- `onTranscript`: Transcript callback.
- `onStart`: Recording-start callback.
- `onStop`: Recording-stop callback.
- `onError`: Error callback.

### Example 3: Dictation Modal

You can open an independent dictation modal and receive the final text:

```javascript
const text = await avak.dictate({
  language: "fa",
  autoStart: true,
  confirmText: "Insert"
});

if (text) {
  console.log(text);
}
```

The modal returns the confirmed transcript or `null` when cancelled.

### Example 4: Transcribe an Audio File

```javascript
const result = await avak.transcribeFile(file, {
  language: "fa",

  onStatus: (status) => {
    console.log(status);
  },

  onProgress: (progress) => {
    console.log(progress.percent);
  },

  onTranscript: (text) => {
    console.log(text);
  },

  onError: (error) => {
    console.error(error);
  }
});
```

### Example 5: Transcribe an Audio File from the Vault

```javascript
const result = await avak.transcribeVaultFile(
  "Recordings/meeting.wav",
  {
    language: "fa",

    onTranscript: (text) => {
      console.log(text);
    }
  }
);
```

### Example 6: Listen to Events

Avak provides workspace events for other plugins.

Available events:

| Event               | Description             |
| ------------------- | ----------------------- |
| `avak:state-change` | Recording state changes |
| `avak:transcript`   | Transcript updates      |
| `avak:complete`     | Recording completed     |

Example:

```javascript
const unsubscribe = avak.on(
  "transcript",
  (data) => {
    console.log(data.text);
    console.log(data.language);
  }
);
```

Remove the listener when it is no longer needed:

```javascript
unsubscribe();
```

Event payloads:

**`avak:state-change`**

```javascript
{
  state: "recording",
  language: "fa"
}
```

**`avak:transcript`**

```javascript
{
  text: "Recognized text",
  committed: "Finalized text",
  partial: "Current partial text",
  language: "fa"
}
```

### Example 7: Insert Text at Cursor

```javascript
avak.insertAtCursor("Hello from Avak!");
```

This inserts text at the active editor cursor or supported focused input.

### Example 8: Persian Calendar API

Avak also exposes calendar utilities:

```javascript
const dateInfo = avak.calendar.getDateTokens();

console.log(dateInfo.jalali_date);
console.log(dateInfo.gregorian_date);
console.log(dateInfo.hijri_date);
```

Build frontmatter:

```javascript
const frontmatter = avak.calendar.buildFrontmatter({
  source: "my-plugin",
  language: "fa"
});

console.log(frontmatter);
```

Available calendar methods:

- `calendar.getApi()`
- `calendar.getDateTokens(date, options)`
- `calendar.buildFrontmatter(meta)`

### API Integration Guidelines

When integrating Avak into another plugin:

1. Check whether Avak is installed and enabled.
2. Do not assume the API is available during plugin startup.
3. Handle missing plugins gracefully.
4. Use the `attachToInput()` method for input fields whenever appropriate.
5. Keep references to returned attachment objects.
6. Call `destroy()` when removing UI components.
7. Unsubscribe from events when your plugin unloads.
8. Avoid starting multiple recording sessions simultaneously.
9. Handle errors and cancelled recordings.
10. Do not directly manipulate Avak's internal recognition engine.

Avak's API is designed to let other plugins use voice recognition without implementing their own speech-to-text engine.

---

## Integration with Other Plugins

Avak can be integrated into different Obsidian plugins and workflows.

Possible use cases include:

- Task managers
- Project management tools
- Quick capture interfaces
- Metadata editors
- Forms and custom input fields
- Meeting management tools
- Knowledge management workflows

For example, a task manager can use Avak to dictate task titles, descriptions, tags, and other text fields without implementing a separate speech recognition system.

The integration does not require the other plugin to download or manage its own recognition models.

**One recognition engine. Multiple plugins. A unified voice-input experience.**

---

## Requirements

- Obsidian 1.5.0 or later.
- Microphone access.
- Internet connection for initial model downloads.
- Sufficient available memory for the selected recognition model.

Avak supports both desktop and mobile Obsidian.

Actual recognition performance depends on device hardware, available memory, microphone quality, and the selected language model.

---

## Development

Clone the repository:

```bash
git clone https://github.com/singhaf9270/Obsidian--Avak.git

cd Obsidian--Avak
```

Install dependencies:

```bash
npm install
```

Build the plugin:

```bash
npm run build
```

Development mode:

```bash
npm run dev
```

Copy the generated plugin files into:

```text
<vault>/.obsidian/plugins/voice-type/
```

---

## License

Avak is licensed under the **GPL-3.0-or-later** license.

See [LICENSE](LICENSE) for details.

Avak uses [TinyASR](https://github.com/dkaraush/tinyasr) for offline speech recognition.

---

## Support & Community

Avak is part of the Obsidian plugin ecosystem developed by Saeed Ghobadi.

Follow the project and join the community:

- **Telegram:** [@obsidiantut](https://t.me/obsidiantut)
- **YouTube:** [@obsidiantut](https://youtube.com/@obsidiantut)
- **Bale:** [@obsidiantut](https://ble.ir/obsidiantut)

### Support Development

If you find Avak useful, you can support its continued development:

[Support the Developer](https://reymit.ir/singhaf9270)

---

**Avak — Give your thoughts a voice.**
