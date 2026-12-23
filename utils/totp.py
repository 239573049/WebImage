"""RFC 6238 TOTP (2FA) 解析与动态验证码生成工具（纯标准库实现）。"""
from __future__ import annotations

import base64
import hashlib
import hmac
import re
import struct
import time
from urllib.parse import parse_qs, urlparse

_BASE32_RE = re.compile(r"^[A-Z2-7]+=*$")

_ALGORITHMS = {
    "SHA1": hashlib.sha1,
    "SHA256": hashlib.sha256,
    "SHA512": hashlib.sha512,
}


def parse_totp_config(raw: str) -> tuple[str, int, int, str]:
    """解析 Base32 密钥或 otpauth://totp/... URI。

    Returns:
        (normalized_base32_secret, period, digits, algorithm)
    Raises:
        ValueError: 密钥为空或格式非法。
    """
    text = str(raw or "").strip()
    if not text:
        raise ValueError("2FA 密钥为空")

    period = 30
    digits = 6
    algorithm = "SHA1"

    if text.lower().startswith("otpauth://"):
        parsed = urlparse(text)
        query = parse_qs(parsed.query)
        secret_raw = str((query.get("secret") or [""])[0]).strip()
        if not secret_raw:
            raise ValueError("otpauth URI 缺少 secret 参数")
        period_raw = str((query.get("period") or [""])[0]).strip()
        if period_raw:
            try:
                period = max(1, int(period_raw))
            except ValueError as exc:
                raise ValueError(f"无效的 TOTP period: {period_raw}") from exc
        digits_raw = str((query.get("digits") or [""])[0]).strip()
        if digits_raw:
            try:
                digits = int(digits_raw)
            except ValueError as exc:
                raise ValueError(f"无效的 TOTP digits: {digits_raw}") from exc
            if digits not in (6, 7, 8):
                raise ValueError(f"不支持的 TOTP digits: {digits}")
        alg_raw = str((query.get("algorithm") or [""])[0]).strip().upper()
        if alg_raw:
            if alg_raw not in _ALGORITHMS:
                raise ValueError(f"不支持的 TOTP 算法: {alg_raw}")
            algorithm = alg_raw
        text = secret_raw

    cleaned = re.sub(r"[\s\-]+", "", text).upper()
    if not cleaned or not _BASE32_RE.match(cleaned):
        raise ValueError("2FA 密钥不是有效的 Base32 格式")

    padded = cleaned + ("=" * ((-len(cleaned)) % 8))
    try:
        decoded = base64.b32decode(padded, casefold=True)
    except Exception as exc:
        raise ValueError(f"2FA 密钥 Base32 解码失败: {exc}") from exc
    if not decoded:
        raise ValueError("2FA 密钥解码后为空")

    return cleaned, period, digits, algorithm


def normalize_totp_secret(raw: str) -> str:
    """校验并规范化 2FA 密钥（若是 otpauth URI 则保留原样或返回规范化密钥）。"""
    text = str(raw or "").strip()
    if not text:
        return ""
    secret, period, digits, algorithm = parse_totp_config(text)
    if text.lower().startswith("otpauth://") and (period != 30 or digits != 6 or algorithm != "SHA1"):
        return text
    return secret


def generate_totp(
    raw_secret: str,
    *,
    for_time: float | None = None,
    step_offset: int = 0,
) -> str:
    """根据密钥生成 RFC 6238 动态验证码。"""
    secret, period, digits, algorithm = parse_totp_config(raw_secret)
    padded = secret + ("=" * ((-len(secret)) % 8))
    key = base64.b32decode(padded, casefold=True)
    now = time.time() if for_time is None else float(for_time)
    counter = int(now // period) + int(step_offset)
    if counter < 0:
        counter = 0
    msg = struct.pack(">Q", counter)
    digest_fn = _ALGORITHMS[algorithm]
    digest = hmac.new(key, msg, digest_fn).digest()
    offset = digest[-1] & 0x0F
    binary = struct.unpack(">I", digest[offset: offset + 4])[0] & 0x7FFFFFFF
    return str(binary % (10 ** digits)).zfill(digits)


def totp_seconds_remaining(raw_secret: str = "", *, for_time: float | None = None) -> float:
    """返回当前 TOTP 时间窗口剩余秒数。"""
    period = 30
    if raw_secret:
        try:
            _, period, _, _ = parse_totp_config(raw_secret)
        except ValueError:
            period = 30
    now = time.time() if for_time is None else float(for_time)
    return period - (now % period)
