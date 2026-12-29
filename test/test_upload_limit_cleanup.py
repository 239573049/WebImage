from __future__ import annotations

import base64
import io
import json
import unittest
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from typing import Any
from unittest.mock import MagicMock, patch

from PIL import Image

from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.accounts import create_router
from services.account_service import AccountService
from services.openai_backend_api import (
    OpenAIBackendAPI,
    UploadLimitExceededError,
    _UPLOAD_CACHE,
    _UPLOAD_CACHE_LOCK,
    clear_upload_cache_for_account,
    get_upload_cache_counts,
    is_upload_limit_error,
    parse_upload_limit_retry_after_secs,
)
from services.image_runtime_repository import account_health_key
from services.protocol import conversation


class MemoryStorage:
    def __init__(self, accounts: list[dict[str, Any]] | None = None) -> None:
        self.accounts = list(accounts or [])

    def load_accounts(self) -> list[dict[str, Any]]:
        return list(self.accounts)

    def save_accounts(self, accounts: list[dict[str, Any]]) -> None:
        self.accounts = list(accounts)

    def load_auth_keys(self) -> list[dict[str, Any]]:
        return []

    def save_auth_keys(self, auth_keys: list[dict[str, Any]]) -> None:
        pass

    def health_check(self) -> dict[str, Any]:
        return {"ok": True}

    def get_backend_info(self) -> dict[str, Any]:
        return {"type": "memory"}


def _tiny_png_b64() -> str:
    buf = io.BytesIO()
    Image.new("RGB", (4, 4), color=(255, 0, 0)).save(buf, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


EXACT_429_BODY = {
    "detail": {
        "code": "throttled",
        "error_code": "throttled",
        "message": "你已达到文件上传上限。请13小时 内重试。",
        "type": "throttled",
        "reason": "upload_protection_limit_exceeded",
    }
}


class UploadLimitParsingTests(unittest.TestCase):
    def test_parses_chinese_and_english_durations(self) -> None:
        self.assertEqual(
            parse_upload_limit_retry_after_secs("你已达到文件上传上限。请13小时 内重试。"),
            13 * 3600,
        )
        self.assertEqual(
            parse_upload_limit_retry_after_secs("请1小时30分钟后重试"),
            5400,
        )
        self.assertEqual(
            parse_upload_limit_retry_after_secs("You have reached the file upload limit. Try again in 13 hours."),
            13 * 3600,
        )
        self.assertEqual(
            parse_upload_limit_retry_after_secs("", headers={"Retry-After": "7200"}),
            7200,
        )

    def test_is_upload_limit_error_matches_exact_payload(self) -> None:
        err_text = f"/backend-api/files failed: status=429, body={json.dumps(EXACT_429_BODY, ensure_ascii=False)}"
        self.assertTrue(is_upload_limit_error(err_text))
        self.assertTrue(is_upload_limit_error(UploadLimitExceededError(err_text)))
        self.assertFalse(is_upload_limit_error("some unrelated 500 error"))

    def test_upload_image_raises_upload_limit_without_same_account_retry(self) -> None:
        backend = OpenAIBackendAPI.__new__(OpenAIBackendAPI)
        backend.access_token = "tok-upload-429"
        backend.base_url = "https://chatgpt.com"
        backend.user_agent = "Mozilla/5.0"
        backend._headers = lambda path, extra=None: {}
        resp = SimpleNamespace(
            status_code=429,
            text=json.dumps(EXACT_429_BODY, ensure_ascii=False),
            headers={},
            json=lambda: EXACT_429_BODY,
        )
        fetch_mock = MagicMock(return_value=resp)
        backend._fetch = fetch_mock

        with self.assertRaises(UploadLimitExceededError) as ctx:
            backend._upload_image(_tiny_png_b64(), "ref.png")

        # 触发上传上限时必须立即抛出，不重复重试同一账号
        self.assertEqual(fetch_mock.call_count, 1)
        self.assertEqual(ctx.exception.status_code, 429)
        self.assertEqual(ctx.exception.reason, "upload_protection_limit_exceeded")
        self.assertEqual(ctx.exception.retry_after_secs, 13 * 3600)
        self.assertTrue(bool(ctx.exception.restore_at))


class UploadLimitAccountCleanupTests(unittest.TestCase):
    def _make_service(self) -> AccountService:
        return AccountService(
            MemoryStorage([
                {
                    "access_token": "tok-1",
                    "email": "u1@example.com",
                    "status": "正常",
                    "quota": 25,
                    "type": "free",
                }
            ])
        )

    def test_auto_remove_enabled_deletes_account_and_clears_upload_cache(self) -> None:
        service = self._make_service()
        cache_key = (account_health_key("tok-1"), "sha256-sample")
        with _UPLOAD_CACHE_LOCK:
            _UPLOAD_CACHE[cache_key] = (9999999999.0, {"file_id": "file-1"})

        fake_config = SimpleNamespace(
            auto_remove_upload_limited_accounts=True,
            auto_remove_rate_limited_accounts=False,
        )
        with (
            patch("services.account_service.config", fake_config),
            patch("services.account_service.image_runtime_repository") as repo_mock,
            patch("services.account_service.log_service") as log_mock,
        ):
            res = service.handle_upload_limit_exceeded(
                "tok-1",
                "image_stream",
                error=json.dumps(EXACT_429_BODY, ensure_ascii=False),
                retry_after_secs=13 * 3600,
            )

        self.assertTrue(res["removed"])
        self.assertIsNone(service.get_account("tok-1"))
        repo_mock.reset_health.assert_called_once_with(["tok-1"])
        with _UPLOAD_CACHE_LOCK:
            self.assertNotIn(cache_key, _UPLOAD_CACHE)
        self.assertTrue(any("自动清理上传限流账号" in str(c.args) for c in log_mock.add.call_args_list))

    def test_auto_remove_disabled_marks_limited_and_preserves_cooldown_across_refresh(self) -> None:
        service = self._make_service()
        fake_config = SimpleNamespace(
            auto_remove_upload_limited_accounts=False,
            auto_remove_rate_limited_accounts=False,
        )
        with (
            patch("services.account_service.config", fake_config),
            patch("services.account_service.image_runtime_repository") as repo_mock,
            patch("services.account_service.log_service"),
        ):
            res = service.handle_upload_limit_exceeded(
                "tok-1",
                "image_stream",
                error="你已达到文件上传上限。请13小时 内重试。",
            )

        self.assertFalse(res["removed"])
        self.assertEqual(res["status"], "限流")
        acc = service.get_account("tok-1")
        assert acc is not None
        self.assertEqual(acc["status"], "限流")
        self.assertTrue(bool(acc["upload_limited_until"]))
        self.assertEqual(acc["restore_at"], acc["upload_limited_until"])
        repo_mock.record_health_result.assert_called_once()
        self.assertEqual(repo_mock.record_health_result.call_args.kwargs["failure_kind"], "rate_limit")

        # 冷却期内周期刷新返回 quota=25 / status=正常 时，不能覆盖上传限流状态
        fake_backend = MagicMock()
        fake_backend.get_user_info.return_value = {
            "email": "u1@example.com",
            "user_id": "user-1",
            "type": "free",
            "quota": 25,
            "limits_progress": [],
            "default_model_slug": "auto",
            "restore_at": None,
            "status": "正常",
        }
        with (
            patch("services.account_service.config", fake_config),
            patch("services.openai_backend_api.OpenAIBackendAPI", return_value=fake_backend),
            patch("services.account_service.log_service"),
        ):
            refreshed = service.fetch_remote_info("tok-1", "refresh_accounts")

        assert refreshed is not None
        self.assertEqual(refreshed["status"], "限流")
        self.assertEqual(refreshed["upload_limited_until"], acc["upload_limited_until"])

        # 冷却期结束后刷新应自动恢复正常并清空 upload_limited_until
        past_iso = (datetime.now(timezone.utc) - timedelta(minutes=5)).isoformat()
        service.update_account("tok-1", {"upload_limited_until": past_iso}, quiet=True)
        with (
            patch("services.account_service.config", fake_config),
            patch("services.openai_backend_api.OpenAIBackendAPI", return_value=fake_backend),
            patch("services.account_service.log_service"),
        ):
            recovered = service.fetch_remote_info("tok-1", "refresh_accounts")

        assert recovered is not None
        self.assertEqual(recovered["status"], "正常")
        self.assertIsNone(recovered["upload_limited_until"])

    def test_clear_upload_cache_only_evicts_target_account(self) -> None:
        k1 = (account_health_key("tok-a"), "h1")
        k2 = (account_health_key("tok-b"), "h2")
        with _UPLOAD_CACHE_LOCK:
            _UPLOAD_CACHE[k1] = (1.0, {"file_id": "f1"})
            _UPLOAD_CACHE[k2] = (1.0, {"file_id": "f2"})
        try:
            removed = clear_upload_cache_for_account("tok-a")
            self.assertEqual(removed, 1)
            with _UPLOAD_CACHE_LOCK:
                self.assertNotIn(k1, _UPLOAD_CACHE)
                self.assertIn(k2, _UPLOAD_CACHE)
        finally:
            with _UPLOAD_CACHE_LOCK:
                _UPLOAD_CACHE.pop(k1, None)
                _UPLOAD_CACHE.pop(k2, None)


class UploadLimitFailoverTests(unittest.TestCase):
    def test_generate_single_image_cleans_up_and_switches_account_on_upload_limit(self) -> None:
        picked = iter(["tok-limited", "tok-healthy"])
        fake_account_service = MagicMock()
        fake_account_service.get_available_access_token.side_effect = lambda **kwargs: next(picked)
        fake_account_service.get_account.side_effect = lambda tok: {"email": f"{tok}@example.com"}
        fake_account_service.handle_upload_limit_exceeded.return_value = {
            "removed": True,
            "status": "已移除",
            "restore_at": "2026-12-30T00:00:00+00:00",
        }

        expected_output = conversation.ImageOutput(
            kind="result",
            model="gpt-image-2",
            index=1,
            total=1,
            data=[{"url": "https://example.com/ok.png"}],
            conversation_id="conv-2",
        )

        def fake_stream(backend, req, index, total):
            if backend.access_token == "tok-limited":
                raise UploadLimitExceededError(
                    "/backend-api/files failed: status=429",
                    retry_after_secs=13 * 3600,
                    restore_at="2026-12-30T00:00:00+00:00",
                )
            yield expected_output

        class DummyBackend:
            def __init__(self, access_token: str = ""):
                self.access_token = access_token
                self.progress_callback = None

            def close(self) -> None:
                pass

        req = conversation.ConversationRequest(prompt="edit image", model="gpt-image-2", images=[_tiny_png_b64()])
        with (
            patch.object(conversation, "account_service", fake_account_service),
            patch.object(conversation, "OpenAIBackendAPI", DummyBackend),
            patch.object(conversation, "stream_image_outputs", side_effect=fake_stream),
            patch.object(conversation, "_remove_image_conversation_later"),
        ):
            outputs = conversation._generate_single_image(req, 1, 1)

        self.assertEqual(len(outputs), 1)
        self.assertEqual(outputs[0].data[0]["url"], "https://example.com/ok.png")
        fake_account_service.handle_upload_limit_exceeded.assert_called_once()
        self.assertEqual(fake_account_service.handle_upload_limit_exceeded.call_args.args[0], "tok-limited")
        # 第二次取号时排除已触发上传限流的 token
        second_call_kwargs = fake_account_service.get_available_access_token.call_args_list[1].kwargs
        self.assertEqual(second_call_kwargs["excluded_tokens"], {"tok-limited"})
        fake_account_service.mark_image_result.assert_called_once()
        self.assertEqual(fake_account_service.mark_image_result.call_args.args[0], "tok-healthy")
        self.assertIs(fake_account_service.mark_image_result.call_args.args[1], True)


class AccountListUploadLimitAndCleanupTests(unittest.TestCase):
    def _make_pool_service(self) -> AccountService:
        future_iso = (datetime.now(timezone.utc) + timedelta(hours=13)).isoformat()
        return AccountService(
            MemoryStorage([
                {
                    "access_token": "tok-upload-1",
                    "email": "up1@example.com",
                    "status": "限流",
                    "quota": 25,
                    "type": "free",
                    "upload_limited_until": future_iso,
                    "upload_limit_reason": "你已达到文件上传上限。请13小时 内重试。",
                    "restore_at": future_iso,
                },
                {
                    "access_token": "tok-upload-2",
                    "email": "up2@example.com",
                    "status": "限流",
                    "quota": 20,
                    "type": "free",
                    "upload_limited_until": future_iso,
                    "upload_limit_reason": "upload_protection_limit_exceeded",
                    "restore_at": future_iso,
                },
                {
                    "access_token": "tok-quota-0",
                    "email": "quota0@example.com",
                    "status": "限流",
                    "quota": 0,
                    "type": "Plus",
                },
                {
                    "access_token": "tok-abn",
                    "email": "abn@example.com",
                    "status": "异常",
                    "quota": 0,
                    "type": "free",
                },
                {
                    "access_token": "tok-ok",
                    "email": "ok@example.com",
                    "status": "正常",
                    "quota": 25,
                    "type": "Plus",
                },
            ])
        )

    def test_list_accounts_page_exposes_upload_limit_fields_counts_and_filter(self) -> None:
        service = self._make_pool_service()
        cache_key = (account_health_key("tok-upload-1"), "sha-1")
        with _UPLOAD_CACHE_LOCK:
            _UPLOAD_CACHE[cache_key] = (datetime.now(timezone.utc).timestamp(), {"file_id": "f1"})
        try:
            page = service.list_accounts_page(page=1, page_size=20, status="upload_limited")
            self.assertEqual(page["total"], 2)
            self.assertEqual(page["summary"]["upload_limited"], 2)
            self.assertGreaterEqual(page["summary"]["upload_cache_entries"], 1)
            self.assertEqual(page["status_counts"]["upload_limited"], 2)
            self.assertEqual(page["status_counts"]["限流"], 3)

            by_token = {item["access_token"]: item for item in page["items"]}
            self.assertTrue(by_token["tok-upload-1"]["upload_limited"])
            self.assertEqual(by_token["tok-upload-1"]["upload_limit_reason"], "你已达到文件上传上限。请13小时 内重试。")
            self.assertEqual(by_token["tok-upload-1"]["upload_cache_count"], 1)
            self.assertEqual(by_token["tok-upload-2"]["upload_cache_count"], 0)
            self.assertIn(account_health_key("tok-upload-1"), get_upload_cache_counts())
        finally:
            with _UPLOAD_CACHE_LOCK:
                _UPLOAD_CACHE.pop(cache_key, None)

    def test_batch_and_one_click_cleanup_modes(self) -> None:
        service = self._make_pool_service()
        k1 = (account_health_key("tok-upload-1"), "sha-1")
        k2 = (account_health_key("tok-ok"), "sha-2")
        with _UPLOAD_CACHE_LOCK:
            _UPLOAD_CACHE[k1] = (datetime.now(timezone.utc).timestamp(), {"file_id": "f1"})
            _UPLOAD_CACHE[k2] = (datetime.now(timezone.utc).timestamp(), {"file_id": "f2"})

        try:
            with (
                patch("services.account_service.image_runtime_repository") as repo_mock,
                patch("services.account_service.log_service"),
            ):
                # 1. 批量重置选中账号的上传冷却与缓存（仅作用于 tok-upload-1）
                res_clear = service.cleanup_accounts("clear_upload_limit", ["tok-upload-1"])
                self.assertEqual(res_clear["cleared"], 1)
                self.assertEqual(res_clear["cache_cleared"], 1)
                acc1 = service.get_account("tok-upload-1")
                assert acc1 is not None
                self.assertEqual(acc1["status"], "正常")
                self.assertIsNone(acc1["upload_limited_until"])
                self.assertIsNone(acc1["upload_limit_reason"])
                self.assertIsNone(acc1["restore_at"])
                repo_mock.reset_health.assert_called_with(["tok-upload-1"])

                # 2. 一键移除剩余上传限流账号（仅移除 tok-upload-2，不影响 tok-quota-0）
                res_rem_up = service.cleanup_accounts("remove_upload_limited")
                self.assertEqual(res_rem_up["removed"], 1)
                self.assertIsNone(service.get_account("tok-upload-2"))
                self.assertIsNotNone(service.get_account("tok-quota-0"))

                # 3. 一键移除全部限流账号（移除 tok-quota-0）
                res_rem_lim = service.cleanup_accounts("remove_rate_limited")
                self.assertEqual(res_rem_lim["removed"], 1)
                self.assertIsNone(service.get_account("tok-quota-0"))

                # 4. 一键移除全部异常账号（移除 tok-abn）
                res_rem_abn = service.cleanup_accounts("remove_abnormal")
                self.assertEqual(res_rem_abn["removed"], 1)
                self.assertIsNone(service.get_account("tok-abn"))

                # 5. 一键清空全部上传缓存（清掉 k2）
                res_cache = service.cleanup_accounts("clear_upload_cache")
                self.assertGreaterEqual(res_cache["cache_cleared"], 1)
                with _UPLOAD_CACHE_LOCK:
                    self.assertNotIn(k2, _UPLOAD_CACHE)
        finally:
            with _UPLOAD_CACHE_LOCK:
                _UPLOAD_CACHE.pop(k1, None)
                _UPLOAD_CACHE.pop(k2, None)

    def test_cleanup_api_endpoint(self) -> None:
        app = FastAPI()
        app.include_router(create_router())
        client = TestClient(app)

        expected = {
            "mode": "remove_upload_limited",
            "affected": 2,
            "removed": 2,
            "cleared": 0,
            "cache_cleared": 3,
        }
        with (
            patch("api.accounts.require_admin", return_value=None),
            patch("api.accounts.account_service.cleanup_accounts", return_value=expected) as mock_cleanup,
        ):
            r = client.post("/api/accounts/cleanup", json={"mode": "remove_upload_limited", "access_tokens": ["t1", "t2"]})
            self.assertEqual(r.status_code, 200)
            self.assertEqual(r.json(), expected)
            mock_cleanup.assert_called_once_with("remove_upload_limited", ["t1", "t2"])

    def test_legacy_health_last_error_upload_429_is_recognized_and_cleaned(self) -> None:
        """历史遗留账号（无 upload_limited_until，但 health_last_error 记录了 /backend-api/files 429）也能识别并清理。"""
        service = AccountService(
            MemoryStorage([
                {
                    "access_token": "tok-legacy-429",
                    "email": "legacy@icloud.com",
                    "status": "正常",
                    "quota": 4,
                    "type": "free",
                },
                {
                    "access_token": "tok-clean",
                    "email": "clean@icloud.com",
                    "status": "正常",
                    "quota": 24,
                    "type": "free",
                },
            ])
        )
        future_ts = (datetime.now(timezone.utc) + timedelta(hours=5)).timestamp()
        fake_health_map = {
            "tok-legacy-429": {
                "health_score": 78,
                "health_state": "open",
                "health_success_rate": 0.8,
                "health_latency_ms": 0.0,
                "health_consecutive_failures": 1,
                "health_cooldown_until": future_ts,
                "image_assigned": 3,
                "health_last_error": f"/backend-api/files failed: status=429, body={json.dumps(EXACT_429_BODY, ensure_ascii=False)}",
            }
        }
        with (
            patch("services.account_service.image_runtime_repository.get_health_many", return_value=fake_health_map),
            patch("services.account_service.image_runtime_repository.reset_health") as reset_mock,
            patch("services.account_service.log_service"),
        ):
            page = service.list_accounts_page(page=1, page_size=20, status="upload_limited")
            self.assertEqual(page["total"], 1)
            self.assertEqual(page["summary"]["upload_limited"], 1)
            self.assertEqual(page["status_counts"]["upload_limited"], 1)
            item = page["items"][0]
            self.assertEqual(item["access_token"], "tok-legacy-429")
            self.assertTrue(item["upload_limited"])
            self.assertEqual(item["upload_limit_reason"], "你已达到文件上传上限。请13小时 内重试。")
            self.assertTrue(bool(item["upload_limited_until"]))

            # 勾选批量清理或一键清理上传限流时，能准确命中并移除该遗留账号
            res = service.cleanup_accounts("remove_upload_limited", ["tok-legacy-429"])
            self.assertEqual(res["removed"], 1)
            self.assertIsNone(service.get_account("tok-legacy-429"))
            self.assertIsNotNone(service.get_account("tok-clean"))
            reset_mock.assert_called_once_with(["tok-legacy-429"])


if __name__ == "__main__":
    unittest.main()
