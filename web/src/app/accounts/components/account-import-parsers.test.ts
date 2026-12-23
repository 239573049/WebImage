import assert from "node:assert/strict";
import { test } from "node:test";

import {
  describeSub2ApiSkips,
  mergeSub2ApiResults,
  parseBatchAutoAuthText,
  parseSub2ApiExport,
  parseSub2ApiText,
} from "./account-import-parsers.ts";

/** The shape the Sub2API admin UI writes when you export an OpenAI OAuth account. */
const sub2apiExport = {
  accounts: [
    {
      auto_pause_on_expired: true,
      concurrency: 10,
      confirm_mixed_channel_risk: true,
      credentials: {
        access_token: "AT_REAL",
        chatgpt_user_id: "user-BjL72oLAu3udOTV8xQYE0UuS",
        client_id: "app_EMoamEEZ73f0CkXaXp7hrann",
        email: "qkduvp20912@outlook.com",
        expires_at: 1786540052,
        id_token: "IDT_REAL",
        organization_id: "org-yAOaPEVldApg2zfQCDJXBVF6",
        plan_type: "free",
        refresh_token: "rt.1.AADma2k",
      },
      name: "qkduvp20912@outlook.com",
      platform: "openai",
      priority: 1,
      rate_multiplier: 1,
      type: "oauth",
    },
  ],
  exported_at: "2026-08-02T17:40:11.601142715Z",
  proxies: [],
};

test("keeps the OAuth credentials from a Sub2API export", () => {
  const result = parseSub2ApiExport(sub2apiExport);
  assert.equal(result.accounts.length, 1);
  assert.equal(result.skippedPlatform, 0);
  assert.equal(result.skippedNoToken, 0);

  const account = result.accounts[0];
  assert.equal(account.access_token, "AT_REAL");
  assert.equal(account.refresh_token, "rt.1.AADma2k");
  assert.equal(account.id_token, "IDT_REAL");
  assert.equal(account.email, "qkduvp20912@outlook.com");
  assert.equal(account.plan_type, "free");
  assert.equal(account.expires_at, 1786540052);
  assert.equal(account.source_type, "codex");
  assert.equal(account.export_type, "codex");
  assert.equal(account.sub2api_platform, "openai");
  assert.equal(account.sub2api_auth_type, "oauth");
  assert.equal(account.concurrency, 10);
  assert.equal(account.priority, 1);
});

test("does not let the wrapper's type=oauth become a plan type", () => {
  assert.equal(parseSub2ApiExport(sub2apiExport).accounts[0].type, undefined);
});

test("skips accounts from other platforms", () => {
  const result = parseSub2ApiExport({
    accounts: [
      sub2apiExport.accounts[0],
      { platform: "anthropic", type: "oauth", credentials: { access_token: "AT_CLAUDE" } },
      { platform: "gemini", type: "oauth", credentials: { access_token: "AT_GEMINI" } },
    ],
  });
  assert.deepEqual(
    result.accounts.map((item) => item.access_token),
    ["AT_REAL"],
  );
  assert.equal(result.skippedPlatform, 2);
  assert.equal(describeSub2ApiSkips(result), "跳过 2 个非 OpenAI 平台账号");
});

test("reports api_key accounts as unusable instead of importing them", () => {
  const result = parseSub2ApiExport({
    accounts: [{ platform: "openai", type: "api_key", credentials: { api_key: "sk-xxx" } }],
  });
  assert.equal(result.accounts.length, 0);
  assert.equal(result.skippedNoToken, 1);
  assert.equal(describeSub2ApiSkips(result), "跳过 1 个缺少 access_token 的账号");
});

test("accepts the admin API envelope, a bare array and a single account", () => {
  const enveloped = parseSub2ApiExport({
    code: 0,
    message: "ok",
    data: { accounts: sub2apiExport.accounts, total: 1 },
  });
  assert.equal(enveloped.accounts.length, 1);
  assert.equal(parseSub2ApiExport(sub2apiExport.accounts).accounts.length, 1);
  assert.equal(parseSub2ApiExport(sub2apiExport.accounts[0]).accounts.length, 1);
});

test("merging files dedupes by access_token and sums the skip counters", () => {
  const merged = mergeSub2ApiResults([
    parseSub2ApiExport(sub2apiExport),
    parseSub2ApiExport(sub2apiExport),
    parseSub2ApiExport({
      accounts: [{ platform: "openai", type: "oauth", credentials: { access_token: "AT_SECOND" } }],
    }),
    parseSub2ApiExport({ accounts: [{ platform: "anthropic", credentials: { access_token: "AT_CLAUDE" } }] }),
  ]);
  assert.deepEqual(
    merged.accounts.map((item) => item.access_token),
    ["AT_REAL", "AT_SECOND"],
  );
  assert.equal(merged.skippedPlatform, 1);
});

test("tolerates blank, malformed and irrelevant input", () => {
  assert.equal(parseSub2ApiText("").accounts.length, 0);
  assert.equal(parseSub2ApiText("   ").accounts.length, 0);
  assert.equal(parseSub2ApiText("{not json").accounts.length, 0);
  assert.equal(parseSub2ApiText(JSON.stringify(sub2apiExport)).accounts.length, 1);
  assert.equal(parseSub2ApiExport({ accounts: [], proxies: [] }).accounts.length, 0);
  assert.equal(parseSub2ApiExport(null).accounts.length, 0);
  assert.equal(parseSub2ApiExport("nope").accounts.length, 0);
  assert.equal(describeSub2ApiSkips({ skippedPlatform: 0, skippedNoToken: 0 }), "");
});

test("parses batch auto-auth lines in 3-col, 4-col (with AT), and 2-col formats", () => {
  const input = [
    "# 注释行",
    "alice@example.com----pass123----MFRGGZDFMZTWQ2LKNNWG23TPOBYXE43U",
    "bob@example.com----pass456----JBSWY3DPEHPK3PXP----eyJhbGciOiJSUzI1NiJ9.old_at.sig",
    "carol@example.com----pass789",
    "ALICE@example.com----dup_pass----MFRGGZDFMZTWQ2LKNNWG23TPOBYXE43U",
    "bad-line-no-sep",
    "dave@example.com----pass000----NOT_BASE32_$$$",
  ].join("\n");

  const parsed = parseBatchAutoAuthText(input);
  assert.equal(parsed.entries.length, 3);
  assert.equal(parsed.with2faCount, 2);
  assert.equal(parsed.withAtCount, 1);
  assert.equal(parsed.duplicates.length, 1);
  assert.equal(parsed.invalid.length, 2);

  assert.equal(parsed.entries[0].email, "alice@example.com");
  assert.equal(parsed.entries[0].has2fa, true);
  assert.equal(parsed.entries[0].hasAt, false);

  assert.equal(parsed.entries[1].email, "bob@example.com");
  assert.equal(parsed.entries[1].has2fa, true);
  assert.equal(parsed.entries[1].hasAt, true);
  assert.equal(parsed.entries[1].totpSecret, "JBSWY3DPEHPK3PXP");

  assert.equal(parsed.entries[2].email, "carol@example.com");
  assert.equal(parsed.entries[2].has2fa, false);
  assert.equal(parsed.entries[2].hasAt, false);
});
