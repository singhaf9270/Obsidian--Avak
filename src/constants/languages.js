export const DB_NAME = "obsidian-voice-type-assets";

export const DB_VERSION = 1;

export const STORE_NAME = "assets";

export const REPO_RAW = "https://raw.githubusercontent.com/dkaraush/tinyasr/main";

/** @type {Record<string, AvakAssetDescriptor>} */
export const TINYASR_ASSETS = {
  wasm: {
    id: "tinyasr.wasm", label: "TinyASR WebAssembly Engine", labelFa: "موتور WebAssembly تاینی‌ای‌اس‌آر",
    url: `${REPO_RAW}/web/tinyasr.wasm`, gzipped: false, approxBytes: 1500000,
  },
  vad: {
    id: "silero_vad.onnx", label: "Silero VAD", labelFa: "تشخیص فعالیت صوتی Silero",
    url: `${REPO_RAW}/models/silero_vad.onnx.gz`, gzipped: true, approxBytes: 1800000,
  },
  "en-fa": { id: "en-fa.tzf", label: "Persian / English", labelFa: "فارسی / انگلیسی", url: `${REPO_RAW}/models/en-fa.tzf.gz`, gzipped: true, approxBytes: 30100000 },
  "en-ru-uk": { id: "en-ru-uk.tzf", label: "English / Russian / Ukrainian", labelFa: "انگلیسی / روسی / اوکراینی", url: `${REPO_RAW}/models/en-ru-uk.tzf.gz`, gzipped: true, approxBytes: 33500000 },
  "en-es-it-pt": { id: "en-es-it-pt.tzf", label: "English / Spanish / Italian / Portuguese", labelFa: "انگلیسی / اسپانیایی / ایتالیایی / پرتغالی", url: `${REPO_RAW}/models/en-es-it-pt.tzf.gz`, gzipped: true, approxBytes: 32200000 },
  uz: { id: "uz.tzf", label: "Uzbek", labelFa: "ازبکی", url: `${REPO_RAW}/models/uz.tzf.gz`, gzipped: true, approxBytes: 34200000 },
  "en-km": { id: "en-km.tzf", label: "English / Khmer", labelFa: "انگلیسی / خمری", url: `${REPO_RAW}/models/en-km.tzf.gz`, gzipped: true, approxBytes: 30100000 },
  ar: { id: "ar.tzf", label: "Arabic", labelFa: "عربی", url: `${REPO_RAW}/models/ar.tzf.gz`, gzipped: true, approxBytes: 31300000 },
  "id-ms": { id: "id-ms.tzf", label: "Indonesian / Malay", labelFa: "اندونزیایی / مالایی", url: `${REPO_RAW}/models/id-ms.tzf.gz`, gzipped: true, approxBytes: 31400000 },
  "fr-de": { id: "fr-de.tzf", label: "French / German", labelFa: "فرانسوی / آلمانی", url: `${REPO_RAW}/models/fr-de.tzf.gz`, gzipped: true, approxBytes: 32300000 },
  zh: { id: "zh.tzf", label: "Chinese", labelFa: "چینی", url: `${REPO_RAW}/models/zh.tzf.gz`, gzipped: true, approxBytes: 37200000 },
  "tr-az": { id: "tr-az.tzf", label: "Turkish / Azerbaijani", labelFa: "ترکی / آذربایجانی", url: `${REPO_RAW}/models/tr-az.tzf.gz`, gzipped: true, approxBytes: 31400000 },
  "hi-mr-ur": { id: "hi-mr-ur.tzf", label: "Hindi / Marathi / Urdu", labelFa: "هندی / مراتی / اردو", url: `${REPO_RAW}/models/hi-mr-ur.tzf.gz`, gzipped: true, approxBytes: 31900000 },
  "pl-cs-sk": { id: "pl-cs-sk.tzf", label: "Polish / Czech / Slovak", labelFa: "لهستانی / چکی / اسلواکی", url: `${REPO_RAW}/models/pl-cs-sk.tzf.gz`, gzipped: true, approxBytes: 31800000 },
};

/** @type {Record<string, string>} */
export const LANGUAGE_MODEL_MAP = {
  fa: "en-fa", en: "en-fa", "en-fa": "en-fa",
  ru: "en-ru-uk", uk: "en-ru-uk",
  es: "en-es-it-pt", it: "en-es-it-pt", pt: "en-es-it-pt",
  uz: "uz", km: "en-km", ar: "ar", id: "id-ms", ms: "id-ms",
  fr: "fr-de", de: "fr-de", zh: "zh", tr: "tr-az", az: "tr-az",
  hi: "hi-mr-ur", mr: "hi-mr-ur", ur: "hi-mr-ur",
  pl: "pl-cs-sk", cs: "pl-cs-sk", sk: "pl-cs-sk",
};

/** @type {Record<string, [string, string]>} */
export const LANGUAGE_LABELS = {
  fa: ["فارسی", "Persian"], en: ["انگلیسی", "English"], "en-fa": ["دوزبانه فارسی و انگلیسی", "Persian + English"],
  ru: ["روسی", "Russian"], uk: ["اوکراینی", "Ukrainian"], es: ["اسپانیایی", "Spanish"], it: ["ایتالیایی", "Italian"], pt: ["پرتغالی", "Portuguese"],
  uz: ["ازبکی", "Uzbek"], km: ["خمری", "Khmer"], ar: ["عربی", "Arabic"], id: ["اندونزیایی", "Indonesian"], ms: ["مالایی", "Malay"],
  fr: ["فرانسوی", "French"], de: ["آلمانی", "German"], zh: ["چینی", "Chinese"], tr: ["ترکی", "Turkish"], az: ["آذربایجانی", "Azerbaijani"],
  hi: ["هندی", "Hindi"], mr: ["مراتی", "Marathi"], ur: ["اردو", "Urdu"], pl: ["لهستانی", "Polish"], cs: ["چکی", "Czech"], sk: ["اسلواکی", "Slovak"],
};

export const LANGUAGE_OPTIONS = Object.keys(LANGUAGE_MODEL_MAP);
