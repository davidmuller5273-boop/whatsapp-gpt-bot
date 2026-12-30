import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadConfig } from "../src/config.js";
import { BotDatabase } from "../src/db.js";
import { BotRouter } from "../src/router.js";
import { TtsService, convertToOggOpus, detectAudioKind, parseLanguageMap, truncateForSpeech } from "../src/tts.js";

const OWNER = "8613800000001";
const GROUP = "120363000777@g.us";

function harness({ configEnv = {}, synth } = {}) {
  const config = loadConfig({
    OPENAI_API_KEY: "test-key-never-logged",
    OWNER_PHONES: OWNER,
    DEFAULT_GROUP_LANGUAGES: "tr,en,zh",
    ...configEnv
  });
  const db = new BotDatabase(":memory:", { ownerIds: config.ownerIds, defaultGroupLanguages: config.defaultGroupLanguages });
  const calls = { tts: [] };
  const ai = {
    async translateText({ text }) {
      if (text === "SKIPME") return { detectedLang: "en", skip: true, translations: {}, totalTokens: 1 };
      return { detectedLang: "tr", detectedName: "土耳其语", skip: false, translations: { en: "Hello world", zh: "你好世界" }, totalTokens: 10 };
    },
    async transcribeAudio() {
      return { text: "Merhaba" };
    },
    async recognizeAndTranslateImage() {
      return { hasText: true, skip: false, recognizedText: "İndirim", detectedLang: "tr", detectedName: "土耳其语", translations: { en: "Discount", zh: "折扣" }, totalTokens: 10 };
    },
    async synthesizeSpeech({ text, lang }) {
      calls.tts.push({ text, lang });
      if (synth) return synth({ text, lang });
      return { buffer: Buffer.from("OggS-fake"), mimetype: "audio/ogg; codecs=opus", ptt: true, lang };
    }
  };
  const sent = [];
  const warnings = [];
  const router = new BotRouter({ config, db, ai, logger: { info() {}, warn(o, m) { warnings.push(m); }, error() {} } });
  const transport = {
    botIdentifiers: ["999000111222@s.whatsapp.net"],
    async sendText(jid, text, quoted) {
      sent.push({ type: "text", jid, text, quoted: quoted?.key?.id || null });
    },
    async sendMenu(jid, senderId, menu) {
      sent.push({ type: "menu", jid, menu });
    },
    async sendAudio(jid, audio, quoted) {
      sent.push({ type: "audio", jid, audio, quoted: quoted?.key?.id || null });
    },
    async downloadMedia() {
      return Buffer.from("media");
    }
  };
  return { config, db, calls, sent, warnings, router, transport };
}

function groupMsg(id, message, sender = OWNER) {
  return { key: { id, remoteJid: GROUP, participant: `${sender}@s.whatsapp.net`, fromMe: false }, message };
}

test("TTS config defaults apply when .env has no TTS keys", () => {
  const c = loadConfig({});
  assert.equal(c.ttsEnabled, true);
  assert.equal(c.ttsModel, "x-ai/grok-voice-tts-1.0");
  assert.equal(c.ttsVoice, "eve");
  assert.equal(c.ttsMaxChars, 600);
  assert.equal(loadConfig({ TTS_ENABLED: "0" }).ttsEnabled, false);
  assert.deepEqual(parseLanguageMap("th=sarah, zh:eve"), { th: "sarah", zh: "eve" });
  assert.equal(truncateForSpeech("a".repeat(900)).length, 600);
});

test("Group text translation sends one voice note per target language after the text, quoting the original", async () => {
  const h = harness();
  const r = await h.router.handleEnvelope(groupMsg("t1", { conversation: "Merhaba dünya" }), h.transport);
  assert.equal(r.mode, "group_text_translate");
  assert.deepEqual(h.sent.map((s) => s.type), ["text", "audio", "audio"]);
  assert.deepEqual(h.calls.tts.map((c) => c.lang), ["en", "zh"]);
  assert.deepEqual(h.calls.tts.map((c) => c.text), ["Hello world", "你好世界"]);
  for (const a of h.sent.filter((s) => s.type === "audio")) {
    assert.equal(a.quoted, "t1");
    assert.equal(a.audio.ptt, true);
    assert.equal(a.audio.mimetype, "audio/ogg; codecs=opus");
  }
});

test("Group voice-note and image translations also get voice notes", async () => {
  const h = harness();
  await h.router.handleEnvelope(groupMsg("v1", { audioMessage: { mimetype: "audio/ogg; codecs=opus", ptt: true } }), h.transport);
  assert.deepEqual(h.sent.map((s) => s.type), ["text", "audio", "audio"]);
  h.sent.length = 0;
  h.calls.tts.length = 0;
  await h.router.handleEnvelope(groupMsg("i1", { imageMessage: { mimetype: "image/jpeg" } }), h.transport);
  assert.deepEqual(h.sent.map((s) => s.type), ["text", "audio", "audio"]);
  assert.deepEqual(h.calls.tts.map((c) => c.lang), ["en", "zh"]);
});

test("Skipped translation does not call TTS", async () => {
  const h = harness();
  const r = await h.router.handleEnvelope(groupMsg("s1", { conversation: "SKIPME" }), h.transport);
  assert.equal(r.reason, "translate_skipped");
  assert.equal(h.calls.tts.length, 0);
  assert.equal(h.sent.length, 0);
});

test("/voice off by admin skips TTS, /voice on restores it; non-admin cannot toggle", async () => {
  const h = harness();
  await h.router.handleEnvelope(groupMsg("c1", { conversation: "/voice off" }), h.transport);
  assert.match(h.sent.at(-1).text, /已关闭/);
  assert.equal(h.db.getGroupSettings(GROUP).voiceEnabled, false);

  h.sent.length = 0;
  await h.router.handleEnvelope(groupMsg("c2", { conversation: "Merhaba" }), h.transport);
  assert.deepEqual(h.sent.map((s) => s.type), ["text"]);
  assert.equal(h.calls.tts.length, 0);

  await h.router.handleEnvelope(groupMsg("c3", { conversation: "/voice on" }, "905550000009"), h.transport);
  assert.match(h.sent.at(-1).text, /仅管理员/);
  assert.equal(h.db.getGroupSettings(GROUP).voiceEnabled, false);

  await h.router.handleEnvelope(groupMsg("c4", { conversation: "/voice on" }), h.transport);
  h.sent.length = 0;
  await h.router.handleEnvelope(groupMsg("c5", { conversation: "Merhaba" }), h.transport);
  assert.deepEqual(h.sent.map((s) => s.type), ["text", "audio", "audio"]);

  // menu button toggles
  await h.router.handleAction("voice:toggle", { chatJid: GROUP, isGroup: true, senderId: OWNER, mentionedJids: [], quotedParticipant: "" }, null, h.transport);
  assert.equal(h.db.getGroupSettings(GROUP).voiceEnabled, false);
});

test("TTS_ENABLED=0 disables voice notes globally", async () => {
  const h = harness({ configEnv: { TTS_ENABLED: "0" } });
  await h.router.handleEnvelope(groupMsg("g1", { conversation: "Merhaba" }), h.transport);
  assert.deepEqual(h.sent.map((s) => s.type), ["text"]);
});

test("TTS failure only logs a warning and keeps the text translation", async () => {
  const h = harness({
    synth: async ({ lang }) => {
      if (lang === "en") throw Object.assign(new Error("402 Insufficient credits"), { status: 402 });
      return { buffer: Buffer.from("OggS-ok"), mimetype: "audio/ogg; codecs=opus", ptt: true, lang };
    }
  });
  const r = await h.router.handleEnvelope(groupMsg("f1", { conversation: "Merhaba" }), h.transport);
  assert.equal(r.handled, true);
  assert.equal(r.mode, "group_text_translate");
  assert.deepEqual(h.sent.map((s) => s.type), ["text", "audio"]);
  assert.match(h.sent[0].text, /英语：Hello world/);
  assert.equal(h.warnings.length, 1);
});

test("Existing DB without voice_enabled migrates safely and defaults to on", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wagpt-tts-"));
  const dbPath = path.join(dir, "old.sqlite3");
  const old = new DatabaseSync(dbPath);
  old.exec(`CREATE TABLE group_settings (group_jid TEXT PRIMARY KEY, auto_translate INTEGER NOT NULL DEFAULT 1, languages TEXT NOT NULL, updated_at TEXT NOT NULL);`);
  old.prepare("INSERT INTO group_settings (group_jid, auto_translate, languages, updated_at) VALUES (?, 0, ?, ?)").run(GROUP, JSON.stringify(["tr", "en"]), "2026-01-01");
  old.close();

  const db = new BotDatabase(dbPath, {});
  const s = db.getGroupSettings(GROUP);
  assert.equal(s.autoTranslate, false);
  assert.equal(s.voiceEnabled, true);
  assert.deepEqual(s.languages, ["tr", "en"]);
  db.setGroupVoiceEnabled(GROUP, false);
  assert.equal(db.getGroupSettings(GROUP).voiceEnabled, false);
  assert.equal(db.getGroupSettings(GROUP).autoTranslate, false);
  db.setGroupAutoTranslate(GROUP, true);
  assert.equal(db.getGroupSettings(GROUP).voiceEnabled, false);
  db.close();

  const again = new BotDatabase(dbPath, {});
  assert.equal(again.getGroupSettings(GROUP).voiceEnabled, false);
  again.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("TtsService calls OpenRouter speech with model/voice/mp3, converts to opus, falls back when ffmpeg fails", async () => {
  const mp3 = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(16)]);
  const requests = [];
  const client = {
    audio: {
      speech: {
        async create(body, opts) {
          requests.push({ body, opts });
          return { arrayBuffer: async () => mp3.buffer.slice(mp3.byteOffset, mp3.byteOffset + mp3.length) };
        }
      }
    }
  };
  const config = { ...loadConfig({ OPENAI_API_KEY: "k" }) };
  const okConvert = async () => Buffer.concat([Buffer.from("OggS"), Buffer.alloc(8)]);
  const svc = new TtsService({ config, client, logger: { warn() {} }, convert: okConvert });
  const out = await svc.synthesize({ text: "Merhaba", lang: "tr" });
  assert.equal(out.ptt, true);
  assert.equal(out.mimetype, "audio/ogg; codecs=opus");
  assert.equal(requests[0].body.model, "x-ai/grok-voice-tts-1.0");
  assert.equal(requests[0].body.voice, "eve");
  assert.equal(requests[0].body.response_format, "mp3");
  assert.ok(requests[0].opts.timeout > 0);

  const th = svc.resolveVoice("th");
  assert.deepEqual(th, { model: "elevenlabs/eleven-v3", voice: "sarah" });

  const mapped = new TtsService({ config: { ...config, ttsVoiceMap: { zh: "longanhuan_v3.1" } }, client, convert: okConvert });
  assert.equal(mapped.resolveVoice("zh").voice, "longanhuan_v3.1");

  const failing = new TtsService({ config, client, logger: { warn() {} }, convert: async () => { throw new Error("ffmpeg missing"); } });
  const fb = await failing.synthesize({ text: "Hello", lang: "en" });
  assert.equal(fb.ptt, false);
  assert.equal(fb.mimetype, "audio/mpeg");
});

test("ffmpeg converts mp3 to OGG/Opus", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const gen = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.5", "-c:a", "libmp3lame", "-f", "mp3", "pipe:1"]);
  if (gen.status !== 0) {
    t.skip("ffmpeg unavailable");
    return;
  }
  assert.equal(detectAudioKind(gen.stdout), "mp3");
  const ogg = await convertToOggOpus(gen.stdout);
  assert.equal(detectAudioKind(ogg), "ogg");
  assert.ok(ogg.includes(Buffer.from("OpusHead")));
});
