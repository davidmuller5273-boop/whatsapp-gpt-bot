export const SUPPORTED_LANGUAGES = {
  tr: { code: "tr", zhName: "土耳其语", enName: "Turkish", flag: "🇹🇷" },
  en: { code: "en", zhName: "英语", enName: "English", flag: "🇺🇸" },
  zh: { code: "zh", zhName: "中文", enName: "Chinese (Simplified)", flag: "🇨🇳" },
  ar: { code: "ar", zhName: "阿拉伯语", enName: "Arabic", flag: "🇸🇦" },
  ru: { code: "ru", zhName: "俄语", enName: "Russian", flag: "🇷🇺" },
  es: { code: "es", zhName: "西班牙语", enName: "Spanish", flag: "🇪🇸" },
  fr: { code: "fr", zhName: "法语", enName: "French", flag: "🇫🇷" },
  de: { code: "de", zhName: "德语", enName: "German", flag: "🇩🇪" },
  ja: { code: "ja", zhName: "日语", enName: "Japanese", flag: "🇯🇵" },
  ko: { code: "ko", zhName: "韩语", enName: "Korean", flag: "🇰🇷" },
  pt: { code: "pt", zhName: "葡萄牙语", enName: "Portuguese", flag: "🇵🇹" },
  vi: { code: "vi", zhName: "越南语", enName: "Vietnamese", flag: "🇻🇳" },
  th: { code: "th", zhName: "泰语", enName: "Thai", flag: "🇹🇭" },
  id: { code: "id", zhName: "印尼语", enName: "Indonesian", flag: "🇮🇩" },
  hi: { code: "hi", zhName: "印地语", enName: "Hindi", flag: "🇮🇳" },
  it: { code: "it", zhName: "意大利语", enName: "Italian", flag: "🇮🇹" }
};

export const LANGUAGE_PRESETS = {
  default: { label: "默认（土/英/中）", langs: ["tr", "en", "zh"] },
  tr_zh: { label: "土/中双向", langs: ["tr", "zh"] },
  en_zh: { label: "英/中双向", langs: ["en", "zh"] },
  tr_en_zh_ar: { label: "土/英/中/阿", langs: ["tr", "en", "zh", "ar"] },
  tr_en_zh_ru: { label: "土/英/中/俄", langs: ["tr", "en", "zh", "ru"] }
};

const ALIAS_MAP = new Map([
  ["tr", "tr"], ["turkish", "tr"], ["türkçe", "tr"], ["土耳其语", "tr"], ["土耳其", "tr"], ["土语", "tr"], ["土", "tr"],
  ["en", "en"], ["english", "en"], ["英语", "en"], ["英文", "en"], ["英", "en"],
  ["zh", "zh"], ["zh-cn", "zh"], ["zh-hans", "zh"], ["zh-tw", "zh"], ["chinese", "zh"], ["中文", "zh"], ["汉语", "zh"], ["中", "zh"],
  ["ar", "ar"], ["arabic", "ar"], ["阿拉伯语", "ar"], ["阿语", "ar"], ["阿", "ar"],
  ["ru", "ru"], ["russian", "ru"], ["俄语", "ru"], ["俄文", "ru"], ["俄", "ru"],
  ["es", "es"], ["spanish", "es"], ["西班牙语", "es"], ["西语", "es"],
  ["fr", "fr"], ["french", "fr"], ["法语", "fr"], ["法文", "fr"],
  ["de", "de"], ["german", "de"], ["德语", "de"], ["德文", "de"],
  ["ja", "ja"], ["jp", "ja"], ["japanese", "ja"], ["日语", "ja"], ["日文", "ja"],
  ["ko", "ko"], ["kr", "ko"], ["korean", "ko"], ["韩语", "ko"], ["韩文", "ko"],
  ["pt", "pt"], ["portuguese", "pt"], ["葡萄牙语", "pt"], ["葡语", "pt"],
  ["vi", "vi"], ["vietnamese", "vi"], ["越南语", "vi"], ["越语", "vi"],
  ["th", "th"], ["thai", "th"], ["泰语", "th"], ["泰文", "th"],
  ["id", "id"], ["indonesian", "id"], ["印尼语", "id"],
  ["hi", "hi"], ["hindi", "hi"], ["印地语", "hi"],
  ["it", "it"], ["italian", "it"], ["意大利语", "it"]
]);

export function resolveLanguageCode(input) {
  if (!input) return null;
  const key = String(input).trim().toLowerCase();
  if (ALIAS_MAP.has(key)) return ALIAS_MAP.get(key);
  const short = key.split(/[-_]/)[0];
  return ALIAS_MAP.get(short) || null;
}

export function normalizeLanguageList(codes, fallback = ["tr", "en", "zh"]) {
  const out = [];
  for (const item of codes || []) {
    const code = resolveLanguageCode(item);
    if (code && SUPPORTED_LANGUAGES[code] && !out.includes(code)) {
      out.push(code);
    }
  }
  return out.length >= 2 ? out : [...fallback];
}

export function formatLanguageLabel(code) {
  const info = SUPPORTED_LANGUAGES[code];
  if (!info) return String(code);
  return `${info.flag} ${info.zhName}`;
}

export function formatLanguageList(codes) {
  return (codes || []).map((c) => formatLanguageLabel(c)).join(" / ");
}

/**
 * Compute bidirectional target languages for a detected source language.
 * - If source language is one of the group's configured languages, translate to all OTHER configured languages.
 * - If source language is outside the configured set (or unknown), translate to ALL configured languages.
 */
export function computeTargetLanguages(detectedLang, configuredLanguages) {
  const configured = normalizeLanguageList(configuredLanguages);
  const normalizedDetected = resolveLanguageCode(detectedLang);
  if (normalizedDetected && configured.includes(normalizedDetected)) {
    return configured.filter((code) => code !== normalizedDetected);
  }
  return configured;
}

export function isNonTranslatableNoise(text) {
  if (!text) return true;
  const trimmed = String(text).trim();
  if (!trimmed) return true;
  // Pure URLs
  if (/^(https?:\/\/\S+\s*)+$/i.test(trimmed)) return true;
  // Pure digits, punctuation, whitespace, emojis (no letters or CJK)
  const stripped = trimmed.replace(/[\p{P}\p{S}\p{N}\p{Z}\s]/gu, "");
  return stripped.length === 0;
}
