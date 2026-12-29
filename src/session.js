import fs from "node:fs";
import path from "node:path";

/**
 * Determine whether a Baileys creds object represents an already-linked WhatsApp session.
 * Note: After QR login, creds.registered can remain false while creds.account and creds.me are set.
 * Never call requestPairingCode() when this returns true.
 */
export function isSessionLinked(creds) {
  if (!creds) return false;
  if (creds.account) return true;
  if (creds.registered && creds.me?.id) return true;
  return false;
}

/**
 * Detect leftover credentials from an interrupted requestPairingCode() call
 * (creds.me or creds.pairingCode written, but never completed pairing -> no creds.account).
 * Connecting with these causes WhatsApp to immediately reject with 401 Connection Failure.
 */
export function isStalePendingPairing(creds) {
  if (!creds) return false;
  if (isSessionLinked(creds)) return false;
  return Boolean(creds.pairingCode || creds.me?.id);
}

/**
 * Move an expired/stale auth directory aside into data/auth-expired-<timestamp>,
 * keeping at most maxKeep archives so disk does not grow unbounded.
 */
export function archiveAuthDir(authDir, { reason = "expired", maxKeep = 3 } = {}) {
  if (!fs.existsSync(authDir)) return null;
  const entries = fs.readdirSync(authDir);
  if (entries.length === 0) return null;

  const parent = path.dirname(authDir);
  const base = path.basename(authDir);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const target = path.join(parent, `${base}-${reason}-${stamp}`);
  fs.renameSync(authDir, target);
  fs.mkdirSync(authDir, { recursive: true });

  // Prune older archived auth dirs beyond maxKeep
  const prefix = `${base}-`;
  const archived = fs
    .readdirSync(parent)
    .filter((name) => name.startsWith(prefix) && name !== base)
    .map((name) => ({ name, full: path.join(parent, name), mtime: fs.statSync(path.join(parent, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);

  for (const old of archived.slice(maxKeep)) {
    fs.rmSync(old.full, { recursive: true, force: true });
  }
  return target;
}

/**
 * Rate-limits automatic 401 auth resets to prevent infinite logout/reset loops.
 */
export class AuthResetGuard {
  constructor({ maxResets = 2, windowMs = 5 * 60 * 1000 } = {}) {
    this.maxResets = maxResets;
    this.windowMs = windowMs;
    this.timestamps = [];
  }

  canReset(now = Date.now()) {
    this.timestamps = this.timestamps.filter((t) => now - t < this.windowMs);
    return this.timestamps.length < this.maxResets;
  }

  recordReset(now = Date.now()) {
    this.timestamps = this.timestamps.filter((t) => now - t < this.windowMs);
    this.timestamps.push(now);
    return this.timestamps.length;
  }
}

/**
 * Serializes async saveCreds calls so concurrent creds.update events never race
 * and graceful shutdown can await flush() before exiting.
 */
export class CredsFlushQueue {
  constructor(saveFn, logger = console) {
    this.saveFn = saveFn;
    this.logger = logger;
    this.chain = Promise.resolve();
  }

  enqueue() {
    this.chain = this.chain
      .then(() => this.saveFn())
      .catch((err) => {
        this.logger.error?.({ err }, "Failed to save WhatsApp creds");
      });
    return this.chain;
  }

  async flush() {
    await this.chain;
  }
}

/**
 * Bounded in-memory WAMessage cache for Baileys getMessage (retry decryption + poll vote decryption).
 */
export class MessageCache {
  constructor(maxSize = 1000) {
    this.maxSize = maxSize;
    this.map = new Map();
  }

  set(id, waMessage) {
    if (!id || !waMessage) return;
    if (this.map.has(id)) this.map.delete(id);
    this.map.set(id, waMessage);
    if (this.map.size > this.maxSize) {
      const oldest = this.map.keys().next().value;
      if (oldest) this.map.delete(oldest);
    }
  }

  get(id) {
    return id ? this.map.get(id) : undefined;
  }
}
