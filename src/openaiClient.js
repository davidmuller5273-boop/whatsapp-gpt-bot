import OpenAI, { toFile } from "openai";
import {
  SUPPORTED_LANGUAGES,
  computeTargetLanguages,
  resolveLanguageCode
} from "./languages.js";
import { TtsService } from "./tts.js";

function estimateTokens(text) {
  if (!text) return 0;
  // Conservative estimate: ~1 token per 2.5 chars (covers CJK + Latin)
  return Math.max(1, Math.ceil(String(text).length / 2.5));
}

function safeJsonParse(raw) {
  if (!raw) return null;
  const trimmed = String(raw).trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const match = trimmed.match(/\{[\s\S]*\}/);
    if (match) {
      try {
        return JSON.parse(match[0]);
      } catch {
        return null;
      }
    }
    return null;
  }
}

function buildLanguageDescriptions(codes) {
  return codes
    .map((c) => {
      const info = SUPPORTED_LANGUAGES[c];
      return info ? `${c} (${info.enName} / ${info.zhName})` : c;
    })
    .join(", ");
}

export class GptClient {
  constructor(config) {
    this.config = config;
    const opts = {
      apiKey: config.openaiApiKey || "MISSING_KEY",
      timeout: config.openaiTimeoutMs || 45000,
      maxRetries: 1
    };
    if (config.openaiBaseUrl) {
      opts.baseURL = config.openaiBaseUrl;
    }
    this.client = new OpenAI(opts);
    this.tts = new TtsService({ config, client: this.client, logger: config.logger || console });
  }

  /**
   * Text-to-speech for a translated text. Returns WhatsApp-ready audio or throws (caller logs).
   */
  async synthesizeSpeech({ text, lang }) {
    return await this.tts.synthesize({ text, lang });
  }

  /**
   * TTS for several translated texts, merged into one voice note. Returns null if all failed.
   */
  async synthesizeMergedSpeech(items) {
    return await this.tts.synthesizeMerged(items);
  }

  _ensureKey() {
    if (!this.config.openaiApiKey) {
      throw new Error("未配置 OPENAI_API_KEY / AI_API_KEY，请检查服务器 .env 文件。");
    }
  }

  async _createCompletion(params) {
    this._ensureKey();
    try {
      return await this.client.chat.completions.create(params);
    } catch (err) {
      // Fallback for older OpenAI-compatible proxies that only accept max_tokens instead of max_completion_tokens
      const msg = String(err?.message || "");
      if (params.max_completion_tokens && /max_completion_tokens|unsupported|unknown parameter/i.test(msg)) {
        const retryParams = { ...params, max_tokens: params.max_completion_tokens };
        delete retryParams.max_completion_tokens;
        return await this.client.chat.completions.create(retryParams);
      }
      throw err;
    }
  }

  /**
   * Fixed-model bidirectional group text translation with language detection.
   * Always uses config.translateModel (never user-selectable).
   */
  async translateText({ text, configuredLanguages }) {
    const langList = buildLanguageDescriptions(configuredLanguages);
    const systemPrompt = [
      "You are a fast, accurate multilingual chat translator and language detector.",
      `The group's configured languages are: ${langList}.`,
      "Tasks:",
      "1. Detect the primary language of the user's message and return its ISO-639-1 code in detected_lang (e.g. tr, en, zh, ar, ru, ja, ko, es, fr, de, etc.).",
      "2. If detected_lang is one of the configured languages, translate the message into ALL OTHER configured languages.",
      "3. If detected_lang is NOT in the configured languages, translate the message into ALL configured languages.",
      "4. Preserve meaning, tone, names, numbers, and emojis naturally.",
      "5. If the message has no translatable words (only numbers/symbols/laughter/noise), set skip=true.",
      "Return ONLY valid JSON with this exact shape:",
      '{"detected_lang":"tr","detected_name":"土耳其语","skip":false,"translations":{"en":"...","zh":"..."}}'
    ].join("\n");

    const resp = await this._createCompletion({
      model: this.config.translateModel,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: text }
      ],
      max_completion_tokens: 1024
    });

    const raw = resp.choices?.[0]?.message?.content || "";
    const parsed = safeJsonParse(raw);
    const totalTokens = resp.usage?.total_tokens ?? estimateTokens(text + raw);

    if (!parsed) {
      return { detectedLang: "unknown", detectedName: "未知", skip: true, translations: {}, totalTokens };
    }

    const detectedLang = resolveLanguageCode(parsed.detected_lang) || String(parsed.detected_lang || "unknown").toLowerCase();
    const targetCodes = computeTargetLanguages(detectedLang, configuredLanguages);
    const filteredTranslations = {};
    for (const code of targetCodes) {
      const val = parsed.translations?.[code];
      if (val && String(val).trim()) {
        filteredTranslations[code] = String(val).trim();
      }
    }

    const info = SUPPORTED_LANGUAGES[detectedLang];
    return {
      detectedLang,
      detectedName: info ? info.zhName : (parsed.detected_name || detectedLang),
      skip: Boolean(parsed.skip) || Object.keys(filteredTranslations).length === 0,
      translations: filteredTranslations,
      totalTokens
    };
  }

  /**
   * Fixed-model image OCR / text recognition + bidirectional translation for groups.
   * Always uses config.translateModel.
   */
  async recognizeAndTranslateImage({ imageBuffer, mimeType = "image/jpeg", caption = "", configuredLanguages }) {
    const langList = buildLanguageDescriptions(configuredLanguages);
    const base64 = imageBuffer.toString("base64");
    const dataUrl = `data:${mimeType};base64,${base64}`;

    const systemPrompt = [
      "You are an OCR text recognizer and multilingual translator for a WhatsApp group.",
      `The group's configured languages are: ${langList}.`,
      "Tasks:",
      "1. Extract any readable text visible in the image (OCR). If a user caption is also provided, include it.",
      "2. If there is NO readable text in the image and NO caption, set has_text=false and skip=true.",
      "3. Otherwise detect the primary language (detected_lang as ISO-639-1 code) and translate the recognized text into the target languages:",
      "   - If detected_lang is in the configured languages, translate into ALL OTHER configured languages.",
      "   - Otherwise translate into ALL configured languages.",
      "Return ONLY valid JSON:",
      '{"has_text":true,"skip":false,"recognized_text":"...","detected_lang":"tr","detected_name":"土耳其语","translations":{"en":"...","zh":"..."}}'
    ].join("\n");

    const userContent = [
      {
        type: "text",
        text: caption
          ? `Recognize text in this image and also include this caption: ${caption}`
          : "Recognize any readable text in this image and translate it."
      },
      {
        type: "image_url",
        image_url: { url: dataUrl }
      }
    ];

    const resp = await this._createCompletion({
      model: this.config.translateModel,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userContent }
      ],
      max_completion_tokens: 1200
    });

    const raw = resp.choices?.[0]?.message?.content || "";
    const parsed = safeJsonParse(raw);
    const totalTokens = resp.usage?.total_tokens ?? estimateTokens(raw);

    if (!parsed || !parsed.has_text || parsed.skip) {
      return { hasText: false, skip: true, recognizedText: "", detectedLang: "unknown", translations: {}, totalTokens };
    }

    const detectedLang = resolveLanguageCode(parsed.detected_lang) || String(parsed.detected_lang || "unknown").toLowerCase();
    const targetCodes = computeTargetLanguages(detectedLang, configuredLanguages);
    const filteredTranslations = {};
    for (const code of targetCodes) {
      const val = parsed.translations?.[code];
      if (val && String(val).trim()) {
        filteredTranslations[code] = String(val).trim();
      }
    }

    const info = SUPPORTED_LANGUAGES[detectedLang];
    return {
      hasText: true,
      skip: Object.keys(filteredTranslations).length === 0,
      recognizedText: String(parsed.recognized_text || caption || "").trim(),
      detectedLang,
      detectedName: info ? info.zhName : (parsed.detected_name || detectedLang),
      translations: filteredTranslations,
      totalTokens
    };
  }

  /**
   * Voice note speech-to-text transcription.
   */
  async transcribeAudio({ audioBuffer, mimeType = "audio/ogg", fileName = "voice.ogg" }) {
    this._ensureKey();
    const cleanMime = String(mimeType || "audio/ogg").split(";")[0].trim();
    const ext = cleanMime.includes("mp4") || cleanMime.includes("m4a")
      ? "m4a"
      : cleanMime.includes("mpeg") || cleanMime.includes("mp3")
        ? "mp3"
        : cleanMime.includes("wav")
          ? "wav"
          : "ogg";
    const safeName = fileName.includes(".") ? fileName : `voice.${ext}`;
    const file = await toFile(audioBuffer, safeName, { type: cleanMime });

    const resp = await this.client.audio.transcriptions.create({
      file,
      model: this.config.transcribeModel
    });

    const text = typeof resp === "string" ? resp : (resp?.text || "");
    return { text: String(text).trim() };
  }

  /**
   * Private chat or @bot group GPT chat, supporting text and optional image vision.
   */
  async chatWithGpt({
    model,
    history = [],
    userText = "",
    imageBuffer = null,
    imageMimeType = "image/jpeg",
    maxCompletionTokens = null
  }) {
    const selectedModel = model || this.config.defaultChatModel;
    const systemPrompt = [
      "You are a helpful, concise AI assistant on WhatsApp.",
      "Reply in the same language the user uses (default to Simplified Chinese if unclear).",
      "When an image is provided, accurately read any text (OCR) and describe or answer questions about the image."
    ].join(" ");

    const messages = [{ role: "system", content: systemPrompt }];
    for (const h of history) {
      if (h && (h.role === "user" || h.role === "assistant") && h.content) {
        messages.push({ role: h.role, content: String(h.content) });
      }
    }

    if (imageBuffer) {
      const base64 = imageBuffer.toString("base64");
      const dataUrl = `data:${imageMimeType || "image/jpeg"};base64,${base64}`;
      const promptText = userText && userText.trim()
        ? userText.trim()
        : "请识别这张图片中的文字和主要内容，并用中文简洁回答。";
      messages.push({
        role: "user",
        content: [
          { type: "text", text: promptText },
          { type: "image_url", image_url: { url: dataUrl } }
        ]
      });
    } else {
      messages.push({ role: "user", content: String(userText || "") });
    }

    const params = {
      model: selectedModel,
      messages
    };
    const cap = this.config.chatMaxTokens || 2000;
    const limit = maxCompletionTokens && maxCompletionTokens > 0 ? Math.min(cap, maxCompletionTokens) : cap;
    params.max_completion_tokens = Math.max(64, Math.floor(limit));

    const resp = await this._createCompletion(params);
    const reply = (resp.choices?.[0]?.message?.content || "").trim() || "（模型未返回内容）";
    const promptTokens = resp.usage?.prompt_tokens ?? estimateTokens(userText);
    const completionTokens = resp.usage?.completion_tokens ?? estimateTokens(reply);
    const totalTokens = resp.usage?.total_tokens ?? (promptTokens + completionTokens);

    return {
      model: selectedModel,
      reply,
      promptTokens,
      completionTokens,
      totalTokens
    };
  }
}
