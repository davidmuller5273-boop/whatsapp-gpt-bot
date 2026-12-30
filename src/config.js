import path from "node:path";
import dotenv from "dotenv";
import {
  DEFAULT_TTS_MODEL,
  DEFAULT_TTS_VOICE,
  parseBoolFlag,
  parseLanguageMap
} from "./tts.js";

dotenv.config();

function parseCsv(value, fallback = []) {
  if (!value || !String(value).trim()) return [...fallback];
  return String(value)
    .split(/[,，\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function parsePositiveInt(value, fallback) {
  const n = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function normalizePhoneOrId(input) {
  if (!input) return "";
  const raw = String(input).trim();
  if (!raw) return "";
  if (raw.endsWith("@lid")) {
    return raw.split(":")[0].toLowerCase();
  }
  // Strip WhatsApp JID domain and device suffix (e.g. 8613800138000:12@s.whatsapp.net -> 8613800138000)
  const beforeAt = raw.includes("@") ? raw.split("@")[0] : raw;
  const beforeColon = beforeAt.includes(":") ? beforeAt.split(":")[0] : beforeAt;
  const digits = beforeColon.replace(/[^0-9]/g, "");
  return digits || beforeColon.toLowerCase();
}

export function loadConfig(env = process.env) {
  const defaultAllowedModels = [
    "gpt-5.5",
    "gpt-6.3-astra",
    "gpt-6.2-sol",
    "gpt-6.1-terra",
    "gpt-6-luna",
    "gpt-5.4-mini",
    "gpt-4o-mini"
  ];

  const defaultChatModel = (env.DEFAULT_CHAT_MODEL || "gpt-5.5").trim();
  const allowedChatModels = parseCsv(env.ALLOWED_CHAT_MODELS, defaultAllowedModels);
  if (!allowedChatModels.includes(defaultChatModel)) {
    allowedChatModels.unshift(defaultChatModel);
  }

  const buttonModeRaw = (env.BUTTON_MODE || "interactive").trim().toLowerCase();
  const buttonMode = ["interactive", "poll", "text"].includes(buttonModeRaw)
    ? buttonModeRaw
    : "interactive";

  return {
    openaiApiKey: (env.OPENAI_API_KEY || env.AI_API_KEY || "").trim(),
    openaiBaseUrl: (env.OPENAI_BASE_URL || env.AI_BASE_URL || "").trim(),
    // Fixed translation model (users cannot change this via bot commands)
    translateModel: (env.TRANSLATE_MODEL || "gpt-5.4-mini").trim(),
    // Default selectable private/@bot GPT chat model
    defaultChatModel,
    allowedChatModels,
    // Speech-to-text model for voice note recognition
    transcribeModel: (env.TRANSCRIBE_MODEL || "whisper-1").trim(),
    // Owner phone numbers / JIDs (always have full admin privileges)
    ownerIds: parseCsv(env.OWNER_PHONES || env.OWNER_JIDS || "").map(normalizePhoneOrId).filter(Boolean),
    // Stranger private chat daily limits (whichever hits first)
    strangerDailyLimitCount: parsePositiveInt(env.STRANGER_DAILY_LIMIT_COUNT, 2),
    strangerDailyLimitTokens: parsePositiveInt(env.STRANGER_DAILY_LIMIT_TOKENS, 1000),
    // Default group translation languages: Turkish, English, Chinese
    defaultGroupLanguages: parseCsv(env.DEFAULT_GROUP_LANGUAGES, ["tr", "en", "zh"]).map((s) => s.toLowerCase()),
    buttonMode,
    pairingPhone: normalizePhoneOrId(env.WA_PAIRING_PHONE || ""),
    dataDir: path.resolve(env.DATA_DIR || "./data"),
    timezone: (env.TZ || env.TIMEZONE || "Asia/Shanghai").trim(),
    maxHistoryMessages: parsePositiveInt(env.MAX_HISTORY_MESSAGES, 12),
    maxAudioBytes: parsePositiveInt(env.MAX_AUDIO_BYTES, 25 * 1024 * 1024),
    maxImageBytes: parsePositiveInt(env.MAX_IMAGE_BYTES, 10 * 1024 * 1024),
    enableVoiceRecognition: env.ENABLE_VOICE_RECOGNITION !== "0",
    enableImageRecognition: env.ENABLE_IMAGE_RECOGNITION !== "0",
    openaiTimeoutMs: parsePositiveInt(env.OPENAI_TIMEOUT_MS, 45000),
    // Cap reply length so relays like OpenRouter do not reserve credits for the model max output
    chatMaxTokens: parsePositiveInt(env.CHAT_MAX_TOKENS, 2000),
    logLevel: (env.LOG_LEVEL || "info").trim(),
    // Text-to-speech for group translations (defaults work when these keys are absent from .env)
    ttsEnabled: parseBoolFlag(env.TTS_ENABLED, true),
    ttsModel: (env.TTS_MODEL || DEFAULT_TTS_MODEL).trim(),
    ttsVoice: (env.TTS_VOICE || DEFAULT_TTS_VOICE).trim(),
    // Optional per-language overrides, e.g. TTS_VOICE_MAP=zh=longanhuan_v3.1,en=eve
    ttsVoiceMap: parseLanguageMap(env.TTS_VOICE_MAP),
    ttsModelMap: parseLanguageMap(env.TTS_MODEL_MAP),
    ttsMaxChars: parsePositiveInt(env.TTS_MAX_CHARS, 600),
    ttsTimeoutMs: parsePositiveInt(env.TTS_TIMEOUT_MS, parsePositiveInt(env.OPENAI_TIMEOUT_MS, 45000))
  };
}
