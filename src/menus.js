import { getInteractiveResponse } from "baileys";
import {
  LANGUAGE_PRESETS,
  SUPPORTED_LANGUAGES,
  formatLanguageLabel,
  formatLanguageList
} from "./languages.js";

/**
 * In-memory active menu tracker so numbered replies ("1", "2", ...) and Poll votes
 * seamlessly resolve to the exact same action IDs as interactive buttons.
 */
export class MenuStateStore {
  constructor(ttlMs = 10 * 60 * 1000) {
    this.ttlMs = ttlMs;
    this.userMenus = new Map(); // key: chatJid::senderId -> { items, expiresAt }
    this.pollMenus = new Map(); // key: pollMsgId -> { chatJid, items, expiresAt }
  }

  _gc() {
    const now = Date.now();
    for (const [k, v] of this.userMenus) {
      if (v.expiresAt < now) this.userMenus.delete(k);
    }
    for (const [k, v] of this.pollMenus) {
      if (v.expiresAt < now) this.pollMenus.delete(k);
    }
  }

  setUserMenu(chatJid, senderId, items) {
    this._gc();
    this.userMenus.set(`${chatJid}::${senderId}`, {
      items,
      expiresAt: Date.now() + this.ttlMs
    });
  }

  resolveNumericReply(chatJid, senderId, text) {
    this._gc();
    const trimmed = String(text || "").trim();
    if (!/^\d{1,2}$/.test(trimmed)) return null;
    const entry = this.userMenus.get(`${chatJid}::${senderId}`);
    if (!entry) return null;
    const idx = Number.parseInt(trimmed, 10) - 1;
    if (idx < 0 || idx >= entry.items.length) return null;
    return entry.items[idx].id;
  }

  registerPollMenu(pollMsgId, chatJid, items) {
    if (!pollMsgId) return;
    this._gc();
    this.pollMenus.set(pollMsgId, {
      chatJid,
      items,
      expiresAt: Date.now() + this.ttlMs
    });
  }

  resolvePollOption(pollMsgId, selectedLabel) {
    this._gc();
    const entry = this.pollMenus.get(pollMsgId);
    if (!entry) return null;
    const found = entry.items.find((it) => it.label === selectedLabel);
    return found ? found.id : null;
  }
}

function voiceToggleLabel(settings, noun) {
  if (!settings) return `🔊 开关${noun}`;
  return settings.voiceEnabled === false ? `🔇 ${noun}：已关闭` : `🔊 ${noun}：已开启`;
}

export function buildMainMenu({ isGroup, isAdmin, settings = null }) {
  const items = [
    { id: "menu:model", label: "🤖 选择私聊 GPT 模型" },
    { id: "menu:status", label: "📊 我的状态与额度" }
  ];
  if (isGroup && isAdmin) {
    items.push({ id: "menu:lang", label: "🌐 群翻译语言设置" });
    items.push({ id: "tr:toggle", label: "🔄 开关群自动翻译" });
    items.push({ id: "voice:toggle", label: voiceToggleLabel(settings, "翻译语音朗读") });
  }
  if (isAdmin) {
    items.push({ id: "menu:admin", label: "🛡️ 管理员面板" });
  }
  items.push({ id: "cmd:clear", label: "🧹 清空对话上下文" });

  return {
    title: "📌 功能菜单",
    body: isGroup && isAdmin && settings
      ? `本群翻译语音朗读：${settings.voiceEnabled === false ? "🔇 已关闭" : "🔊 已开启"}\n点击下方按钮或直接回复对应数字编号：`
      : "点击下方按钮或直接回复对应数字编号：",
    footer: "支持指令：/menu /model /lang /tr /voice /admin /status /clear",
    items
  };
}

export function buildModelMenu({ currentModel, translateModel, allowedModels }) {
  const items = allowedModels.map((m) => ({
    id: `setmodel:${m}`,
    label: m === currentModel ? `✅ ${m}（当前）` : `🤖 ${m}`
  }));
  return {
    title: "🤖 选择私聊/@GPT 模型",
    body: [
      `当前私聊模型：${currentModel}`,
      `群翻译固定模型：${translateModel}（固定不可切换）`,
      "点击按钮或回复数字切换私聊模型："
    ].join("\n"),
    footer: "也可用命令：/model gpt-5.5",
    items
  };
}

export function buildLanguageMenu({ settings }) {
  const active = new Set(settings.languages);
  const items = [
    { id: "langpreset:default", label: "⭐ 默认（土/英/中）" },
    { id: "langpreset:tr_en_zh_ar", label: "🌍 土/英/中/阿" },
    { id: "langpreset:tr_en_zh_ru", label: "🌍 土/英/中/俄" },
    { id: "langpreset:en_zh", label: "🇨🇳🇺🇸 英/中双向" },
    { id: "langtoggle:tr", label: `${active.has("tr") ? "✅" : "⬜"} 🇹🇷 土耳其语 (tr)` },
    { id: "langtoggle:en", label: `${active.has("en") ? "✅" : "⬜"} 🇺🇸 英语 (en)` },
    { id: "langtoggle:zh", label: `${active.has("zh") ? "✅" : "⬜"} 🇨🇳 中文 (zh)` },
    { id: "langtoggle:ar", label: `${active.has("ar") ? "✅" : "⬜"} 🇸🇦 阿拉伯语 (ar)` },
    { id: "langtoggle:ru", label: `${active.has("ru") ? "✅" : "⬜"} 🇷🇺 俄语 (ru)` },
    { id: "langtoggle:ja", label: `${active.has("ja") ? "✅" : "⬜"} 🇯🇵 日语 (ja)` },
    { id: "langtoggle:ko", label: `${active.has("ko") ? "✅" : "⬜"} 🇰🇷 韩语 (ko)` },
    { id: "langtoggle:es", label: `${active.has("es") ? "✅" : "⬜"} 🇪🇸 西班牙语 (es)` }
  ];

  const allCodes = Object.keys(SUPPORTED_LANGUAGES)
    .map((c) => `${c}=${SUPPORTED_LANGUAGES[c].zhName}`)
    .join(" ");

  return {
    title: "🌐 群翻译语言设置",
    body: [
      `自动翻译：${settings.autoTranslate ? "✅ 已开启" : "⏸️ 已关闭"}`,
      `当前语言：${formatLanguageList(settings.languages)}`,
      "点击预设或单个语言即可切换（至少保留 2 种语言）："
    ].join("\n"),
    footer: `自定义任意多语：/lang tr en zh ar\n支持代码：${allCodes}`,
    items
  };
}

export function buildAdminMenu({ isOwner, isGroup, settings = null }) {
  const items = [
    { id: "admin:users", label: "👥 查看管理员与授权列表" },
    { id: "admin:help_auth", label: "✅ 如何授权/取消授权用户" }
  ];
  if (isOwner) {
    items.push({ id: "admin:help_admin", label: "👑 如何添加/移除管理员" });
  }
  if (isGroup) {
    items.push({ id: "menu:lang", label: "🌐 设置本群翻译语言" });
    items.push({ id: "tr:toggle", label: "🔄 开关本群自动翻译" });
    items.push({ id: "voice:toggle", label: voiceToggleLabel(settings, "本群翻译语音朗读") });
  }
  return {
    title: "🛡️ 管理员面板",
    body: isGroup && settings
      ? `本群翻译语音朗读：${settings.voiceEnabled === false ? "🔇 已关闭" : "🔊 已开启"}\n请选择管理操作（或直接使用下方命令）：`
      : "请选择管理操作（或直接使用下方命令）：",
    footer: "/auth <手机号> | /unauth <手机号> | /addadmin <手机号> | /deladmin <手机号> | /users",
    items
  };
}

export function formatTextMenu(menu) {
  const lines = [`*${menu.title}*`];
  if (menu.body) lines.push(menu.body);
  lines.push("");
  menu.items.forEach((item, idx) => {
    lines.push(`${idx + 1}. ${item.label}`);
  });
  if (menu.footer) {
    lines.push("");
    lines.push(menu.footer);
  }
  return lines.join("\n");
}

/**
 * Extract button/list/interactive reply action ID from any incoming WhatsApp message.
 */
export function extractInteractiveAction(message) {
  if (!message) return null;

  try {
    const parsed = getInteractiveResponse(message);
    if (parsed?.id) return String(parsed.id);
    if (parsed?.params?.id) return String(parsed.params.id);
  } catch {
    // fallback to manual extraction below
  }

  if (message.buttonsResponseMessage?.selectedButtonId) {
    return message.buttonsResponseMessage.selectedButtonId;
  }
  if (message.templateButtonReplyMessage?.selectedId) {
    return message.templateButtonReplyMessage.selectedId;
  }
  if (message.listResponseMessage?.singleSelectReply?.selectedRowId) {
    return message.listResponseMessage.singleSelectReply.selectedRowId;
  }
  const nativeParams = message.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson;
  if (nativeParams) {
    try {
      const parsed = JSON.parse(nativeParams);
      if (parsed.id) return String(parsed.id);
    } catch {
      // ignore malformed JSON
    }
  }
  return null;
}

export function resolvePresetLanguages(presetKey) {
  return LANGUAGE_PRESETS[presetKey]?.langs || null;
}

export { formatLanguageLabel, formatLanguageList };
