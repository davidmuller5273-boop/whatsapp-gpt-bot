import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { normalizePhoneOrId } from "./config.js";
import { normalizeLanguageList } from "./languages.js";

export function getDateKeyInTimezone(date = new Date(), timeZone = "Asia/Shanghai") {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  });
  return fmt.format(date); // YYYY-MM-DD
}

export class BotDatabase {
  constructor(dbPath, options = {}) {
    this.dbPath = dbPath;
    this.ownerIds = new Set((options.ownerIds || []).map(normalizePhoneOrId).filter(Boolean));
    this.defaultChatModel = options.defaultChatModel || "gpt-5.5";
    this.defaultGroupLanguages = normalizeLanguageList(options.defaultGroupLanguages || ["tr", "en", "zh"]);
    this.timezone = options.timezone || "Asia/Shanghai";

    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this._initSchema();
    this._migrate();
  }

  _migrate() {
    // Safe for existing databases: add voice_enabled (default on) if the column is missing.
    const cols = this.db.prepare("PRAGMA table_info(group_settings)").all().map((c) => c.name);
    if (!cols.includes("voice_enabled")) {
      this.db.exec("ALTER TABLE group_settings ADD COLUMN voice_enabled INTEGER NOT NULL DEFAULT 1;");
    }
  }

  _initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        user_id TEXT PRIMARY KEY,
        role TEXT NOT NULL DEFAULT 'stranger',
        chat_model TEXT,
        note TEXT DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS daily_usage (
        user_id TEXT NOT NULL,
        usage_date TEXT NOT NULL,
        requests_count INTEGER NOT NULL DEFAULT 0,
        tokens_used INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (user_id, usage_date)
      );

      CREATE TABLE IF NOT EXISTS group_settings (
        group_jid TEXT PRIMARY KEY,
        auto_translate INTEGER NOT NULL DEFAULT 1,
        languages TEXT NOT NULL,
        voice_enabled INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS chat_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope_key TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_chat_history_scope ON chat_history (scope_key, id);
    `);
  }

  close() {
    this.db.close();
  }

  _now() {
    return new Date().toISOString();
  }

  isOwner(jidOrId) {
    const id = normalizePhoneOrId(jidOrId);
    return Boolean(id && this.ownerIds.has(id));
  }

  getUserRole(jidOrId) {
    const id = normalizePhoneOrId(jidOrId);
    if (!id) return "stranger";
    if (this.ownerIds.has(id)) return "owner";
    const row = this.db.prepare("SELECT role FROM users WHERE user_id = ?").get(id);
    return row ? row.role : "stranger";
  }

  isAdmin(jidOrId) {
    const role = this.getUserRole(jidOrId);
    return role === "owner" || role === "admin";
  }

  isAuthorized(jidOrId) {
    const role = this.getUserRole(jidOrId);
    return role === "owner" || role === "admin" || role === "authorized";
  }

  setUserRole(jidOrId, role, note = "") {
    const id = normalizePhoneOrId(jidOrId);
    if (!id) throw new Error("Invalid user id");
    if (!["admin", "authorized", "stranger"].includes(role)) {
      throw new Error(`Invalid role: ${role}`);
    }
    const now = this._now();
    this.db.prepare(`
      INSERT INTO users (user_id, role, chat_model, note, created_at, updated_at)
      VALUES (?, ?, NULL, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET
        role = excluded.role,
        note = CASE WHEN excluded.note != '' THEN excluded.note ELSE users.note END,
        updated_at = excluded.updated_at
    `).run(id, role, note, now, now);
    return id;
  }

  listPrivilegedUsers() {
    const rows = this.db.prepare(
      "SELECT user_id, role, chat_model, updated_at FROM users WHERE role IN ('admin', 'authorized') ORDER BY role, user_id"
    ).all();
    return {
      owners: [...this.ownerIds],
      admins: rows.filter((r) => r.role === "admin").map((r) => r.user_id),
      authorized: rows.filter((r) => r.role === "authorized").map((r) => r.user_id)
    };
  }

  getUserModel(jidOrId) {
    const id = normalizePhoneOrId(jidOrId);
    if (!id) return this.defaultChatModel;
    const row = this.db.prepare("SELECT chat_model FROM users WHERE user_id = ?").get(id);
    return (row && row.chat_model) || this.defaultChatModel;
  }

  setUserModel(jidOrId, model) {
    const id = normalizePhoneOrId(jidOrId);
    if (!id) throw new Error("Invalid user id");
    const now = this._now();
    this.db.prepare(`
      INSERT INTO users (user_id, role, chat_model, note, created_at, updated_at)
      VALUES (?, 'stranger', ?, '', ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET
        chat_model = excluded.chat_model,
        updated_at = excluded.updated_at
    `).run(id, model, now, now);
  }

  getDailyUsage(jidOrId, dateKey = getDateKeyInTimezone(new Date(), this.timezone)) {
    const id = normalizePhoneOrId(jidOrId);
    const row = this.db.prepare(
      "SELECT requests_count, tokens_used FROM daily_usage WHERE user_id = ? AND usage_date = ?"
    ).get(id, dateKey);
    return {
      dateKey,
      requestsCount: row ? Number(row.requests_count) : 0,
      tokensUsed: row ? Number(row.tokens_used) : 0
    };
  }

  checkStrangerQuota(jidOrId, { maxCount = 2, maxTokens = 1000, dateKey } = {}) {
    const role = this.getUserRole(jidOrId);
    const day = dateKey || getDateKeyInTimezone(new Date(), this.timezone);
    const usage = this.getDailyUsage(jidOrId, day);
    if (role === "owner" || role === "admin" || role === "authorized") {
      return {
        allowed: true,
        unlimited: true,
        role,
        dateKey: day,
        requestsCount: usage.requestsCount,
        tokensUsed: usage.tokensUsed,
        remainingCount: Infinity,
        remainingTokens: Infinity
      };
    }

    const remainingCount = Math.max(0, maxCount - usage.requestsCount);
    const remainingTokens = Math.max(0, maxTokens - usage.tokensUsed);
    const allowed = remainingCount > 0 && remainingTokens > 0;
    let reason = null;
    if (remainingCount <= 0) reason = "count_exceeded";
    else if (remainingTokens <= 0) reason = "tokens_exceeded";

    return {
      allowed,
      unlimited: false,
      role,
      reason,
      dateKey: day,
      requestsCount: usage.requestsCount,
      tokensUsed: usage.tokensUsed,
      maxCount,
      maxTokens,
      remainingCount,
      remainingTokens
    };
  }

  recordDailyUsage(jidOrId, tokensUsed = 0, dateKey = getDateKeyInTimezone(new Date(), this.timezone)) {
    const id = normalizePhoneOrId(jidOrId);
    const safeTokens = Math.max(0, Math.round(Number(tokensUsed) || 0));
    const now = this._now();
    this.db.prepare(`
      INSERT INTO daily_usage (user_id, usage_date, requests_count, tokens_used, updated_at)
      VALUES (?, ?, 1, ?, ?)
      ON CONFLICT(user_id, usage_date) DO UPDATE SET
        requests_count = daily_usage.requests_count + 1,
        tokens_used = daily_usage.tokens_used + excluded.tokens_used,
        updated_at = excluded.updated_at
    `).run(id, dateKey, safeTokens, now);
    return this.getDailyUsage(id, dateKey);
  }

  getGroupSettings(groupJid) {
    const row = this.db.prepare(
      "SELECT auto_translate, languages, voice_enabled FROM group_settings WHERE group_jid = ?"
    ).get(groupJid);
    if (!row) {
      return {
        groupJid,
        autoTranslate: true,
        voiceEnabled: true,
        languages: [...this.defaultGroupLanguages]
      };
    }
    let parsed = this.defaultGroupLanguages;
    try {
      parsed = normalizeLanguageList(JSON.parse(row.languages), this.defaultGroupLanguages);
    } catch {
      parsed = [...this.defaultGroupLanguages];
    }
    return {
      groupJid,
      autoTranslate: Boolean(row.auto_translate),
      voiceEnabled: row.voice_enabled === null || row.voice_enabled === undefined ? true : Boolean(row.voice_enabled),
      languages: parsed
    };
  }

  setGroupLanguages(groupJid, languages) {
    const normalized = normalizeLanguageList(languages, this.defaultGroupLanguages);
    const current = this.getGroupSettings(groupJid);
    const now = this._now();
    this.db.prepare(`
      INSERT INTO group_settings (group_jid, auto_translate, languages, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(group_jid) DO UPDATE SET
        languages = excluded.languages,
        updated_at = excluded.updated_at
    `).run(groupJid, current.autoTranslate ? 1 : 0, JSON.stringify(normalized), now);
    return this.getGroupSettings(groupJid);
  }

  toggleGroupLanguage(groupJid, langCode) {
    const current = this.getGroupSettings(groupJid);
    const langs = [...current.languages];
    const idx = langs.indexOf(langCode);
    if (idx >= 0) {
      if (langs.length <= 2) {
        return { changed: false, error: "至少需要保留 2 种语言才能进行双向翻译。", settings: current };
      }
      langs.splice(idx, 1);
    } else {
      langs.push(langCode);
    }
    const settings = this.setGroupLanguages(groupJid, langs);
    return { changed: true, added: idx < 0, settings };
  }

  setGroupAutoTranslate(groupJid, enabled) {
    const current = this.getGroupSettings(groupJid);
    const now = this._now();
    this.db.prepare(`
      INSERT INTO group_settings (group_jid, auto_translate, languages, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(group_jid) DO UPDATE SET
        auto_translate = excluded.auto_translate,
        updated_at = excluded.updated_at
    `).run(groupJid, enabled ? 1 : 0, JSON.stringify(current.languages), now);
    return this.getGroupSettings(groupJid);
  }

  setGroupVoiceEnabled(groupJid, enabled) {
    const current = this.getGroupSettings(groupJid);
    const now = this._now();
    this.db.prepare(`
      INSERT INTO group_settings (group_jid, auto_translate, languages, voice_enabled, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(group_jid) DO UPDATE SET
        voice_enabled = excluded.voice_enabled,
        updated_at = excluded.updated_at
    `).run(groupJid, current.autoTranslate ? 1 : 0, JSON.stringify(current.languages), enabled ? 1 : 0, now);
    return this.getGroupSettings(groupJid);
  }

  addChatMessage(scopeKey, role, content, maxKeep = 20) {
    const now = this._now();
    this.db.prepare(
      "INSERT INTO chat_history (scope_key, role, content, created_at) VALUES (?, ?, ?, ?)"
    ).run(scopeKey, role, String(content || ""), now);

    // Prune older entries beyond maxKeep
    this.db.prepare(`
      DELETE FROM chat_history
      WHERE scope_key = ?
        AND id NOT IN (
          SELECT id FROM chat_history WHERE scope_key = ? ORDER BY id DESC LIMIT ?
        )
    `).run(scopeKey, scopeKey, maxKeep);
  }

  getRecentHistory(scopeKey, limit = 12) {
    const rows = this.db.prepare(
      "SELECT role, content FROM chat_history WHERE scope_key = ? ORDER BY id DESC LIMIT ?"
    ).all(scopeKey, limit);
    return rows.reverse().map((r) => ({ role: r.role, content: r.content }));
  }

  clearHistory(scopeKey) {
    this.db.prepare("DELETE FROM chat_history WHERE scope_key = ?").run(scopeKey);
  }
}
