import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.js";
import { BotDatabase } from "../src/db.js";
import { MenuStateStore } from "../src/menus.js";
import { BotRouter } from "../src/router.js";

function createTestHarness() {
  const config = loadConfig({
    OPENAI_API_KEY: "test-key-never-logged",
    OWNER_PHONES: "8613800000001",
    TRANSLATE_MODEL: "gpt-5.4-mini",
    DEFAULT_CHAT_MODEL: "gpt-5.5",
    ALLOWED_CHAT_MODELS: "gpt-5.5,gpt-6.2-sol,gpt-5.4-mini",
    STRANGER_DAILY_LIMIT_COUNT: "2",
    STRANGER_DAILY_LIMIT_TOKENS: "1000",
    DEFAULT_GROUP_LANGUAGES: "tr,en,zh"
  });

  const db = new BotDatabase(":memory:", {
    ownerIds: config.ownerIds,
    defaultChatModel: config.defaultChatModel,
    defaultGroupLanguages: config.defaultGroupLanguages
  });

  const calls = { translate: [], imageTranslate: [], transcribe: [], chat: [] };
  const ai = {
    async translateText({ text, configuredLanguages }) {
      calls.translate.push({ text, configuredLanguages, model: config.translateModel });
      if (/merhaba/i.test(text)) {
        return {
          detectedLang: "tr",
          detectedName: "土耳其语",
          skip: false,
          translations: { en: "Hello", zh: "你好" },
          totalTokens: 50
        };
      }
      return {
        detectedLang: "zh",
        detectedName: "中文",
        skip: false,
        translations: { tr: "Merhaba", en: "Hello" },
        totalTokens: 50
      };
    },
    async recognizeAndTranslateImage({ caption, configuredLanguages }) {
      calls.imageTranslate.push({ caption, configuredLanguages, model: config.translateModel });
      if (caption === "NO_TEXT") {
        return { hasText: false, skip: true, recognizedText: "", detectedLang: "unknown", translations: {} };
      }
      return {
        hasText: true,
        skip: false,
        recognizedText: "İndirim %50",
        detectedLang: "tr",
        detectedName: "土耳其语",
        translations: { en: "50% Discount", zh: "五折优惠" },
        totalTokens: 120
      };
    },
    async transcribeAudio() {
      calls.transcribe.push({ model: config.transcribeModel });
      return { text: "Merhaba nasılsın" };
    },
    async chatWithGpt({ model, userText, imageBuffer, maxCompletionTokens }) {
      calls.chat.push({ model, userText, hasImage: Boolean(imageBuffer), maxCompletionTokens });
      const tokens = userText.includes("HEAVY") ? 1050 : 300;
      return {
        model,
        reply: `GPT(${model}): ${userText || "image-analyzed"}`,
        promptTokens: 100,
        completionTokens: tokens - 100,
        totalTokens: tokens
      };
    }
  };

  const sent = [];
  const menuState = new MenuStateStore();
  const sentMessageIds = new Set();
  const router = new BotRouter({ config, db, ai, menuState, sentMessageIds, logger: { info() {}, warn() {}, error() {} } });

  const transport = {
    botIdentifiers: ["999000111222@s.whatsapp.net"],
    async sendText(jid, text) {
      sent.push({ type: "text", jid, text });
      return { key: { id: `bot-${sent.length}` } };
    },
    async sendMenu(jid, senderId, menu) {
      menuState.setUserMenu(jid, senderId, menu.items);
      sent.push({ type: "menu", jid, senderId, menu });
      return { key: { id: `bot-${sent.length}` } };
    },
    async downloadMedia() {
      return Buffer.from("fake-binary-media");
    }
  };

  return { config, db, ai, calls, sent, router, transport, sentMessageIds };
}

test("Group text routes to fixed-model bidirectional translation, ignores bot own messages, and @bot routes to GPT", async () => {
  const { router, transport, calls, sent, sentMessageIds, db } = createTestHarness();
  const groupJid = "120363000001@g.us";

  // 1. Regular Turkish text in group -> fixed translateModel
  const r1 = await router.handleEnvelope({
    key: { id: "m1", remoteJid: groupJid, participant: "905551234567@s.whatsapp.net", fromMe: false },
    message: { conversation: "Merhaba dünya" }
  }, transport);
  assert.equal(r1.mode, "group_text_translate");
  assert.equal(calls.translate.length, 1);
  assert.equal(calls.translate[0].model, "gpt-5.4-mini");
  assert.match(sent.at(-1).text, /土耳其语/);
  assert.match(sent.at(-1).text, /英语：Hello/);
  assert.match(sent.at(-1).text, /中文：你好/);

  // 2. Anti-loop: bot's own fromMe message and sentMessageIds are ignored
  const rFromMe = await router.handleEnvelope({
    key: { id: "m2", remoteJid: groupJid, participant: "999000111222@s.whatsapp.net", fromMe: true },
    message: { conversation: "Merhaba" }
  }, transport);
  assert.equal(rFromMe.handled, false);

  sentMessageIds.add("m-loop");
  const rLoop = await router.handleEnvelope({
    key: { id: "m-loop", remoteJid: groupJid, participant: "905551234567@s.whatsapp.net", fromMe: false },
    message: { conversation: "Merhaba" }
  }, transport);
  assert.equal(rLoop.handled, false);

  // 3. Group @bot mention routes to GPT mode with default gpt-5.5
  const rMention = await router.handleEnvelope({
    key: { id: "m3", remoteJid: groupJid, participant: "905551234567@s.whatsapp.net", fromMe: false },
    message: {
      extendedTextMessage: {
        text: "@999000111222 介绍一下伊斯坦布尔",
        contextInfo: { mentionedJid: ["999000111222@s.whatsapp.net"] }
      }
    }
  }, transport);
  assert.equal(rMention.mode, "group_gpt");
  assert.equal(calls.chat.length, 1);
  assert.equal(calls.chat[0].model, "gpt-5.5");
  assert.equal(sent.at(-1).text, "GPT(gpt-5.5): 介绍一下伊斯坦布尔");

  db.close();
});

test("Private chat enforces stranger 2-use & 1000-token quota, supports model switching via interactive buttons, and exempts authorized users", async () => {
  const { router, transport, calls, sent, db } = createTestHarness();
  const strangerJid = "905559999999@s.whatsapp.net";
  const ownerJid = "8613800000001@s.whatsapp.net";

  // Switch model via interactive button response (does not consume quota)
  await router.handleEnvelope({
    key: { id: "btn1", remoteJid: strangerJid, fromMe: false },
    message: {
      interactiveResponseMessage: {
        nativeFlowResponseMessage: {
          paramsJson: JSON.stringify({ id: "setmodel:gpt-6.2-sol" })
        }
      }
    }
  }, transport);
  assert.equal(db.getUserModel(strangerJid), "gpt-6.2-sol");

  // 1st private GPT message -> allowed (300 tokens)
  const p1 = await router.handleEnvelope({
    key: { id: "p1", remoteJid: strangerJid, fromMe: false },
    message: { conversation: "你好" }
  }, transport);
  assert.equal(p1.mode, "private_gpt");
  assert.equal(calls.chat[0].model, "gpt-6.2-sol");

  // 2nd private GPT message -> allowed (600 tokens total, 2/2 count)
  const p2 = await router.handleEnvelope({
    key: { id: "p2", remoteJid: strangerJid, fromMe: false },
    message: { conversation: "第二个问题" }
  }, transport);
  assert.equal(p2.mode, "private_gpt");

  // 3rd private GPT message -> blocked!
  const p3 = await router.handleEnvelope({
    key: { id: "p3", remoteJid: strangerJid, fromMe: false },
    message: { conversation: "第三个问题" }
  }, transport);
  assert.equal(p3.mode, "quota_blocked");
  assert.equal(p3.reason, "count_exceeded");
  assert.equal(calls.chat.length, 2);

  // Owner authorizes the stranger -> now unlimited!
  await router.handleEnvelope({
    key: { id: "auth1", remoteJid: ownerJid, fromMe: false },
    message: { conversation: "/auth 905559999999" }
  }, transport);
  assert.equal(db.isAuthorized(strangerJid), true);

  const p4 = await router.handleEnvelope({
    key: { id: "p4", remoteJid: strangerJid, fromMe: false },
    message: { conversation: "授权后继续聊" }
  }, transport);
  assert.equal(p4.mode, "private_gpt");
  assert.equal(calls.chat.length, 3);

  // Another stranger hits 1000-token cap on 1st message -> blocked on 2nd
  const heavyStranger = "905558888888@s.whatsapp.net";
  await router.handleEnvelope({
    key: { id: "h1", remoteJid: heavyStranger, fromMe: false },
    message: { conversation: "HEAVY prompt" }
  }, transport);
  const h2 = await router.handleEnvelope({
    key: { id: "h2", remoteJid: heavyStranger, fromMe: false },
    message: { conversation: "second prompt" }
  }, transport);
  assert.equal(h2.mode, "quota_blocked");
  assert.equal(h2.reason, "tokens_exceeded");

  db.close();
});

test("Voice recognition and image recognition work in both group translation and private/@bot GPT modes with quota", async () => {
  const { router, transport, calls, sent, db } = createTestHarness();
  const groupJid = "120363000002@g.us";
  const strangerJid = "905557777777@s.whatsapp.net";

  // 1. Group voice note -> STT then fixed-model translation
  const gv = await router.handleEnvelope({
    key: { id: "gv1", remoteJid: groupJid, participant: "905551234567@s.whatsapp.net", fromMe: false },
    message: { audioMessage: { mimetype: "audio/ogg; codecs=opus", ptt: true } }
  }, transport);
  assert.equal(gv.mode, "group_voice_translate");
  assert.equal(calls.transcribe.length, 1);
  assert.equal(calls.translate.length, 1);
  assert.match(sent.at(-1).text, /语音识别：Merhaba nasılsın/);
  assert.match(sent.at(-1).text, /中文：你好/);

  // 2. Group image with text -> fixed-model OCR & translation
  const gi = await router.handleEnvelope({
    key: { id: "gi1", remoteJid: groupJid, participant: "905551234567@s.whatsapp.net", fromMe: false },
    message: { imageMessage: { mimetype: "image/jpeg" } }
  }, transport);
  assert.equal(gi.mode, "group_image_translate");
  assert.equal(calls.imageTranslate.length, 1);
  assert.match(sent.at(-1).text, /图片识别：İndirim %50/);
  assert.match(sent.at(-1).text, /五折优惠/);

  // 3. Group image with no text -> silent (no spam)
  const giNoText = await router.handleEnvelope({
    key: { id: "gi2", remoteJid: groupJid, participant: "905551234567@s.whatsapp.net", fromMe: false },
    message: { imageMessage: { mimetype: "image/jpeg", caption: "NO_TEXT" } }
  }, transport);
  assert.equal(giNoText.handled, false);

  // 4. Group image with @bot caption -> GPT vision mode
  const giMention = await router.handleEnvelope({
    key: { id: "gi3", remoteJid: groupJid, participant: "905551234567@s.whatsapp.net", fromMe: false },
    message: {
      imageMessage: {
        mimetype: "image/jpeg",
        caption: "@999000111222 这张图写了什么？",
        contextInfo: { mentionedJid: ["999000111222@s.whatsapp.net"] }
      }
    }
  }, transport);
  assert.equal(giMention.mode, "group_gpt");
  assert.equal(calls.chat.at(-1).hasImage, true);

  // 5. Private voice note + private image consume stranger's 2 daily uses, then 3rd is blocked BEFORE STT
  const pv = await router.handleEnvelope({
    key: { id: "pv1", remoteJid: strangerJid, fromMe: false },
    message: { audioMessage: { mimetype: "audio/ogg" } }
  }, transport);
  assert.equal(pv.mode, "private_gpt");
  assert.equal(calls.transcribe.length, 2);

  const pi = await router.handleEnvelope({
    key: { id: "pi1", remoteJid: strangerJid, fromMe: false },
    message: { imageMessage: { mimetype: "image/png", caption: "帮我看这张图" } }
  }, transport);
  assert.equal(pi.mode, "private_gpt");
  assert.equal(calls.chat.at(-1).hasImage, true);

  const pvBlocked = await router.handleEnvelope({
    key: { id: "pv2", remoteJid: strangerJid, fromMe: false },
    message: { audioMessage: { mimetype: "audio/ogg" } }
  }, transport);
  assert.equal(pvBlocked.mode, "quota_blocked");
  // STT was NOT called when quota was already exhausted
  assert.equal(calls.transcribe.length, 2);

  db.close();
});

test("Admin permissions, language selection, and /tr toggle work as expected", async () => {
  const { router, transport, sent, db } = createTestHarness();
  const groupJid = "120363000003@g.us";
  const ownerJid = "8613800000001@s.whatsapp.net";
  const adminJid = "8613800000002@s.whatsapp.net";
  const strangerJid = "905556666666@s.whatsapp.net";

  // Stranger cannot change group languages
  await router.handleEnvelope({
    key: { id: "l1", remoteJid: groupJid, participant: strangerJid, fromMe: false },
    message: { conversation: "/lang tr en zh ar" }
  }, transport);
  assert.match(sent.at(-1).text, /仅管理员/);
  assert.deepEqual(db.getGroupSettings(groupJid).languages, ["tr", "en", "zh"]);

  // Owner adds admin
  await router.handleEnvelope({
    key: { id: "a1", remoteJid: ownerJid, fromMe: false },
    message: { conversation: "/addadmin 8613800000002" }
  }, transport);
  assert.equal(db.isAdmin(adminJid), true);

  // Admin changes group languages using Chinese names
  await router.handleEnvelope({
    key: { id: "l2", remoteJid: groupJid, participant: adminJid, fromMe: false },
    message: { conversation: "/lang 土耳其语 英语 中文 阿拉伯语" }
  }, transport);
  assert.deepEqual(db.getGroupSettings(groupJid).languages, ["tr", "en", "zh", "ar"]);

  // Admin opens language menu and toggles off Arabic via button action
  await router.handleEnvelope({
    key: { id: "l3", remoteJid: groupJid, participant: adminJid, fromMe: false },
    message: { buttonsResponseMessage: { selectedButtonId: "langtoggle:ar" } }
  }, transport);
  assert.deepEqual(db.getGroupSettings(groupJid).languages, ["tr", "en", "zh"]);

  // Admin turns off auto-translate -> group text is skipped
  await router.handleEnvelope({
    key: { id: "t1", remoteJid: groupJid, participant: adminJid, fromMe: false },
    message: { conversation: "/tr off" }
  }, transport);
  const skipped = await router.handleEnvelope({
    key: { id: "t2", remoteJid: groupJid, participant: strangerJid, fromMe: false },
    message: { conversation: "Merhaba" }
  }, transport);
  assert.equal(skipped.handled, false);
  assert.equal(skipped.reason, "auto_translate_off");

  db.close();
});
