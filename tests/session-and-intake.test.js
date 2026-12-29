import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  AuthResetGuard,
  CredsFlushQueue,
  MessageCache,
  archiveAuthDir,
  isSessionLinked,
  isStalePendingPairing
} from "../src/session.js";
import { loadConfig } from "../src/config.js";
import { BotDatabase } from "../src/db.js";
import { MenuStateStore } from "../src/menus.js";
import { BotRouter } from "../src/router.js";

test("isSessionLinked and isStalePendingPairing distinguish QR-linked, stale-pairing, and fresh creds", () => {
  // Fresh unlinked creds
  assert.equal(isSessionLinked({ registered: false }), false);
  assert.equal(isStalePendingPairing({ registered: false }), false);

  // QR-linked session where registered stays false but creds.account + creds.me exist
  const qrLinked = {
    registered: false,
    account: { details: "signed-bytes" },
    me: { id: "8613800000001:1@s.whatsapp.net", name: "David" }
  };
  assert.equal(isSessionLinked(qrLinked), true);
  assert.equal(isStalePendingPairing(qrLinked), false);

  // Interrupted pairing code session (no creds.account, has pairingCode and placeholder me)
  const stalePairing = {
    registered: false,
    pairingCode: "ABCD1234",
    me: { id: "8613800000001@s.whatsapp.net", name: "~" }
  };
  assert.equal(isSessionLinked(stalePairing), false);
  assert.equal(isStalePendingPairing(stalePairing), true);
});

test("archiveAuthDir moves dead creds aside and AuthResetGuard prevents infinite 401 loops", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wagpt-auth-test-"));
  const authDir = path.join(tmpRoot, "auth");
  fs.mkdirSync(authDir, { recursive: true });
  fs.writeFileSync(path.join(authDir, "creds.json"), '{"stale":true}');

  const archived = archiveAuthDir(authDir, { reason: "401", maxKeep: 2 });
  assert.ok(archived && fs.existsSync(path.join(archived, "creds.json")));
  assert.equal(fs.readdirSync(authDir).length, 0);

  const guard = new AuthResetGuard({ maxResets: 2, windowMs: 60_000 });
  const t0 = 1_000_000;
  assert.equal(guard.canReset(t0), true);
  guard.recordReset(t0);
  assert.equal(guard.canReset(t0 + 1000), true);
  guard.recordReset(t0 + 1000);
  assert.equal(guard.canReset(t0 + 2000), false);
  // After window expires, allowed again
  assert.equal(guard.canReset(t0 + 65_000), true);

  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test("CredsFlushQueue serializes saves and MessageCache evicts oldest beyond maxSize", async () => {
  const order = [];
  let n = 0;
  const queue = new CredsFlushQueue(async () => {
    const id = ++n;
    await new Promise((r) => setTimeout(r, 5));
    order.push(id);
  });
  queue.enqueue();
  queue.enqueue();
  queue.enqueue();
  await queue.flush();
  assert.deepEqual(order, [1, 2, 3]);

  const cache = new MessageCache(2);
  cache.set("a", { id: "a" });
  cache.set("b", { id: "b" });
  cache.set("c", { id: "c" });
  assert.equal(cache.get("a"), undefined);
  assert.deepEqual(cache.get("b"), { id: "b" });
  assert.deepEqual(cache.get("c"), { id: "c" });
});

test("Router resolves @lid sender via lidMapping, handles self-chat /status, and parses templateButtonReplyMessage", async () => {
  const config = loadConfig({
    OPENAI_API_KEY: "test-key",
    OWNER_PHONES: "8613800000001",
    TRANSLATE_MODEL: "gpt-5.4-mini",
    DEFAULT_CHAT_MODEL: "gpt-5.5",
    ALLOWED_CHAT_MODELS: "gpt-5.5,gpt-6.2-sol"
  });
  const db = new BotDatabase(":memory:", {
    ownerIds: config.ownerIds,
    defaultChatModel: config.defaultChatModel
  });
  const sent = [];
  const logs = [];
  const router = new BotRouter({
    config,
    db,
    ai: {},
    menuState: new MenuStateStore(),
    sentMessageIds: new Set(),
    logger: { info: (obj, msg) => logs.push({ obj, msg }), warn() {}, error() {} }
  });

  const transport = {
    botIdentifiers: ["999000111222@s.whatsapp.net", "111222333@lid"],
    async resolveLidToPhone(lid) {
      if (lid === "24681012@lid") return "8613800000001@s.whatsapp.net";
      return lid;
    },
    async sendText(jid, text) {
      sent.push({ jid, text });
    },
    async sendMenu() {}
  };

  // 1. Private /status from @lid without remoteJidAlt -> resolves to owner phone!
  const r1 = await router.handleEnvelope({
    key: { id: "lid-1", remoteJid: "24681012@lid", fromMe: false },
    message: { conversation: "/status" }
  }, transport);
  assert.equal(r1.handled, true);
  assert.equal(r1.mode, "command");
  assert.match(sent.at(-1).text, /8613800000001/);
  assert.match(sent.at(-1).text, /创始人/);

  // 2. Self-chat /status (fromMe: true, remoteJid is bot's own JID) -> handled!
  const rSelf = await router.handleEnvelope({
    key: { id: "self-1", remoteJid: "999000111222@s.whatsapp.net", fromMe: true },
    message: { conversation: "/status" }
  }, transport);
  assert.equal(rSelf.handled, true);
  assert.equal(rSelf.mode, "command");

  // 3. Regular fromMe message in self-chat -> skipped (no loop)
  const rSelfText = await router.handleEnvelope({
    key: { id: "self-2", remoteJid: "999000111222@s.whatsapp.net", fromMe: true },
    message: { conversation: "just a note to myself" }
  }, transport);
  assert.equal(rSelfText.handled, false);
  assert.equal(rSelfText.reason, "fromMe");

  // 4. Baileys 7.3.0 nativeFlow quick_reply arrives as templateButtonReplyMessage
  const rBtn = await router.handleEnvelope({
    key: { id: "btn-tpl-1", remoteJid: "24681012@lid", fromMe: false },
    message: {
      templateButtonReplyMessage: {
        selectedId: "setmodel:gpt-6.2-sol",
        selectedDisplayText: "gpt-6.2-sol"
      }
    }
  }, transport);
  assert.equal(rBtn.handled, true);
  assert.equal(rBtn.mode, "action");
  assert.equal(db.getUserModel("8613800000001"), "gpt-6.2-sol");

  // 5. Concise intake logs emitted without message contents
  assert.ok(logs.length >= 4);
  for (const entry of logs) {
    assert.equal(JSON.stringify(entry).includes("just a note"), false);
  }

  db.close();
});
