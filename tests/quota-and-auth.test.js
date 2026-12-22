import test from "node:test";
import assert from "node:assert/strict";
import { BotDatabase } from "../src/db.js";
import { computeTargetLanguages, normalizeLanguageList, resolveLanguageCode } from "../src/languages.js";

test("Stranger daily quota enforces 2 uses AND 1000 tokens (whichever hits first) and resets next day", () => {
  const db = new BotDatabase(":memory:", {
    ownerIds: ["8613800000001"],
    defaultChatModel: "gpt-5.5",
    defaultGroupLanguages: ["tr", "en", "zh"]
  });

  // Case A: Count limit (2 uses) hits before 1000 tokens
  const u1 = "905551111111@s.whatsapp.net";
  let q = db.checkStrangerQuota(u1, { maxCount: 2, maxTokens: 1000, dateKey: "2026-12-22" });
  assert.equal(q.allowed, true);
  assert.equal(q.remainingCount, 2);
  assert.equal(q.remainingTokens, 1000);

  db.recordDailyUsage(u1, 200, "2026-12-22");
  db.recordDailyUsage(u1, 250, "2026-12-22");

  q = db.checkStrangerQuota(u1, { maxCount: 2, maxTokens: 1000, dateKey: "2026-12-22" });
  assert.equal(q.allowed, false);
  assert.equal(q.reason, "count_exceeded");
  assert.equal(q.requestsCount, 2);
  assert.equal(q.tokensUsed, 450);

  // Next day in Asia/Shanghai resets automatically
  q = db.checkStrangerQuota(u1, { maxCount: 2, maxTokens: 1000, dateKey: "2026-12-23" });
  assert.equal(q.allowed, true);
  assert.equal(q.remainingCount, 2);
  assert.equal(q.remainingTokens, 1000);

  // Case B: Token limit (1000 tokens) hits on 1st request before 2 uses
  const u2 = "905552222222@s.whatsapp.net";
  db.recordDailyUsage(u2, 1000, "2026-12-22");
  q = db.checkStrangerQuota(u2, { maxCount: 2, maxTokens: 1000, dateKey: "2026-12-22" });
  assert.equal(q.allowed, false);
  assert.equal(q.reason, "tokens_exceeded");

  db.close();
});

test("Authorized users, admins, and owners have unlimited quota", () => {
  const db = new BotDatabase(":memory:", {
    ownerIds: ["8613800000001"]
  });

  db.setUserRole("8613800000002", "admin");
  db.setUserRole("8613800000003", "authorized");

  for (const uid of ["8613800000001", "8613800000002", "8613800000003"]) {
    db.recordDailyUsage(uid, 5000, "2026-12-22");
    db.recordDailyUsage(uid, 5000, "2026-12-22");
    db.recordDailyUsage(uid, 5000, "2026-12-22");
    const q = db.checkStrangerQuota(uid, { maxCount: 2, maxTokens: 1000, dateKey: "2026-12-22" });
    assert.equal(q.allowed, true);
    assert.equal(q.unlimited, true);
  }

  db.close();
});

test("Bidirectional language computation and aliases work for TR/EN/ZH and multi-language sets", () => {
  assert.deepEqual(computeTargetLanguages("tr", ["tr", "en", "zh"]), ["en", "zh"]);
  assert.deepEqual(computeTargetLanguages("en", ["tr", "en", "zh"]), ["tr", "zh"]);
  assert.deepEqual(computeTargetLanguages("zh", ["tr", "en", "zh"]), ["tr", "en"]);
  assert.deepEqual(computeTargetLanguages("ru", ["tr", "en", "zh"]), ["tr", "en", "zh"]);

  assert.equal(resolveLanguageCode("土耳其语"), "tr");
  assert.equal(resolveLanguageCode("阿拉伯语"), "ar");
  assert.deepEqual(normalizeLanguageList(["土耳其语", "英语", "中文", "阿拉伯语"]), ["tr", "en", "zh", "ar"]);
});
