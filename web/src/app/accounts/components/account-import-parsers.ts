import type { AccountImportPayload } from "@/lib/api";

export const SUB2API_PLATFORM = "openai";

export type Sub2ApiParseResult = {
  accounts: AccountImportPayload[];
  skippedPlatform: number;
  skippedNoToken: number;
};

const EMPTY_SUB2API_RESULT: Sub2ApiParseResult = { accounts: [], skippedPlatform: 0, skippedNoToken: 0 };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function splitTokens(value: string) {
  return value
    .split(/\r?\n/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function getSessionAccessToken(value: unknown) {
  const token = (value as { accessToken?: unknown })?.accessToken;
  return typeof token === "string" ? token.trim() : "";
}

export function getAccountJsonAccount(value: unknown): AccountImportPayload | null {
  if (!isPlainObject(value)) {
    return null;
  }
  const raw = value;
  const credentials = isPlainObject(raw.credentials) ? raw.credentials : null;
  const tokenValue = raw.access_token ?? raw.accessToken ?? credentials?.access_token ?? credentials?.accessToken;
  const token = typeof tokenValue === "string" ? tokenValue.trim() : "";
  if (!token) {
    return null;
  }

  if (credentials) {
    const extra = isPlainObject(raw.extra) ? raw.extra : {};
    const payload: AccountImportPayload = {
      ...credentials,
      access_token: token,
      export_type: "codex",
      source_type: "codex",
    };
    delete payload.accessToken;

    if (!payload.email && typeof extra.email === "string") {
      payload.email = extra.email;
    }
    if (!payload.last_refresh && typeof extra.last_refresh === "string") {
      payload.last_refresh = extra.last_refresh;
    }
    if (typeof raw.name === "string" && raw.name.trim()) {
      payload.name = raw.name;
    }
    if (typeof raw.platform === "string" && raw.platform.trim()) {
      payload.sub2api_platform = raw.platform;
    }
    if (typeof raw.type === "string" && raw.type.trim()) {
      payload.sub2api_auth_type = raw.type;
    }
    if (typeof raw.concurrency === "number") {
      payload.concurrency = raw.concurrency;
    }
    if (typeof raw.priority === "number") {
      payload.priority = raw.priority;
    }
    return payload;
  }

  const payload: AccountImportPayload = {
    ...raw,
    access_token: token,
    source_type: "codex",
  };
  delete payload.accessToken;
  if (payload.type === "codex") {
    payload.export_type = "codex";
    delete payload.type;
  }
  return payload;
}

export function getAccountJsonAccounts(value: unknown): AccountImportPayload[] {
  if (Array.isArray(value)) {
    return value
      .map((item) => getAccountJsonAccount(item))
      .filter((item): item is AccountImportPayload => Boolean(item));
  }

  const singleAccount = getAccountJsonAccount(value);
  if (singleAccount) {
    return [singleAccount];
  }

  if (isPlainObject(value)) {
    const nested = value.accounts ?? value.items;
    if (Array.isArray(nested)) {
      return nested
        .map((item) => getAccountJsonAccount(item))
        .filter((item): item is AccountImportPayload => Boolean(item));
    }
  }

  return [];
}

export function getCodexAuthAccount(value: unknown): AccountImportPayload | null {
  if (!isPlainObject(value)) {
    return null;
  }
  const raw = value;
  const tokenValue = raw.access_token ?? raw.accessToken;
  const token = typeof tokenValue === "string" ? tokenValue.trim() : "";
  if (!token) {
    return null;
  }

  const payload: AccountImportPayload = {
    ...raw,
    access_token: token,
    export_type: "codex",
    source_type: "codex",
  };
  delete payload.accessToken;
  if (payload.type === "codex") {
    delete payload.type;
  }
  return payload;
}

/**
 * Pull the account list out of a Sub2API export. The exported file wraps accounts in
 * `{ accounts, proxies, exported_at }`; the admin API wraps the same list in `{ code, data }`.
 * A bare array or a single account object is accepted too.
 */
function getSub2ApiAccountItems(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) {
    return value.filter(isPlainObject);
  }
  if (!isPlainObject(value)) {
    return [];
  }

  for (const source of [value, isPlainObject(value.data) ? value.data : null]) {
    if (!source) {
      continue;
    }
    for (const key of ["accounts", "items", "list"]) {
      const nested = source[key];
      if (Array.isArray(nested)) {
        return nested.filter(isPlainObject);
      }
    }
  }

  return isPlainObject(value.credentials) ? [value] : [];
}

export function parseSub2ApiExport(value: unknown): Sub2ApiParseResult {
  const result: Sub2ApiParseResult = { accounts: [], skippedPlatform: 0, skippedNoToken: 0 };

  for (const item of getSub2ApiAccountItems(value)) {
    // Sub2API pools can also hold Claude/Gemini accounts, which are useless here.
    const platform = typeof item.platform === "string" ? item.platform.trim().toLowerCase() : "";
    if (platform && platform !== SUB2API_PLATFORM) {
      result.skippedPlatform += 1;
      continue;
    }
    // Reuses the account-json normalizer so credentials are flattened the same way.
    const account = getAccountJsonAccount(item);
    if (!account) {
      result.skippedNoToken += 1;
      continue;
    }
    result.accounts.push(account);
  }

  return result;
}

export function mergeSub2ApiResults(results: Sub2ApiParseResult[]): Sub2ApiParseResult {
  const byToken = new Map<string, AccountImportPayload>();
  let skippedPlatform = 0;
  let skippedNoToken = 0;

  for (const result of results) {
    skippedPlatform += result.skippedPlatform;
    skippedNoToken += result.skippedNoToken;
    for (const account of result.accounts) {
      byToken.set(account.access_token, account);
    }
  }

  return { accounts: Array.from(byToken.values()), skippedPlatform, skippedNoToken };
}

export function parseSub2ApiText(value: string): Sub2ApiParseResult {
  if (!value.trim()) {
    return EMPTY_SUB2API_RESULT;
  }
  try {
    return parseSub2ApiExport(JSON.parse(value) as unknown);
  } catch {
    return EMPTY_SUB2API_RESULT;
  }
}

export function describeSub2ApiSkips(result: Pick<Sub2ApiParseResult, "skippedPlatform" | "skippedNoToken">) {
  const parts: string[] = [];
  if (result.skippedPlatform > 0) {
    parts.push(`跳过 ${result.skippedPlatform} 个非 OpenAI 平台账号`);
  }
  if (result.skippedNoToken > 0) {
    parts.push(`跳过 ${result.skippedNoToken} 个缺少 access_token 的账号`);
  }
  return parts.join("，");
}

export type BatchAutoAuthEntry = {
  line: number;
  email: string;
  password: string;
  totpSecret: string;
  has2fa: boolean;
  hasAt: boolean;
  rawLine: string;
};

export type BatchAutoAuthInvalidLine = {
  line: number;
  preview: string;
  error: string;
};

export type BatchAutoAuthParseResult = {
  entries: BatchAutoAuthEntry[];
  invalid: BatchAutoAuthInvalidLine[];
  duplicates: Array<{ line: number; email: string }>;
  with2faCount: number;
  withAtCount: number;
};

const BATCH_AUTH_SEP = "----";
const BASE32_RE = /^[A-Z2-7]+=*$/;

function isValidTotpSecret(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  let candidate = trimmed;
  if (trimmed.toLowerCase().startsWith("otpauth://")) {
    try {
      const parsed = new URL(trimmed);
      candidate = (parsed.searchParams.get("secret") ?? "").trim();
      if (!candidate) return false;
    } catch {
      return false;
    }
  }
  const cleaned = candidate.replace(/[\s-]+/g, "").toUpperCase();
  return cleaned.length > 0 && BASE32_RE.test(cleaned);
}

/**
 * 解析批量自动授权文本：
 * - `帐户----密码----2fa`
 * - `帐户----密码----2fa----at`（忽略旧 at，依然走完整 OAuth 授权）
 * - `帐户----密码`（未开启 2FA 的账号）
 */
export function parseBatchAutoAuthText(rawText: string): BatchAutoAuthParseResult {
  const entries: BatchAutoAuthEntry[] = [];
  const invalid: BatchAutoAuthInvalidLine[] = [];
  const duplicates: Array<{ line: number; email: string }> = [];
  const seenEmails = new Set<string>();
  let with2faCount = 0;
  let withAtCount = 0;

  const lines = rawText.replace(/^\ufeff/, "").split(/\r?\n/);
  lines.forEach((rawLine, idx) => {
    const lineNo = idx + 1;
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      return;
    }
    const parts = line.split(BATCH_AUTH_SEP).map((part) => part.trim());
    const emailPreview = (parts[0] ?? "").slice(0, 64);

    if (parts.length < 2) {
      invalid.push({
        line: lineNo,
        preview: emailPreview,
        error: "格式错误：需要「帐户----密码----2fa」或「帐户----密码----2fa----at」",
      });
      return;
    }

    const email = parts[0] ?? "";
    const password = parts[1] ?? "";
    const totpSecret = parts[2] ?? "";
    const hasAt = parts.length >= 4 && Boolean(parts[3]);

    const atIdx = email.indexOf("@");
    if (!email || atIdx <= 0 || !email.slice(atIdx + 1).includes(".")) {
      invalid.push({
        line: lineNo,
        preview: emailPreview || "(空)",
        error: "邮箱格式无效",
      });
      return;
    }

    if (!password) {
      invalid.push({
        line: lineNo,
        preview: emailPreview,
        error: "密码为空",
      });
      return;
    }

    if (totpSecret && !isValidTotpSecret(totpSecret)) {
      invalid.push({
        line: lineNo,
        preview: emailPreview,
        error: "2FA 密钥不是有效的 Base32 或 otpauth:// URI",
      });
      return;
    }

    const emailKey = email.toLowerCase();
    if (seenEmails.has(emailKey)) {
      duplicates.push({ line: lineNo, email });
      return;
    }
    seenEmails.add(emailKey);

    const has2fa = Boolean(totpSecret);
    if (has2fa) with2faCount += 1;
    if (hasAt) withAtCount += 1;

    entries.push({
      line: lineNo,
      email,
      password,
      totpSecret,
      has2fa,
      hasAt,
      rawLine: line,
    });
  });

  return { entries, invalid, duplicates, with2faCount, withAtCount };
}
