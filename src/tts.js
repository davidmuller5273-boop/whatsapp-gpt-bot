import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const DEFAULT_TTS_MODEL = "x-ai/grok-voice-tts-1.0";
// Eve: energetic, upbeat female voice (xAI docs / voice descriptions). Every Grok voice speaks every supported language.
export const DEFAULT_TTS_VOICE = "eve";

/**
 * Built-in per-language overrides used only while TTS_MODEL is the default Grok model.
 * Grok Voice TTS 1.0 officially lists 20 languages incl. tr, en, zh, ar, ru, es, fr, de, ja, ko, pt, vi, id, hi, it,
 * but not Thai. Eleven v3 lists Thai, and "sarah" is a female ElevenLabs voice.
 */
export const DEFAULT_TTS_LANGUAGE_OVERRIDES = {
  th: { model: "elevenlabs/eleven-v3", voice: "sarah" }
};

/**
 * Parse "th=sarah,zh=longanhuan_v3.1" (also accepts ":" separator and JSON object) into { lang: value }.
 */
export function parseLanguageMap(raw) {
  const out = {};
  if (!raw || !String(raw).trim()) return out;
  const text = String(raw).trim();
  if (text.startsWith("{")) {
    try {
      const obj = JSON.parse(text);
      for (const [k, v] of Object.entries(obj || {})) {
        if (k && v) out[String(k).trim().toLowerCase()] = String(v).trim();
      }
      return out;
    } catch {
      // fall through to key=value parsing
    }
  }
  for (const part of text.split(/[,，;\s]+/)) {
    const m = part.match(/^([A-Za-z-]+)[=:](.+)$/);
    if (m) out[m[1].toLowerCase()] = m[2].trim();
  }
  return out;
}

export function parseBoolFlag(value, fallback = true) {
  if (value === undefined || value === null || String(value).trim() === "") return fallback;
  const v = String(value).trim().toLowerCase();
  if (["0", "false", "off", "no", "disabled"].includes(v)) return false;
  if (["1", "true", "on", "yes", "enabled"].includes(v)) return true;
  return fallback;
}

export function detectAudioKind(buf) {
  if (!buf || buf.length < 4) return "unknown";
  if (buf.subarray(0, 4).toString("latin1") === "OggS") return "ogg";
  if (buf.subarray(0, 3).toString("latin1") === "ID3") return "mp3";
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return "mp3";
  if (buf.subarray(0, 4).toString("latin1") === "RIFF") return "wav";
  return "unknown";
}

export function truncateForSpeech(text, maxChars = 600) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  if (s.length <= maxChars) return s;
  return s.slice(0, maxChars).trim();
}

/**
 * Convert audio (mp3/wav/pcm...) to OGG/Opus mono 48kHz using ffmpeg pipes.
 */
export function convertToOggOpus(input, { ffmpegPath = "ffmpeg", timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    let proc;
    try {
      proc = spawn(
        ffmpegPath,
        ["-hide_banner", "-loglevel", "error", "-i", "pipe:0", "-vn", "-ac", "1", "-ar", "48000", "-c:a", "libopus", "-b:a", "32k", "-application", "voip", "-f", "ogg", "pipe:1"],
        { stdio: ["pipe", "pipe", "pipe"] }
      );
    } catch (err) {
      reject(err);
      return;
    }
    const chunks = [];
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { proc.kill("SIGKILL"); } catch {}
      reject(new Error("ffmpeg conversion timed out"));
    }, timeoutMs);
    proc.stdout.on("data", (c) => chunks.push(c));
    proc.stderr.on("data", (c) => { stderr += c.toString(); });
    proc.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    proc.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const out = Buffer.concat(chunks);
      if (code !== 0 || out.length === 0 || detectAudioKind(out) !== "ogg") {
        reject(new Error(`ffmpeg exited with code ${code}: ${stderr.slice(0, 200)}`));
        return;
      }
      resolve(out);
    });
    proc.stdin.on("error", () => {});
    proc.stdin.end(input);
  });
}


function runFfmpeg(args, { ffmpegPath = "ffmpeg", timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    let proc;
    try {
      proc = spawn(ffmpegPath, args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      reject(err);
      return;
    }
    const chunks = [];
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { proc.kill("SIGKILL"); } catch {}
      reject(new Error("ffmpeg timed out"));
    }, timeoutMs);
    proc.stdout.on("data", (c) => chunks.push(c));
    proc.stderr.on("data", (c) => { stderr += c.toString(); });
    proc.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    proc.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const out = Buffer.concat(chunks);
      if (code !== 0 || out.length === 0 || detectAudioKind(out) !== "ogg") {
        reject(new Error(`ffmpeg exited with code ${code}: ${stderr.slice(0, 200)}`));
        return;
      }
      resolve(out);
    });
  });
}

/**
 * Concatenate audio clips (mp3/ogg/wav) in order, with `gapSec` silence between them,
 * into one OGG/Opus mono 48kHz buffer. A single clip is just converted.
 */
export async function concatToOggOpus(clips, { gapSec = 0.4, ffmpegPath = "ffmpeg", timeoutMs = 20000 } = {}) {
  const list = (clips || []).filter((c) => c && c.length);
  if (list.length === 0) throw new Error("no audio clips to merge");
  if (list.length === 1) return await convertToOggOpus(list[0], { ffmpegPath, timeoutMs });

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wagpt-tts-"));
  try {
    const files = [];
    for (let i = 0; i < list.length; i++) {
      const f = path.join(dir, `clip${i}.audio`);
      await fs.writeFile(f, list[i]);
      files.push(f);
    }
    const args = ["-hide_banner", "-loglevel", "error"];
    for (const f of files) args.push("-i", f);
    const parts = [];
    const seq = [];
    files.forEach((_, i) => {
      parts.push(`[${i}:a]aresample=48000,aformat=sample_fmts=s16:channel_layouts=mono,asetpts=N/SR/TB[a${i}]`);
      if (i > 0) {
        parts.push(`anullsrc=r=48000:cl=mono,atrim=duration=${gapSec},asetpts=N/SR/TB[g${i}]`);
        seq.push(`[g${i}]`);
      }
      seq.push(`[a${i}]`);
    });
    const filter = `${parts.join(";")};${seq.join("")}concat=n=${seq.length}:v=0:a=1[out]`;
    args.push("-filter_complex", filter, "-map", "[out]", "-ac", "1", "-ar", "48000", "-c:a", "libopus", "-b:a", "32k", "-application", "voip", "-f", "ogg", "pipe:1");
    return await runFfmpeg(args, { ffmpegPath, timeoutMs });
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export class TtsService {
  /**
   * @param {object} opts
   * @param {object} opts.config
   * @param {import("openai").default} opts.client OpenAI SDK client pointed at OPENAI_BASE_URL
   * @param {object} [opts.logger]
   * @param {Function} [opts.convert] injectable converter for tests
   */
  constructor({ config, client, logger = console, convert = convertToOggOpus, concat = concatToOggOpus }) {
    this.config = config;
    this.client = client;
    this.logger = logger;
    this.convert = convert;
    this.concat = concat;
  }

  resolveVoice(langCode) {
    const lang = String(langCode || "").toLowerCase();
    const model = this.config.ttsModel || DEFAULT_TTS_MODEL;
    const voiceMap = this.config.ttsVoiceMap || {};
    const modelMap = this.config.ttsModelMap || {};
    const builtin = model === DEFAULT_TTS_MODEL ? DEFAULT_TTS_LANGUAGE_OVERRIDES[lang] : null;

    const chosenModel = modelMap[lang] || (builtin && !voiceMap[lang] ? builtin.model : model);
    let voice = voiceMap[lang];
    if (!voice) {
      if (builtin && chosenModel === builtin.model) voice = builtin.voice;
      else voice = this.config.ttsVoice || DEFAULT_TTS_VOICE;
    }
    return { model: chosenModel, voice };
  }


  /**
   * Request raw TTS audio (mp3) for one text. Returns { buffer, kind, lang, model, voice } or null.
   */
  async synthesizeRaw({ text, lang }) {
    const spoken = truncateForSpeech(text, this.config.ttsMaxChars || 600);
    if (!spoken) return null;
    if (!this.config.openaiApiKey) {
      throw new Error("OPENAI_API_KEY missing");
    }
    const { model, voice } = this.resolveVoice(lang);
    const timeout = this.config.ttsTimeoutMs || this.config.openaiTimeoutMs || 45000;
    const resp = await this.client.audio.speech.create(
      { model, voice, input: spoken, response_format: "mp3" },
      { timeout, maxRetries: 0 }
    );
    const raw = Buffer.from(await resp.arrayBuffer());
    if (!raw.length) throw new Error("TTS returned empty audio");
    return { buffer: raw, kind: detectAudioKind(raw), lang, model, voice };
  }

  /**
   * Generate TTS for each { lang, text } (in the given order) and merge successful clips
   * into ONE OGG/Opus voice note with ~0.4s silence between languages.
   * Returns null when every language failed. Never throws for per-language failures.
   */
  async synthesizeMerged(items) {
    const list = (items || []).filter((it) => it && String(it.text || "").trim());
    if (!list.length) return null;
    const results = await Promise.all(
      list.map(async (it) => {
        try {
          return await this.synthesizeRaw({ text: String(it.text), lang: it.lang });
        } catch (err) {
          this.logger?.warn?.(
            { lang: it.lang, err: String(err?.message || err), status: err?.status },
            "TTS failed for one language"
          );
          return null;
        }
      })
    );
    const clips = results.filter((r) => r && r.buffer && r.buffer.length);
    if (!clips.length) return null;

    const timeout = this.config.ttsTimeoutMs || this.config.openaiTimeoutMs || 45000;
    const langs = clips.map((c) => c.lang);
    try {
      const ogg = await this.concat(clips.map((c) => c.buffer), { gapSec: 0.4, timeoutMs: Math.min(timeout, 20000) });
      return { buffer: ogg, mimetype: "audio/ogg; codecs=opus", ptt: true, langs, merged: clips.length > 1 };
    } catch (err) {
      this.logger?.warn?.(
        { langs, err: String(err?.message || err) },
        "ffmpeg merge of TTS clips failed; falling back to the first clip alone"
      );
    }

    const first = clips[0];
    if (first.kind === "ogg") {
      return { buffer: first.buffer, mimetype: "audio/ogg; codecs=opus", ptt: true, langs: [first.lang], merged: false };
    }
    try {
      const ogg = await this.convert(first.buffer, { timeoutMs: Math.min(timeout, 20000) });
      return { buffer: ogg, mimetype: "audio/ogg; codecs=opus", ptt: true, langs: [first.lang], merged: false };
    } catch (err) {
      this.logger?.warn?.(
        { lang: first.lang, err: String(err?.message || err) },
        "ffmpeg conversion to OGG/Opus failed; sending original audio without ptt"
      );
      return {
        buffer: first.buffer,
        mimetype: first.kind === "wav" ? "audio/wav" : "audio/mpeg",
        ptt: false,
        langs: [first.lang],
        merged: false
      };
    }
  }

  /**
   * Synthesize speech and prepare a WhatsApp-ready audio payload.
   * Returns { buffer, mimetype, ptt, lang, model, voice } or null when skipped.
   */
  async synthesize({ text, lang }) {
    const spoken = truncateForSpeech(text, this.config.ttsMaxChars || 600);
    if (!spoken) return null;
    if (!this.config.openaiApiKey) {
      throw new Error("OPENAI_API_KEY missing");
    }
    const { model, voice } = this.resolveVoice(lang);
    const timeout = this.config.ttsTimeoutMs || this.config.openaiTimeoutMs || 45000;

    const resp = await this.client.audio.speech.create(
      { model, voice, input: spoken, response_format: "mp3" },
      { timeout, maxRetries: 0 }
    );
    const raw = Buffer.from(await resp.arrayBuffer());
    if (!raw.length) throw new Error("TTS returned empty audio");

    const kind = detectAudioKind(raw);
    if (kind === "ogg") {
      return { buffer: raw, mimetype: "audio/ogg; codecs=opus", ptt: true, lang, model, voice };
    }

    try {
      const ogg = await this.convert(raw, { timeoutMs: Math.min(timeout, 20000) });
      return { buffer: ogg, mimetype: "audio/ogg; codecs=opus", ptt: true, lang, model, voice };
    } catch (err) {
      this.logger?.warn?.(
        { lang, model, err: String(err?.message || err) },
        "ffmpeg conversion to OGG/Opus failed; sending original audio without ptt"
      );
      const mimetype = kind === "wav" ? "audio/wav" : "audio/mpeg";
      return { buffer: raw, mimetype, ptt: false, lang, model, voice };
    }
  }
}
