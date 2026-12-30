from __future__ import annotations

import base64
import json
import secrets
import time
import uuid
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone
from pathlib import Path
from threading import Condition, Lock, Thread
from typing import Any
from urllib.parse import urlencode

from services.config import config
from services.log_service import (
    LOG_TYPE_ACCOUNT,
    log_service,
)
from services.image_runtime_repository import DEFAULT_HEALTH, image_runtime_repository
from services.storage.base import StorageBackend
from utils.helper import anonymize_token
from utils.log import logger


class ImageQuotaBusyError(RuntimeError):
    """所有可用账号都已达并发上限。调用方应转成 HTTP 429。

    与「没有可用账号」（RuntimeError）区分开：这里账号是健康的，只是此刻都在忙，
    客户端稍后重试即可成功。
    """


class AccountService:
    """账号池服务，使用 token -> account 的 dict 保存账号。"""

    _NEW_ACCOUNT_INVALID_GRACE_SECONDS = 10 * 60
    _INVALID_CONFIRM_SECONDS = 30
    _ACCESS_TOKEN_REFRESH_SKEW_SECONDS = 24 * 60 * 60
    _REFRESH_TOKEN_KEEPALIVE_SECONDS = 3 * 24 * 60 * 60
    _REFRESH_TOKEN_KEEPALIVE_ERROR_BACKOFF_SECONDS = 6 * 60 * 60
    _REFRESH_TOKEN_KEEPALIVE_BATCH_SIZE = 3
    _TOKEN_REFRESH_ERROR_BACKOFF_SECONDS = 5 * 60
    _OAUTH_TOKEN_URL = "https://auth.openai.com/oauth/token"
    _OAUTH_CLIENT_ID = "app_2SKx67EdpoN0G6j64rFvigXD"
    _OAUTH_USER_AGENT = (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/145.0.0.0 Safari/537.36"
    )

    # 刷新进度追踪
    _refresh_progress: dict[str, dict] = {}
    _refresh_progress_lock = Lock()
    # 重新登录进度追踪
    _relogin_progress: dict[str, dict] = {}
    _relogin_progress_lock = Lock()

    def __init__(self, storage_backend: StorageBackend):
        self.storage = storage_backend
        self._lock = Lock()
        self._token_refresh_lock = Lock()
        self._image_slot_condition = Condition(self._lock)
        self._index = 0
        self._image_scheduler_current: dict[str, float] = {}
        self._image_validation_cache: dict[str, tuple[float, dict[str, Any] | None]] = {}
        self._image_validation_locks: dict[str, Lock] = {}
        self._image_validation_guard = Lock()
        self._accounts = self._load_accounts()
        self._image_inflight: dict[str, int] = {}
        self._token_aliases: dict[str, str] = {}
        self._cumulative_total = self._load_cumulative_total()
        # 代理池（测试可注入）；为 None 时用全局 proxy_pool
        self._proxy_pool = None

    def _get_cumulative_file(self) -> Path:
        from services.config import DATA_DIR
        return DATA_DIR / ".cumulative_total"

    def _load_cumulative_total(self) -> int:
        try:
            f = self._get_cumulative_file()
            if f.exists():
                return int(f.read_text().strip())
        except Exception:
            pass
        return len(self._accounts)

    def _save_cumulative_total(self) -> None:
        try:
            self._get_cumulative_file().write_text(str(self._cumulative_total))
        except Exception:
            pass

    @staticmethod
    def _now() -> str:
        return datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")

    @staticmethod
    def _decode_jwt_payload(token: str) -> dict:
        try:
            payload = str(token or "").split(".")[1]
            payload += "=" * ((4 - len(payload) % 4) % 4)
            import base64
            import json
            data = json.loads(base64.urlsafe_b64decode(payload.encode("ascii")))
            return data if isinstance(data, dict) else {}
        except Exception:
            return {}

    @staticmethod
    def _parse_time(value: object) -> datetime | None:
        raw = str(value or "").strip()
        if not raw:
            return None
        try:
            parsed = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        except Exception:
            try:
                parsed = datetime.strptime(raw, "%Y-%m-%d %H:%M:%S")
            except Exception:
                return None
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return parsed.astimezone(timezone.utc)

    @staticmethod
    def _timestamp_to_iso(value: object) -> str:
        try:
            ts = int(value)
        except (TypeError, ValueError):
            return ""
        tz = timezone(timedelta(hours=8))
        return datetime.fromtimestamp(ts, tz=timezone.utc).astimezone(tz).isoformat()

    def _load_accounts(self) -> dict[str, dict]:
        accounts = self.storage.load_accounts()
        return {
            normalized["access_token"]: normalized
            for item in accounts
            if (normalized := self._normalize_account(item)) is not None
        }

    def _save_accounts(self) -> None:
        self.storage.save_accounts(list(self._accounts.values()))

    @staticmethod
    def _is_image_account_available(account: dict) -> bool:
        if not isinstance(account, dict):
            return False
        if account.get("status") in {"禁用", "限流", "异常"}:
            return False
        return int(account.get("quota") or 0) > 0

    @classmethod
    def _account_matches_plan_type(cls, account: dict, plan_type: str | None = None) -> bool:
        if not plan_type:
            return True
        normalized_plan = cls._normalize_account_type(plan_type)
        normalized_account = cls._normalize_account_type(account.get("type"))
        if not normalized_plan or not normalized_account:
            return False
        return normalized_plan.lower() == normalized_account.lower()

    @classmethod
    def _account_matches_source_type(cls, account: dict, source_type: str | None = None) -> bool:
        if not source_type:
            return True
        return cls._normalize_source_type(account.get("source_type")) == cls._normalize_source_type(source_type)

    @classmethod
    def _account_matches_any_plan_type(cls, account: dict, plan_types: set[str] | tuple[str, ...] | None = None) -> bool:
        if not plan_types:
            return True
        normalized_account = cls._normalize_account_type(account.get("type"))
        normalized_plans = {
            normalized
            for plan_type in plan_types
            if (normalized := cls._normalize_account_type(plan_type))
        }
        return bool(normalized_account and normalized_account in normalized_plans)

    @staticmethod
    def _normalize_source_type(value: object) -> str:
        return str(value or "web").strip().lower() or "web"

    @staticmethod
    def _normalize_account_type(value: object) -> str | None:
        raw = str(value or "").strip()
        if not raw:
            return None
        key = raw.lower().replace("-", "_").replace(" ", "_")
        compact = key.replace("_", "")
        aliases = {
            "free": "free",
            "plus": "Plus",
            "pro": "Pro",
            "prolite": "ProLite",
            "team": "Team",
            "business": "Team",
            "enterprise": "Enterprise",
            "k12": "K12",
            "edu": "K12",
            "education": "K12",
        }
        return aliases.get(compact) or aliases.get(key) or raw

    def _search_account_type(self, payload: object) -> str | None:
        if isinstance(payload, dict):
            for key in ("plan_type", "account_plan", "account_type", "subscription_type", "type"):
                plan = self._normalize_account_type(payload.get(key))
                if plan:
                    return plan
            for value in payload.values():
                plan = self._search_account_type(value)
                if plan:
                    return plan
        elif isinstance(payload, list):
            for value in payload:
                plan = self._search_account_type(value)
                if plan:
                    return plan
        return None

    def _normalize_account(self, item: dict) -> dict | None:
        if not isinstance(item, dict):
            return None
        access_token = item.get("access_token") or item.get("accessToken") or ""
        if not access_token:
            return None
        normalized = dict(item)
        normalized.pop("accessToken", None)
        normalized["access_token"] = access_token
        if str(normalized.get("type") or "").strip().lower() == "codex":
            normalized["export_type"] = "codex"
            normalized.pop("type", None)
        normalized["type"] = normalized.get("type") or "free"
        normalized["status"] = normalized.get("status") or "正常"
        normalized["quota"] = max(0, int(normalized.get("quota") if normalized.get("quota") is not None else 0))
        normalized["email"] = normalized.get("email") or None
        normalized["user_id"] = normalized.get("user_id") or None
        normalized["proxy"] = str(normalized.get("proxy") or "").strip()
        normalized["proxy_id"] = str(normalized.get("proxy_id") or "").strip()
        source_type = normalized.get("source_type")
        if not source_type and str(normalized.get("export_type") or "").strip().lower() == "codex":
            source_type = "codex"
        normalized["source_type"] = self._normalize_source_type(source_type)
        limits_progress = normalized.get("limits_progress")
        normalized["limits_progress"] = limits_progress if isinstance(limits_progress, list) else []
        normalized["default_model_slug"] = normalized.get("default_model_slug") or None
        normalized["restore_at"] = normalized.get("restore_at") or None
        normalized["upload_limited_until"] = normalized.get("upload_limited_until") or None
        normalized["upload_limit_reason"] = normalized.get("upload_limit_reason") or None
        raw_memory = normalized.get("memory_enabled")
        normalized["memory_enabled"] = raw_memory if isinstance(raw_memory, bool) else None
        normalized["success"] = int(normalized.get("success") or 0)
        normalized["fail"] = int(normalized.get("fail") or 0)
        normalized["invalid_count"] = int(normalized.get("invalid_count") or 0)
        normalized["last_used_at"] = normalized.get("last_used_at")
        normalized["last_invalid_at"] = normalized.get("last_invalid_at") or None
        normalized["last_refresh_error"] = normalized.get("last_refresh_error") or None
        normalized["last_refresh_error_at"] = normalized.get("last_refresh_error_at") or None
        normalized["last_token_refresh_at"] = normalized.get("last_token_refresh_at") or None
        normalized["last_token_refresh_error"] = normalized.get("last_token_refresh_error") or None
        normalized["last_token_refresh_error_at"] = normalized.get("last_token_refresh_error_at") or None
        normalized["created_at"] = normalized.get("created_at") or AccountService._now()
        return normalized

    @staticmethod
    def _jwt_exp(access_token: str) -> int:
        try:
            return int(AccountService._decode_jwt_payload(access_token).get("exp") or 0)
        except (TypeError, ValueError):
            return 0

    @classmethod
    def _token_expires_in(cls, access_token: str) -> int | None:
        exp = cls._jwt_exp(access_token)
        if exp <= 0:
            return None
        return exp - int(time.time())

    @classmethod
    def _token_needs_refresh(cls, access_token: str, *, force: bool = False) -> bool:
        if force:
            return True
        remaining = cls._token_expires_in(access_token)
        return remaining is not None and remaining <= cls._ACCESS_TOKEN_REFRESH_SKEW_SECONDS

    @classmethod
    def _token_issued_at(cls, access_token: str) -> datetime | None:
        try:
            iat = int(cls._decode_jwt_payload(access_token).get("iat") or 0)
        except (TypeError, ValueError):
            return None
        if iat <= 0:
            return None
        return datetime.fromtimestamp(iat, tz=timezone.utc)

    @staticmethod
    def _safe_response_text(response: object, limit: int = 300) -> str:
        try:
            return str(getattr(response, "text", "") or "")[:limit]
        except Exception:
            return ""

    def _resolve_access_token_locked(self, access_token: str) -> str:
        token = str(access_token or "").strip()
        seen: set[str] = set()
        while token and token not in self._accounts and token in self._token_aliases and token not in seen:
            seen.add(token)
            token = self._token_aliases.get(token, token)
        return token

    def resolve_access_token(self, access_token: str) -> str:
        if not access_token:
            return ""
        with self._lock:
            return self._resolve_access_token_locked(access_token)

    def _get_account_for_token(self, access_token: str) -> tuple[str, dict | None]:
        with self._lock:
            resolved = self._resolve_access_token_locked(access_token)
            account = self._accounts.get(resolved)
            return resolved, dict(account) if account else None

    def _record_token_refresh_error(self, access_token: str, event: str, error: str) -> None:
        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            resolved = self._resolve_access_token_locked(access_token)
            current = self._accounts.get(resolved)
            if current is None:
                return
            next_item = dict(current)
            next_item["last_token_refresh_error"] = str(error or "refresh token failed")
            next_item["last_token_refresh_error_at"] = now
            account = self._normalize_account(next_item)
            if account is not None:
                self._accounts[resolved] = account
                self._save_accounts()
        log_service.add(
            LOG_TYPE_ACCOUNT,
            "refresh_token 刷新 access_token 失败",
            {"source": event, "token": anonymize_token(access_token), "error": str(error or "")},
        )

    def _recent_token_refresh_error(self, account: dict) -> bool:
        last_error_at = self._parse_time(account.get("last_token_refresh_error_at"))
        if last_error_at is None:
            return False
        return (datetime.now(timezone.utc) - last_error_at).total_seconds() < self._TOKEN_REFRESH_ERROR_BACKOFF_SECONDS

    def _recent_refresh_token_keepalive_error(self, account: dict, now: datetime) -> bool:
        last_error_at = self._parse_time(account.get("last_token_refresh_error_at"))
        if last_error_at is None:
            return False
        return (now - last_error_at).total_seconds() < self._REFRESH_TOKEN_KEEPALIVE_ERROR_BACKOFF_SECONDS

    def _refresh_token_keepalive_anchor(self, account: dict) -> datetime | None:
        return (
            self._parse_time(account.get("last_token_refresh_at"))
            or self._token_issued_at(str(account.get("access_token") or ""))
            or self._parse_time(account.get("created_at"))
        )

    def _refresh_token_keepalive_due_at(self, account: dict, now: datetime) -> datetime | None:
        if not str(account.get("refresh_token") or "").strip():
            return None
        if account.get("status") == "禁用":
            return None
        if self._recent_refresh_token_keepalive_error(account, now):
            return None
        anchor = self._refresh_token_keepalive_anchor(account)
        if anchor is None:
            return now
        due_at = anchor + timedelta(seconds=self._REFRESH_TOKEN_KEEPALIVE_SECONDS)
        return due_at if due_at <= now else None

    def _request_access_token_refresh(self, refresh_token: str, account: dict | None = None) -> dict[str, str]:
        from curl_cffi import requests
        from services.proxy_service import proxy_settings

        client_id = str((account or {}).get("client_id") or self._OAUTH_CLIENT_ID).strip()
        profile = proxy_settings.get_profile(account=account, upstream=True)
        session = requests.Session(**proxy_settings.build_session_kwargs(
            account=account,
            upstream=True,
            profile=profile,
            impersonate="chrome110",
            verify=True,
        ))
        proxy_settings.track_session(session, profile)
        try:
            response = session.post(
                self._OAUTH_TOKEN_URL,
                headers={
                    "Accept": "application/json",
                    "Content-Type": "application/x-www-form-urlencoded",
                    "User-Agent": self._OAUTH_USER_AGENT,
                },
                data={
                    "grant_type": "refresh_token",
                    "refresh_token": refresh_token,
                    "client_id": client_id,
                },
                timeout=60,
            )
            data = response.json() if response.text else {}
            if response.status_code != 200 or not isinstance(data, dict) or not data.get("access_token"):
                detail = ""
                if isinstance(data, dict):
                    detail = str(data.get("error_description") or data.get("error") or data.get("message") or "")
                detail = detail or self._safe_response_text(response)
                raise RuntimeError(f"oauth_refresh_http_{response.status_code}{': ' + detail if detail else ''}")
            return {
                "access_token": str(data.get("access_token") or "").strip(),
                "refresh_token": str(data.get("refresh_token") or refresh_token).strip(),
                "id_token": str(data.get("id_token") or "").strip(),
            }
        finally:
            session.close()

    def _apply_refreshed_tokens(self, old_access_token: str, token_data: dict, event: str) -> str:
        now = datetime.now(timezone.utc).isoformat()
        with self._image_slot_condition:
            old_token = self._resolve_access_token_locked(old_access_token)
            current = self._accounts.get(old_token)
            if current is None:
                return old_token
            new_token = str(token_data.get("access_token") or old_token).strip()
            if not new_token:
                return old_token

            next_item = dict(current)
            next_item["access_token"] = new_token
            if token_data.get("refresh_token"):
                next_item["refresh_token"] = str(token_data.get("refresh_token") or "").strip()
            if token_data.get("id_token"):
                next_item["id_token"] = str(token_data.get("id_token") or "").strip()
            next_item["last_token_refresh_at"] = now
            next_item["last_token_refresh_error"] = None
            next_item["last_token_refresh_error_at"] = None
            next_item["invalid_count"] = 0
            next_item["last_invalid_at"] = None
            next_item["last_refresh_error"] = None
            next_item["last_refresh_error_at"] = None

            account = self._normalize_account(next_item)
            if account is None:
                return old_token

            rotated = new_token != old_token
            if rotated:
                self._accounts.pop(old_token, None)
                self._token_aliases[old_token] = new_token
                old_inflight = int(self._image_inflight.pop(old_token, 0))
                if old_inflight:
                    self._image_inflight[new_token] = int(self._image_inflight.get(new_token, 0)) + old_inflight
                # 同步迁移健康记录和未完成任务的账号引用
                try:
                    image_runtime_repository.migrate_account_key(old_token, new_token)
                except Exception:
                    pass
                self._image_validation_cache.pop(old_token, None)
            self._accounts[new_token] = account
            self._save_accounts()
            self._image_slot_condition.notify_all()

        log_service.add(
            LOG_TYPE_ACCOUNT,
            "refresh_token 已刷新 access_token",
            {"source": event, "token": anonymize_token(new_token), "rotated": rotated},
        )
        return new_token

    def refresh_access_token(self, access_token: str, *, force: bool = False, event: str = "refresh_access_token") -> str:
        if not access_token:
            return ""
        with self._token_refresh_lock:
            resolved_token, account = self._get_account_for_token(access_token)
            if not account:
                return access_token
            active_token = str(account.get("access_token") or resolved_token or access_token)
            if not self._token_needs_refresh(active_token, force=force):
                return active_token
            refresh_token = str(account.get("refresh_token") or "").strip()
            if not refresh_token:
                return active_token
            if not force and self._recent_token_refresh_error(account):
                return active_token
            try:
                token_data = self._request_access_token_refresh(refresh_token, account)
            except Exception as exc:
                error_str = str(exc or "")
                self._record_token_refresh_error(active_token, event, error_str)
                # 如果是 app_session_terminated 错误，尝试密码重新登录
                if "app_session_terminated" in error_str.lower():
                    # 获取账号信息（email, password）
                    email = str(account.get("email") or "").strip()
                    password = str(account.get("password") or "").strip()
                    if email and password:
                        # 创建新线程执行密码重新登录
                        t = Thread(
                            target=self._password_re_login_thread,
                            args=(active_token, email, password, event),
                            daemon=True,
                        )
                        t.start()
                return active_token
            return self._apply_refreshed_tokens(active_token, token_data, event)

    def _password_re_login_thread(self, access_token: str, email: str, password: str, event: str, progress_id: str | None = None) -> None:
        """密码重新登录线程入口"""
        try:
            result = self._login_with_password(email, password, self.get_account(access_token))
            if result.get("ok"):
                # 登录成功，更新账号
                new_access_token = result.get("access_token", "")
                new_refresh_token = result.get("refresh_token", "")
                new_id_token = result.get("id_token", "")
                new_expires_at = result.get("expires_at")

                # 构建 token_data 供 _apply_refreshed_tokens 使用
                token_data = {
                    "access_token": new_access_token,
                    "refresh_token": new_refresh_token,
                    "id_token": new_id_token,
                }

                # 使用 _apply_refreshed_tokens 更新账号（处理 token 别名）
                new_token = self._apply_refreshed_tokens(access_token, token_data, f"{event}:password_relogin")

                # 额外更新 source_type 和 status（静默，避免重复日志）
                self.update_account(new_token, {
                    "source_type": result.get("source_type", "password"),
                    "status": "正常",
                }, quiet=True)

                log_service.add(
                    LOG_TYPE_ACCOUNT,
                    "更新账号",
                    {
                        "source": event,
                        "old_token": anonymize_token(access_token),
                        "new_token": anonymize_token(new_access_token),
                        "email": email,
                        "status": "成功",
                    },
                )
                if progress_id:
                    self.update_relogin_progress(progress_id, access_token, "成功")
            else:
                # 登录失败
                error_type = result.get("error", "")
                if error_type == "password_verify_failed_403" and isinstance(result.get("detail"), dict):
                    log_service.add(
                        LOG_TYPE_ACCOUNT,
                        "更新账号",
                        {
                            "source": event,
                            "token": anonymize_token(access_token),
                            "email": email,
                            "status": "失败",
                            "error": error_type,
                            "detail": result.get("detail", {}),
                        },
                    )
                    detail_error = result["detail"].get("error", {})
                    if isinstance(detail_error, dict) and detail_error.get("code") == "account_deactivated":
                        # 账号已删除/停用 → 标记为禁用
                        self.update_account(access_token, {"status": "禁用", "quota": 0}, quiet=True)
                        account = self.get_account(access_token) or {}
                        log_service.add(
                            LOG_TYPE_ACCOUNT,
                            "账号已停用-标记禁用",
                            {
                                "source": event,
                                "token": anonymize_token(access_token),
                                "email": email,
                                "detail": result.get("detail", {}),
                            },
                        )
                        if progress_id:
                            self.update_relogin_progress(progress_id, access_token, "禁用")
                    else:
                        # 永久故障：将账号标记为异常（或自动移除）
                        self.remove_invalid_token(access_token, f"{event}:password_relogin_failed", quiet=True)
                        if progress_id:
                            self.update_relogin_progress(progress_id, access_token, "异常", error_type)
                else:
                    log_service.add(
                        LOG_TYPE_ACCOUNT,
                        "更新账号",
                        {
                            "source": event,
                            "token": anonymize_token(access_token),
                            "email": email,
                            "status": "失败",
                            "error": error_type,
                            "detail": result.get("detail", {}),
                        },
                    )
                    # 永久故障：将账号标记为异常（或自动移除）
                    self.remove_invalid_token(access_token, f"{event}:password_relogin_failed", quiet=True)
                    if progress_id:
                        self.update_relogin_progress(progress_id, access_token, "异常", error_type)
        except Exception as exc:
            log_service.add(
                LOG_TYPE_ACCOUNT,
                "更新账号",
                {
                    "source": event,
                    "token": anonymize_token(access_token),
                    "email": email,
                    "status": "异常",
                    "error": str(exc),
                },
            )
            # 将账号标记为异常（或自动移除）
            self.remove_invalid_token(access_token, f"{event}:password_relogin_exception", quiet=True)
            if progress_id:
                self.update_relogin_progress(progress_id, access_token, "异常", str(exc))

    def _login_with_password(self, email: str, password: str, account: dict | None = None) -> dict:
        """通过邮箱+密码（及可选 2FA TOTP）登录，返回 {access_token, refresh_token, id_token, ...}"""
        from services.batch_oauth_service import authorize_account

        totp_secret = str((account or {}).get("totp_secret") or "").strip()
        return authorize_account(email, password, totp_secret, account=account)

    def list_expiring_access_tokens(self) -> list[str]:
        with self._lock:
            return [
                token
                for account in self._accounts.values()
                if str(account.get("refresh_token") or "").strip()
                and (token := str(account.get("access_token") or "").strip())
                and self._token_needs_refresh(token)
            ]

    def list_refresh_token_keepalive_tokens(self) -> list[str]:
        now = datetime.now(timezone.utc)
        due_items: list[tuple[datetime, str]] = []
        with self._lock:
            for account in self._accounts.values():
                due_at = self._refresh_token_keepalive_due_at(account, now)
                token = str(account.get("access_token") or "").strip()
                if due_at is not None and token:
                    due_items.append((due_at, token))
        due_items.sort(key=lambda item: item[0])
        return [token for _, token in due_items[: self._REFRESH_TOKEN_KEEPALIVE_BATCH_SIZE]]

    def keepalive_refresh_tokens(self, access_tokens: list[str]) -> dict[str, Any]:
        access_tokens = list(dict.fromkeys(token for token in access_tokens if token))
        if not access_tokens:
            return {"refreshed": 0, "errors": [], "items": self.list_accounts()}

        refreshed = 0
        errors = []
        for access_token in access_tokens:
            before = self.resolve_access_token(access_token)
            after = self.refresh_access_token(before, force=True, event="refresh_token_keepalive")
            account = self.get_account(after)
            if account and str(account.get("last_token_refresh_error") or "").strip():
                errors.append({
                    "token": anonymize_token(before),
                    "error": str(account.get("last_token_refresh_error") or "refresh token failed"),
                })
                continue
            if account:
                refreshed += 1

        return {
            "refreshed": refreshed,
            "errors": errors,
            "items": self.list_accounts(),
            "relogined": 0,
        }

    def list_tokens(self) -> list[str]:
        with self._lock:
            return list(self._accounts)

    def _list_ready_candidate_tokens(
            self,
            excluded_tokens: set[str] | None = None,
            plan_type: str | None = None,
            source_type: str | None = None,
            plan_types: set[str] | tuple[str, ...] | None = None,
            health_map: dict[str, dict] | None = None,
    ) -> list[str]:
        """本地过滤 + 排除熔断账号。

        health_map 由调用方一次性批量查出并传入，避免逐账号打开 SQLite 连接。
        """
        excluded = set(excluded_tokens or set())
        matched: list[str] = []
        for item in self._accounts.values():
            token = str(item.get("access_token") or "")
            if (
                token
                and token not in excluded
                and self._is_image_account_available(item)
                and self._account_matches_plan_type(item, plan_type)
                and self._account_matches_any_plan_type(item, plan_types)
                and self._account_matches_source_type(item, source_type)
            ):
                matched.append(token)
        if not matched:
            return []
        health_map = health_map if health_map is not None else image_runtime_repository.get_health_many(matched)
        return [
            token
            for token in matched
            if str((health_map.get(token) or {}).get("health_state") or "healthy") != "open"
        ]

    @classmethod
    def _account_max_concurrency(cls, health_state: str, account_type: object = None) -> int:
        """单账号并发上限：按账号套餐类型取值。

        观察/半开态固定为 1，用于试探性恢复；其余按 image_plan_concurrency 中
        该套餐的配置，未列出的套餐回退到 image_account_concurrency。
        """
        if health_state in {"probation", "half_open"}:
            return 1
        plan = cls._normalize_account_type(account_type)
        if plan:
            table = config.image_plan_concurrency
            if plan in table:
                return max(1, int(table[plan]))
            # 容忍大小写/别名差异，避免配置里写 "pro" 而账号是 "Pro" 时静默回退
            lowered = {str(key).lower(): value for key, value in table.items()}
            if plan.lower() in lowered:
                return max(1, int(lowered[plan.lower()]))
        return max(1, int(config.image_account_concurrency or 1))

    def _remaining_quota_locked(self, token: str) -> int:
        return max(0, int((self._accounts.get(token) or {}).get("quota") or 0))

    def _account_capacity_locked(self, token: str, health_state: str) -> int:
        """该账号当前可再接收的并发数上限（并发上限与剩余次数取小）。"""
        account = self._accounts.get(token) or {}
        limit = self._account_max_concurrency(health_state, account.get("type"))
        # quota 要等生成成功后才在 mark_image_result 里递减，因此在途数也必须
        # 受剩余次数约束，否则会把账号的最后几次配额超额派发出去。
        return min(limit, self._remaining_quota_locked(token))

    def _list_available_candidate_tokens(
            self,
            excluded_tokens: set[str] | None = None,
            plan_type: str | None = None,
            source_type: str | None = None,
            plan_types: set[str] | tuple[str, ...] | None = None,
            health_map: dict[str, dict] | None = None,
            ready_tokens: list[str] | None = None,
    ) -> list[str]:
        if ready_tokens is None:
            ready_tokens = self._list_ready_candidate_tokens(
                excluded_tokens, plan_type, source_type, plan_types, health_map=health_map,
            )
        health_map = health_map or {}
        result: list[str] = []
        for token in ready_tokens:
            state = str((health_map.get(token) or {}).get("health_state") or "healthy")
            if int(self._image_inflight.get(token, 0)) < self._account_capacity_locked(token, state):
                result.append(token)
        return result

    def _select_image_candidate(self, tokens: list[str], health_map: dict[str, dict] | None = None) -> str:
        """健康分加权的最小负载优先。

        在途数相近时按健康分择优（权重 (score/100)^2，与此前一致）；一旦某账号
        在途领先，就先把请求铺到更空闲的账号上。这样连续到达的请求会依次落到
        不同账号，转完一轮再回到第一个，而不是把前几个账号先填满。
        """
        health_map = health_map if health_map is not None else image_runtime_repository.get_health_many(tokens)
        weights: dict[str, float] = {}
        for token in tokens:
            score = max(1, int((health_map.get(token) or {}).get("health_score") or 100))
            weights[token] = max(0.01, (score / 100.0) ** 2)
        active = set(tokens)
        for token in list(self._image_scheduler_current):
            if token not in active:
                self._image_scheduler_current.pop(token, None)
        # 平滑加权轮询的累积量减去在途惩罚：健康分决定长期配比，
        # 在途数决定短期铺开，两者在同一个尺度上比较。
        total = sum(weights.values())
        for token, weight in weights.items():
            self._image_scheduler_current[token] = self._image_scheduler_current.get(token, 0.0) + weight

        def _rank(token: str) -> tuple[float, float]:
            inflight = int(self._image_inflight.get(token, 0))
            return (self._image_scheduler_current[token] - inflight * total, -tokens.index(token))

        chosen = max(tokens, key=_rank)
        self._image_scheduler_current[chosen] -= total
        return chosen

    def _acquire_next_candidate_token(
            self,
            excluded_tokens: set[str] | None = None,
            plan_type: str | None = None,
            source_type: str | None = None,
            plan_types: set[str] | tuple[str, ...] | None = None,
    ) -> str:
        """取一个可用账号并占用其一个并发槽，不阻塞。

        所有账号都已达各自套餐的并发上限时立刻抛 ImageQuotaBusyError（调用方转 429），
        而不是排队等待——排队只会让客户端的等待时间不可预测。
        """
        with self._image_slot_condition:
            candidates = [
                str(item.get("access_token") or "")
                for item in self._accounts.values()
                if item.get("access_token")
            ]
            # 一次批量查询，替代此前每账号 4 次 SQLite 连接
            health_map = image_runtime_repository.get_health_many(candidates) if candidates else {}
            ready = self._list_ready_candidate_tokens(
                excluded_tokens, plan_type, source_type, plan_types, health_map=health_map,
            )
            if not ready:
                raise RuntimeError(
                    f"no available {plan_type or source_type or ''} image quota".replace("  ", " ").strip()
                    if plan_type or source_type else "no available image quota"
                )
            tokens = self._list_available_candidate_tokens(
                excluded_tokens, plan_type, source_type, plan_types,
                health_map=health_map, ready_tokens=ready,
            )
            if not tokens:
                busy = sum(int(self._image_inflight.get(token, 0)) for token in ready)
                logger.warning({
                    "event": "image_all_accounts_busy",
                    "ready_accounts": len(ready),
                    "inflight_total": busy,
                    "plan_type": plan_type or "",
                })
                raise ImageQuotaBusyError(
                    f"all {len(ready)} image accounts are at their concurrency limit "
                    f"({busy} requests in flight); retry shortly"
                )
            access_token = self._select_image_candidate(tokens, health_map=health_map)
            self._index += 1
            self._image_inflight[access_token] = int(self._image_inflight.get(access_token, 0)) + 1
            return access_token

    def release_image_slot(self, access_token: str) -> None:
        if not access_token:
            return
        with self._image_slot_condition:
            access_token = self._resolve_access_token_locked(access_token)
            current_inflight = int(self._image_inflight.get(access_token, 0))
            if current_inflight <= 1:
                self._image_inflight.pop(access_token, None)
            else:
                self._image_inflight[access_token] = current_inflight - 1
            self._image_slot_condition.notify_all()

    def _validate_account_cached(self, access_token: str) -> dict[str, Any] | None:
        """远程可用性校验：20 秒缓存 + single-flight，同一账号并发只发一次远程请求。"""
        ttl = config.image_account_validation_ttl_secs
        with self._image_validation_guard:
            cached = self._image_validation_cache.get(access_token)
            if cached and time.time() - cached[0] <= ttl:
                return dict(cached[1]) if isinstance(cached[1], dict) else None
            flight_lock = self._image_validation_locks.setdefault(access_token, Lock())
        with flight_lock:
            with self._image_validation_guard:
                cached = self._image_validation_cache.get(access_token)
                if cached and time.time() - cached[0] <= ttl:
                    return dict(cached[1]) if isinstance(cached[1], dict) else None
            account = self.fetch_remote_info(access_token, "get_available_access_token")
            with self._image_validation_guard:
                self._image_validation_cache[access_token] = (
                    time.time(),
                    dict(account) if isinstance(account, dict) else None,
                )
            return account

    def invalidate_image_validation_cache(self, access_token: str) -> None:
        """401、429、quota 清零或生成失败时立即失效验证缓存。"""
        with self._image_validation_guard:
            self._image_validation_cache.pop(access_token, None)
            self._image_validation_locks.pop(access_token, None)

    def image_dynamic_capacity(self) -> int:
        """所有可用账号的容量之和，用作调度器的动态放行上限。

        每个账号贡献 min(该套餐的并发上限, 剩余生成次数)：并发上限取自
        image_plan_concurrency，观察/半开取 1，熔断取 0。
        """
        with self._lock:
            accounts = [dict(item) for item in self._accounts.values()]
        tokens = [token for item in accounts if (token := str(item.get("access_token") or ""))]
        health_map = image_runtime_repository.get_health_many(tokens) if tokens else {}
        total = 0
        for item in accounts:
            if not self._is_image_account_available(item):
                continue
            token = str(item.get("access_token") or "")
            if not token:
                continue
            state = str((health_map.get(token) or {}).get("health_state") or "healthy")
            if state == "open":
                continue
            quota = max(0, int(item.get("quota") or 0))
            total += min(self._account_max_concurrency(state, item.get("type")), quota)
        return total

    def get_available_access_token(
            self,
            plan_type: str | None = None,
            source_type: str | None = None,
            plan_types: set[str] | tuple[str, ...] | None = None,
            excluded_tokens: set[str] | None = None,
    ) -> str:
        """从候选池中获取一个可用的图片生图 token。

        基于本地缓存做初筛，然后通过 fetch_remote_info 做远程验证（token 有效性、配额等）。
        限制最大尝试次数防止 token rotation 导致无限循环。
        """
        max_attempts = 20  # 防止无限循环
        attempted_tokens: set[str] = set(excluded_tokens or set())
        for _attempt in range(max_attempts):
            access_token = self._acquire_next_candidate_token(
                excluded_tokens=attempted_tokens,
                plan_type=plan_type,
                source_type=source_type,
                plan_types=plan_types,
            )
            attempted_tokens.add(access_token)
            try:
                account = self._validate_account_cached(access_token)
            except Exception:
                self.release_image_slot(access_token)
                self.invalidate_image_validation_cache(access_token)
                image_runtime_repository.record_health_result(
                    access_token,
                    False,
                    failure_kind="transient",
                    error="account validation failed",
                )
                continue
            # fetch_remote_info 内部可能因 token rotation 导致 access_token 变化，
            # 把新 token 也加入排除列表，防止重复尝试
            resolved = str((account or {}).get("access_token") or "")
            if resolved and resolved != access_token:
                attempted_tokens.add(resolved)
            if (
                    self._is_image_account_available(account or {})
                    and self._account_matches_plan_type(account or {}, plan_type)
                    and self._account_matches_any_plan_type(account or {}, plan_types)
                    and self._account_matches_source_type(account or {}, source_type)
            ):
                resolved_token = str((account or {}).get("access_token") or access_token)
                image_runtime_repository.record_assignment(resolved_token)
                return resolved_token
            self.release_image_slot(access_token)
        raise RuntimeError(
            f"no available {plan_type or source_type or ''} image quota (tried {len(attempted_tokens)} tokens)".replace("  ", " ").strip()
            if plan_type or source_type else f"no available image quota (tried {len(attempted_tokens)} tokens)"
        )

    def get_text_access_token(
            self,
            excluded_tokens: set[str] | None = None,
            model: str = "auto",
    ) -> str:
        excluded = set(excluded_tokens or set())
        requested_model = str(model or "auto").strip() or "auto"
        route = None
        if requested_model != "auto":
            from services.model_service import model_catalog_service

            route = model_catalog_service.route_for_model(requested_model)
        with self._lock:
            candidates = [
                token
                for account in self._accounts.values()
                if account.get("status") not in {"禁用", "异常"}
                   and (
                       route is None
                       or self._normalize_account_type(account.get("type")) in route.account_types
                   )
                   and (token := account.get("access_token") or "")
                   and token not in excluded
            ]
            if not candidates:
                if route is None or route.allow_anonymous:
                    return ""
                from services.model_service import ModelUnavailableError

                raise ModelUnavailableError(
                    f"model {requested_model!r} is not available to any active account"
                )
            access_token = candidates[self._index % len(candidates)]
            self._index += 1
        return self.refresh_access_token(access_token, event="get_text_access_token") or access_token

    def mark_text_used(self, access_token: str) -> None:
        if not access_token:
            return
        with self._lock:
            access_token = self._resolve_access_token_locked(access_token)
            current = self._accounts.get(access_token)
            if current is None:
                return
            next_item = dict(current)
            next_item["last_used_at"] = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
            account = self._normalize_account(next_item)
            if account is None:
                return
            self._accounts[access_token] = account
            self._save_accounts()

    def remove_invalid_token(self, access_token: str, event: str, quiet: bool = False) -> bool:
        if not config.auto_remove_invalid_accounts:
            self.update_account(access_token, {"status": "异常", "quota": 0}, quiet=quiet)
            return False
        removed = bool(self.delete_accounts([access_token])["removed"])
        if removed:
            log_service.add(LOG_TYPE_ACCOUNT, "自动移除异常账号",
                            {"source": event, "token": anonymize_token(access_token)})
        elif access_token:
            self.update_account(access_token, {"status": "异常", "quota": 0}, quiet=quiet)
        return removed

    def get_account(self, access_token: str) -> dict | None:
        if not access_token:
            return None
        with self._lock:
            access_token = self._resolve_access_token_locked(access_token)
            account = self._accounts.get(access_token)
            return dict(account) if account else None

    @classmethod
    def _is_upload_limited(
        cls,
        account: dict,
        now: datetime | None = None,
        health: dict | None = None,
    ) -> bool:
        until = cls._parse_time(account.get("upload_limited_until"))
        ref_now = now or datetime.now(timezone.utc)
        if until is not None and until > ref_now:
            return True
        from services.openai_backend_api import is_upload_limit_error

        last_refresh_error = account.get("last_refresh_error")
        if last_refresh_error and is_upload_limit_error(last_refresh_error):
            return True
        health_error = (health or {}).get("health_last_error") if isinstance(health, dict) else account.get("health_last_error")
        if health_error and is_upload_limit_error(health_error):
            return True
        return False

    @staticmethod
    def _extract_upload_limit_reason(error: str) -> str:
        raw = str(error or "").strip()
        if not raw:
            return "upload_protection_limit_exceeded"
        idx = raw.find("{")
        if idx >= 0:
            try:
                parsed = json.loads(raw[idx:])
                if isinstance(parsed, dict):
                    detail = parsed.get("detail") if isinstance(parsed.get("detail"), dict) else parsed
                    msg = str(detail.get("message") or "").strip()
                    if msg:
                        return msg[:200]
                    reason = str(detail.get("reason") or detail.get("code") or "").strip()
                    if reason:
                        return reason[:200]
            except Exception:
                pass
        return raw[:200]

    @staticmethod
    def _upload_cache_counts_safe() -> dict[str, int]:
        try:
            from services.openai_backend_api import get_upload_cache_counts
            return get_upload_cache_counts()
        except Exception:
            return {}

    def _enrich_account_runtime_fields(
        self,
        account: dict,
        inflight: dict[str, int],
        health_map: dict[str, dict],
        upload_cache_counts: dict[str, int],
        now: datetime,
    ) -> dict:
        from services.image_runtime_repository import account_health_key

        token = account.get("access_token") or ""
        health = health_map.get(token) or DEFAULT_HEALTH
        account["image_inflight"] = int(inflight.get(token, 0))
        account.update(health)
        active_upload_limit = self._is_upload_limited(account, now, health)
        account["upload_limited"] = active_upload_limit
        if active_upload_limit:
            if not account.get("upload_limited_until"):
                cooldown_until = health.get("health_cooldown_until")
                if isinstance(cooldown_until, (int, float)) and cooldown_until > now.timestamp():
                    account["upload_limited_until"] = datetime.fromtimestamp(cooldown_until, tz=timezone.utc).isoformat()
            if not account.get("upload_limit_reason"):
                raw_err = str(health.get("health_last_error") or account.get("last_refresh_error") or "")
                if raw_err:
                    account["upload_limit_reason"] = self._extract_upload_limit_reason(raw_err)
        else:
            account["upload_limited_until"] = None
            account["upload_limit_reason"] = None
        account["upload_cache_count"] = int(upload_cache_counts.get(account_health_key(token), 0)) if token else 0
        return account

    def list_accounts(self) -> list[dict]:
        """返回所有账号的副本，并为每个账号附加当前图片在途数 image_inflight、健康态与上传限流/缓存信息。"""
        with self._lock:
            items = [dict(item) for item in self._accounts.values()]
            inflight = dict(self._image_inflight)
        # 健康态批量查询放在锁外：这里只做展示，不参与调度决策，
        # 避免管理界面刷新时把账号锁按住 N 次 SQLite 往返。
        tokens = [token for item in items if (token := item.get("access_token") or "")]
        health_map = image_runtime_repository.get_health_many(tokens) if tokens else {}
        upload_cache_counts = self._upload_cache_counts_safe()
        now = datetime.now(timezone.utc)
        return [
            self._enrich_account_runtime_fields(account, inflight, health_map, upload_cache_counts, now)
            for account in items
        ]

    def list_accounts_page(
        self,
        page: int = 1,
        page_size: int = 20,
        query: str = "",
        account_type: str = "all",
        status: str = "all",
    ) -> dict:
        """服务端分页：按邮箱关键字 / 类型 / 状态过滤后切片，同时返回全库汇总。

        summary 与 types 始终基于全部账号（不受过滤影响），供页面顶部统计和类型下拉使用；
        健康态只为当前页的账号查询，避免对全部账号做 SQLite 查询。
        """
        page_size = max(1, min(int(page_size or 20), 200))
        with self._lock:
            all_items = [dict(item) for item in self._accounts.values()]
            inflight = dict(self._image_inflight)

        def type_of(item: dict) -> str:
            return str(item.get("type") or "Free")

        now = datetime.now(timezone.utc)
        upload_cache_counts = self._upload_cache_counts_safe()
        all_tokens = [token for item in all_items if (token := item.get("access_token") or "")]
        health_map = image_runtime_repository.get_health_many(all_tokens) if all_tokens else {}
        summary = {
            "total": len(all_items),
            "active": 0,
            "limited": 0,
            "abnormal": 0,
            "disabled": 0,
            "upload_limited": 0,
            "upload_cache_entries": sum(upload_cache_counts.values()),
            "quota": 0,
        }
        status_keys = {"正常": "active", "限流": "limited", "异常": "abnormal", "禁用": "disabled"}
        for item in all_items:
            token = item.get("access_token") or ""
            item_health = health_map.get(token)
            key = status_keys.get(item.get("status"))
            if key:
                summary[key] += 1
            if self._is_upload_limited(item, now, item_health):
                summary["upload_limited"] += 1
            if item.get("status") == "正常":
                summary["quota"] += max(0, int(item.get("quota") or 0))
        types = sorted({type_of(item) for item in all_items})

        keyword = str(query or "").strip().lower()

        def matches_status(item: dict) -> bool:
            if status in ("", "all"):
                return True
            if status == "upload_limited":
                return self._is_upload_limited(item, now, health_map.get(item.get("access_token") or ""))
            return item.get("status") == status

        matched = [
            item
            for item in all_items
            if (not keyword or keyword in str(item.get("email") or "").lower())
            and (account_type in ("", "all") or type_of(item) == account_type)
            and matches_status(item)
        ]
        # 状态标签计数跟随关键字和类型过滤，但不受状态过滤影响
        status_counts = {"all": 0, "正常": 0, "限流": 0, "upload_limited": 0, "异常": 0, "禁用": 0}
        for item in all_items:
            if (not keyword or keyword in str(item.get("email") or "").lower()) and (
                account_type in ("", "all") or type_of(item) == account_type
            ):
                status_counts["all"] += 1
                if item.get("status") in status_counts:
                    status_counts[item["status"]] += 1
                if self._is_upload_limited(item, now, health_map.get(item.get("access_token") or "")):
                    status_counts["upload_limited"] += 1
        success = sum(int(item.get("success") or 0) for item in all_items)
        fail = sum(int(item.get("fail") or 0) for item in all_items)
        activity = {"inflight": sum(int(v) for v in inflight.values()), "success": success, "fail": fail}

        total = len(matched)
        page_count = max(1, -(-total // page_size))
        page = max(1, min(int(page or 1), page_count))
        rows = matched[(page - 1) * page_size: page * page_size]

        for account in rows:
            self._enrich_account_runtime_fields(account, inflight, health_map, upload_cache_counts, now)
        return {
            "items": rows,
            "total": total,
            "page": page,
            "page_size": page_size,
            "page_count": page_count,
            "summary": summary,
            "status_counts": status_counts,
            "activity": activity,
            "types": types,
        }

    def list_account_briefs(self, query: str = "", account_type: str = "all", status: str = "all") -> list[dict]:
        """轻量列表：只含 access_token / status / quota，供批量操作使用，避免传输完整记录。"""
        keyword = str(query or "").strip().lower()
        now = datetime.now(timezone.utc)
        with self._lock:
            items = [dict(item) for item in self._accounts.values()]
        health_map: dict[str, dict] = {}
        if status == "upload_limited":
            tokens = [token for item in items if (token := item.get("access_token") or "")]
            health_map = image_runtime_repository.get_health_many(tokens) if tokens else {}
        return [
            {
                "access_token": item.get("access_token") or "",
                "status": item.get("status"),
                "quota": int(item.get("quota") or 0),
            }
            for item in items
            if item.get("access_token")
            and (not keyword or keyword in str(item.get("email") or "").lower())
            and (account_type in ("", "all") or str(item.get("type") or "Free") == account_type)
            and (
                status in ("", "all")
                or (status == "upload_limited" and self._is_upload_limited(item, now, health_map.get(item.get("access_token") or "")))
                or item.get("status") == status
            )
        ]

    def list_limited_tokens(self) -> list[str]:
        with self._lock:
            return [
                token
                for item in self._accounts.values()
                if item.get("status") == "限流"
                   and (token := item.get("access_token") or "")
            ]

    def list_normal_tokens(self) -> list[str]:
        with self._lock:
            return [
                token
                for item in self._accounts.values()
                if item.get("status") == "正常"
                   and (token := item.get("access_token") or "")
            ]

    @staticmethod
    def _account_payload_token(item: dict) -> str:
        credentials = item.get("credentials")
        nested = credentials if isinstance(credentials, dict) else {}
        return str(
            item.get("access_token")
            or item.get("accessToken")
            or nested.get("access_token")
            or nested.get("accessToken")
            or ""
        ).strip()

    @staticmethod
    def _prepare_account_payload(item: dict) -> dict | None:
        if not isinstance(item, dict):
            return None
        access_token = AccountService._account_payload_token(item)
        if not access_token:
            return None
        credentials = item.get("credentials")
        if isinstance(credentials, dict):
            # Sub2API exports keep OAuth data under accounts[].credentials.
            # Flatten the credentials so refresh_token/id_token are retained,
            # while keeping the wrapper's `type=oauth` away from plan type.
            payload = dict(credentials)
            extra = item.get("extra") if isinstance(item.get("extra"), dict) else {}
            if not payload.get("email") and extra.get("email"):
                payload["email"] = extra.get("email")
            if not payload.get("last_refresh") and extra.get("last_refresh"):
                payload["last_refresh"] = extra.get("last_refresh")
            if item.get("name"):
                payload["name"] = item.get("name")
            if item.get("platform"):
                payload["sub2api_platform"] = item.get("platform")
            if item.get("type"):
                payload["sub2api_auth_type"] = item.get("type")
            for key in ("concurrency", "priority"):
                if item.get(key) is not None:
                    payload[key] = item.get(key)
            payload["export_type"] = "codex"
            payload["source_type"] = "codex"
        else:
            payload = dict(item)
        payload.pop("accessToken", None)
        payload["access_token"] = access_token
        # CPA/Codex 导出文件里的 `type=codex` 是导出格式，不是号池套餐类型。
        if str(payload.get("type") or "").strip().lower() == "codex":
            payload["export_type"] = "codex"
            payload["source_type"] = "codex"
            payload.pop("type", None)
        if str(payload.get("export_type") or "").strip().lower() == "codex":
            payload["source_type"] = "codex"
        if payload.get("plan_type") and not payload.get("type"):
            payload["type"] = str(payload.get("plan_type") or "").strip()
        return payload

    def add_account_items(self, items: list[dict]) -> dict:
        payloads = [
            payload
            for item in items
            if (payload := self._prepare_account_payload(item)) is not None
        ]
        return self._add_account_payloads(payloads)

    def upsert_authorized_account(self, item: dict) -> dict[str, Any]:
        """按 email 去重写入自动授权得到的账号。

        若号池里已存在同邮箱账号，则原位轮换其 access_token / refresh_token / id_token
        并更新密码、2FA 密钥与正常状态，避免重复留下旧的失效条目；否则按新账号落库。
        """
        payload = self._prepare_account_payload(item)
        if payload is None:
            raise ValueError("missing access_token")
        new_token = str(payload["access_token"]).strip()
        email_key = str(payload.get("email") or "").strip().lower()

        existing_token = ""
        with self._lock:
            if new_token in self._accounts:
                existing_token = new_token
            elif email_key:
                for tok, acc in self._accounts.items():
                    if str(acc.get("email") or "").strip().lower() == email_key:
                        existing_token = tok
                        break

        if existing_token:
            rotated_token = self._apply_refreshed_tokens(
                existing_token,
                {
                    "access_token": new_token,
                    "refresh_token": payload.get("refresh_token") or "",
                    "id_token": payload.get("id_token") or "",
                },
                "batch_oauth",
            )
            extra_updates: dict[str, Any] = {
                "status": "正常",
                "source_type": payload.get("source_type") or "oauth_login",
            }
            for key in ("email", "password", "totp_secret", "account_id"):
                if payload.get(key):
                    extra_updates[key] = payload[key]
            # 已有有效代理绑定时保持粘性，不覆盖；未绑定时允许写入新 proxy_id
            current = self.get_account(rotated_token) or {}
            pool = self._pool()
            current_proxy_id = str(current.get("proxy_id") or "")
            incoming_proxy_id = str(payload.get("proxy_id") or "").strip()
            if incoming_proxy_id and (not current_proxy_id or not pool.has_entry(current_proxy_id)) and pool.has_entry(incoming_proxy_id):
                extra_updates["proxy_id"] = incoming_proxy_id
            self.update_account(rotated_token, extra_updates, quiet=True)
            log_service.add(
                LOG_TYPE_ACCOUNT,
                "批量自动授权更新已有账号",
                {"email": payload.get("email"), "token": anonymize_token(rotated_token)},
            )
            return {"action": "updated", "access_token": rotated_token}

        self._add_account_payloads([payload])
        return {"action": "added", "access_token": new_token}

    def add_accounts(self, tokens: list[str], source_type: str = "web") -> dict:
        tokens = list(dict.fromkeys(token for token in tokens if token))
        if not tokens:
            return {"added": 0, "skipped": 0, "items": self.list_accounts()}
        return self._add_account_payloads([
            {"access_token": token, "source_type": self._normalize_source_type(source_type)}
            for token in tokens
        ])

    def _add_account_payloads(self, payloads: list[dict]) -> dict:
        deduped: dict[str, dict] = {}
        for payload in payloads:
            if not isinstance(payload, dict):
                continue
            access_token = self._account_payload_token(payload)
            if not access_token:
                continue
            current = deduped.get(access_token, {})
            deduped[access_token] = {**current, **payload, "access_token": access_token}

        if not deduped:
            return {"added": 0, "skipped": 0, "items": self.list_accounts()}

        pool = self._pool()
        pool_enabled = pool.is_enabled()
        for payload in deduped.values():
            self._convert_payload_proxy(payload, pool, pool_enabled)

        with self._lock:
            added = 0
            skipped = 0
            counts = self._proxy_binding_counts_locked() if pool_enabled else {}
            for access_token, payload in deduped.items():
                current = self._accounts.get(access_token)
                if current is None:
                    added += 1
                    self._cumulative_total += 1
                    self._save_cumulative_total()
                    current = {"created_at": self._now()}
                else:
                    skipped += 1
                incoming = dict(payload)
                if not incoming.get("created_at"):
                    incoming.pop("created_at", None)
                current_proxy_id = str(current.get("proxy_id") or "")
                if current_proxy_id and pool.has_entry(current_proxy_id):
                    # 粘性：重新导入不覆盖已有绑定
                    incoming.pop("proxy_id", None)
                    if pool_enabled:
                        incoming.pop("proxy", None)
                account = self._normalize_account(
                    {
                        **current,
                        **incoming,
                        "access_token": access_token,
                        "type": str(incoming.get("type") or current.get("type") or "free"),
                    }
                )
                if account is not None:
                    if pool_enabled:
                        proxy_id = account["proxy_id"]
                        if not (proxy_id and pool.has_entry(proxy_id)):
                            # 新账号落库即绑定：新增后紧接着就会访问上游
                            account["proxy_id"] = ""
                            self._assign_proxy_locked(account, counts)
                        elif proxy_id != current_proxy_id:
                            counts[proxy_id] = counts.get(proxy_id, 0) + 1
                    self._accounts[access_token] = account
            self._save_accounts()
            items = [dict(item) for item in self._accounts.values()]
            log_service.add(LOG_TYPE_ACCOUNT, f"新增 {added} 个账号，跳过 {skipped} 个",
                            {"added": added, "skipped": skipped})
        return {"added": added, "skipped": skipped, "items": items}

    def delete_accounts(self, tokens: list[str]) -> dict:
        target_set = set(token for token in tokens if token)
        if not target_set:
            return {"removed": 0, "items": self.list_accounts()}
        with self._lock:
            target_set = {self._resolve_access_token_locked(token) for token in target_set if token}
            removed = sum(self._accounts.pop(token, None) is not None for token in target_set)
            for token in target_set:
                self._image_inflight.pop(token, None)
            self._token_aliases = {
                old: new
                for old, new in self._token_aliases.items()
                if old not in target_set and new not in target_set
            }
            if removed:
                if self._accounts:
                    self._index %= len(self._accounts)
                else:
                    self._index = 0
                self._save_accounts()
                log_service.add(LOG_TYPE_ACCOUNT, f"删除 {removed} 个账号", {"removed": removed})
            items = [dict(item) for item in self._accounts.values()]
        if removed:
            try:
                from services.openai_backend_api import clear_upload_cache_for_account
                for token in target_set:
                    clear_upload_cache_for_account(token)
            except Exception:
                pass
        return {"removed": removed, "items": items}

    def update_account(self, access_token: str, updates: dict, quiet: bool = False) -> dict | None:
        if not access_token:
            return None
        with self._lock:
            access_token = self._resolve_access_token_locked(access_token)
            current = self._accounts.get(access_token)
            if current is None:
                return None
            account = self._normalize_account({**current, **updates, "access_token": access_token})
            if account is None:
                return None
            if account.get("status") == "限流" and config.auto_remove_rate_limited_accounts:
                self._accounts.pop(access_token, None)
                self._save_accounts()
                log_service.add(LOG_TYPE_ACCOUNT, "自动移除限流账号", {"token": anonymize_token(access_token)})
                return None
            self._accounts[access_token] = account
            self._save_accounts()
            if not quiet:
                log_service.add(LOG_TYPE_ACCOUNT, "更新账号",
                                {"token": anonymize_token(access_token), "status": account.get("status")})
            return dict(account)
        return None

    def _record_refresh_success(self, access_token: str) -> None:
        with self._lock:
            access_token = self._resolve_access_token_locked(access_token)
            current = self._accounts.get(access_token)
            if current is None:
                return
            next_item = dict(current)
            next_item["invalid_count"] = 0
            next_item["last_invalid_at"] = None
            next_item["last_refresh_error"] = None
            next_item["last_refresh_error_at"] = None
            account = self._normalize_account(next_item)
            if account is not None:
                self._accounts[access_token] = account

    def _should_defer_invalid_token(self, account: dict | None, now: datetime) -> bool:
        if not isinstance(account, dict):
            return False
        created_at = self._parse_time(account.get("created_at"))
        if created_at is not None and (now - created_at).total_seconds() < self._NEW_ACCOUNT_INVALID_GRACE_SECONDS:
            return True
        last_invalid_at = self._parse_time(account.get("last_invalid_at"))
        invalid_count = int(account.get("invalid_count") or 0)
        if invalid_count <= 1:
            return True
        if last_invalid_at is not None and (now - last_invalid_at).total_seconds() < self._INVALID_CONFIRM_SECONDS:
            return True
        return False

    def _record_invalid_token_seen(
        self,
        access_token: str,
        event: str,
        error: str,
        defer_invalid_removal: bool = True,
    ) -> bool:
        now = datetime.now(timezone.utc)
        with self._lock:
            access_token = self._resolve_access_token_locked(access_token)
            current = self._accounts.get(access_token)
            if current is None:
                return True
            should_defer = defer_invalid_removal and self._should_defer_invalid_token(current, now)
            next_item = dict(current)
            next_item["invalid_count"] = int(next_item.get("invalid_count") or 0) + 1
            next_item["last_invalid_at"] = now.isoformat()
            next_item["last_refresh_error"] = str(error or "invalid access token")
            next_item["last_refresh_error_at"] = now.isoformat()
            account = self._normalize_account(next_item)
            if account is not None:
                self._accounts[access_token] = account
                self._save_accounts()
            if should_defer:
                log_service.add(
                    LOG_TYPE_ACCOUNT,
                    "暂缓标记异常账号",
                    {"source": event, "token": anonymize_token(access_token), "error": str(error or "")},
                )
                return False
        return True

    def mark_image_result(
        self,
        access_token: str,
        success: bool,
        *,
        latency_ms: float | None = None,
        failure_kind: str = "transient",
        error: str = "",
    ) -> dict | None:
        if not access_token:
            return None
        self.release_image_slot(access_token)
        cooldown_until: float | None = None
        if not success:
            # 生成失败立即失效验证缓存，下次调度重新校验
            if failure_kind != "neutral":
                self.invalidate_image_validation_cache(access_token)
            if failure_kind == "rate_limit":
                account = self.get_account(access_token) or {}
                restore_at = str(account.get("restore_at") or "").strip()
                if restore_at:
                    try:
                        cooldown_until = datetime.fromisoformat(restore_at.replace("Z", "+00:00")).timestamp()
                    except ValueError:
                        cooldown_until = None
        image_runtime_repository.record_health_result(
            access_token,
            success,
            latency_ms=latency_ms,
            failure_kind=failure_kind,
            cooldown_until=cooldown_until,
            error=error,
        )
        with self._lock:
            access_token = self._resolve_access_token_locked(access_token)
            current = self._accounts.get(access_token)
            if current is None:
                return None
            next_item = dict(current)
            next_item["last_used_at"] = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
            if success:
                next_item["success"] = int(next_item.get("success") or 0) + 1
                next_item["quota"] = max(0, int(next_item.get("quota") or 0) - 1)
                if next_item["quota"] == 0:
                    next_item["status"] = "限流"
                    next_item["restore_at"] = next_item.get("restore_at") or None
                elif next_item.get("status") == "限流":
                    next_item["status"] = "正常"
            else:
                next_item["fail"] = int(next_item.get("fail") or 0) + 1
            account = self._normalize_account(next_item)
            if account is None:
                return None
            if account.get("status") == "限流" and config.auto_remove_rate_limited_accounts:
                self._accounts.pop(access_token, None)
                self._save_accounts()
                log_service.add(LOG_TYPE_ACCOUNT, "自动移除限流账号", {"token": anonymize_token(access_token)})
                return None
            self._accounts[access_token] = account
            self._save_accounts()
            return dict(account)
        return None

    def handle_upload_limit_exceeded(
        self,
        access_token: str,
        event: str,
        error: str = "",
        *,
        retry_after_secs: int | None = None,
        restore_at: str | None = None,
        release_image_slot: bool = True,
    ) -> dict[str, Any]:
        """账号触发 /backend-api/files 429 上传上限限流时的自动清理与隔离机制。

        - 始终释放并发槽位、失效验证缓存并清理该账号的内存参考图上传缓存；
        - 若开启 `auto_remove_upload_limited_accounts` 或 `auto_remove_rate_limited_accounts`，
          直接将账号从号池移除并清理健康记录；
        - 否则将账号标记为「限流」、写入 `upload_limited_until` 与 `restore_at` 并在熔断器中冷却至恢复时间，
          冷却期内周期性刷新不会把该账号误重置为「正常」。
        """
        if not access_token:
            return {"removed": False, "status": "", "restore_at": None}

        if release_image_slot:
            self.release_image_slot(access_token)
        self.invalidate_image_validation_cache(access_token)

        from services.openai_backend_api import (
            DEFAULT_UPLOAD_LIMIT_COOLDOWN_SECS,
            clear_upload_cache_for_account,
            parse_upload_limit_retry_after_secs,
        )

        active_token = self.resolve_access_token(access_token)
        clear_upload_cache_for_account(access_token)
        if active_token != access_token:
            clear_upload_cache_for_account(active_token)

        now_dt = datetime.now(timezone.utc)
        resolved_dt: datetime | None = self._parse_time(restore_at)
        if resolved_dt is None or resolved_dt <= now_dt:
            secs = retry_after_secs if (retry_after_secs and retry_after_secs > 0) else parse_upload_limit_retry_after_secs(error)
            effective_secs = secs if (secs and secs > 0) else DEFAULT_UPLOAD_LIMIT_COOLDOWN_SECS
            resolved_dt = now_dt + timedelta(seconds=effective_secs)
        resolved_restore_at = resolved_dt.isoformat()
        cooldown_until = resolved_dt.timestamp()

        account = self.get_account(active_token)
        email = str((account or {}).get("email") or "").strip()

        if config.auto_remove_upload_limited_accounts or config.auto_remove_rate_limited_accounts:
            removed = bool(self.delete_accounts([active_token]).get("removed"))
            try:
                image_runtime_repository.reset_health([active_token])
            except Exception:
                pass
            log_service.add(
                LOG_TYPE_ACCOUNT,
                "自动清理上传限流账号",
                {
                    "source": event,
                    "token": anonymize_token(active_token),
                    "email": email,
                    "restore_at": resolved_restore_at,
                    "removed": removed,
                    "error": str(error or "")[:500],
                },
            )
            return {"removed": removed, "status": "已移除" if removed else "限流", "restore_at": resolved_restore_at}

        image_runtime_repository.record_health_result(
            active_token,
            False,
            failure_kind="rate_limit",
            cooldown_until=cooldown_until,
            error=str(error or "upload_protection_limit_exceeded")[:500],
        )

        with self._lock:
            resolved_key = self._resolve_access_token_locked(active_token)
            current = self._accounts.get(resolved_key)
            if current is not None:
                next_item = dict(current)
                next_item["status"] = "限流"
                next_item["upload_limited_until"] = resolved_restore_at
                next_item["upload_limit_reason"] = self._extract_upload_limit_reason(error)
                existing_restore = self._parse_time(current.get("restore_at"))
                if existing_restore is None or resolved_dt > existing_restore:
                    next_item["restore_at"] = resolved_restore_at
                next_item["fail"] = int(next_item.get("fail") or 0) + 1
                next_item["last_used_at"] = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
                next_item["last_refresh_error"] = str(error or "upload_protection_limit_exceeded")[:500]
                next_item["last_refresh_error_at"] = now_dt.isoformat()
                normalized = self._normalize_account(next_item)
                if normalized is not None:
                    self._accounts[resolved_key] = normalized
                    self._save_accounts()

        log_service.add(
            LOG_TYPE_ACCOUNT,
            "账号触发文件上传上限-标记限流",
            {
                "source": event,
                "token": anonymize_token(active_token),
                "email": email,
                "restore_at": resolved_restore_at,
                "error": str(error or "")[:500],
            },
        )
        return {"removed": False, "status": "限流", "restore_at": resolved_restore_at}

    def cleanup_accounts(
        self,
        mode: str,
        access_tokens: list[str] | None = None,
    ) -> dict[str, Any]:
        """批量或一键清理号池中的上传限流/限流/异常账号与上传缓存。

        mode:
        - `remove_upload_limited`: 移除上传限流中的账号（传 access_tokens 时仅限其中）
        - `remove_rate_limited`: 移除所有「限流」账号（传 access_tokens 时仅限其中）
        - `remove_abnormal`: 移除所有「异常」账号（传 access_tokens 时仅限其中）
        - `clear_upload_limit`: 清除上传限流标记与冷却时间、清理上传缓存并重置健康状态
        - `clear_upload_cache`: 仅清空参考图内存上传缓存
        """
        from services.openai_backend_api import clear_all_upload_cache, clear_upload_cache_for_account

        now = datetime.now(timezone.utc)
        scoped_tokens = [str(tok or "").strip() for tok in (access_tokens or []) if str(tok or "").strip()]

        if mode == "clear_upload_cache":
            if scoped_tokens:
                cache_cleared = 0
                with self._lock:
                    resolved = [self._resolve_access_token_locked(tok) for tok in scoped_tokens]
                for tok in dict.fromkeys(resolved):
                    cache_cleared += clear_upload_cache_for_account(tok)
                affected = len(dict.fromkeys(resolved))
            else:
                cache_cleared = clear_all_upload_cache()
                affected = cache_cleared
            log_service.add(
                LOG_TYPE_ACCOUNT,
                f"清理参考图上传缓存 {cache_cleared} 条",
                {"mode": mode, "cache_cleared": cache_cleared, "scoped": bool(scoped_tokens)},
            )
            return {"mode": mode, "affected": affected, "removed": 0, "cleared": affected, "cache_cleared": cache_cleared}

        with self._lock:
            if scoped_tokens:
                candidate_tokens = list(dict.fromkeys(
                    resolved
                    for tok in scoped_tokens
                    if (resolved := self._resolve_access_token_locked(tok)) in self._accounts
                ))
            else:
                candidate_tokens = list(self._accounts.keys())
            candidate_accounts = {tok: dict(self._accounts[tok]) for tok in candidate_tokens}

        health_map: dict[str, dict] = {}
        if mode in {"remove_upload_limited", "clear_upload_limit"} and candidate_tokens:
            health_map = image_runtime_repository.get_health_many(candidate_tokens)

        if mode == "remove_upload_limited":
            targets = [
                tok for tok in candidate_tokens
                if self._is_upload_limited(candidate_accounts[tok], now, health_map.get(tok))
            ]
        elif mode == "remove_rate_limited":
            targets = [
                tok for tok in candidate_tokens
                if candidate_accounts[tok].get("status") == "限流"
            ]
        elif mode == "remove_abnormal":
            targets = [
                tok for tok in candidate_tokens
                if candidate_accounts[tok].get("status") == "异常"
            ]
        elif mode == "clear_upload_limit":
            targets = (
                candidate_tokens
                if scoped_tokens
                else [
                    tok for tok in candidate_tokens
                    if self._is_upload_limited(candidate_accounts[tok], now, health_map.get(tok))
                    or candidate_accounts[tok].get("upload_limited_until")
                    or candidate_accounts[tok].get("upload_limit_reason")
                ]
            )
        else:
            raise ValueError(f"unsupported cleanup mode: {mode}")

        if mode in {"remove_upload_limited", "remove_rate_limited", "remove_abnormal"}:
            if not targets:
                return {"mode": mode, "affected": 0, "removed": 0, "cleared": 0, "cache_cleared": 0}
            cache_cleared = sum(clear_upload_cache_for_account(tok) for tok in targets)
            res = self.delete_accounts(targets)
            removed = int(res.get("removed") or 0)
            try:
                image_runtime_repository.reset_health(targets)
            except Exception:
                pass
            labels = {
                "remove_upload_limited": "一键清理上传限流账号",
                "remove_rate_limited": "一键清理限流账号",
                "remove_abnormal": "一键清理异常账号",
            }
            log_service.add(
                LOG_TYPE_ACCOUNT,
                f"{labels[mode]} {removed} 个",
                {"mode": mode, "removed": removed, "cache_cleared": cache_cleared, "scoped": bool(scoped_tokens)},
            )
            return {
                "mode": mode,
                "affected": removed,
                "removed": removed,
                "cleared": 0,
                "cache_cleared": cache_cleared,
            }

        # mode == "clear_upload_limit"
        cleared = 0
        cache_cleared = 0
        with self._lock:
            for tok in targets:
                current = self._accounts.get(tok)
                if current is None:
                    continue
                next_item = dict(current)
                prev_until = next_item.get("upload_limited_until")
                next_item["upload_limited_until"] = None
                next_item["upload_limit_reason"] = None
                if prev_until and next_item.get("restore_at") == prev_until:
                    next_item["restore_at"] = None
                if next_item.get("status") == "限流" and int(next_item.get("quota") or 0) > 0:
                    next_item["status"] = "正常"
                next_item["last_refresh_error"] = None
                next_item["last_refresh_error_at"] = None
                normalized = self._normalize_account(next_item)
                if normalized is not None:
                    self._accounts[tok] = normalized
                    cleared += 1
                self._image_scheduler_current.pop(tok, None)
                self._image_validation_cache.pop(tok, None)
            if cleared:
                self._save_accounts()

        for tok in targets:
            cache_cleared += clear_upload_cache_for_account(tok)
        if targets:
            try:
                image_runtime_repository.reset_health(targets)
            except Exception:
                pass
        log_service.add(
            LOG_TYPE_ACCOUNT,
            f"重置上传限流冷却 {cleared} 个账号（清理缓存 {cache_cleared} 条）",
            {"mode": mode, "cleared": cleared, "cache_cleared": cache_cleared, "scoped": bool(scoped_tokens)},
        )
        return {
            "mode": mode,
            "affected": cleared,
            "removed": 0,
            "cleared": cleared,
            "cache_cleared": cache_cleared,
        }

    def set_account_memory(self, access_token: str, enabled: bool, *, event: str = "set_account_memory") -> dict[str, Any]:
        """为单个账号开启或关闭 ChatGPT 记忆功能，并同步保存最新状态。"""
        if not access_token:
            raise ValueError("access_token is required")

        active_token = self.refresh_access_token(access_token, event=f"{event}:preflight") or access_token
        from services.openai_backend_api import InvalidAccessTokenError, OpenAIBackendAPI

        def _invoke(tok: str) -> dict[str, Any]:
            backend = OpenAIBackendAPI(tok)
            try:
                return backend.set_memory_enabled(enabled)
            finally:
                backend.close()

        try:
            remote_res = _invoke(active_token)
        except InvalidAccessTokenError:
            refreshed_token = self.refresh_access_token(active_token, force=True, event=f"{event}:invalid_access_token")
            if not refreshed_token or refreshed_token == active_token:
                raise
            active_token = refreshed_token
            remote_res = _invoke(active_token)

        confirmed = bool(remote_res.get("memory_enabled", enabled))
        self.update_account(active_token, {"memory_enabled": confirmed}, quiet=True)
        return {"access_token": active_token, "memory_enabled": confirmed, "feature": remote_res.get("feature", "m3m")}

    def set_accounts_memory(
        self,
        enabled: bool,
        access_tokens: list[str] | None = None,
    ) -> dict[str, Any]:
        """批量或全量开启/关闭账号的 ChatGPT 记忆功能。"""
        scoped = [str(tok or "").strip() for tok in (access_tokens or []) if str(tok or "").strip()]
        with self._lock:
            if scoped:
                targets = list(dict.fromkeys(
                    resolved
                    for tok in scoped
                    if (resolved := self._resolve_access_token_locked(tok)) in self._accounts
                ))
            else:
                targets = [
                    tok for tok, acc in self._accounts.items()
                    if acc.get("status") not in {"禁用", "异常"}
                ]
            email_by_token = {tok: str((self._accounts.get(tok) or {}).get("email") or "") for tok in targets}

        if not targets:
            return {"enabled": bool(enabled), "total": 0, "succeeded": 0, "failed": 0, "errors": []}

        succeeded = 0
        errors: list[dict[str, str]] = []
        max_workers = min(8, len(targets))

        def _worker(tok: str) -> tuple[str, bool, str]:
            try:
                self.set_account_memory(tok, enabled)
                return tok, True, ""
            except Exception as exc:
                return tok, False, str(exc)

        with ThreadPoolExecutor(max_workers=max_workers) as executor:
            for tok, ok, err in executor.map(_worker, targets):
                if ok:
                    succeeded += 1
                else:
                    errors.append({
                        "token": anonymize_token(tok),
                        "email": email_by_token.get(tok, ""),
                        "error": err,
                    })

        action_label = "开启" if enabled else "关闭"
        log_service.add(
            LOG_TYPE_ACCOUNT,
            f"批量{action_label}账号记忆：成功 {succeeded}/{len(targets)}",
            {
                "enabled": bool(enabled),
                "total": len(targets),
                "succeeded": succeeded,
                "failed": len(errors),
                "scoped": bool(scoped),
            },
        )
        return {
            "enabled": bool(enabled),
            "total": len(targets),
            "succeeded": succeeded,
            "failed": len(errors),
            "errors": errors,
        }

    def reset_image_health(self, access_tokens: list[str]) -> dict[str, object]:
        tokens = list(dict.fromkeys(str(token or "").strip() for token in access_tokens if str(token or "").strip()))
        with self._lock:
            known = [self._resolve_access_token_locked(token) for token in tokens if self._resolve_access_token_locked(token) in self._accounts]
            for token in known:
                self._image_scheduler_current.pop(token, None)
                self._image_validation_cache.pop(token, None)
        image_runtime_repository.reset_health(known)
        return {"reset": len(known), "items": self.list_accounts()}

    def find_token_by_account_key(self, account_key: str) -> str:
        """通过 token SHA-256 内部 account_key 找回原始 access_token。"""
        from services.image_runtime_repository import account_health_key
        key = str(account_key or "").strip()
        if not key:
            return ""
        with self._lock:
            for token in self._accounts:
                if account_health_key(token) == key:
                    return token
        return ""

    def fetch_remote_info(
        self,
        access_token: str,
        event: str = "fetch_remote_info",
        defer_invalid_removal: bool = True,
    ) -> dict[str, Any] | None:
        if not access_token:
            raise ValueError("access_token is required")

        active_token = self.refresh_access_token(access_token, event=f"{event}:preflight") or access_token
        try:
            from services.openai_backend_api import InvalidAccessTokenError, OpenAIBackendAPI
            backend = OpenAIBackendAPI(active_token)
            try:
                result = backend.get_user_info()
            finally:
                backend.close()
        except InvalidAccessTokenError as exc:
            refreshed_token = self.refresh_access_token(active_token, force=True, event=f"{event}:invalid_access_token")
            if refreshed_token and refreshed_token != active_token:
                try:
                    backend = OpenAIBackendAPI(refreshed_token)
                    try:
                        result = backend.get_user_info()
                    finally:
                        backend.close()
                except InvalidAccessTokenError as retry_exc:
                    if self._record_invalid_token_seen(
                        refreshed_token,
                        event,
                        str(retry_exc),
                        defer_invalid_removal=defer_invalid_removal,
                    ):
                        self.remove_invalid_token(refreshed_token, event)
                    raise
                active_token = refreshed_token
            else:
                if self._record_invalid_token_seen(
                    active_token,
                    event,
                    str(exc),
                    defer_invalid_removal=defer_invalid_removal,
                ):
                    self.remove_invalid_token(active_token, event)
                raise
        self._record_refresh_success(active_token)
        # 若账号仍处于文件上传限流冷却期内，保留「限流」状态与恢复时间，避免周期刷新误把账号恢复为正常
        existing = self.get_account(active_token) or {}
        upload_limited_until = self._parse_time(existing.get("upload_limited_until"))
        now_dt = datetime.now(timezone.utc)
        if upload_limited_until is not None:
            if upload_limited_until > now_dt:
                result = dict(result)
                result["status"] = "限流"
                result["upload_limited_until"] = existing.get("upload_limited_until")
                if existing.get("upload_limit_reason"):
                    result["upload_limit_reason"] = existing.get("upload_limit_reason")
                remote_restore = self._parse_time(result.get("restore_at"))
                if remote_restore is None or upload_limited_until > remote_restore:
                    result["restore_at"] = existing.get("upload_limited_until")
            else:
                result = dict(result)
                result["upload_limited_until"] = None
                result["upload_limit_reason"] = None
        return self.update_account(active_token, result)

    # ---- 刷新进度追踪 ----

    def init_refresh_progress(self, progress_id: str, total: int) -> None:
        """初始化刷新进度记录。"""
        with self._refresh_progress_lock:
            self._refresh_progress[progress_id] = {
                "total": total,
                "processed": 0,
                "done": False,
                "error": None,
                "status_counts": {"正常": 0, "限流": 0, "异常": 0, "禁用": 0},
                "total_quota": 0,
            }

    def update_refresh_progress(self, progress_id: str, token: str) -> None:
        """刷新单个账号后，更新进度计数。"""
        account = self.get_account(token)
        status = str(account.get("status") or "正常").strip() if account else "正常"
        quota = max(0, int(account.get("quota") or 0)) if account else 0

        with self._refresh_progress_lock:
            progress = self._refresh_progress.get(progress_id)
            if progress is None:
                return
            progress["processed"] += 1
            progress["status_counts"][status] = progress["status_counts"].get(status, 0) + 1
            progress["total_quota"] += quota

    def finish_refresh_progress(self, progress_id: str, result: dict | None = None, error: str | None = None) -> None:
        """标记刷新完成。"""
        with self._refresh_progress_lock:
            progress = self._refresh_progress.get(progress_id)
            if progress is None:
                return
            progress["done"] = True
            progress["result"] = result
            if error:
                progress["error"] = error

    def get_refresh_progress(self, progress_id: str) -> dict | None:
        """查询刷新进度。"""
        with self._refresh_progress_lock:
            progress = self._refresh_progress.get(progress_id)
            return dict(progress) if progress else None

    def clean_refresh_progress(self, progress_id: str) -> None:
        """清理过期进度记录。"""
        with self._refresh_progress_lock:
            self._refresh_progress.pop(progress_id, None)

    # ---- 重新登录进度追踪 ----

    def init_relogin_progress(self, progress_id: str, total: int) -> None:
        """初始化重新登录进度记录。"""
        with self._relogin_progress_lock:
            self._relogin_progress[progress_id] = {
                "total": total,
                "processed": 0,
                "done": False,
                "error": None,
                "results": [],
            }

    def update_relogin_progress(self, progress_id: str, token: str, status: str, error: str | None = None) -> None:
        """更新单个重新登录进度。当所有账号处理完毕时自动标记完成。"""
        with self._relogin_progress_lock:
            progress = self._relogin_progress.get(progress_id)
            if progress is None:
                return
            progress["processed"] += 1
            progress["results"].append({
                "token": anonymize_token(token),
                "status": status,
                "error": error,
            })
            if progress["processed"] >= progress["total"]:
                progress["done"] = True

    def finish_relogin_progress(self, progress_id: str, result: dict | None = None, error: str | None = None) -> None:
        """标记重新登录完成。"""
        with self._relogin_progress_lock:
            progress = self._relogin_progress.get(progress_id)
            if progress is None:
                return
            progress["done"] = True
            progress["result"] = result
            if error:
                progress["error"] = error

    def get_relogin_progress(self, progress_id: str) -> dict | None:
        """查询重新登录进度。"""
        with self._relogin_progress_lock:
            progress = self._relogin_progress.get(progress_id)
            return dict(progress) if progress else None

    def clean_relogin_progress(self, progress_id: str) -> None:
        """清理过期进度记录。"""
        with self._relogin_progress_lock:
            self._relogin_progress.pop(progress_id, None)

    def refresh_accounts(
        self,
        access_tokens: list[str],
        progress_id: str | None = None,
        defer_invalid_removal: bool = True,
    ) -> dict[str, Any]:
        access_tokens = list(dict.fromkeys(token for token in access_tokens if token))
        if not access_tokens:
            items = self.list_accounts()
            result = {"refreshed": 0, "errors": [], "items": items, "relogined": 0}
            if progress_id:
                self.finish_refresh_progress(progress_id, result)
            return result

        refreshed = 0
        errors = []
        max_workers = min(10, len(access_tokens))

        if progress_id:
            self.init_refresh_progress(progress_id, len(access_tokens))

        executor = ThreadPoolExecutor(max_workers=max_workers)
        try:
            futures = {
                executor.submit(self.fetch_remote_info, token, "refresh_accounts", defer_invalid_removal): token
                for token in access_tokens
            }
            for future in as_completed(futures):
                token = futures[future]
                try:
                    account = future.result()
                except (KeyboardInterrupt, SystemExit):
                    executor.shutdown(wait=False, cancel_futures=True)
                    raise
                except Exception as exc:
                    error_str = str(exc)
                    # TLS/代理连接错误是网络问题，不计入账号失败
                    from services.protocol.conversation import is_tls_connection_error
                    if not is_tls_connection_error(error_str):
                        errors.append({"token": anonymize_token(token), "error": error_str})
                else:
                    if account is not None:
                        refreshed += 1

                if progress_id:
                    self.update_refresh_progress(progress_id, token)
        except (KeyboardInterrupt, SystemExit):
            if progress_id:
                self.finish_refresh_progress(progress_id, error="cancelled")
            executor.shutdown(wait=False, cancel_futures=True)
            raise
        else:
            executor.shutdown(wait=True, cancel_futures=True)

        # 自动重新登录异常账号（仅当配置开启时）
        relogined = 0
        if config.auto_relogin_after_refresh:
            for token in access_tokens:
                account = self.get_account(token)
                if not account:
                    continue
                status = str(account.get("status") or "").strip()
                if status != "异常":
                    continue
                email = str(account.get("email") or "").strip()
                password = str(account.get("password") or "").strip()
                if not email or not password:
                    continue
                t = Thread(
                    target=self._password_re_login_thread,
                    args=(token, email, password, "auto_relogin_after_refresh"),
                    daemon=True,
                )
                t.start()
                relogined += 1

        result = {
            "refreshed": refreshed,
            "errors": errors,
            "items": self.list_accounts(),
            "relogined": relogined,
        }

        if progress_id:
            self.finish_refresh_progress(progress_id, result)

        return result

    def re_login_accounts(self, access_tokens: list[str], progress_id: str | None = None) -> dict[str, Any]:
        """对选中账号执行密码重新登录流程。

        仅对包含 email + password 的账号有效。
        登录成功后自动将状态设为"正常"。
        """
        access_tokens = list(dict.fromkeys(token for token in access_tokens if token))
        if not access_tokens:
            result = {"relogined": 0, "skipped": 0, "errors": [], "items": self.list_accounts()}
            if progress_id:
                self.finish_relogin_progress(progress_id, result)
            return result

        if progress_id:
            self.init_relogin_progress(progress_id, len(access_tokens))

        relogined = 0
        skipped = 0
        errors = []

        for token in access_tokens:
            account = self.get_account(token)
            if not account:
                errors.append({"token": anonymize_token(token), "error": "账号不存在"})
                if progress_id:
                    self.update_relogin_progress(progress_id, token, "跳过", "账号不存在")
                continue

            email = str(account.get("email") or "").strip()
            password = str(account.get("password") or "").strip()
            if not email or not password:
                skipped += 1
                if progress_id:
                    self.update_relogin_progress(progress_id, token, "跳过", "无邮箱密码")
                continue

            # 在新线程中执行密码重新登录
            t = Thread(
                target=self._password_re_login_thread,
                args=(token, email, password, "manual_relogin", progress_id),
                daemon=True,
            )
            t.start()
            relogined += 1

        result = {
            "relogined": relogined,
            "skipped": skipped,
            "errors": errors,
            "items": self.list_accounts(),
        }
        if progress_id:
            # 如果所有账号都已同步处理完毕（没有启动线程），直接标记完成
            if relogined == 0:
                self.finish_relogin_progress(progress_id, result)
            else:
                # 有线程在运行，等线程结束后再完成
                pass
        return result

    def build_export_items(self, access_tokens: list[str] | None = None) -> list[dict[str, str]]:
        target_tokens = set(token for token in (access_tokens or []) if token)
        with self._lock:
            accounts = [
                dict(item)
                for item in self._accounts.values()
                if not target_tokens or str(item.get("access_token") or "") in target_tokens
            ]

        items: list[dict[str, str]] = []
        for account in accounts:
            access_token = str(account.get("access_token") or "").strip()
            refresh_token = str(account.get("refresh_token") or "").strip()
            id_token = str(account.get("id_token") or "").strip()
            if not access_token or not refresh_token or not id_token:
                continue

            access_payload = self._decode_jwt_payload(access_token)
            id_payload = self._decode_jwt_payload(id_token)
            auth_claim = access_payload.get("https://api.openai.com/auth")
            auth_claim = auth_claim if isinstance(auth_claim, dict) else {}
            profile_claim = access_payload.get("https://api.openai.com/profile")
            profile_claim = profile_claim if isinstance(profile_claim, dict) else {}

            email = (
                str(account.get("email") or "").strip()
                or str(profile_claim.get("email") or "").strip()
                or str(id_payload.get("email") or "").strip()
            )
            account_id = (
                str(account.get("account_id") or "").strip()
                or str(auth_claim.get("chatgpt_account_id") or "").strip()
                or str(account.get("user_id") or "").strip()
            )
            item = {
                "type": str(account.get("export_type") or "codex"),
                "email": email,
                "account_id": account_id,
                "access_token": access_token,
                "refresh_token": refresh_token,
                "id_token": id_token,
                "expired": self._timestamp_to_iso(access_payload.get("exp")),
                "last_refresh": self._timestamp_to_iso(access_payload.get("iat")),
            }
            password = str(account.get("password") or "").strip()
            if password:
                item["password"] = password
            items.append(item)
        return items

    def get_stats(self) -> dict:
        with self._lock:
            items = list(self._accounts.values())
        total = len(items)
        active = sum(1 for a in items if a.get("status") == "正常")
        limited = sum(1 for a in items if a.get("status") == "限流")
        abnormal = sum(1 for a in items if a.get("status") == "异常")
        disabled = sum(1 for a in items if a.get("status") == "禁用")
        total_quota = sum(max(0, int(a.get("quota") or 0)) for a in items if a.get("status") == "正常")
        total_success = sum(int(a.get("success") or 0) for a in items)
        total_fail = sum(int(a.get("fail") or 0) for a in items)
        by_type = {}
        for a in items:
            t = a.get("type", "unknown")
            by_type[t] = by_type.get(t, 0) + 1
        return {
            "total": total,
            "cumulative_total": self._cumulative_total,
            "active": active,
            "limited": limited,
            "abnormal": abnormal,
            "disabled": disabled,
            "total_quota": total_quota,
            "total_success": total_success,
            "total_fail": total_fail,
            "by_type": by_type,
        }

    # ── 代理池绑定 ─────────────────────────────────────────
    # 绑定写在账号的 proxy_id 上：随 token 刷新自然迁移，随账号删除自然消失；
    # 各代理的负载每次从账号实时统计，不单独缓存。锁顺序：先 self._lock，再代理池锁。

    def _pool(self):
        if self._proxy_pool is not None:
            return self._proxy_pool
        from services.proxy_pool_service import proxy_pool

        return proxy_pool

    def _proxy_binding_counts_locked(self) -> dict[str, int]:
        counts: dict[str, int] = {}
        for account in self._accounts.values():
            proxy_id = str(account.get("proxy_id") or "")
            if proxy_id:
                counts[proxy_id] = counts.get(proxy_id, 0) + 1
        return counts

    def proxy_binding_counts(self) -> dict[str, int]:
        with self._lock:
            return self._proxy_binding_counts_locked()

    def proxy_binding_snapshot(self) -> list[dict[str, str]]:
        """代理池页面统计用：每个账号的 proxy_id 与稳定标识字段。"""
        with self._lock:
            return [
                {
                    "proxy_id": str(account.get("proxy_id") or ""),
                    "user_id": str(account.get("user_id") or ""),
                    "email": str(account.get("email") or ""),
                    "access_token": str(account.get("access_token") or ""),
                }
                for account in self._accounts.values()
            ]

    def _assign_proxy_locked(self, account: dict, counts: dict[str, int]) -> str:
        proxy_id = self._pool().pick_least_loaded(counts)
        if proxy_id:
            account["proxy_id"] = proxy_id
            counts[proxy_id] = counts.get(proxy_id, 0) + 1
        return proxy_id

    @staticmethod
    def _convert_payload_proxy(payload: dict, pool, pool_enabled: bool) -> None:
        """导入数据里的代理字段：外来/失效的 proxy_id 丢弃；池开启时 proxy 字符串转成池条目。"""
        incoming_id = str(payload.get("proxy_id") or "").strip()
        if incoming_id and not pool.has_entry(incoming_id):
            payload.pop("proxy_id", None)
        legacy = str(payload.get("proxy") or "").strip()
        if pool_enabled and legacy:
            proxy_id = pool.ensure_entry(legacy, source="import")
            if proxy_id:
                payload["proxy_id"] = proxy_id
                payload["proxy"] = ""

    def ensure_proxy_binding(self, access_token: str) -> str:
        """池开启时保证账号有一个有效绑定，返回 proxy_id；池关闭或池里没有可用代理返回空串。

        检查与写入在同一把锁里完成，并发的首个请求不会重复分配。
        """
        pool = self._pool()
        if not access_token or not pool.is_enabled():
            return ""
        with self._lock:
            token = self._resolve_access_token_locked(access_token)
            account = self._accounts.get(token)
            if account is None:
                return ""
            current = str(account.get("proxy_id") or "")
            if current and pool.has_entry(current):
                return current
            proxy_id = self._assign_proxy_locked(account, self._proxy_binding_counts_locked())
            if proxy_id:
                self._save_accounts()
        if proxy_id:
            log_service.add(LOG_TYPE_ACCOUNT, "账号绑定代理", {"token": anonymize_token(token), "proxy_id": proxy_id})
        return proxy_id

    def bind_unbound_accounts(self) -> int:
        """给未绑定（或绑定悬空）的账号分配代理；已有绑定一律不动。"""
        pool = self._pool()
        if not pool.is_enabled():
            return 0
        assigned = 0
        with self._lock:
            counts = self._proxy_binding_counts_locked()
            for account in self._accounts.values():
                current = str(account.get("proxy_id") or "")
                if current and pool.has_entry(current):
                    continue
                if self._assign_proxy_locked(account, counts):
                    assigned += 1
            if assigned:
                self._save_accounts()
        if assigned:
            log_service.add(LOG_TYPE_ACCOUNT, f"为 {assigned} 个账号分配代理", {"assigned": assigned})
        return assigned

    def reassign_proxy_bindings(self, old_proxy_id: str) -> int:
        """代理被删除后，把绑在它上面的账号逐个改绑到当前最少的代理；池里没有可用代理时清空绑定。"""
        old_proxy_id = str(old_proxy_id or "").strip()
        if not old_proxy_id:
            return 0
        with self._lock:
            targets = [account for account in self._accounts.values() if account.get("proxy_id") == old_proxy_id]
            if not targets:
                return 0
            counts = self._proxy_binding_counts_locked()
            counts.pop(old_proxy_id, None)
            for account in targets:
                account["proxy_id"] = ""
                self._assign_proxy_locked(account, counts)
            self._save_accounts()
        log_service.add(LOG_TYPE_ACCOUNT, f"代理删除，改绑 {len(targets)} 个账号",
                        {"proxy_id": old_proxy_id, "reassigned": len(targets)})
        return len(targets)

    def migrate_legacy_account_proxies(self) -> dict[str, int]:
        """把账号上手填的 proxy 迁进代理池：按规范化 URL 去重成池条目，写 proxy_id 并清空旧字段。"""
        pool = self._pool()
        before = {entry["id"] for entry in pool.list_entries()}
        migrated = 0
        with self._lock:
            for account in self._accounts.values():
                legacy = str(account.get("proxy") or "").strip()
                if not legacy:
                    continue
                proxy_id = pool.ensure_entry(legacy, source="legacy_account")
                if not proxy_id:
                    continue
                account["proxy_id"] = proxy_id
                account["proxy"] = ""
                migrated += 1
            if migrated:
                self._save_accounts()
        created = len({entry["id"] for entry in pool.list_entries()} - before)
        pool.mark_legacy_migrated()
        if migrated:
            log_service.add(LOG_TYPE_ACCOUNT, f"账号代理迁入代理池：{migrated} 个账号，新建 {created} 个代理",
                            {"migrated": migrated, "created": created})
        return {"migrated": migrated, "created": created}

    def activate_proxy_pool(self) -> dict[str, Any]:
        """池开启（或启动时已开启）：迁移旧账号代理，再给未绑定账号分配。"""
        if not self._pool().is_enabled():
            return {"migration": {"migrated": 0, "created": 0}, "assigned": 0}
        migration = self.migrate_legacy_account_proxies()
        return {"migration": migration, "assigned": self.bind_unbound_accounts()}

    def normalize_proxy_updates(self, updates: dict) -> dict:
        """账号编辑的代理字段：proxy_id 必须是现有池条目；池开启时 proxy 字符串转成池条目。

        池开启时 proxy == "" 视为未修改（编辑框总会带上这个字段）。
        """
        updates = dict(updates)
        pool = self._pool()
        if "proxy_id" in updates:
            proxy_id = str(updates.get("proxy_id") or "").strip()
            if not proxy_id:
                updates.pop("proxy_id")
            elif not pool.has_entry(proxy_id):
                raise ValueError("代理不存在")
            else:
                updates["proxy_id"] = proxy_id
        if "proxy" in updates and pool.is_enabled():
            legacy = str(updates.pop("proxy") or "").strip()
            if legacy and "proxy_id" not in updates:
                proxy_id = pool.ensure_entry(legacy, source="manual")
                if not proxy_id:
                    raise ValueError("无效的代理地址")
                updates["proxy_id"] = proxy_id
                updates["proxy"] = ""
        return updates

    def account_health(self) -> dict:
        stats = self.get_stats()
        return {
            "healthy": stats["active"] > 0,
            "status": "ok" if stats["active"] > 0 else "degraded",
            **stats,
        }


account_service = AccountService(config.get_storage_backend())


def _bind_account_for_proxy_profile(account: dict) -> str:
    return account_service.ensure_proxy_binding(str((account or {}).get("access_token") or ""))


def _register_proxy_binder() -> None:
    from services.proxy_service import proxy_settings

    proxy_settings.set_account_binder(_bind_account_for_proxy_profile)


_register_proxy_binder()
