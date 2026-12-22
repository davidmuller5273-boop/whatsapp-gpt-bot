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
  generateWAMessageFromContent,
  makeCacheableSignalKeyStore,
  proto,
  useMultiFileAuthState
} from "baileys";

import { loadConfig } from "./config.js";
import { BotDatabase } from "./db.js";
import { GptClient } from "./openaiClient.js";
import { MenuStateStore, formatTextMenu } from "./menus.js";
import { BotRouter } from "./router.js";

const config = loadConfig();
const logger = pino({ level: config.logLevel });

fs.mkdirSync(config.dataDir, { recursive: true });
const authDir = path.join(config.dataDir, "auth");
const dbPath = path.join(config.dataDir, "bot.sqlite3");

const db = new BotDatabase(dbPath, {
  ownerIds: config.ownerIds,
  defaultChatModel: config.defaultChatModel,
  defaultGroupLanguages: config.defaultGroupLanguages,
  timezone: config.timezone
});

const ai = new GptClient(config);
const menuState = new MenuStateStore();
const sentMessageIds = new Set();
const router = new BotRouter({ config, db, ai, menuState, sentMessageIds, logger });

function trackSentId(sent) {
  const id = sent?.key?.id;
  if (!id) return;
  sentMessageIds.add(id);
  if (sentMessageIds.size > 2000) {
    const oldest = sentMessageIds.values().next().value;
    if (oldest) sentMessageIds.delete(oldest);
  }
}

async function sendInteractiveButtons(sock, jid, menu, quoted) {
  const buttons = menu.items.slice(0, 10).map((item) => ({
    name: "quick_reply",
    buttonParamsJson: JSON.stringify({
      display_text: item.label.slice(0, 24),
      id: item.id
    })
  }));

  const msg = generateWAMessageFromContent(
    jid,
    {
      viewOnceMessage: {
        message: {
          interactiveMessage: proto.Message.InteractiveMessage.create({
            header: proto.Message.InteractiveMessage.Header.create({
              title: menu.title,
              hasMediaAttachment: false
            }),
            body: proto.Message.InteractiveMessage.Body.create({
              text: [menu.body, "", ...menu.items.map((it, i) => `${i + 1}. ${it.label}`)].join("\n")
            }),
            footer: proto.Message.InteractiveMessage.Footer.create({
              text: menu.footer || "也可直接回复数字编号"
            }),
            nativeFlowMessage: proto.Message.InteractiveMessage.NativeFlowMessage.create({
              buttons
            })
          })
        }
      }
    },
    quoted ? { quoted } : {}
  );

  await sock.relayMessage(jid, msg.message, { messageId: msg.key.id });
  trackSentId(msg);
  return msg;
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
  trackSentId(sent);
  if (sent?.key?.id) {
    menuState.registerPollMenu(sent.key.id, jid, menu.items);
  }
  return sent;
}

async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const { version, isLatest } = await fetchLatestBaileysVersion();
  logger.info({ version, isLatest, translateModel: config.translateModel, defaultChatModel: config.defaultChatModel }, "Starting WhatsApp GPT Bot");

  const sock = makeWASocket({
    version,
    logger: logger.child({ module: "baileys" }),
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger.child({ module: "keys" }))
    },
    browser: Browsers.ubuntu("Chrome"),
    markOnlineOnConnect: false,
    syncFullHistory: false
  });

  sock.ev.on("creds.update", saveCreds);

  let pairingRequested = false;
  if (config.pairingPhone && !state.creds.registered) {
    setTimeout(async () => {
      if (pairingRequested || sock.authState.creds.registered) return;
      pairingRequested = true;
      try {
        const code = await sock.requestPairingCode(config.pairingPhone);
        const formatted = code?.match(/.{1,4}/g)?.join("-") || code;
        const txt = `WhatsApp Pairing Code for ${config.pairingPhone}: ${formatted}\n`;
        fs.writeFileSync(path.join(config.dataDir, "pairing-code.txt"), txt, "utf8");
        console.log("\n========================================");
        console.log("📱 WhatsApp 8位配对码 (Pairing Code):", formatted);
        console.log("在手机 WhatsApp -> 设置 -> 已关联设备 -> 关联设备 -> 改为使用手机号关联，输入上面的配对码");
        console.log("========================================\n");
      } catch (err) {
        logger.error({ err }, "Failed to request pairing code");
      }
    }, 3500);
  }

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr && !config.pairingPhone) {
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

    if (connection === "open") {
      logger.info({ user: sock.user?.id }, "✅ WhatsApp 已连接成功");
      // Remove stale login QR/pairing files after successful login
      for (const f of ["login-qr.txt", "login-qr.png", "pairing-code.txt"]) {
        const p = path.join(config.dataDir, f);
        if (fs.existsSync(p)) fs.rmSync(p, { force: true });
      }
    }

    if (connection === "close") {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      logger.warn({ statusCode, shouldReconnect }, "WhatsApp connection closed");
      if (shouldReconnect) {
        setTimeout(() => startBot().catch((e) => logger.error({ err: e }, "Reconnect error")), 5000);
      } else {
        console.error("⚠️ WhatsApp 登录态已失效（loggedOut）。请删除 data/auth 目录后重启服务重新扫码登录。");
      }
    }
  });

  const makeTransport = () => ({
    botIdentifiers: [sock.user?.id, sock.user?.lid].filter(Boolean),
    async sendText(jid, text, quoted) {
      const sent = await sock.sendMessage(jid, { text }, quoted ? { quoted } : {});
      trackSentId(sent);
      return sent;
    },
    async sendMenu(jid, senderId, menu, quoted) {
      menuState.setUserMenu(jid, senderId, menu.items);
      if (config.buttonMode === "interactive") {
        try {
          return await sendInteractiveButtons(sock, jid, menu, quoted);
        } catch (err) {
          logger.warn({ err }, "Interactive buttons failed, falling back to text menu");
        }
      } else if (config.buttonMode === "poll") {
        try {
          await sendPollMenu(sock, jid, menu);
          // Also send compact text footer for command/number reference
          if (menu.footer) {
            const sent = await sock.sendMessage(jid, { text: menu.footer }, quoted ? { quoted } : {});
            trackSentId(sent);
          }
          return;
        } catch (err) {
          logger.warn({ err }, "Poll menu failed, falling back to text menu");
        }
      }
      const sent = await sock.sendMessage(jid, { text: formatTextMenu(menu) }, quoted ? { quoted } : {});
      trackSentId(sent);
      return sent;
    },
    async downloadMedia(envelope) {
      return await downloadMediaMessage(
        envelope,
        "buffer",
        {},
        { logger: logger.child({ module: "media" }), reuploadRequest: sock.updateMediaMessage }
      );
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;
    const transport = makeTransport();
    for (const envelope of messages) {
      try {
        await router.handleEnvelope(envelope, transport);
      } catch (err) {
        logger.error({ err, remoteJid: envelope?.key?.remoteJid }, "Error handling incoming message");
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
}

process.on("SIGINT", () => {
  db.close();
  process.exit(0);
});
process.on("SIGTERM", () => {
  db.close();
  process.exit(0);
});

startBot().catch((err) => {
  logger.error({ err }, "Fatal startup error");
  process.exit(1);
});
