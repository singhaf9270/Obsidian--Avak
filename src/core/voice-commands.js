import { DEFAULT_VOICE_COMMANDS_TEXT, DELETE_WORD_TOKEN } from "../constants/defaults.js";
import { normalizePersianMatch } from "../utils/text.js";

/** @type {string | null} */
let _cachedVoiceCommandsKey = null;

/** @type {AvakVoiceCommandRule[]} */
let _cachedVoiceCommandsRules = [];

/** @param {string | null | undefined} rawText
 * @returns {AvakVoiceCommandRule[]} */
export function parseVoiceCommands(rawText) {
  const key = String(rawText ?? DEFAULT_VOICE_COMMANDS_TEXT);
  if (key === _cachedVoiceCommandsKey) return _cachedVoiceCommandsRules;
  const lines = key.split(/\r?\n/);
  /** @type {AvakVoiceCommandRule[]} */
  const rules = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const sepIdx = trimmed.indexOf("=>");
    if (sepIdx <= 0) continue;
    const rawPhrase = trimmed.slice(0, sepIdx).trim();
    const rawAction = trimmed.slice(sepIdx + 2).trim();
    const normPhrase = normalizePersianMatch(rawPhrase);
    if (!normPhrase || !rawAction) continue;
    let output = rawAction;
    if (rawAction === "{{NEWLINE}}") output = "\n";
    else if (rawAction === "{{PARAGRAPH}}") output = "\n\n";
    else if (rawAction === "{{TAB}}") output = "\t";
    else if (rawAction === "{{DELETE_WORD}}") output = DELETE_WORD_TOKEN;
    rules.push({
      phrase: normPhrase,
      words: normPhrase.split(" ").filter(Boolean),
      output,
      isMultiWord: normPhrase.includes(" "),
    });
  }
  rules.sort((a, b) => b.words.length - a.words.length || b.phrase.length - a.phrase.length);
  _cachedVoiceCommandsKey = key;
  _cachedVoiceCommandsRules = rules;
  return rules;
}

/** @param {string | null | undefined} rawText
 * @param {AvakSettings | null | undefined} settings
 * @returns {AvakVoiceCommandOp[]} */
export function processVoiceCommandsOnChunk(rawText, settings) {
  const clean = String(rawText || "").trim();
  if (!clean) return [];
  if (!settings?.enableVoiceCommands) {
    return [{ type: "text", value: clean }];
  }

  const rules = parseVoiceCommands(settings.voiceCommandsCustom);
  if (!rules.length) return [{ type: "text", value: clean }];

  const mode = settings.voiceCommandMode || "smart";
  const rawTokens = clean.split(/\s+/).filter(Boolean);
  const normTokens = rawTokens.map((tok) =>
    normalizePersianMatch(tok.replace(/^[.,!?;:،؛؟]+|[.,!?;:،؛؟]+$/g, ""))
  );

  /** @type {AvakVoiceCommandOp[]} */
  const ops = [];
  /** @param {string} val */
  const pushText = (val) => {
    if (!val) return;
    if (ops.length && ops[ops.length - 1].type === "text") {
      const prev = ops[ops.length - 1].value || "";
      const isAttachPunct = /^[.,!?;:،؛؟]+$/.test(val);
      const isControl = val === "\n" || val === "\n\n" || val === "\t";
      const prevEndsSpace = /\s$/.test(prev);
      if (isAttachPunct || isControl || prevEndsSpace) {
        ops[ops.length - 1].value = prev.replace(/[ ]+$/, "") + val;
      } else {
        ops[ops.length - 1].value = prev + " " + val;
      }
    } else {
      ops.push({ type: "text", value: val });
    }
  };

  let i = 0;
  while (i < rawTokens.length) {
    let matchedRule = null;
    for (const rule of rules) {
      const len = rule.words.length;
      if (i + len > normTokens.length) continue;

      let ok = true;
      for (let k = 0; k < len; k++) {
        if (normTokens[i + k] !== rule.words[k]) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;

      // Smart mode: multi-word commands match anywhere; single-word commands match
      // when spoken standalone or at the end of the utterance (to avoid false triggers).
      if (mode === "smart" && !rule.isMultiWord) {
        const atEnd = i + len === normTokens.length;
        const isStandalone = normTokens.length === 1;
        if (!atEnd && !isStandalone) continue;
      }

      matchedRule = rule;
      break;
    }

    if (matchedRule) {
      if (matchedRule.output === DELETE_WORD_TOKEN) {
        ops.push({ type: "delete_word" });
      } else {
        pushText(matchedRule.output);
      }
      i += matchedRule.words.length;
    } else {
      pushText(rawTokens[i]);
      i += 1;
    }
  }

  return ops;
}
