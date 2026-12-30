from __future__ import annotations

import base64
import json
import unittest
from types import SimpleNamespace
from typing import Any
from unittest.mock import MagicMock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.accounts import create_router
from services.account_service import AccountService
from services.openai_backend_api import OpenAIBackendAPI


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


def make_jwt(payload: dict[str, Any]) -> str:
    def encode(value: dict[str, Any]) -> str:
        raw = json.dumps(value, separators=(",", ":")).encode("utf-8")
        return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")

    return f'{encode({"alg": "none", "typ": "JWT"})}.{encode(payload)}.sig'


def make_resp(status_code: int, body: dict[str, Any] | str = ""):
    if isinstance(body, dict):
        text = json.dumps(body)
        json_val = body
    else:
        text = body
        json_val = {}
    return SimpleNamespace(status_code=status_code, text=text, json=lambda: json_val)


class OpenAIBackendMemoryTests(unittest.TestCase):
    def _make_backend(self, account_id: str = "acct-uuid-123") -> OpenAIBackendAPI:
        backend = OpenAIBackendAPI.__new__(OpenAIBackendAPI)
        backend.access_token = make_jwt({"https://api.openai.com/auth": {"chatgpt_account_id": account_id}})
        backend.base_url = "https://chatgpt.com"
        backend.session = SimpleNamespace(headers={"Authorization": f"Bearer {backend.access_token}"})
        return backend

    def test_get_memory_settings_reads_m3m_and_passes_account_id_header(self) -> None:
        backend = self._make_backend("acct-abc")
        fetch_mock = MagicMock(
            return_value=make_resp(200, {"settings": {"m3m": False, "sunshine": False, "moonshine": False}})
        )
        backend._fetch = fetch_mock

        res = backend.get_memory_settings()
        self.assertFalse(res["memory_enabled"])
        self.assertFalse(res["m3m"])
        headers = fetch_mock.call_args.kwargs["headers"]
        self.assertEqual(headers["ChatGPT-Account-Id"], "acct-abc")
        self.assertTrue(fetch_mock.call_args.args[1].endswith("/backend-api/settings/user"))

    def test_set_memory_enabled_calls_patch_m3m(self) -> None:
        backend = self._make_backend("acct-xyz")
        fetch_mock = MagicMock(return_value=make_resp(200, {"m3m": False}))
        backend._fetch = fetch_mock

        res = backend.set_memory_enabled(False)
        self.assertFalse(res["memory_enabled"])
        self.assertEqual(res["feature"], "m3m")
        self.assertEqual(fetch_mock.call_args.args[0], "patch")
        self.assertEqual(
            fetch_mock.call_args.args[1],
            "https://chatgpt.com/backend-api/settings/account_user_setting?feature=m3m&value=false",
        )
        self.assertEqual(fetch_mock.call_args.kwargs["headers"]["ChatGPT-Account-Id"], "acct-xyz")

    def test_set_memory_enabled_falls_back_to_sunshine_and_moonshine(self) -> None:
        backend = self._make_backend("acct-old")
        fetch_mock = MagicMock(
            side_effect=[
                make_resp(404, {"detail": "unknown feature"}),
                make_resp(200, {"sunshine": True}),
                make_resp(200, {"moonshine": True}),
            ]
        )
        backend._fetch = fetch_mock

        res = backend.set_memory_enabled(True)
        self.assertTrue(res["memory_enabled"])
        self.assertEqual(res["feature"], "sunshine+moonshine")
        self.assertEqual(fetch_mock.call_count, 3)
        self.assertIn("feature=sunshine&value=true", fetch_mock.call_args_list[1].args[1])
        self.assertIn("feature=moonshine&value=true", fetch_mock.call_args_list[2].args[1])


class AccountMemoryServiceAndApiTests(unittest.TestCase):
    def test_set_accounts_memory_batch_and_all(self) -> None:
        storage = MemoryStorage([
            {"access_token": "tok-1", "email": "a@example.com", "status": "正常", "quota": 25},
            {"access_token": "tok-2", "email": "b@example.com", "status": "限流", "quota": 0},
            {"access_token": "tok-dis", "email": "dis@example.com", "status": "禁用", "quota": 0},
        ])
        svc = AccountService(storage)

        class FakeBackend:
            def __init__(self, token: str):
                self.token = token

            def set_memory_enabled(self, enabled: bool):
                return {"memory_enabled": enabled, "feature": "m3m"}

            def close(self) -> None:
                pass

        with (
            patch("services.openai_backend_api.OpenAIBackendAPI", FakeBackend),
            patch("services.account_service.log_service"),
        ):
            # 全量关闭：自动跳过禁用账号，更新 tok-1 和 tok-2
            res_all = svc.set_accounts_memory(False)
            self.assertEqual(res_all["total"], 2)
            self.assertEqual(res_all["succeeded"], 2)
            self.assertEqual(res_all["failed"], 0)
            self.assertIs(svc.get_account("tok-1")["memory_enabled"], False)
            self.assertIs(svc.get_account("tok-2")["memory_enabled"], False)
            self.assertIsNone(svc.get_account("tok-dis")["memory_enabled"])

            # 定向开启单个账号
            res_one = svc.set_accounts_memory(True, ["tok-1"])
            self.assertEqual(res_one["total"], 1)
            self.assertEqual(res_one["succeeded"], 1)
            self.assertIs(svc.get_account("tok-1")["memory_enabled"], True)
            self.assertIs(svc.get_account("tok-2")["memory_enabled"], False)

    def test_memory_api_endpoint(self) -> None:
        app = FastAPI()
        app.include_router(create_router())
        client = TestClient(app)

        expected = {"enabled": False, "total": 2, "succeeded": 2, "failed": 0, "errors": []}
        with (
            patch("api.accounts.require_admin", return_value=None),
            patch("api.accounts.account_service.set_accounts_memory", return_value=expected) as mock_fn,
        ):
            r = client.post("/api/accounts/memory", json={"enabled": False, "access_tokens": ["t1", "t2"]})
            self.assertEqual(r.status_code, 200)
            self.assertEqual(r.json(), expected)
            mock_fn.assert_called_once_with(False, ["t1", "t2"])


if __name__ == "__main__":
    unittest.main()
