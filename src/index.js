import fs from "node:fs";
import path from "node:path";
import pino from "pino";
import QRCode from "qrcode";
import qrcodeTerminal from "qrcode-terminal";
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  getAggregateVotesInPollMessage,
  getKeyAuthor,
  makeCacheableSignalKeyStore,
  updateMessageWithPollUpdate,
  useMultiFileAuthState
} from "baileys";

import { loadConfig } from "./config.js";
import { BotDatabase } from "./db.js";
import { GptClient } from "./openaiClient.js";
import { MenuStateStore, formatTextMenu } from "./menus.js";
import { BotRouter } from "./router.js";
import {
  AuthResetGuard,
  CredsFlushQueue,
  MessageCache,
  archiveAuthDir,
  isSessionLinked,
  isStalePendingPairing
} from "./session.js";

const config = loadConfig();
const logger = pino({ level: config.logLevel });
const baileysLogger = logger.child({ module: "baileys" }, { level: "warn" });
const keysLogger = logger.child({ module: "keys" }, { level: "warn" });

fs.mkdirSync(config.dataDir, { recursive: true });
const authDir = path.join(config.dataDir, "auth");
const dbPath = path.join(config.dataDir, "bot.sqlite3");

const db = new BotDatabase(dbPath, {
  ownerIds: config.ownerIds,
  defaultChatModel: config.defaultChatModel,
  defaultGroupLanguages: config.defaultGroupLanguages,
  timezone: config.timezone
});

config.logger = logger;
const ai = new GptClient(config);
const menuState = new MenuStateStore();
const sentMessageIds = new Set();
const messageCache = new MessageCache(1000);
const authResetGuard = new AuthResetGuard({ maxResets: 2, windowMs: 5 * 60 * 1000 });
const router = new BotRouter({ config, db, ai, menuState, sentMessageIds, logger });

let activeSock = null;
let activeCredsQueue = null;
let reconnectTimer = null;
let shuttingDown = false;

function chatTypeOf(jid) {
  return jid && jid.endsWith("@g.us") ? "group" : "private";
}

function trackSentMessage(sent) {
  const id = sent?.key?.id;
  if (!id) return;
  sentMessageIds.add(id);
  messageCache.set(id, sent);
  if (sentMessageIds.size > 2000) {
    const oldest = sentMessageIds.values().next().value;
    if (oldest) sentMessageIds.delete(oldest);
  }
}

async function sendInteractiveButtons(sock, jid, menu, quoted) {
  // Baileys 7.3.0 native interactive quick_reply buttons (automatically attaches biz/native_flow additionalNodes)
  const buttons = menu.items.slice(0, 10).map((item) => ({
    type: "quick_reply",
    id: item.id,
    text: item.label.slice(0, 24)
  }));

  const bodyLines = [
    menu.body,
    "",
    ...menu.items.map((it, i) => `${i + 1}. ${it.label}`)
  ].filter((line) => line !== undefined && line !== null);

  const sent = await sock.sendMessage(
    jid,
    {
      interactive: {
        header: { title: menu.title },
        body: bodyLines.join("\n"),
        footer: menu.footer || "点击按钮或直接回复数字编号",
        nativeFlow: { buttons }
      }
    },
    quoted ? { quoted } : {}
  );
  trackSentMessage(sent);
  return sent;
}

async function sendPollMenu(sock, jid, menu) {
  const values = menu.items.slice(0, 12).map((item) => item.label);
  const sent = await sock.sendMessage(jid, {
    poll: {
      name: `${menu.title}\n${menu.body}`.slice(0, 250),
      values,
      selectableCount: 1
    }
  });
  trackSentMessage(sent);
  if (sent?.key?.id) {
    menuState.registerPollMenu(sent.key.id, jid, menu.items);
  }
  return sent;
}

function scheduleRestart(delayMs = 5000) {
  if (shuttingDown) return;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (!shuttingDown) {
      startBot().catch((e) => logger.error({ err: e }, "Reconnect error"));
    }
  }, delayMs);
}

async function startBot() {
  if (shuttingDown) return;

  let auth = await useMultiFileAuthState(authDir);
  if (isStalePendingPairing(auth.state.creds)) {
    const archived = archiveAuthDir(authDir, { reason: "stale-pairing" });
    logger.warn({ archived }, "Detected stale incomplete pairing credentials; archived auth dir for fresh login");
    auth = await useMultiFileAuthState(authDir);
  }

  const { state, saveCreds } = auth;
  const credsQueue = new CredsFlushQueue(saveCreds, logger);
  activeCredsQueue = credsQueue;

  const { version, isLatest } = await fetchLatestBaileysVersion();
  const alreadyLinked = isSessionLinked(state.creds);
  logger.info(
    {
      version,
      isLatest,
      alreadyLinked,
      buttonMode: config.buttonMode,
      translateModel: config.translateModel,
      defaultChatModel: config.defaultChatModel
    },
    "Starting WhatsApp GPT Bot"
  );

  const sock = makeWASocket({
    version,
    logger: baileysLogger,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, keysLogger)
    },
    browser: Browsers.ubuntu("Chrome"),
    markOnlineOnConnect: false,
    syncFullHistory: false,
    getMessage: async (key) => messageCache.get(key?.id)?.message
  });
  activeSock = sock;

  sock.ev.on("creds.update", () => {
    credsQueue.enqueue();
  });

  let pairingRequested = false;

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      // Only request pairing code when unlinked and the socket has reached QR-ready state
      if (config.pairingPhone && !isSessionLinked(sock.authState.creds)) {
        if (!pairingRequested) {
          pairingRequested = true;
          try {
            const code = await sock.requestPairingCode(config.pairingPhone);
            const formatted = code?.match(/.{1,4}/g)?.join("-") || code;
            const txt = `WhatsApp Pairing Code for ${config.pairingPhone}: ${formatted}\n`;
            fs.writeFileSync(path.join(config.dataDir, "pairing-code.txt"), txt, "utf8");
            logger.info({ pairingCode: formatted }, "WhatsApp 8-digit pairing code generated");
            console.log("\n========================================");
            console.log("📱 WhatsApp 8位配对码 (Pairing Code):", formatted);
            console.log("在手机 WhatsApp -> 设置 -> 已关联设备 -> 关联设备 -> 改为使用手机号关联，输入上面的配对码");
            console.log("========================================\n");
          } catch (err) {
            pairingRequested = false;
            logger.error({ err }, "Failed to request pairing code");
          }
        }
      } else if (!isSessionLinked(sock.authState.creds)) {
        console.log("\n================ WhatsApp 登录二维码 ================");
        qrcodeTerminal.generate(qr, { small: true });
        console.log("手机打开 WhatsApp -> 设置 -> 已关联设备 -> 关联设备 -> 扫码");
        console.log(`二维码文件也已保存到：${path.join(config.dataDir, "login-qr.png")} 与 login-qr.txt`);
        console.log("====================================================\n");
        try {
          const ascii = await QRCode.toString(qr, { type: "terminal", small: true });
          fs.writeFileSync(path.join(config.dataDir, "login-qr.txt"), ascii, "utf8");
          await QRCode.toFile(path.join(config.dataDir, "login-qr.png"), qr, { width: 420 });
        } catch (err) {
          logger.warn({ err }, "Failed to save QR code files");
        }
      }
    }

    if (connection === "open") {
      logger.info({ user: sock.user?.id, lid: sock.user?.lid }, "✅ WhatsApp 已连接成功");
      for (const f of ["login-qr.txt", "login-qr.png", "pairing-code.txt"]) {
        const p = path.join(config.dataDir, f);
        if (fs.existsSync(p)) fs.rmSync(p, { force: true });
      }
    }

    if (connection === "close") {
      const errObj = lastDisconnect?.error;
      const statusCode = errObj?.output?.statusCode;
      const failureAttrs = errObj?.data || null;
      const isLoggedOut = statusCode === DisconnectReason.loggedOut;

      logger.warn(
        {
          statusCode,
          isLoggedOut,
          failureAttrs,
          errorMessage: errObj?.message || null
        },
        "WhatsApp connection closed"
      );

      if (shuttingDown) return;

      if (!isLoggedOut) {
        scheduleRestart(5000);
        return;
      }

      // 401 loggedOut: flush creds, move dead auth dir aside, and start fresh login (with loop guard)
      await credsQueue.flush();
      if (authResetGuard.canReset()) {
        const count = authResetGuard.recordReset();
        const archived = archiveAuthDir(authDir, { reason: "401" });
        logger.warn(
          { archived, resetCount: count, failureAttrs },
          "Session logged out (401); archived dead auth dir and starting fresh login"
        );
        scheduleRestart(3000);
      } else {
        logger.error(
          { failureAttrs },
          "Repeated 401 loggedOut within 5 minutes; stopping automatic auth reset to avoid infinite loop"
        );
      }
    }
  });

  const makeTransport = () => ({
    botIdentifiers: [sock.user?.id, sock.user?.lid].filter(Boolean),
    async resolveLidToPhone(lidJid) {
      if (!lidJid || !String(lidJid).endsWith("@lid")) return lidJid;
      try {
        const pn = await sock.signalRepository?.lidMapping?.getPNForLID(lidJid);
        return pn || lidJid;
      } catch {
        return lidJid;
      }
    },
    async sendText(jid, text, quoted) {
      const sent = await sock.sendMessage(jid, { text }, quoted ? { quoted } : {});
      trackSentMessage(sent);
      logger.info({ msgId: sent?.key?.id || "", chatType: chatTypeOf(jid), kind: "text" }, "Reply sent");
      return sent;
    },
    async sendMenu(jid, senderId, menu, quoted) {
      menuState.setUserMenu(jid, senderId, menu.items);
      if (config.buttonMode === "interactive") {
        try {
          const sent = await sendInteractiveButtons(sock, jid, menu, quoted);
          logger.info({ msgId: sent?.key?.id || "", chatType: chatTypeOf(jid), kind: "interactive_menu" }, "Reply sent");
          return sent;
        } catch (err) {
          logger.warn({ err }, "Interactive buttons failed, falling back to text menu");
        }
      } else if (config.buttonMode === "poll") {
        try {
          const sent = await sendPollMenu(sock, jid, menu);
          logger.info({ msgId: sent?.key?.id || "", chatType: chatTypeOf(jid), kind: "poll_menu" }, "Reply sent");
          if (menu.footer) {
            const foot = await sock.sendMessage(jid, { text: menu.footer }, quoted ? { quoted } : {});
            trackSentMessage(foot);
          }
          return sent;
        } catch (err) {
          logger.warn({ err }, "Poll menu failed, falling back to text menu");
        }
      }
      const sent = await sock.sendMessage(jid, { text: formatTextMenu(menu) }, quoted ? { quoted } : {});
      trackSentMessage(sent);
      logger.info({ msgId: sent?.key?.id || "", chatType: chatTypeOf(jid), kind: "text_menu" }, "Reply sent");
      return sent;
    },
    async sendAudio(jid, audio, quoted) {
      const content = {
        audio: audio.buffer,
        mimetype: audio.mimetype || "audio/ogg; codecs=opus",
        ptt: Boolean(audio.ptt)
      };
      const sent = await sock.sendMessage(jid, content, quoted ? { quoted } : {});
      trackSentMessage(sent);
      logger.info(
        { msgId: sent?.key?.id || "", chatType: chatTypeOf(jid), kind: audio.ptt ? "voice_note" : "audio", lang: audio.lang || null },
        "Reply sent"
      );
      return sent;
    },
    async downloadMedia(envelope) {
      return await downloadMediaMessage(
        envelope,
        "buffer",
        {},
        { logger: baileysLogger, reuploadRequest: sock.updateMediaMessage }
      );
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") {
      logger.debug({ type, count: messages?.length || 0 }, "Skipped non-notify messages.upsert");
      return;
    }
    const transport = makeTransport();
    for (const envelope of messages) {
      if (envelope?.key?.id) {
        messageCache.set(envelope.key.id, envelope);
      }
      try {
        await router.handleEnvelope(envelope, transport);
      } catch (err) {
        logger.error({ err, chatType: chatTypeOf(envelope?.key?.remoteJid) }, "Error handling incoming message");
        const jid = envelope?.key?.remoteJid;
        if (jid && !envelope?.key?.fromMe && jid !== "status@broadcast") {
          const msg = err?.message?.includes("OPENAI_API_KEY")
            ? "⚠️ 机器人尚未配置 OpenAI API Key，请联系管理员检查 .env。"
            : "⚠️ 处理消息时发生错误，请稍后再试。";
          await transport.sendText(jid, msg, envelope).catch(() => {});
        }
      }
    }
  });

  // Handle Poll vote menu selections (when BUTTON_MODE=poll)
  sock.ev.on("messages.update", async (updates) => {
    const transport = makeTransport();
    for (const { key, update } of updates) {
      if (!update?.pollUpdates?.length || !key?.id) continue;
      const pollMsg = messageCache.get(key.id);
      if (!pollMsg) continue;
      try {
        for (const pollUpdate of update.pollUpdates) {
          updateMessageWithPollUpdate(pollMsg, pollUpdate);
          const votes = getAggregateVotesInPollMessage({ message: pollMsg, pollUpdates: pollMsg.pollUpdates });
          const voterJid = getKeyAuthor(pollUpdate.pollUpdateMessageKey, sock.user?.id);
          const chosen = votes.find((v) => Array.isArray(v.voters) && v.voters.includes(voterJid));
          if (chosen?.name) {
            await router.handlePollSelection({
              pollMsgId: key.id,
              selectedLabel: chosen.name,
              chatJid: key.remoteJid,
              voterJid,
              transport
            });
          }
        }
      } catch (err) {
        logger.warn({ err, msgId: key.id }, "Error handling poll vote update");
      }
    }
  });
}

async function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, "Shutting down gracefully...");
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  const hardExit = setTimeout(() => process.exit(1), 5000);
  hardExit.unref();
  try {
    if (activeCredsQueue) {
      await activeCredsQueue.flush();
    }
    if (activeSock?.ws) {
      activeSock.ws.close();
    }
  } catch (err) {
    logger.warn({ err }, "Error during graceful shutdown");
  } finally {
    try {
      db.close();
    } catch {
      // ignore
    }
    process.exit(0);
  }
}

process.on("SIGINT", () => void gracefulShutdown("SIGINT"));
process.on("SIGTERM", () => void gracefulShutdown("SIGTERM"));

startBot().catch((err) => {
  logger.error({ err }, "Fatal startup error");
  process.exit(1);
});
