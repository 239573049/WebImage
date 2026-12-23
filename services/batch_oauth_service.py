"""批量自动 OAuth 授权服务（邮箱 + 密码 + 2FA TOTP）。

支持以下批量导入行格式（每行一个账号，分隔符 `----`）：
  - `帐户----密码----2fa`
  - `帐户----密码----2fa----at`（即便带有旧 AT，也忽略旧 AT 并走完整 OAuth 授权）
  - `帐户----密码`（未开启 2FA 的账号）

授权流程与手动 OAuth 桥一致，均使用 Platform OAuth Client + PKCE
（app_2SKx67EdpoN0G6j64rFvigXD），换出的 refresh_token 可直接进入
account_service 的自动刷新与保活周期，同时把 password / totp_secret
落盘以便后续异常自动恢复。
"""
from __future__ import annotations

import base64
import json
import secrets
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from typing import Any, Callable
from urllib.parse import parse_qs, urlencode, urljoin, urlparse

from curl_cffi import requests as curl_requests

from services import proxy_service as _proxy_service
from services.log_service import LOG_TYPE_ACCOUNT, log_service
from services.openai_oauth import (
    auth_base,
    common_headers,
    platform_auth0_client,
    platform_base,
    platform_oauth_audience,
    platform_oauth_client_id,
    platform_oauth_redirect_uri,
    sec_ch_ua,
    user_agent,
)
from utils.pkce import generate_pkce
from utils.sentinel import build_sentinel_token
from utils.totp import generate_totp, normalize_totp_secret, totp_seconds_remaining

FIELD_SEPARATOR = "----"
_MAX_JOBS = 32
_JOB_TTL_SECONDS = 2 * 60 * 60
_DEFAULT_CONCURRENCY = 2
_MAX_CONCURRENCY = 5


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _mask_line_preview(line: str) -> str:
    parts = [p.strip() for p in line.split(FIELD_SEPARATOR)]
    if not parts:
        return ""
    email = parts[0][:64]
    if len(parts) == 1:
        return email
    return f"{email}----***（共 {len(parts)} 段）"


def parse_batch_auth_lines(raw_text: str) -> dict[str, Any]:
    """解析批量自动授权文本。

    支持：
      - `帐户----密码----2fa`
      - `帐户----密码----2fa----at`（忽略 at，标记 has_at=True，仍走 OAuth 授权）
      - `帐户----密码`
    """
    entries: list[dict[str, Any]] = []
    invalid: list[dict[str, Any]] = []
    duplicates: list[dict[str, Any]] = []
    seen_emails: set[str] = set()

    text = str(raw_text or "").lstrip("\ufeff")
    for line_no, raw_line in enumerate(text.splitlines(), start=1):
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        parts = [part.strip() for part in line.split(FIELD_SEPARATOR)]
        if len(parts) < 2:
            invalid.append({
                "line": line_no,
                "preview": _mask_line_preview(line),
                "error": "格式错误：至少需要「帐户----密码」或「帐户----密码----2fa」",
            })
            continue

        email = parts[0]
        password = parts[1]
        raw_totp = parts[2] if len(parts) >= 3 else ""
        has_at = len(parts) >= 4 and bool(parts[3])

        if not email or "@" not in email or "." not in email.split("@", 1)[-1]:
            invalid.append({
                "line": line_no,
                "preview": _mask_line_preview(line),
                "error": f"无效邮箱：{email[:64] or '(空)'}",
            })
            continue

        if not password:
            invalid.append({
                "line": line_no,
                "preview": _mask_line_preview(line),
                "error": "密码为空",
            })
            continue

        totp_secret = ""
        if raw_totp:
            try:
                totp_secret = normalize_totp_secret(raw_totp)
            except ValueError as exc:
                invalid.append({
                    "line": line_no,
                    "preview": _mask_line_preview(line),
                    "error": str(exc),
                })
                continue

        email_key = email.lower()
        if email_key in seen_emails:
            duplicates.append({"line": line_no, "email": email})
            continue
        seen_emails.add(email_key)

        entries.append({
            "line": line_no,
            "email": email,
            "password": password,
            "totp_secret": totp_secret,
            "has_at": has_at,
        })

    return {
        "entries": entries,
        "invalid": invalid,
        "duplicates": duplicates,
    }


def _decode_client_auth_session_cookie(session: curl_requests.Session) -> dict[str, Any]:
    """尝试从 session cookies 解码 oai-client-auth-session。"""
    try:
        jar = getattr(session.cookies, "jar", None)
        if jar is None:
            return {}
        for cookie in jar:
            if getattr(cookie, "name", "") != "oai-client-auth-session":
                continue
            raw = str(getattr(cookie, "value", "") or "").strip().strip('"')
            if not raw:
                continue
            part = raw.split(".", 1)[0]
            part += "=" * ((4 - len(part) % 4) % 4)
            decoded = json.loads(base64.urlsafe_b64decode(part.encode("ascii")).decode("utf-8"))
            if isinstance(decoded, dict):
                return decoded
    except Exception:
        pass
    return {}


def _extract_code_from_url(url: str) -> str:
    raw = str(url or "").strip()
    if not raw or "code=" not in raw:
        return ""
    try:
        parsed = parse_qs(urlparse(raw).query)
        return str((parsed.get("code") or [""])[0]).strip()
    except Exception:
        return ""


def _decode_error_page_url(url: str) -> tuple[str, dict[str, Any]]:
    try:
        parsed_query = parse_qs(urlparse(url).query)
        payload_b64 = str((parsed_query.get("payload") or [""])[0]).strip()
        if not payload_b64:
            return "authorize_redirect_error", {"url": url}
        payload_b64 += "=" * ((4 - len(payload_b64) % 4) % 4)
        payload = json.loads(base64.urlsafe_b64decode(payload_b64.encode("ascii")).decode("utf-8"))
        if isinstance(payload, dict):
            error_code = str(payload.get("errorCode") or payload.get("error") or "").strip()
            return (error_code or "authorize_redirect_error"), payload
    except Exception as exc:
        return "authorize_redirect_error", {"url": url, "parse_error": str(exc)}
    return "authorize_redirect_error", {"url": url}


def _extract_response_error(data: Any, fallback: str = "") -> tuple[str, str]:
    if isinstance(data, dict):
        err = data.get("error")
        if isinstance(err, dict):
            code = str(err.get("code") or err.get("type") or "").strip()
            msg = str(err.get("message") or "").strip()
            return code, msg or fallback
        if isinstance(err, str) and err.strip():
            return err.strip(), str(data.get("error_description") or data.get("message") or err).strip()
        msg = str(data.get("error_description") or data.get("message") or "").strip()
        if msg:
            return "", msg
    return "", fallback


def _extract_totp_factor(step_data: dict[str, Any], session: curl_requests.Session) -> dict[str, Any] | None:
    page = step_data.get("page") if isinstance(step_data.get("page"), dict) else {}
    payload = page.get("payload") if isinstance(page.get("payload"), dict) else {}
    cas = step_data.get("oai-client-auth-session")
    if not isinstance(cas, dict):
        cas = _decode_client_auth_session_cookie(session)

    factor_lists = [
        payload.get("factors"),
        cas.get("mfa_factors") if isinstance(cas, dict) else None,
    ]
    for factors in factor_lists:
        if not isinstance(factors, list):
            continue
        for factor in factors:
            if isinstance(factor, dict) and str(factor.get("factor_type") or "").lower() == "totp" and factor.get("id"):
                return factor

    factor_id = str(payload.get("factor_id") or "").strip()
    if factor_id:
        return {"id": factor_id, "factor_type": "totp"}
    return None


def _extract_workspace_id(step_data: dict[str, Any], session: curl_requests.Session) -> str:
    page = step_data.get("page") if isinstance(step_data.get("page"), dict) else {}
    payload = page.get("payload") if isinstance(page.get("payload"), dict) else {}
    cas = step_data.get("oai-client-auth-session")
    if not isinstance(cas, dict):
        cas = _decode_client_auth_session_cookie(session)

    for source in (payload, cas):
        if not isinstance(source, dict):
            continue
        workspaces = source.get("workspaces")
        if isinstance(workspaces, list):
            for ws in workspaces:
                if isinstance(ws, dict) and ws.get("id"):
                    return str(ws["id"]).strip()
    return ""


def _decode_jwt_payload(token: str) -> dict[str, Any]:
    try:
        parts = str(token or "").split(".")
        if len(parts) < 2:
            return {}
        payload = parts[1] + ("=" * ((4 - len(parts[1]) % 4) % 4))
        data = json.loads(base64.urlsafe_b64decode(payload.encode("ascii")).decode("utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _reserve_pool_proxy() -> str:
    try:
        from services.account_service import account_service
        from services.proxy_pool_service import proxy_pool

        if not proxy_pool.is_enabled():
            return ""
        proxy_id = proxy_pool.pick_least_loaded(account_service.proxy_binding_counts())
        if proxy_id:
            proxy_pool.reserve(proxy_id)
        return proxy_id
    except Exception:
        return ""


def _release_pool_proxy(proxy_id: str) -> None:
    if not proxy_id:
        return
    try:
        from services.proxy_pool_service import proxy_pool

        proxy_pool.release(proxy_id)
    except Exception:
        pass


def authorize_account(
    email: str,
    password: str,
    totp_secret: str = "",
    *,
    account: dict[str, Any] | None = None,
    proxy_id: str = "",
    on_stage: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    """执行单个账号的完整 OpenAI OAuth + PKCE + 密码 + 2FA(TOTP) 自动授权。

    Returns:
        成功: {
            "ok": True,
            "email": ...,
            "account_id": ...,
            "access_token": ...,
            "refresh_token": ...,
            "id_token": ...,
            "expires_at": ...,
            "proxy_id": ...,
            "source_type": "oauth_login",
        }
        失败: {
            "ok": False,
            "error": <machine error code>,
            "message": <human readable message>,
            "detail": ...,
        }
    """
    def _stage(label: str) -> None:
        if on_stage is not None:
            try:
                on_stage(label)
            except Exception:
                pass

    email = str(email or "").strip()
    password = str(password or "").strip()
    totp_secret = str(totp_secret or "").strip()

    if not email or not password:
        return {"ok": False, "error": "missing_credentials", "message": "缺少邮箱或密码", "detail": {}}

    reserved_proxy_id = ""
    effective_proxy_id = str(proxy_id or "").strip()
    if not effective_proxy_id and account is None:
        reserved_proxy_id = _reserve_pool_proxy()
        effective_proxy_id = reserved_proxy_id

    active_proxy_settings = _proxy_service.proxy_settings
    profile = active_proxy_settings.get_profile(account=account, upstream=True, proxy_id=effective_proxy_id)
    session = curl_requests.Session(
        **active_proxy_settings.build_session_kwargs(
            account=account,
            upstream=True,
            profile=profile,
            impersonate="chrome110",
            verify=False,
        )
    )
    active_proxy_settings.track_session(session, profile)

    try:
        device_id = str(uuid.uuid4())
        code_verifier, code_challenge = generate_pkce()
        state = secrets.token_urlsafe(32)
        nonce = secrets.token_urlsafe(32)

        session.cookies.set("oai-did", device_id, domain=".auth.openai.com")
        session.cookies.set("oai-did", device_id, domain="auth.openai.com")

        # ── Step 1: OAuth authorize ────────────────────────────────
        _stage("发起 OAuth 授权")
        params = {
            "issuer": auth_base,
            "client_id": platform_oauth_client_id,
            "audience": platform_oauth_audience,
            "redirect_uri": platform_oauth_redirect_uri,
            "device_id": device_id,
            "screen_hint": "login_or_signup",
            "max_age": "0",
            "login_hint": email,
            "scope": "openid profile email offline_access",
            "response_type": "code",
            "response_mode": "query",
            "state": state,
            "nonce": nonce,
            "code_challenge": code_challenge,
            "code_challenge_method": "S256",
            "auth0Client": platform_auth0_client,
        }
        authorize_url = f"{auth_base}/api/accounts/authorize?{urlencode(params)}"
        try:
            resp = session.get(
                authorize_url,
                headers={
                    "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
                    "accept-language": "en-US,en;q=0.9",
                    "user-agent": user_agent,
                    "sec-ch-ua": sec_ch_ua,
                    "sec-ch-ua-mobile": "?0",
                    "sec-ch-ua-platform": '"Windows"',
                    "sec-fetch-dest": "document",
                    "sec-fetch-mode": "navigate",
                    "sec-fetch-site": "cross-site",
                    "sec-fetch-user": "?1",
                    "upgrade-insecure-requests": "1",
                    "referer": f"{platform_base}/",
                },
                allow_redirects=True,
                timeout=30,
            )
        except Exception as exc:
            return {"ok": False, "error": "authorize_network_error", "message": f"发起授权网络失败: {exc}", "detail": {}}

        if resp.status_code not in (200, 302):
            return {
                "ok": False,
                "error": f"authorize_failed_{resp.status_code}",
                "message": f"发起授权失败 (HTTP {resp.status_code})",
                "detail": {"url": str(resp.url), "text": (resp.text or "")[:300]},
            }

        final_url = str(resp.url)
        if "/error" in final_url and "payload=" in final_url:
            err_code, err_payload = _decode_error_page_url(final_url)
            msg = "触发限流，请稍后重试或切换代理" if err_code == "rate_limit_exceeded" else f"授权页返回错误: {err_code}"
            return {"ok": False, "error": err_code, "message": msg, "detail": err_payload}

        # 如果 login_hint 没有直接跳到密码页而是停在邮箱输入页，则补一步 authorize/continue
        if "/log-in/password" not in final_url and "/log-in" in final_url:
            _stage("提交邮箱")
            cont_headers = {
                "accept": "application/json",
                "accept-language": "en-US,en;q=0.9",
                "content-type": "application/json",
                "origin": auth_base,
                "referer": final_url,
                "user-agent": user_agent,
                "sec-ch-ua": sec_ch_ua,
                "sec-ch-ua-mobile": "?0",
                "sec-ch-ua-platform": '"Windows"',
                "oai-device-id": device_id,
            }
            try:
                sentinel_val, oai_sc_val = build_sentinel_token(session, device_id, "authorize_continue")
                cont_headers["openai-sentinel-token"] = sentinel_val
                if oai_sc_val:
                    session.cookies.set("oai-sc", oai_sc_val, domain=".openai.com")
            except Exception:
                pass
            cont_resp = session.post(
                f"{auth_base}/api/accounts/authorize/continue",
                headers=cont_headers,
                json={"username": {"kind": "email", "value": email}, "screen_hint": "login_or_signup"},
                timeout=30,
            )
            if cont_resp.status_code != 200:
                cont_data = cont_resp.json() if cont_resp.text and cont_resp.text.lstrip().startswith("{") else {}
                code, msg = _extract_response_error(cont_data, f"HTTP {cont_resp.status_code}")
                return {
                    "ok": False,
                    "error": code or f"authorize_continue_failed_{cont_resp.status_code}",
                    "message": f"提交邮箱失败: {msg}",
                    "detail": cont_data,
                }

        # ── Step 2: 密码验证 ───────────────────────────────────────
        _stage("验证账号密码")
        login_headers = {
            "accept": "application/json",
            "accept-language": "en-US,en;q=0.9",
            "content-type": "application/json",
            "origin": auth_base,
            "priority": "u=1, i",
            "user-agent": user_agent,
            "sec-ch-ua": sec_ch_ua,
            "sec-ch-ua-mobile": "?0",
            "sec-ch-ua-platform": '"Windows"',
            "sec-fetch-dest": "empty",
            "sec-fetch-mode": "cors",
            "sec-fetch-site": "same-origin",
            "referer": f"{auth_base}/log-in/password",
            "oai-device-id": device_id,
        }
        try:
            sentinel_val, oai_sc_val = build_sentinel_token(session, device_id, "password_verify")
            login_headers["openai-sentinel-token"] = sentinel_val
            if oai_sc_val:
                session.cookies.set("oai-sc", oai_sc_val, domain=".openai.com")
        except Exception:
            pass

        try:
            login_resp = session.post(
                f"{auth_base}/api/accounts/password/verify",
                headers=login_headers,
                json={"password": password},
                timeout=30,
            )
        except Exception as exc:
            return {"ok": False, "error": "password_network_error", "message": f"密码验证网络失败: {exc}", "detail": {}}

        step_data: dict[str, Any] = {}
        try:
            parsed_json = login_resp.json() if login_resp.text else {}
            if isinstance(parsed_json, dict):
                step_data = parsed_json
        except Exception:
            step_data = {}

        if login_resp.status_code != 200:
            error_code, error_msg = _extract_response_error(step_data, f"HTTP {login_resp.status_code}")
            if error_code == "account_deactivated":
                return {
                    "ok": False,
                    "error": f"password_verify_failed_{login_resp.status_code}",
                    "message": "账号已停用 / 封禁",
                    "detail": step_data,
                }
            if error_code == "unsupported_country_region_territory":
                return {
                    "ok": False,
                    "error": "unsupported_country_region_territory",
                    "message": "当前代理地区不支持 OpenAI 登录",
                    "detail": step_data,
                }
            if error_code == "invalid_state":
                return {
                    "ok": False,
                    "error": "invalid_state",
                    "message": "认证会话状态失效，请重试",
                    "detail": step_data,
                }
            if error_code in ("invalid_credentials", "wrong_email_or_password") or (
                "invalid credentials" in error_msg.lower() or "wrong password" in error_msg.lower()
            ):
                return {
                    "ok": False,
                    "error": "invalid_password",
                    "message": "账号或密码错误",
                    "detail": step_data,
                }
            if login_resp.status_code == 429 or error_code == "rate_limit_exceeded":
                return {
                    "ok": False,
                    "error": "rate_limit_exceeded",
                    "message": "密码验证触发限流，请降低并发或更换代理",
                    "detail": step_data,
                }
            return {
                "ok": False,
                "error": f"password_verify_failed_{login_resp.status_code}",
                "message": f"密码验证失败 ({login_resp.status_code}): {error_msg}",
                "detail": step_data,
            }

        # ── Step 3: 多步认证状态机（2FA TOTP / Workspace / 回调跳转）──
        auth_code = ""
        mfa_attempted = False
        workspace_attempted = False

        for _ in range(6):
            continue_url = str(step_data.get("continue_url") or "").strip()
            page_info = step_data.get("page") if isinstance(step_data.get("page"), dict) else {}
            page_type = str(page_info.get("type") or "").strip()
            page_payload = page_info.get("payload") if isinstance(page_info.get("payload"), dict) else {}
            external_url = str(page_payload.get("url") or "").strip()

            auth_code = _extract_code_from_url(continue_url) or _extract_code_from_url(external_url)
            if auth_code:
                break

            # 3a. 2FA (TOTP) 挑战
            if page_type == "mfa_challenge" or "/mfa-challenge" in continue_url:
                if mfa_attempted:
                    return {
                        "ok": False,
                        "error": "mfa_loop",
                        "message": "2FA 验证后仍停留在 MFA 阶段",
                        "detail": step_data,
                    }
                mfa_attempted = True
                totp_factor = _extract_totp_factor(step_data, session)
                if totp_factor is None:
                    return {
                        "ok": False,
                        "error": "unsupported_mfa_method",
                        "message": "该账号未启用 TOTP 验证器方式，无法自动完成 MFA",
                        "detail": step_data,
                    }
                if not totp_secret:
                    return {
                        "ok": False,
                        "error": "missing_totp_secret",
                        "message": "账号开启了 2FA，但未提供 2FA 密钥",
                        "detail": {},
                    }

                _stage("校验 2FA 验证码")
                factor_id = str(totp_factor["id"])
                # 若刚好卡在 30 秒边界（最后 2 秒），先尝试当前码，失败再试相邻窗口
                remaining = totp_seconds_remaining(totp_secret)
                offsets = [0, 1, -1] if remaining <= 3 else [0, -1, 1]
                mfa_ok = False
                last_mfa_status = 0
                last_mfa_data: dict[str, Any] = {}
                tried_codes: set[str] = set()

                for offset in offsets:
                    try:
                        code = generate_totp(totp_secret, step_offset=offset)
                    except ValueError as exc:
                        return {
                            "ok": False,
                            "error": "invalid_totp_secret",
                            "message": f"2FA 密钥无效: {exc}",
                            "detail": {},
                        }
                    if code in tried_codes:
                        continue
                    tried_codes.add(code)

                    mfa_headers = {
                        "accept": "application/json",
                        "accept-language": "en-US,en;q=0.9",
                        "content-type": "application/json",
                        "origin": auth_base,
                        "priority": "u=1, i",
                        "user-agent": user_agent,
                        "sec-ch-ua": sec_ch_ua,
                        "sec-ch-ua-mobile": "?0",
                        "sec-ch-ua-platform": '"Windows"',
                        "sec-fetch-dest": "empty",
                        "sec-fetch-mode": "cors",
                        "sec-fetch-site": "same-origin",
                        "referer": f"{auth_base}/mfa-challenge/{factor_id}",
                        "oai-device-id": device_id,
                    }
                    try:
                        ms, msc = build_sentinel_token(session, device_id, "verify_mfa")
                        mfa_headers["openai-sentinel-token"] = ms
                        if msc:
                            session.cookies.set("oai-sc", msc, domain=".openai.com")
                    except Exception:
                        pass

                    try:
                        mfa_resp = session.post(
                            f"{auth_base}/api/accounts/mfa/verify",
                            headers=mfa_headers,
                            json={"id": factor_id, "type": "totp", "code": code},
                            timeout=30,
                        )
                    except Exception as exc:
                        return {
                            "ok": False,
                            "error": "mfa_network_error",
                            "message": f"2FA 验证网络失败: {exc}",
                            "detail": {},
                        }

                    last_mfa_status = mfa_resp.status_code
                    try:
                        parsed_mfa = mfa_resp.json() if mfa_resp.text else {}
                        last_mfa_data = parsed_mfa if isinstance(parsed_mfa, dict) else {}
                    except Exception:
                        last_mfa_data = {}

                    if mfa_resp.status_code == 200:
                        step_data = last_mfa_data
                        mfa_ok = True
                        break

                    if mfa_resp.status_code == 429:
                        return {
                            "ok": False,
                            "error": "mfa_rate_limited",
                            "message": "2FA 验证触发限流，请稍后重试",
                            "detail": last_mfa_data,
                        }
                    # 仅对 400/401/403（验证码不匹配）尝试相邻时间窗口
                    if mfa_resp.status_code not in (400, 401, 403):
                        break

                if not mfa_ok:
                    _, mfa_msg = _extract_response_error(last_mfa_data, f"HTTP {last_mfa_status}")
                    return {
                        "ok": False,
                        "error": f"mfa_verify_failed_{last_mfa_status}",
                        "message": f"2FA 验证码校验失败: {mfa_msg}",
                        "detail": last_mfa_data,
                    }
                continue

            # 3b. 邮箱 OTP（无自动收件能力，明确失败）
            if page_type == "email_otp_verification" or "/email-verification" in continue_url:
                return {
                    "ok": False,
                    "error": "need_verification_code",
                    "message": "账号触发邮箱验证码（非 2FA），无法自动授权",
                    "detail": step_data,
                }

            # 3c. Workspace 选择（Team / 多工作区账号常见）
            if page_type in ("workspace_selection", "workspace") or "/workspace" in continue_url:
                if workspace_attempted:
                    return {
                        "ok": False,
                        "error": "workspace_select_loop",
                        "message": "工作区选择未完成",
                        "detail": step_data,
                    }
                workspace_attempted = True
                workspace_id = _extract_workspace_id(step_data, session)
                if not workspace_id:
                    return {
                        "ok": False,
                        "error": "workspace_id_missing",
                        "message": "需要选择工作区，但未解析到 workspace_id",
                        "detail": step_data,
                    }
                _stage("选择工作区")
                ws_headers = {
                    "accept": "application/json",
                    "accept-language": "en-US,en;q=0.9",
                    "content-type": "application/json",
                    "origin": auth_base,
                    "referer": f"{auth_base}/workspace",
                    "user-agent": user_agent,
                    "sec-ch-ua": sec_ch_ua,
                    "sec-ch-ua-mobile": "?0",
                    "sec-ch-ua-platform": '"Windows"',
                    "oai-device-id": device_id,
                }
                try:
                    ws_s, ws_sc = build_sentinel_token(session, device_id, "authorize_continue")
                    ws_headers["openai-sentinel-token"] = ws_s
                    if ws_sc:
                        session.cookies.set("oai-sc", ws_sc, domain=".openai.com")
                except Exception:
                    pass
                ws_resp = session.post(
                    f"{auth_base}/api/accounts/workspace/select",
                    headers=ws_headers,
                    json={"workspace_id": workspace_id},
                    timeout=30,
                )
                ws_data = ws_resp.json() if ws_resp.text and ws_resp.text.lstrip().startswith("{") else {}
                if ws_resp.status_code != 200 or not isinstance(ws_data, dict):
                    _, ws_msg = _extract_response_error(ws_data, f"HTTP {ws_resp.status_code}")
                    return {
                        "ok": False,
                        "error": f"workspace_select_failed_{ws_resp.status_code}",
                        "message": f"工作区选择失败: {ws_msg}",
                        "detail": ws_data,
                    }
                step_data = ws_data
                continue

            # 3d. 中间 continue_url 重定向跟踪（最多 5 跳，截获带 code 的 Location）
            if continue_url:
                _stage("获取授权码")
                next_url = continue_url
                for _hop in range(5):
                    hop_resp = session.get(
                        next_url,
                        headers={"user-agent": user_agent, "referer": f"{auth_base}/"},
                        allow_redirects=False,
                        timeout=30,
                    )
                    loc = str(hop_resp.headers.get("location") or "").strip()
                    if not loc:
                        break
                    if loc.startswith("/"):
                        loc = urljoin(next_url, loc)
                    auth_code = _extract_code_from_url(loc)
                    if auth_code:
                        break
                    if "/error" in loc and "payload=" in loc:
                        err_code, err_payload = _decode_error_page_url(loc)
                        return {
                            "ok": False,
                            "error": err_code,
                            "message": f"授权跳转返回错误: {err_code}",
                            "detail": err_payload,
                        }
                    next_url = loc
                if auth_code:
                    break

            return {
                "ok": False,
                "error": "no_auth_code",
                "message": f"未获取到授权码（当前页面: {page_type or 'unknown'}）",
                "detail": step_data,
            }

        if not auth_code:
            return {
                "ok": False,
                "error": "no_auth_code",
                "message": "未获取到授权码",
                "detail": step_data,
            }

        # ── Step 4: 用 code + PKCE verifier 换取 token 三件套 ────────
        _stage("兑换 OAuth Token")
        try:
            token_resp = session.post(
                f"{auth_base}/api/accounts/oauth/token",
                headers={
                    **common_headers,
                    "referer": f"{platform_base}/",
                    "origin": platform_base,
                    "auth0-client": platform_auth0_client,
                    "sec-ch-ua": sec_ch_ua,
                    "user-agent": user_agent,
                },
                json={
                    "client_id": platform_oauth_client_id,
                    "code_verifier": code_verifier,
                    "grant_type": "authorization_code",
                    "code": auth_code,
                    "redirect_uri": platform_oauth_redirect_uri,
                },
                timeout=60,
            )
        except Exception as exc:
            return {"ok": False, "error": "token_exchange_network_error", "message": f"换 token 网络失败: {exc}", "detail": {}}

        token_data: dict[str, Any] = {}
        try:
            parsed_tok = token_resp.json() if token_resp.text else {}
            if isinstance(parsed_tok, dict):
                token_data = parsed_tok
        except Exception:
            token_data = {}

        if token_resp.status_code != 200 or not token_data.get("access_token"):
            _, tok_msg = _extract_response_error(token_data, f"HTTP {token_resp.status_code}")
            return {
                "ok": False,
                "error": "token_exchange_failed",
                "message": f"换取 Token 失败: {tok_msg}",
                "detail": token_data,
            }

        access_token = str(token_data.get("access_token") or "").strip()
        refresh_token = str(token_data.get("refresh_token") or "").strip()
        id_token = str(token_data.get("id_token") or "").strip()

        if not refresh_token:
            return {
                "ok": False,
                "error": "missing_refresh_token",
                "message": "OpenAI 未返回 refresh_token",
                "detail": token_data,
            }

        jwt_payload = _decode_jwt_payload(access_token)
        profile_claim = jwt_payload.get("https://api.openai.com/profile")
        auth_claim = jwt_payload.get("https://api.openai.com/auth")
        email_from_jwt = str(profile_claim.get("email") if isinstance(profile_claim, dict) else "" or "").strip()
        account_id_from_jwt = str(
            auth_claim.get("chatgpt_account_id") if isinstance(auth_claim, dict) else "" or ""
        ).strip()

        result: dict[str, Any] = {
            "ok": True,
            "email": email_from_jwt or email,
            "account_id": account_id_from_jwt,
            "access_token": access_token,
            "refresh_token": refresh_token,
            "id_token": id_token,
            "expires_at": jwt_payload.get("exp"),
            "source_type": "oauth_login",
        }
        if effective_proxy_id:
            result["proxy_id"] = effective_proxy_id
        return result
    finally:
        session.close()
        if reserved_proxy_id:
            _release_pool_proxy(reserved_proxy_id)


class BatchOAuthService:
    """管理批量自动 OAuth 授权异步任务与进度。"""

    def __init__(self, *, account_service_getter: Callable[[], Any] | None = None) -> None:
        self._lock = threading.Lock()
        self._jobs: dict[str, dict[str, Any]] = {}
        self._cancel_events: dict[str, threading.Event] = {}
        self._account_service_getter = account_service_getter

    def _get_account_service(self):
        if self._account_service_getter is not None:
            return self._account_service_getter()
        from services.account_service import account_service

        return account_service

    def _prune_jobs_locked(self) -> None:
        now = time.time()
        expired = [
            jid
            for jid, job in self._jobs.items()
            if job.get("status") != "running" and now - float(job.get("_ts") or 0) > _JOB_TTL_SECONDS
        ]
        for jid in expired:
            self._jobs.pop(jid, None)
            self._cancel_events.pop(jid, None)
        if len(self._jobs) > _MAX_JOBS:
            ordered = sorted(self._jobs.items(), key=lambda kv: float(kv[1].get("_ts") or 0))
            for jid, job in ordered:
                if len(self._jobs) <= _MAX_JOBS:
                    break
                if job.get("status") != "running":
                    self._jobs.pop(jid, None)
                    self._cancel_events.pop(jid, None)

    @staticmethod
    def _public_snapshot(job: dict[str, Any]) -> dict[str, Any]:
        return {
            "job_id": job["job_id"],
            "status": job["status"],
            "done": job["status"] in ("completed", "cancelled", "failed"),
            "created_at": job["created_at"],
            "updated_at": job["updated_at"],
            "concurrency": job["concurrency"],
            "total": job["total"],
            "processed": job["processed"],
            "succeeded": job["succeeded"],
            "failed": job["failed"],
            "cancelled": job["cancelled"],
            "added": job["added"],
            "updated": job["updated"],
            "invalid": list(job["invalid"]),
            "duplicates": list(job["duplicates"]),
            "results": [dict(item) for item in job["results"]],
            "error": job.get("error"),
        }

    def start_batch(
        self,
        *,
        text: str = "",
        items: list[dict[str, Any]] | None = None,
        concurrency: int = _DEFAULT_CONCURRENCY,
    ) -> dict[str, Any]:
        """解析输入并启动后台批量自动授权任务。"""
        parsed_entries: list[dict[str, Any]] = []
        invalid: list[dict[str, Any]] = []
        duplicates: list[dict[str, Any]] = []

        if text and text.strip():
            parsed = parse_batch_auth_lines(text)
            parsed_entries.extend(parsed["entries"])
            invalid.extend(parsed["invalid"])
            duplicates.extend(parsed["duplicates"])

        if items:
            seen = {entry["email"].lower() for entry in parsed_entries}
            for idx, item in enumerate(items, start=1):
                if not isinstance(item, dict):
                    continue
                email = str(item.get("email") or "").strip()
                password = str(item.get("password") or "").strip()
                raw_totp = str(item.get("totp_secret") or item.get("totp") or item.get("twofa") or "").strip()
                has_at = bool(item.get("has_at"))
                if not email or "@" not in email:
                    invalid.append({"line": idx, "preview": email[:64], "error": "无效邮箱"})
                    continue
                if not password:
                    invalid.append({"line": idx, "preview": email[:64], "error": "密码为空"})
                    continue
                totp_secret = ""
                if raw_totp:
                    try:
                        totp_secret = normalize_totp_secret(raw_totp)
                    except ValueError as exc:
                        invalid.append({"line": idx, "preview": email[:64], "error": str(exc)})
                        continue
                if email.lower() in seen:
                    duplicates.append({"line": idx, "email": email})
                    continue
                seen.add(email.lower())
                parsed_entries.append({
                    "line": idx,
                    "email": email,
                    "password": password,
                    "totp_secret": totp_secret,
                    "has_at": has_at,
                })

        if not parsed_entries:
            first_err = invalid[0]["error"] if invalid else "请提供至少一条有效的账号数据"
            raise ValueError(f"没有可执行的有效账号：{first_err}")

        eff_concurrency = max(1, min(int(concurrency or _DEFAULT_CONCURRENCY), _MAX_CONCURRENCY, len(parsed_entries)))
        job_id = uuid.uuid4().hex
        now_iso = _now_iso()
        results = [
            {
                "index": idx,
                "line": entry["line"],
                "email": entry["email"],
                "has_2fa": bool(entry["totp_secret"]),
                "has_at": bool(entry.get("has_at")),
                "status": "pending",
                "stage": "排队中",
                "action": "",
                "account_type": "",
                "quota": None,
                "error": None,
                "duration_ms": None,
            }
            for idx, entry in enumerate(parsed_entries)
        ]

        job = {
            "job_id": job_id,
            "status": "running",
            "created_at": now_iso,
            "updated_at": now_iso,
            "_ts": time.time(),
            "concurrency": eff_concurrency,
            "total": len(parsed_entries),
            "processed": 0,
            "succeeded": 0,
            "failed": 0,
            "cancelled": 0,
            "added": 0,
            "updated": 0,
            "invalid": invalid,
            "duplicates": duplicates,
            "results": results,
            "error": None,
        }
        cancel_event = threading.Event()
        with self._lock:
            self._prune_jobs_locked()
            self._jobs[job_id] = job
            self._cancel_events[job_id] = cancel_event
            snapshot = self._public_snapshot(job)

        worker = threading.Thread(
            target=self._run_job,
            args=(job_id, parsed_entries, eff_concurrency, cancel_event),
            daemon=True,
        )
        worker.start()
        return snapshot

    def get_job(self, job_id: str) -> dict[str, Any] | None:
        with self._lock:
            job = self._jobs.get(str(job_id or "").strip())
            return self._public_snapshot(job) if job is not None else None

    def cancel_job(self, job_id: str) -> dict[str, Any] | None:
        jid = str(job_id or "").strip()
        with self._lock:
            job = self._jobs.get(jid)
            if job is None:
                return None
            ev = self._cancel_events.get(jid)
            if ev is not None:
                ev.set()
            job["updated_at"] = _now_iso()
            return self._public_snapshot(job)

    def _update_item(self, job_id: str, index: int, updates: dict[str, Any]) -> None:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                return
            job["results"][index].update(updates)
            job["updated_at"] = _now_iso()
            job["_ts"] = time.time()

    def _run_job(
        self,
        job_id: str,
        entries: list[dict[str, Any]],
        concurrency: int,
        cancel_event: threading.Event,
    ) -> None:
        try:
            with ThreadPoolExecutor(max_workers=concurrency) as executor:
                futures = [
                    executor.submit(self._process_one, job_id, idx, entry, cancel_event)
                    for idx, entry in enumerate(entries)
                ]
                for future in futures:
                    try:
                        future.result()
                    except Exception as exc:
                        # 单条异常已在 _process_one 内捕获，这里做最后兜底
                        print(f"[batch-oauth] unexpected worker error: {exc}", flush=True)

            with self._lock:
                job = self._jobs.get(job_id)
                if job is not None:
                    job["status"] = "cancelled" if cancel_event.is_set() and job["cancelled"] > 0 else "completed"
                    job["updated_at"] = _now_iso()
                    job["_ts"] = time.time()
                    summary = {
                        "job_id": job_id,
                        "total": job["total"],
                        "succeeded": job["succeeded"],
                        "failed": job["failed"],
                        "cancelled": job["cancelled"],
                        "added": job["added"],
                        "updated": job["updated"],
                    }
                    log_service.add(
                        LOG_TYPE_ACCOUNT,
                        f"批量自动授权完成：成功 {job['succeeded']}/{job['total']}，失败 {job['failed']}",
                        summary,
                    )
        except Exception as exc:
            with self._lock:
                job = self._jobs.get(job_id)
                if job is not None:
                    job["status"] = "failed"
                    job["error"] = str(exc)
                    job["updated_at"] = _now_iso()
                    job["_ts"] = time.time()

    def _process_one(
        self,
        job_id: str,
        index: int,
        entry: dict[str, Any],
        cancel_event: threading.Event,
    ) -> None:
        if cancel_event.is_set():
            with self._lock:
                job = self._jobs.get(job_id)
                if job is not None:
                    job["results"][index].update({
                        "status": "cancelled",
                        "stage": "已取消",
                        "error": "任务已取消",
                    })
                    job["processed"] += 1
                    job["cancelled"] += 1
                    job["updated_at"] = _now_iso()
            return

        started = time.monotonic()
        email = entry["email"]
        password = entry["password"]
        totp_secret = entry["totp_secret"]

        self._update_item(job_id, index, {"status": "running", "stage": "准备授权"})

        try:
            auth_res = authorize_account(
                email,
                password,
                totp_secret,
                on_stage=lambda stage: self._update_item(job_id, index, {"stage": stage}),
            )
            if not auth_res.get("ok"):
                err_msg = str(auth_res.get("message") or auth_res.get("error") or "授权失败")
                duration_ms = int((time.monotonic() - started) * 1000)
                with self._lock:
                    job = self._jobs.get(job_id)
                    if job is not None:
                        job["results"][index].update({
                            "status": "failed",
                            "stage": "失败",
                            "error": err_msg,
                            "duration_ms": duration_ms,
                        })
                        job["processed"] += 1
                        job["failed"] += 1
                        job["updated_at"] = _now_iso()
                return

            self._update_item(job_id, index, {"stage": "保存并拉取账号信息"})
            acct_svc = self._get_account_service()
            payload: dict[str, Any] = {
                "email": auth_res.get("email") or email,
                "access_token": auth_res["access_token"],
                "refresh_token": auth_res["refresh_token"],
                "id_token": auth_res.get("id_token") or "",
                "password": password,
                "source_type": "oauth_login",
                "status": "正常",
            }
            if totp_secret:
                payload["totp_secret"] = totp_secret
            if auth_res.get("account_id"):
                payload["account_id"] = auth_res["account_id"]
            if auth_res.get("proxy_id"):
                payload["proxy_id"] = auth_res["proxy_id"]

            upsert_res = acct_svc.upsert_authorized_account(payload)
            active_token = upsert_res["access_token"]
            action = upsert_res["action"]

            # 立刻拉取一次远端套餐/额度信息（失败不影响授权成功，仅记录提示）
            refresh_err = ""
            try:
                acct_svc.fetch_remote_info(active_token, "batch_oauth", defer_invalid_removal=True)
            except Exception as exc:
                refresh_err = str(exc)

            saved = acct_svc.get_account(active_token) or {}
            duration_ms = int((time.monotonic() - started) * 1000)
            with self._lock:
                job = self._jobs.get(job_id)
                if job is not None:
                    job["results"][index].update({
                        "status": "success",
                        "stage": "已完成" if not refresh_err else "已授权（拉取额度稍后重试）",
                        "action": action,
                        "account_type": str(saved.get("type") or "free"),
                        "quota": int(saved.get("quota") or 0),
                        "error": refresh_err or None,
                        "duration_ms": duration_ms,
                    })
                    job["processed"] += 1
                    job["succeeded"] += 1
                    if action == "updated":
                        job["updated"] += 1
                    else:
                        job["added"] += 1
                    job["updated_at"] = _now_iso()
        except Exception as exc:
            duration_ms = int((time.monotonic() - started) * 1000)
            with self._lock:
                job = self._jobs.get(job_id)
                if job is not None:
                    job["results"][index].update({
                        "status": "failed",
                        "stage": "异常",
                        "error": str(exc),
                        "duration_ms": duration_ms,
                    })
                    job["processed"] += 1
                    job["failed"] += 1
                    job["updated_at"] = _now_iso()


batch_oauth_service = BatchOAuthService()
