import { normalizeMessageContent } from "baileys";
import { normalizePhoneOrId } from "./config.js";
import {
  SUPPORTED_LANGUAGES,
  formatLanguageLabel,
  formatLanguageList,
  isNonTranslatableNoise,
  resolveLanguageCode
} from "./languages.js";
import {
  MenuStateStore,
  buildAdminMenu,
  buildLanguageMenu,
  buildMainMenu,
  buildModelMenu,
  extractInteractiveAction,
  resolvePresetLanguages
} from "./menus.js";

const ROLE_LABELS = {
  owner: "👑 创始人 (Owner)",
  admin: "🛡️ 管理员",
  authorized: "✅ 授权用户",
  stranger: "👤 普通用户（陌生人）"
};

export function unwrapMessageContent(rawMsg) {
  let msg = rawMsg;
  if (msg) {
    try {
      const normalized = normalizeMessageContent(msg);
      if (normalized) msg = normalized;
    } catch {
      // fall back to manual unwrap
    }
  }
  for (let i = 0; i < 5 && msg; i++) {
    if (msg.ephemeralMessage?.message) {
      msg = msg.ephemeralMessage.message;
    } else if (msg.viewOnceMessage?.message) {
      msg = msg.viewOnceMessage.message;
    } else if (msg.viewOnceMessageV2?.message) {
      msg = msg.viewOnceMessageV2.message;
    } else if (msg.viewOnceMessageV2Extension?.message) {
      msg = msg.viewOnceMessageV2Extension.message;
    } else if (msg.documentWithCaptionMessage?.message) {
      msg = msg.documentWithCaptionMessage.message;
    } else {
      break;
    }
  }
  return msg || null;
}

export function extractIncomingContext(envelope, botIdentifiers = []) {
  const key = envelope?.key || {};
  const chatJid = key.remoteJid || "";
  const isGroup = chatJid.endsWith("@g.us");
  const rawSenderJid = isGroup
    ? (key.participantAlt || key.participant || "")
    : (key.remoteJidAlt || chatJid);
  const senderId = normalizePhoneOrId(rawSenderJid);
  const inner = unwrapMessageContent(envelope?.message);

  const text = (
    inner?.conversation ||
    inner?.extendedTextMessage?.text ||
    inner?.imageMessage?.caption ||
    inner?.videoMessage?.caption ||
    ""
  ).trim();

  const contextInfo =
    inner?.extendedTextMessage?.contextInfo ||
    inner?.imageMessage?.contextInfo ||
    inner?.audioMessage?.contextInfo ||
    inner?.videoMessage?.contextInfo ||
    null;

  const mentionedJids = Array.isArray(contextInfo?.mentionedJid) ? contextInfo.mentionedJid : [];
  const quotedParticipant = contextInfo?.participant || "";
  const botIdSet = new Set(botIdentifiers.map(normalizePhoneOrId).filter(Boolean));

  const mentionedBot = mentionedJids.some((j) => botIdSet.has(normalizePhoneOrId(j)));
  const repliedToBot = Boolean(quotedParticipant && botIdSet.has(normalizePhoneOrId(quotedParticipant)));
  const explicitGptPrefix = /^(@bot|\/gpt)(\s|$)/i.test(text);

  return {
    key,
    messageId: key.id || "",
    fromMe: Boolean(key.fromMe),
    chatJid,
    isGroup,
    senderJid: rawSenderJid,
    senderId,
    inner,
    text,
    mentionedJids,
    quotedParticipant,
    isMentioningBot: isGroup ? (mentionedBot || repliedToBot || explicitGptPrefix) : false,
    audioMessage: inner?.audioMessage || null,
    imageMessage: inner?.imageMessage || null,
    interactiveAction: extractInteractiveAction(inner)
  };
}

function stripBotMention(text, botIdentifiers = []) {
  let out = String(text || "").trim();
  out = out.replace(/^\/gpt\s*/i, "").replace(/^@bot\s*/i, "");
  for (const bid of botIdentifiers) {
    const id = normalizePhoneOrId(bid);
    if (id) {
      out = out.replace(new RegExp(`@${id}(?![0-9])`, "gi"), "");
    }
  }
  return out.trim();
}

function formatTranslationsOutput({ detectedLang, detectedName, translations, headerPrefix = "" }) {
  const detectedInfo = SUPPORTED_LANGUAGES[detectedLang];
  const detectedLabel = detectedInfo
    ? `${detectedInfo.flag} ${detectedInfo.zhName}`
    : (detectedName || detectedLang);

  const lines = [];
  if (headerPrefix) lines.push(headerPrefix);
  lines.push(`🌐 识别语种：${detectedLabel}`);
  for (const [code, translated] of Object.entries(translations || {})) {
    lines.push(`${formatLanguageLabel(code)}：${translated}`);
  }
  return lines.join("\n");
}

export class BotRouter {
  constructor({ config, db, ai, menuState = new MenuStateStore(), sentMessageIds = new Set(), logger = console }) {
    this.config = config;
    this.db = db;
    this.ai = ai;
    this.menuState = menuState;
    this.sentMessageIds = sentMessageIds;
    this.logger = logger;
  }

  /**
   * Handle an incoming WhatsApp message envelope.
   * transport: { botIdentifiers: string[], sendText(jid, text, quoted?), sendMenu(jid, senderId, menu, quoted?), downloadMedia(envelope) }
   */
  _logIntake(envelope, outcome, extra = {}) {
    const remoteJid = envelope?.key?.remoteJid || "";
    const chatType = remoteJid === "status@broadcast"
      ? "status"
      : remoteJid.endsWith("@g.us")
        ? "group"
        : "private";
    this.logger?.info?.(
      {
        msgId: envelope?.key?.id || "",
        chatType,
        fromMe: Boolean(envelope?.key?.fromMe),
        handled: Boolean(outcome?.handled),
        mode: outcome?.mode || null,
        reason: outcome?.reason || null,
        ...extra
      },
      "Incoming message processed"
    );
  }

  async _resolveLidJid(jid, transport) {
    if (!jid || !String(jid).endsWith("@lid") || typeof transport?.resolveLidToPhone !== "function") {
      return jid;
    }
    try {
      const pn = await transport.resolveLidToPhone(jid);
      return pn || jid;
    } catch {
      return jid;
    }
  }

  async handleEnvelope(envelope, transport) {
    if (!envelope?.message || !envelope?.key?.remoteJid) {
      const res = { handled: false, reason: "empty" };
      this._logIntake(envelope, res);
      return res;
    }
    if (envelope.key.remoteJid === "status@broadcast") {
      return { handled: false, reason: "status" };
    }
    if (envelope.key.id && this.sentMessageIds.has(envelope.key.id)) {
      const res = { handled: false, reason: "bot_sent_loop_guard" };
      this._logIntake(envelope, res);
      return res;
    }

    const ctx = extractIncomingContext(envelope, transport.botIdentifiers || []);

    // Resolve @lid sender / quotedParticipant to phone number via Baileys lidMapping when *Alt is absent
    if (ctx.senderJid && ctx.senderJid.endsWith("@lid")) {
      const resolved = await this._resolveLidJid(ctx.senderJid, transport);
      if (resolved && resolved !== ctx.senderJid) {
        ctx.senderJid = resolved;
        ctx.senderId = normalizePhoneOrId(resolved);
      }
    }
    if (ctx.quotedParticipant && ctx.quotedParticipant.endsWith("@lid")) {
      ctx.quotedParticipant = await this._resolveLidJid(ctx.quotedParticipant, transport);
    }

    // Handle fromMe: always skip except explicit slash commands sent in the bot's own self-chat
    if (ctx.fromMe) {
      const botIdSet = new Set((transport.botIdentifiers || []).map(normalizePhoneOrId).filter(Boolean));
      const isSelfChat = !ctx.isGroup && botIdSet.has(normalizePhoneOrId(ctx.chatJid));
      const isExplicitSlashCmd = /^\/[a-z]/i.test(ctx.text || "");
      if (!isSelfChat || !isExplicitSlashCmd) {
        const res = { handled: false, reason: "fromMe" };
        this._logIntake(envelope, res);
        return res;
      }
    }

    if (!ctx.senderId) {
      const res = { handled: false, reason: "no_sender" };
      this._logIntake(envelope, res);
      return res;
    }

    let res;
    // 1. Check interactive button action or active numeric menu reply
    const actionId =
      ctx.interactiveAction ||
      this.menuState.resolveNumericReply(ctx.chatJid, ctx.senderId, ctx.text);

    if (actionId) {
      await this.handleAction(actionId, ctx, envelope, transport);
      res = { handled: true, mode: "action", actionId };
      this._logIntake(envelope, res);
      return res;
    }

    // 2. Check slash / keyword commands (never consume stranger GPT quota)
    const cmdHandled = await this._tryHandleCommand(ctx, envelope, transport);
    if (cmdHandled) {
      res = { handled: true, mode: "command" };
      this._logIntake(envelope, res);
      return res;
    }

    // 3. Private chat -> GPT mode (text / voice / image) with stranger quota enforcement
    if (!ctx.isGroup) {
      res = await this._handlePrivateGpt(ctx, envelope, transport);
      this._logIntake(envelope, res);
      return res;
    }

    // 4. Group chat @bot -> GPT mode (text / voice / image)
    if (ctx.isMentioningBot) {
      res = await this._handleGroupGpt(ctx, envelope, transport);
      this._logIntake(envelope, res);
      return res;
    }

    // 5. Group chat regular message -> bidirectional auto-translation (fixed model)
    res = await this._handleGroupAutoTranslate(ctx, envelope, transport);
    this._logIntake(envelope, res);
    return res;
  }

  /**
   * Handle Poll vote menu selection (from Baileys messages.update).
   */
  async handlePollSelection({ pollMsgId, selectedLabel, chatJid, voterJid, transport }) {
    const actionId = this.menuState.resolvePollOption(pollMsgId, selectedLabel);
    if (!actionId) return { handled: false };
    const senderId = normalizePhoneOrId(voterJid || chatJid);
    const ctx = {
      chatJid,
      isGroup: chatJid.endsWith("@g.us"),
      senderJid: voterJid || chatJid,
      senderId,
      text: "",
      mentionedJids: [],
      quotedParticipant: ""
    };
    await this.handleAction(actionId, ctx, null, transport);
    return { handled: true, actionId };
  }

  async handleAction(actionId, ctx, envelope, transport) {
    const isAdmin = this.db.isAdmin(ctx.senderId);
    const isOwner = this.db.isOwner(ctx.senderId);

    if (actionId === "menu:main") {
      const menu = buildMainMenu({ isGroup: ctx.isGroup, isAdmin, settings: this._groupMenuSettings(ctx) });
      await transport.sendMenu(ctx.chatJid, ctx.senderId, menu, envelope);
      return;
    }

    if (actionId === "menu:model") {
      const menu = buildModelMenu({
        currentModel: this.db.getUserModel(ctx.senderId),
        translateModel: this.config.translateModel,
        allowedModels: this.config.allowedChatModels
      });
      await transport.sendMenu(ctx.chatJid, ctx.senderId, menu, envelope);
      return;
    }

    if (actionId.startsWith("setmodel:")) {
      const targetModel = actionId.slice("setmodel:".length).trim();
      if (!this.config.allowedChatModels.includes(targetModel)) {
        await transport.sendText(ctx.chatJid, `❌ 不支持的模型：${targetModel}`, envelope);
        return;
      }
      this.db.setUserModel(ctx.senderId, targetModel);
      await transport.sendText(
        ctx.chatJid,
        `✅ 已将你的私聊/@GPT 模型切换为：*${targetModel}*\n（群自动翻译仍固定使用 ${this.config.translateModel}）`,
        envelope
      );
      return;
    }

    if (actionId === "menu:status") {
      await transport.sendText(ctx.chatJid, this._formatStatusMessage(ctx.senderId), envelope);
      return;
    }

    if (actionId === "cmd:clear") {
      const scopeKey = ctx.isGroup ? `${ctx.chatJid}:${ctx.senderId}` : ctx.senderId;
      this.db.clearHistory(scopeKey);
      await transport.sendText(ctx.chatJid, "🧹 已清空当前对话上下文。", envelope);
      return;
    }

    if (actionId === "menu:lang") {
      if (!ctx.isGroup) {
        await transport.sendText(ctx.chatJid, "请在群聊中使用 /lang 设置该群的自动翻译语言。", envelope);
        return;
      }
      if (!isAdmin) {
        await transport.sendText(ctx.chatJid, "⛔ 仅管理员或创始人可以修改群翻译语言。", envelope);
        return;
      }
      const settings = this.db.getGroupSettings(ctx.chatJid);
      await transport.sendMenu(ctx.chatJid, ctx.senderId, buildLanguageMenu({ settings }), envelope);
      return;
    }

    if (actionId.startsWith("langpreset:")) {
      if (!ctx.isGroup || !isAdmin) {
        await transport.sendText(ctx.chatJid, "⛔ 仅群内管理员可以修改翻译语言。", envelope);
        return;
      }
      const presetKey = actionId.slice("langpreset:".length);
      const langs = resolvePresetLanguages(presetKey);
      if (!langs) return;
      const updated = this.db.setGroupLanguages(ctx.chatJid, langs);
      await transport.sendText(
        ctx.chatJid,
        `✅ 本群翻译语言已更新为：${formatLanguageList(updated.languages)}`,
        envelope
      );
      return;
    }

    if (actionId.startsWith("langtoggle:")) {
      if (!ctx.isGroup || !isAdmin) {
        await transport.sendText(ctx.chatJid, "⛔ 仅群内管理员可以修改翻译语言。", envelope);
        return;
      }
      const code = actionId.slice("langtoggle:".length);
      if (!SUPPORTED_LANGUAGES[code]) return;
      const res = this.db.toggleGroupLanguage(ctx.chatJid, code);
      if (!res.changed) {
        await transport.sendText(ctx.chatJid, `⚠️ ${res.error}`, envelope);
        return;
      }
      const verb = res.added ? "已添加" : "已移除";
      await transport.sendText(
        ctx.chatJid,
        `✅ ${verb} ${formatLanguageLabel(code)}\n当前本群翻译语言：${formatLanguageList(res.settings.languages)}`,
        envelope
      );
      return;
    }

    if (actionId === "tr:toggle") {
      if (!ctx.isGroup || !isAdmin) {
        await transport.sendText(ctx.chatJid, "⛔ 仅群内管理员可以开关自动翻译。", envelope);
        return;
      }
      const cur = this.db.getGroupSettings(ctx.chatJid);
      const updated = this.db.setGroupAutoTranslate(ctx.chatJid, !cur.autoTranslate);
      await transport.sendText(
        ctx.chatJid,
        updated.autoTranslate
          ? `✅ 本群自动翻译已开启（语言：${formatLanguageList(updated.languages)}）`
          : "⏸️ 本群自动翻译已暂停。",
        envelope
      );
      return;
    }

    if (actionId === "voice:toggle") {
      if (!ctx.isGroup || !isAdmin) {
        await transport.sendText(ctx.chatJid, "⛔ 仅群内管理员可以开关翻译语音朗读。", envelope);
        return;
      }
      const cur = this.db.getGroupSettings(ctx.chatJid);
      const updated = this.db.setGroupVoiceEnabled(ctx.chatJid, !cur.voiceEnabled);
      await transport.sendText(ctx.chatJid, this._voiceToggleMessage(updated), envelope);
      return;
    }

    if (actionId === "menu:admin") {
      if (!isAdmin) {
        await transport.sendText(ctx.chatJid, "⛔ 仅管理员或创始人可使用管理面板。", envelope);
        return;
      }
      await transport.sendMenu(ctx.chatJid, ctx.senderId, buildAdminMenu({ isOwner, isGroup: ctx.isGroup, settings: this._groupMenuSettings(ctx) }), envelope);
      return;
    }

    if (actionId === "admin:users") {
      if (!isAdmin) {
        await transport.sendText(ctx.chatJid, "⛔ 仅管理员可查看授权列表。", envelope);
        return;
      }
      await transport.sendText(ctx.chatJid, this._formatUsersList(), envelope);
      return;
    }

    if (actionId === "admin:help_auth") {
      await transport.sendText(
        ctx.chatJid,
        [
          "✅ 授权 / 取消授权用法：",
          "• 授权用户（不限次数与 token）：/auth 905551234567",
          "• 取消授权：/unauth 905551234567",
          "• 在群里也可以直接回复某人的消息发送 /auth 或 /unauth，或者 /auth @某人"
        ].join("\n"),
        envelope
      );
      return;
    }

    if (actionId === "admin:help_admin") {
      await transport.sendText(
        ctx.chatJid,
        [
          "👑 添加 / 移除管理员用法（仅创始人）：",
          "• 添加管理员：/addadmin 905551234567",
          "• 移除管理员：/deladmin 905551234567",
          "• 也支持在群里回复某人的消息或 @某人"
        ].join("\n"),
        envelope
      );
    }
  }

  _resolveTargetUserId(argText, ctx) {
    const cleaned = String(argText || "").trim();
    if (cleaned && !cleaned.startsWith("@")) {
      return normalizePhoneOrId(cleaned);
    }
    if (ctx.mentionedJids.length > 0) {
      return normalizePhoneOrId(ctx.mentionedJids[0]);
    }
    if (ctx.quotedParticipant) {
      return normalizePhoneOrId(ctx.quotedParticipant);
    }
    if (cleaned) {
      return normalizePhoneOrId(cleaned);
    }
    return "";
  }

  async _tryHandleCommand(ctx, envelope, transport) {
    const raw = ctx.text;
    if (!raw) return false;

    const lower = raw.toLowerCase();
    const isAdmin = this.db.isAdmin(ctx.senderId);
    const isOwner = this.db.isOwner(ctx.senderId);

    // Main menu / help
    if (/^(\/menu|\/start|\/help|菜单|帮助)$/i.test(raw)) {
      const menu = buildMainMenu({ isGroup: ctx.isGroup, isAdmin, settings: this._groupMenuSettings(ctx) });
      await transport.sendMenu(ctx.chatJid, ctx.senderId, menu, envelope);
      return true;
    }

    // Status
    if (/^(\/status|状态|我的状态)$/i.test(raw)) {
      await transport.sendText(ctx.chatJid, this._formatStatusMessage(ctx.senderId), envelope);
      return true;
    }

    // Clear history
    if (/^(\/clear|清空对话|重置对话)$/i.test(raw)) {
      const scopeKey = ctx.isGroup ? `${ctx.chatJid}:${ctx.senderId}` : ctx.senderId;
      this.db.clearHistory(scopeKey);
      await transport.sendText(ctx.chatJid, "🧹 已清空当前对话上下文。", envelope);
      return true;
    }

    // Model selection
    if (/^(\/model|模型)(\s+.*)?$/i.test(raw)) {
      const arg = raw.replace(/^(\/model|模型)\s*/i, "").trim();
      if (!arg) {
        const menu = buildModelMenu({
          currentModel: this.db.getUserModel(ctx.senderId),
          translateModel: this.config.translateModel,
          allowedModels: this.config.allowedChatModels
        });
        await transport.sendMenu(ctx.chatJid, ctx.senderId, menu, envelope);
        return true;
      }
      const matched = this.config.allowedChatModels.find((m) => m.toLowerCase() === arg.toLowerCase());
      if (!matched) {
        await transport.sendText(
          ctx.chatJid,
          `❌ 模型不在可选列表中。
可选私聊模型：${this.config.allowedChatModels.join(", ")}`,
          envelope
        );
        return true;
      }
      this.db.setUserModel(ctx.senderId, matched);
      await transport.sendText(
        ctx.chatJid,
        `✅ 已将你的私聊/@GPT 模型切换为：*${matched}*\n（群翻译模型固定为 ${this.config.translateModel}）`,
        envelope
      );
      return true;
    }

    // Group language settings
    if (/^(\/lang|语言)(\s+.*)?$/i.test(raw)) {
      if (!ctx.isGroup) {
        await transport.sendText(ctx.chatJid, "请在群聊中使用 /lang 设置该群的翻译语言。", envelope);
        return true;
      }
      if (!isAdmin) {
        await transport.sendText(ctx.chatJid, "⛔ 仅管理员或创始人可以设置群翻译语言。", envelope);
        return true;
      }
      const arg = raw.replace(/^(\/lang|语言)\s*/i, "").trim();
      if (!arg) {
        const settings = this.db.getGroupSettings(ctx.chatJid);
        await transport.sendMenu(ctx.chatJid, ctx.senderId, buildLanguageMenu({ settings }), envelope);
        return true;
      }
      if (arg.toLowerCase() === "reset" || arg === "默认") {
        const updated = this.db.setGroupLanguages(ctx.chatJid, this.config.defaultGroupLanguages);
        await transport.sendText(ctx.chatJid, `✅ 已恢复默认语言：${formatLanguageList(updated.languages)}`, envelope);
        return true;
      }
      const tokens = arg.split(/[,，\s+/]+/).filter(Boolean);
      const resolved = [];
      const invalid = [];
      for (const t of tokens) {
        const code = resolveLanguageCode(t);
        if (code && !resolved.includes(code)) resolved.push(code);
        else if (!code) invalid.push(t);
      }
      if (resolved.length < 2) {
        await transport.sendText(
          ctx.chatJid,
          `❌ 请至少提供 2 种有效语言，例如：/lang tr en zh ar${invalid.length ? `\n无法识别：${invalid.join(", ")}` : ""}`,
          envelope
        );
        return true;
      }
      const updated = this.db.setGroupLanguages(ctx.chatJid, resolved);
      await transport.sendText(
        ctx.chatJid,
        `✅ 本群翻译语言已设置为：${formatLanguageList(updated.languages)}`,
        envelope
      );
      return true;
    }

    // Group auto-translate toggle
    if (/^\/tr(\s+(on|off|toggle))?$/i.test(lower)) {
      if (!ctx.isGroup) {
        await transport.sendText(ctx.chatJid, "请在群聊中使用 /tr on 或 /tr off。", envelope);
        return true;
      }
      if (!isAdmin) {
        await transport.sendText(ctx.chatJid, "⛔ 仅管理员或创始人可以开关群自动翻译。", envelope);
        return true;
      }
      const arg = lower.replace(/^\/tr\s*/, "").trim();
      const cur = this.db.getGroupSettings(ctx.chatJid);
      const next = arg === "on" ? true : arg === "off" ? false : !cur.autoTranslate;
      const updated = this.db.setGroupAutoTranslate(ctx.chatJid, next);
      await transport.sendText(
        ctx.chatJid,
        updated.autoTranslate
          ? `✅ 本群自动翻译已开启（语言：${formatLanguageList(updated.languages)}）`
          : "⏸️ 本群自动翻译已关闭。",
        envelope
      );
      return true;
    }

    // Group translation voice (TTS) toggle
    if (/^\/voice(\s+(on|off|toggle))?$/i.test(lower)) {
      if (!ctx.isGroup) {
        await transport.sendText(ctx.chatJid, "请在群聊中使用 /voice on 或 /voice off。", envelope);
        return true;
      }
      if (!isAdmin) {
        await transport.sendText(ctx.chatJid, "⛔ 仅管理员或创始人可以开关群翻译语音朗读。", envelope);
        return true;
      }
      const arg = lower.replace(/^\/voice\s*/, "").trim();
      const cur = this.db.getGroupSettings(ctx.chatJid);
      const next = arg === "on" ? true : arg === "off" ? false : !cur.voiceEnabled;
      const updated = this.db.setGroupVoiceEnabled(ctx.chatJid, next);
      await transport.sendText(ctx.chatJid, this._voiceToggleMessage(updated), envelope);
      return true;
    }

    // Admin panel
    if (/^(\/admin|管理|管理面板)$/i.test(raw)) {
      if (!isAdmin) {
        await transport.sendText(ctx.chatJid, "⛔ 仅管理员或创始人可打开管理面板。", envelope);
        return true;
      }
      await transport.sendMenu(ctx.chatJid, ctx.senderId, buildAdminMenu({ isOwner, isGroup: ctx.isGroup, settings: this._groupMenuSettings(ctx) }), envelope);
      return true;
    }

    // List users
    if (/^\/users$/i.test(lower)) {
      if (!isAdmin) {
        await transport.sendText(ctx.chatJid, "⛔ 仅管理员可查看授权列表。", envelope);
        return true;
      }
      await transport.sendText(ctx.chatJid, this._formatUsersList(), envelope);
      return true;
    }

    // Authorize user
    if (/^\/auth(\s+.*)?$/i.test(raw)) {
      if (!isAdmin) {
        await transport.sendText(ctx.chatJid, "⛔ 仅管理员或创始人可以授权用户。", envelope);
        return true;
      }
      const arg = raw.replace(/^\/auth\s*/i, "").trim();
      const targetId = this._resolveTargetUserId(arg, ctx);
      if (!targetId) {
        await transport.sendText(ctx.chatJid, "用法：/auth <手机号>（或在群里回复对方消息 / @对方）", envelope);
        return true;
      }
      if (this.db.isOwner(targetId) || this.db.getUserRole(targetId) === "admin") {
        await transport.sendText(ctx.chatJid, `ℹ️ 用户 ${targetId} 已经是管理员/创始人，默认不限制额度。`, envelope);
        return true;
      }
      this.db.setUserRole(targetId, "authorized");
      await transport.sendText(ctx.chatJid, `✅ 已授权用户 *${targetId}*（私聊 GPT 不限次数和 token）。`, envelope);
      return true;
    }

    // Revoke user authorization
    if (/^\/unauth(\s+.*)?$/i.test(raw)) {
      if (!isAdmin) {
        await transport.sendText(ctx.chatJid, "⛔ 仅管理员或创始人可以取消授权。", envelope);
        return true;
      }
      const arg = raw.replace(/^\/unauth\s*/i, "").trim();
      const targetId = this._resolveTargetUserId(arg, ctx);
      if (!targetId) {
        await transport.sendText(ctx.chatJid, "用法：/unauth <手机号>（或在群里回复对方消息 / @对方）", envelope);
        return true;
      }
      if (this.db.isOwner(targetId)) {
        await transport.sendText(ctx.chatJid, "⛔ 不能取消创始人权限。", envelope);
        return true;
      }
      if (this.db.getUserRole(targetId) === "admin" && !isOwner) {
        await transport.sendText(ctx.chatJid, "⛔ 仅创始人可以移除管理员权限。", envelope);
        return true;
      }
      this.db.setUserRole(targetId, "stranger");
      await transport.sendText(ctx.chatJid, `✅ 已取消用户 *${targetId}* 的授权。`, envelope);
      return true;
    }

    // Owner-only: add admin
    if (/^\/addadmin(\s+.*)?$/i.test(raw)) {
      if (!isOwner) {
        await transport.sendText(ctx.chatJid, "⛔ 仅创始人（OWNER_PHONES）可以添加管理员。", envelope);
        return true;
      }
      const arg = raw.replace(/^\/addadmin\s*/i, "").trim();
      const targetId = this._resolveTargetUserId(arg, ctx);
      if (!targetId) {
        await transport.sendText(ctx.chatJid, "用法：/addadmin <手机号>", envelope);
        return true;
      }
      if (this.db.isOwner(targetId)) {
        await transport.sendText(ctx.chatJid, `ℹ️ ${targetId} 已经是创始人。`, envelope);
        return true;
      }
      this.db.setUserRole(targetId, "admin");
      await transport.sendText(ctx.chatJid, `🛡️ 已将 *${targetId}* 设为管理员。`, envelope);
      return true;
    }

    // Owner-only: remove admin
    if (/^\/deladmin(\s+.*)?$/i.test(raw)) {
      if (!isOwner) {
        await transport.sendText(ctx.chatJid, "⛔ 仅创始人（OWNER_PHONES）可以移除管理员。", envelope);
        return true;
      }
      const arg = raw.replace(/^\/deladmin\s*/i, "").trim();
      const targetId = this._resolveTargetUserId(arg, ctx);
      if (!targetId) {
        await transport.sendText(ctx.chatJid, "用法：/deladmin <手机号>", envelope);
        return true;
      }
      if (this.db.isOwner(targetId)) {
        await transport.sendText(ctx.chatJid, "⛔ 不能移除创始人。", envelope);
        return true;
      }
      this.db.setUserRole(targetId, "stranger");
      await transport.sendText(ctx.chatJid, `✅ 已移除 *${targetId}* 的管理员身份。`, envelope);
      return true;
    }

    return false;
  }

  async _handlePrivateGpt(ctx, envelope, transport) {
    const hasAudio = Boolean(ctx.audioMessage && this.config.enableVoiceRecognition);
    const hasImage = Boolean(ctx.imageMessage && this.config.enableImageRecognition);
    const hasText = Boolean(ctx.text);
    if (!hasAudio && !hasImage && !hasText) {
      return { handled: false, reason: "unsupported_private_media" };
    }

    // Check stranger daily quota BEFORE calling STT/GPT/Vision
    const quota = this.db.checkStrangerQuota(ctx.senderId, {
      maxCount: this.config.strangerDailyLimitCount,
      maxTokens: this.config.strangerDailyLimitTokens
    });

    if (!quota.allowed) {
      const reasonText = quota.reason === "count_exceeded"
        ? `今日私聊次数已达上限（${quota.requestsCount}/${quota.maxCount} 次）`
        : `今日私聊 Token 已达上限（${quota.tokensUsed}/${quota.maxTokens} tokens）`;
      await transport.sendText(
        ctx.chatJid,
        [
          `⚠️ ${reasonText}。`,
          "陌生人每日限制 2 次且上限 1000 tokens（北京时间 00:00 自动重置）。",
          `如需不限额度，请联系管理员发送：/auth ${ctx.senderId}`
        ].join("\n"),
        envelope
      );
      return { handled: true, mode: "quota_blocked", reason: quota.reason };
    }

    const model = this.db.getUserModel(ctx.senderId);
    const maxCompletionTokens = quota.unlimited ? null : Math.max(64, quota.remainingTokens);
    const scopeKey = ctx.senderId;
    const history = this.db.getRecentHistory(scopeKey, this.config.maxHistoryMessages);

    let promptText = ctx.text;
    let transcriptPrefix = "";
    let imageBuffer = null;
    let imageMimeType = "image/jpeg";

    if (hasAudio) {
      const buf = await transport.downloadMedia(envelope);
      if (!buf || buf.length === 0) {
        await transport.sendText(ctx.chatJid, "❌ 语音下载失败，请重新发送。", envelope);
        return { handled: true, mode: "voice_error" };
      }
      if (buf.length > this.config.maxAudioBytes) {
        await transport.sendText(ctx.chatJid, "⚠️ 语音文件过大，超过 25MB 限制。", envelope);
        return { handled: true, mode: "voice_too_large" };
      }
      const stt = await this.ai.transcribeAudio({
        audioBuffer: buf,
        mimeType: ctx.audioMessage.mimetype || "audio/ogg"
      });
      if (!stt.text) {
        await transport.sendText(ctx.chatJid, "⚠️ 未能识别到语音内容，请说清晰一点再试。", envelope);
        return { handled: true, mode: "voice_empty" };
      }
      promptText = stt.text;
      transcriptPrefix = `🎙️ 语音识别：${stt.text}\n\n`;
    } else if (hasImage) {
      const buf = await transport.downloadMedia(envelope);
      if (!buf || buf.length === 0) {
        await transport.sendText(ctx.chatJid, "❌ 图片下载失败，请重新发送。", envelope);
        return { handled: true, mode: "image_error" };
      }
      if (buf.length > this.config.maxImageBytes) {
        await transport.sendText(ctx.chatJid, "⚠️ 图片过大，超过 10MB 限制。", envelope);
        return { handled: true, mode: "image_too_large" };
      }
      imageBuffer = buf;
      imageMimeType = ctx.imageMessage.mimetype || "image/jpeg";
    }

    const result = await this.ai.chatWithGpt({
      model,
      history,
      userText: promptText,
      imageBuffer,
      imageMimeType,
      maxCompletionTokens
    });

    this.db.addChatMessage(scopeKey, "user", promptText || "[图片]");
    this.db.addChatMessage(scopeKey, "assistant", result.reply);

    const updatedUsage = this.db.recordDailyUsage(ctx.senderId, result.totalTokens);
    let footer = "";
    if (!quota.unlimited) {
      const remCount = Math.max(0, this.config.strangerDailyLimitCount - updatedUsage.requestsCount);
      const remTokens = Math.max(0, this.config.strangerDailyLimitTokens - updatedUsage.tokensUsed);
      footer = `\n\n📊 今日剩余：${remCount}/${this.config.strangerDailyLimitCount} 次 · ${remTokens}/${this.config.strangerDailyLimitTokens} tokens（模型：${result.model}）`;
    }

    await transport.sendText(ctx.chatJid, `${transcriptPrefix}${result.reply}${footer}`, envelope);
    return { handled: true, mode: "private_gpt", model: result.model, totalTokens: result.totalTokens };
  }

  async _handleGroupGpt(ctx, envelope, transport) {
    const hasAudio = Boolean(ctx.audioMessage && this.config.enableVoiceRecognition);
    const hasImage = Boolean(ctx.imageMessage && this.config.enableImageRecognition);
    let promptText = stripBotMention(ctx.text, transport.botIdentifiers || []);
    let transcriptPrefix = "";
    let imageBuffer = null;
    let imageMimeType = "image/jpeg";

    if (hasAudio) {
      const buf = await transport.downloadMedia(envelope);
      if (!buf || buf.length === 0) return { handled: false, reason: "audio_download_failed" };
      if (buf.length > this.config.maxAudioBytes) {
        await transport.sendText(ctx.chatJid, "⚠️ 语音文件超过 25MB 限制。", envelope);
        return { handled: true, mode: "voice_too_large" };
      }
      const stt = await this.ai.transcribeAudio({
        audioBuffer: buf,
        mimeType: ctx.audioMessage.mimetype || "audio/ogg"
      });
      if (!stt.text) return { handled: true, mode: "voice_empty" };
      promptText = stt.text;
      transcriptPrefix = `🎙️ 语音识别：${stt.text}\n\n`;
    } else if (hasImage) {
      const buf = await transport.downloadMedia(envelope);
      if (!buf || buf.length === 0) return { handled: false, reason: "image_download_failed" };
      if (buf.length > this.config.maxImageBytes) {
        await transport.sendText(ctx.chatJid, "⚠️ 图片超过 10MB 限制。", envelope);
        return { handled: true, mode: "image_too_large" };
      }
      imageBuffer = buf;
      imageMimeType = ctx.imageMessage.mimetype || "image/jpeg";
    } else if (!promptText) {
      const menu = buildMainMenu({ isGroup: true, isAdmin: this.db.isAdmin(ctx.senderId), settings: this._groupMenuSettings(ctx) });
      await transport.sendMenu(ctx.chatJid, ctx.senderId, menu, envelope);
      return { handled: true, mode: "group_mention_menu" };
    }

    const model = this.db.getUserModel(ctx.senderId);
    const scopeKey = `${ctx.chatJid}:${ctx.senderId}`;
    const history = this.db.getRecentHistory(scopeKey, this.config.maxHistoryMessages);

    const result = await this.ai.chatWithGpt({
      model,
      history,
      userText: promptText,
      imageBuffer,
      imageMimeType
    });

    this.db.addChatMessage(scopeKey, "user", promptText || "[图片]");
    this.db.addChatMessage(scopeKey, "assistant", result.reply);

    await transport.sendText(ctx.chatJid, `${transcriptPrefix}${result.reply}`, envelope);
    return { handled: true, mode: "group_gpt", model: result.model, totalTokens: result.totalTokens };
  }

  async _handleGroupAutoTranslate(ctx, envelope, transport) {
    const settings = this.db.getGroupSettings(ctx.chatJid);
    if (!settings.autoTranslate) {
      return { handled: false, reason: "auto_translate_off" };
    }

    // 1. Voice note in group -> STT then fixed-model translation
    if (ctx.audioMessage && this.config.enableVoiceRecognition) {
      const buf = await transport.downloadMedia(envelope);
      if (!buf || buf.length === 0 || buf.length > this.config.maxAudioBytes) {
        return { handled: false, reason: "group_audio_skipped" };
      }
      const stt = await this.ai.transcribeAudio({
        audioBuffer: buf,
        mimeType: ctx.audioMessage.mimetype || "audio/ogg"
      });
      if (!stt.text || isNonTranslatableNoise(stt.text)) {
        return { handled: false, reason: "group_audio_empty" };
      }
      const tr = await this.ai.translateText({
        text: stt.text,
        configuredLanguages: settings.languages
      });
      if (tr.skip) {
        await transport.sendText(ctx.chatJid, `🎙️ 语音识别：${stt.text}`, envelope);
        return { handled: true, mode: "group_voice_stt_only" };
      }
      const out = formatTranslationsOutput({
        detectedLang: tr.detectedLang,
        detectedName: tr.detectedName,
        translations: tr.translations,
        headerPrefix: `🎙️ 语音识别：${stt.text}`
      });
      const sentText = await transport.sendText(ctx.chatJid, out, envelope);
      await this._sendTranslationVoices(ctx, sentText, transport, tr.translations, settings);
      return { handled: true, mode: "group_voice_translate" };
    }

    // 2. Image in group -> OCR/vision recognition then fixed-model translation
    if (ctx.imageMessage && this.config.enableImageRecognition) {
      const buf = await transport.downloadMedia(envelope);
      if (!buf || buf.length === 0 || buf.length > this.config.maxImageBytes) {
        return { handled: false, reason: "group_image_skipped" };
      }
      const res = await this.ai.recognizeAndTranslateImage({
        imageBuffer: buf,
        mimeType: ctx.imageMessage.mimetype || "image/jpeg",
        caption: ctx.text,
        configuredLanguages: settings.languages
      });
      if (!res.hasText || res.skip) {
        return { handled: false, reason: "group_image_no_text" };
      }
      const out = formatTranslationsOutput({
        detectedLang: res.detectedLang,
        detectedName: res.detectedName,
        translations: res.translations,
        headerPrefix: `🖼️ 图片识别：${res.recognizedText}`
      });
      const sentText = await transport.sendText(ctx.chatJid, out, envelope);
      await this._sendTranslationVoices(ctx, sentText, transport, res.translations, settings);
      return { handled: true, mode: "group_image_translate" };
    }

    // 3. Regular text in group -> fixed-model bidirectional translation
    if (!ctx.text || isNonTranslatableNoise(ctx.text)) {
      return { handled: false, reason: "noise" };
    }

    const tr = await this.ai.translateText({
      text: ctx.text,
      configuredLanguages: settings.languages
    });
    if (tr.skip) {
      return { handled: false, reason: "translate_skipped" };
    }

    const out = formatTranslationsOutput({
      detectedLang: tr.detectedLang,
      detectedName: tr.detectedName,
      translations: tr.translations
    });
    const sentText = await transport.sendText(ctx.chatJid, out, envelope);
    await this._sendTranslationVoices(ctx, sentText, transport, tr.translations, settings);
    return { handled: true, mode: "group_text_translate" };
  }

  _groupMenuSettings(ctx) {
    if (!ctx?.isGroup || !ctx.chatJid) return null;
    try {
      return this.db.getGroupSettings(ctx.chatJid);
    } catch {
      return null;
    }
  }

  _voiceToggleMessage(settings) {
    return settings.voiceEnabled
      ? "🔊 本群翻译语音朗读已开启：翻译文字发出后，会紧接着发一条女声语音，按顺序读出全部译文。"
      : "🔇 本群翻译语音朗读已关闭，仍会发送翻译文字。";
  }

  /**
   * After the text translation reply, send ONE voice note containing every translated language
   * (same order as the text, ~0.4s silence between), quoting the bot's own translation text message.
   * TTS failures are logged and never affect the text translation.
   */
  async _sendTranslationVoices(ctx, translationMsg, transport, translations, settings) {
    if (this.config.ttsEnabled === false) return;
    if (settings && settings.voiceEnabled === false) return;
    if (typeof transport.sendAudio !== "function") return;
    const canMerge = this.ai && typeof this.ai.synthesizeMergedSpeech === "function";
    if (!canMerge) return;
    const items = Object.entries(translations || {})
      .filter(([, t]) => t && String(t).trim())
      .map(([lang, t]) => ({ lang, text: String(t) }));
    if (!items.length) return;
    try {
      const audio = await this.ai.synthesizeMergedSpeech(items);
      if (!audio || !audio.buffer || !audio.buffer.length) {
        this.logger?.warn?.({ langs: items.map((i) => i.lang) }, "TTS produced no audio; no voice note sent");
        return;
      }
      // Quote the bot's translation text so the voice note sits right under it; fall back to no quote.
      const quoted = translationMsg && translationMsg.key ? translationMsg : undefined;
      await transport.sendAudio(ctx.chatJid, audio, quoted);
    } catch (err) {
      this.logger?.warn?.(
        { err: String(err?.message || err), status: err?.status },
        "TTS voice note failed; text translation was already sent"
      );
    }
  }

  _formatStatusMessage(userId) {
    const role = this.db.getUserRole(userId);
    const model = this.db.getUserModel(userId);
    const quota = this.db.checkStrangerQuota(userId, {
      maxCount: this.config.strangerDailyLimitCount,
      maxTokens: this.config.strangerDailyLimitTokens
    });

    const quotaLine = quota.unlimited
      ? "今日私聊额度：不限制"
      : `今日私聊已用：${quota.requestsCount}/${quota.maxCount} 次 · ${quota.tokensUsed}/${quota.maxTokens} tokens（北京时间 00:00 重置）`;

    return [
      "📊 *我的状态*",
      `用户 ID：${userId}`,
      `身份：${ROLE_LABELS[role] || role}`,
      `私聊/@GPT 模型：${model}`,
      `群翻译固定模型：${this.config.translateModel}`,
      quotaLine
    ].join("\n");
  }

  _formatUsersList() {
    const { owners, admins, authorized } = this.db.listPrivilegedUsers();
    return [
      "👥 *权限人员列表*",
      `👑 创始人：${owners.length ? owners.join(", ") : "未配置"}`,
      `🛡️ 管理员：${admins.length ? admins.join(", ") : "无"}`,
      `✅ 授权用户：${authorized.length ? authorized.join(", ") : "无"}`
    ].join("\n");
  }
}
