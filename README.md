# Avak for Obsidian

**Avak** is a fully offline speech-to-text plugin for Obsidian (Desktop & Mobile), powered by [TinyASR](https://github.com/dkaraush/tinyasr) (WebAssembly + Silero VAD). Dictate directly into your notes, transcribe audio files, and record meetings without sending your voice to any external server.

---

## Features

- **100% Offline & Private:** Speech recognition runs locally on your device using WebAssembly and Web Workers. No API keys, subscriptions, or cloud uploads required.
- **Direct Dictation Mode (Default):** Click the mic button to type recognized speech directly at your cursor without a confirmation popup; click again to stop.
- **Optional Preview & Confirmation Mode:** Prefer reviewing before inserting? Switch off Direct Dictation in settings to use the floating preview panel and confirmation bar.
- **Flexible Record Button Position:** Choose whether the mic button floats next to your text cursor or stays fixed in the bottom-right / bottom-left corner of the active note.
- **Audio-File Transcription:** Transcribe local audio files (`WAV`, `MP3`, `M4A`, `AAC`, `OGG`, `WebM`, `FLAC`) offline with optional start/end time ranges and low RAM usage.
- **Auto-Save & Meeting Recording:** Automatically archive transcripts as Markdown notes in your vault and optionally record meeting audio to `WAV` files.
- **20+ Languages Supported:** English, Persian, bilingual Persian/English, Arabic, German, French, Spanish, Italian, Portuguese, Russian, Ukrainian, Turkish, Azerbaijani, Chinese, Hindi, Urdu, Polish, Czech, Slovak, Indonesian, Malay, Uzbek, Khmer, and more.
- **Smart Memory Management:** Automatically unloads the recognition engine from RAM after idle time (or immediately on mobile) and lets you manage/delete cached language packs from settings.

---

## Installation

### Manual Installation
1. Download `main.js`, `manifest.json`, and `styles.css` from the [latest release](../../releases/latest).
2. Create a folder named `voice-type` inside your vault's `.obsidian/plugins/` directory.
3. Copy the three downloaded files into that folder.
4. Reload Obsidian and enable **Avak** under **Settings → Community plugins**.

### Using BRAT
1. Install the **BRAT** plugin from Community Plugins.
2. Open BRAT settings and click **Add Beta plugin**.
3. Enter this repository's URL and click **Add Plugin**.
4. Enable **Avak** in **Settings → Community plugins**.

---

## First-Time Use

When you start recording or transcribing for the first time, Avak downloads the TinyASR WebAssembly engine, Silero VAD, and your selected language pack (~30–37 MB) directly into Obsidian's local IndexedDB cache. After that, everything works completely offline.

---

## Settings Overview

| Setting | Description |
| :--- | :--- |
| **Interface language** | Switch the plugin UI between English and Persian (RTL/LTR). |
| **Recognition language** | Choose your dictation/transcription language pack. |
| **Direct dictation into note** | **On (default):** Type directly at cursor. **Off:** Show preview & confirmation bar. |
| **Record button position** | Float near cursor, or fix to bottom-right / bottom-left of the active note. |
| **Auto-save transcripts** | Save every transcript as a Markdown note in your chosen vault folder. |
| **Save audio file while transcribing** | Save a `WAV` recording alongside live transcription. |
| **Auto-release RAM after idle** | Unload the engine from memory after a set number of idle minutes. |
| **Offline asset management** | View cached size and delete individual or all downloaded models. |

---

## فارسی (Persian)

**Avak** یک افزونهٔ کاملاً آفلاین برای تبدیل گفتار به متن در ابسیدین (دسکتاپ و موبایل) است که با موتور [TinyASR](https://github.com/dkaraush/tinyasr) کار می‌کند و بدون نیاز به اینترنت یا سرور خارجی، صدای شما را به متن تبدیل می‌کند.

### امکانات اصلی
- **کاملاً آفلاین و امن:** تمام پردازش‌ها روی دستگاه خودتان انجام می‌شود و هیچ صدایی به اینترنت ارسال نمی‌گردد.
- **تایپ مستقیم (پیش‌فرض) یا باکس تأیید:** می‌توانید انتخاب کنید که متن هم‌زمان با صحبت مستقیم در یادداشت نوشته شود یا ابتدا در باکس پیش‌نمایش نمایش داده شده و پس از تأیید درج گردد.
- **محل دلخواه دکمهٔ ضبط:** امکان قرار دادن دکمهٔ میکروفون به صورت شناور کنار نشانگر متن یا ثابت در گوشهٔ پایین راست/چپ خود یادداشت.
- **تبدیل فایل صوتی به متن:** پشتیبانی از فرمت‌های `WAV`, `MP3`, `M4A`, `AAC`, `OGG`, `WebM`, `FLAC` همراه با انتخاب بازهٔ زمانی دلخواه.
- **ذخیرهٔ خودکار و مدیریت رم:** ذخیرهٔ خودکار متن‌ها در فایل Markdown، امکان ضبط صدای جلسات و آزادسازی خودکار حافظهٔ رم پس از اتمام کار.

---

## Support & Community

- **Telegram:** [@obsidiantut](https://t.me/obsidiantut)
- **YouTube:** [@obsidiantut](https://youtube.com/@obsidiantut)
- **Bale:** [@obsidiantut](https://ble.ir/obsidiantut)
- **Support the creator:** [Reymit](https://reymit.ir/singhaf9270)

## License

This project is licensed under the **GPL-3.0-or-later** license. Powered by [TinyASR](https://github.com/dkaraush/tinyasr).
