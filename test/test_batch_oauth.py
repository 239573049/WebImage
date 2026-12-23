from __future__ import annotations

import base64
import json
import time
import unittest
from types import SimpleNamespace
from typing import Any
from unittest.mock import MagicMock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.accounts import create_router
from services.account_service import AccountService
from services.batch_oauth_service import (
    BatchOAuthService,
    authorize_account,
    parse_batch_auth_lines,
)
from utils.totp import generate_totp, normalize_totp_secret, parse_totp_config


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


def make_response(status_code: int, body: dict[str, Any] | str = "", url: str = "", headers: dict[str, str] | None = None):
    if isinstance(body, dict):
        text = json.dumps(body)
        json_val = body
    else:
        text = body
        json_val = {}
    return SimpleNamespace(
        status_code=status_code,
        text=text,
        url=url,
        headers=headers or {},
        json=lambda: json_val,
    )


class TotpTests(unittest.TestCase):
    def test_rfc6238_sha1_vector(self) -> None:
        # RFC 6238 SHA1 secret "12345678901234567890" -> Base32 "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"
        secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"
        # RFC 6238 test vector at T=59 (step=1): 8-digit=94287082 -> 6-digit=287082
        self.assertEqual(generate_totp(secret, for_time=59), "287082")
        # step_offset +1 at T=29 == T=59
        self.assertEqual(generate_totp(secret, for_time=29, step_offset=1), "287082")

    def test_normalize_and_otpauth_uri(self) -> None:
        self.assertEqual(normalize_totp_secret("  mfrg-gzdf mztw q2lknnwg23tpobyxe43u "), "MFRGGZDFMZTWQ2LKNNWG23TPOBYXE43U")
        uri = "otpauth://totp/OpenAI:user@example.com?secret=JBSWY3DPEHPK3PXP&issuer=OpenAI&digits=6&period=30"
        secret, period, digits, alg = parse_totp_config(uri)
        self.assertEqual((secret, period, digits, alg), ("JBSWY3DPEHPK3PXP", 30, 6, "SHA1"))
        with self.assertRaises(ValueError):
            normalize_totp_secret("NOT_BASE32_$$$")


class BatchAuthParserTests(unittest.TestCase):
    def test_parses_three_col_four_col_and_two_col_lines(self) -> None:
        raw = "\n".join([
            "# header comment",
            "alice@example.com----TestPass123----MFRGGZDFMZTWQ2LKNNWG23TPOBYXE43U",
            "four@example.com----SecretPass----JBSWY3DPEHPK3PXP----old.access.token",
            "two@example.com----OnlyPass",
            "ALICE@EXAMPLE.COM----DupPass----MFRGGZDFMZTWQ2LKNNWG23TPOBYXE43U",
            "malformed_without_sep",
            "bad2fa@example.com----Pass----INVALID$$$",
        ])
        parsed = parse_batch_auth_lines(raw)
        self.assertEqual(len(parsed["entries"]), 3)
        self.assertEqual(len(parsed["duplicates"]), 1)
        self.assertEqual(len(parsed["invalid"]), 2)

        first, second, third = parsed["entries"]
        self.assertEqual(first["email"], "alice@example.com")
        self.assertEqual(first["totp_secret"], "MFRGGZDFMZTWQ2LKNNWG23TPOBYXE43U")
        self.assertFalse(first["has_at"])

        # 4-column input keeps email/password/2fa and marks has_at=True (AT is ignored for auth)
        self.assertEqual(second["email"], "four@example.com")
        self.assertEqual(second["password"], "SecretPass")
        self.assertEqual(second["totp_secret"], "JBSWY3DPEHPK3PXP")
        self.assertTrue(second["has_at"])
        self.assertNotIn("access_token", second)

        self.assertEqual(third["email"], "two@example.com")
        self.assertEqual(third["totp_secret"], "")
        self.assertFalse(third["has_at"])


class AuthorizeAccountFlowTests(unittest.TestCase):
    def test_full_password_plus_totp_mfa_flow(self) -> None:
        at = make_jwt({
            "exp": int(time.time()) + 3600,
            "https://api.openai.com/profile": {"email": "user@example.com"},
            "https://api.openai.com/auth": {"chatgpt_account_id": "acct_123"},
        })
        session = MagicMock()
        session.cookies = MagicMock()
        session.get.return_value = make_response(200, "<html></html>", url="https://auth.openai.com/log-in/password")
        session.post.side_effect = [
            make_response(200, {
                "continue_url": "https://auth.openai.com/mfa-challenge/fac_1",
                "page": {
                    "type": "mfa_challenge",
                    "payload": {
                        "factor_id": "fac_1",
                        "factors": [{"id": "fac_1", "factor_type": "totp"}],
                    },
                },
            }),
            make_response(200, {
                "continue_url": "https://platform.openai.com/auth/callback?code=ac.test.code&state=s1",
                "page": {"type": "external_url", "payload": {"url": "https://platform.openai.com/auth/callback?code=ac.test.code"}},
            }),
            make_response(200, {
                "access_token": at,
                "refresh_token": "rt_fresh_123",
                "id_token": "id_fresh_123",
            }),
        ]

        stages: list[str] = []
        with (
            patch("curl_cffi.requests.Session", return_value=session),
            patch("services.batch_oauth_service.build_sentinel_token", return_value=('{"p":"x"}', "0tok")),
            patch("services.batch_oauth_service._reserve_pool_proxy", return_value=""),
        ):
            res = authorize_account(
                "user@example.com",
                "pw123",
                "MFRGGZDFMZTWQ2LKNNWG23TPOBYXE43U",
                on_stage=stages.append,
            )

        self.assertTrue(res["ok"], res)
        self.assertEqual(res["access_token"], at)
        self.assertEqual(res["refresh_token"], "rt_fresh_123")
        self.assertEqual(res["id_token"], "id_fresh_123")
        self.assertEqual(res["account_id"], "acct_123")
        self.assertIn("校验 2FA 验证码", stages)
        # Verify mfa/verify payload structure
        mfa_call = session.post.call_args_list[1]
        self.assertTrue(mfa_call.args[0].endswith("/api/accounts/mfa/verify"))
        self.assertEqual(mfa_call.kwargs["json"]["id"], "fac_1")
        self.assertEqual(mfa_call.kwargs["json"]["type"], "totp")
        self.assertEqual(len(mfa_call.kwargs["json"]["code"]), 6)

    def test_totp_clock_skew_retry_succeeds_on_adjacent_window(self) -> None:
        at = make_jwt({"exp": int(time.time()) + 3600})
        session = MagicMock()
        session.cookies = MagicMock()
        session.get.return_value = make_response(200, "", url="https://auth.openai.com/log-in/password")
        session.post.side_effect = [
            make_response(200, {
                "page": {
                    "type": "mfa_challenge",
                    "payload": {"factors": [{"id": "fac_2", "factor_type": "totp"}]},
                },
            }),
            # First TOTP rejected with 400
            make_response(400, {"error": {"code": "invalid_code", "message": "Incorrect code"}}),
            # Adjacent window succeeds
            make_response(200, {"continue_url": "https://platform.openai.com/auth/callback?code=ac.retry.ok"}),
            make_response(200, {"access_token": at, "refresh_token": "rt_ok", "id_token": "id_ok"}),
        ]

        with (
            patch("curl_cffi.requests.Session", return_value=session),
            patch("services.batch_oauth_service.build_sentinel_token", return_value=('{"p":"x"}', "")),
            patch("services.batch_oauth_service._reserve_pool_proxy", return_value=""),
        ):
            res = authorize_account("user@example.com", "pw123", "MFRGGZDFMZTWQ2LKNNWG23TPOBYXE43U")

        self.assertTrue(res["ok"], res)
        self.assertEqual(res["refresh_token"], "rt_ok")

    def test_mfa_challenge_without_totp_secret_returns_clear_error(self) -> None:
        session = MagicMock()
        session.cookies = MagicMock()
        session.get.return_value = make_response(200, "", url="https://auth.openai.com/log-in/password")
        session.post.return_value = make_response(200, {
            "page": {
                "type": "mfa_challenge",
                "payload": {"factors": [{"id": "fac_3", "factor_type": "totp"}]},
            },
        })

        with (
            patch("curl_cffi.requests.Session", return_value=session),
            patch("services.batch_oauth_service.build_sentinel_token", return_value=('{"p":"x"}', "")),
            patch("services.batch_oauth_service._reserve_pool_proxy", return_value=""),
        ):
            res = authorize_account("user@example.com", "pw123", "")

        self.assertFalse(res["ok"])
        self.assertEqual(res["error"], "missing_totp_secret")


class BatchOAuthServiceAndApiTests(unittest.TestCase):
    def test_upsert_authorized_account_updates_existing_email_in_place(self) -> None:
        storage = MemoryStorage([
            {
                "access_token": "old_token_1",
                "email": "alice@example.com",
                "status": "异常",
                "type": "Plus",
            }
        ])
        svc = AccountService(storage)

        with patch("services.account_service.log_service"):
            res = svc.upsert_authorized_account({
                "email": "alice@example.com",
                "access_token": "new_token_2",
                "refresh_token": "rt_new_2",
                "id_token": "id_new_2",
                "password": "secret",
                "totp_secret": "MFRGGZDFMZTWQ2LKNNWG23TPOBYXE43U",
                "source_type": "oauth_login",
            })

        self.assertEqual(res["action"], "updated")
        self.assertEqual(res["access_token"], "new_token_2")
        self.assertIsNone(svc._accounts.get("old_token_1"))
        saved = svc.get_account("new_token_2")
        self.assertIsNotNone(saved)
        assert saved is not None
        self.assertEqual(saved["status"], "正常")
        self.assertEqual(saved["refresh_token"], "rt_new_2")
        self.assertEqual(saved["totp_secret"], "MFRGGZDFMZTWQ2LKNNWG23TPOBYXE43U")
        self.assertEqual(saved["password"], "secret")

    def test_batch_job_executes_and_ignores_at_column(self) -> None:
        storage = MemoryStorage()
        acct_svc = AccountService(storage)
        batch_svc = BatchOAuthService(account_service_getter=lambda: acct_svc)

        def fake_authorize(email: str, password: str, totp_secret: str = "", **kwargs):
            return {
                "ok": True,
                "email": email,
                "access_token": f"fresh_at_for_{email}",
                "refresh_token": f"fresh_rt_for_{email}",
                "id_token": f"fresh_id_for_{email}",
                "source_type": "oauth_login",
            }

        def fake_fetch(token: str, event: str, defer_invalid_removal: bool = True):
            acct_svc.update_account(token, {"type": "Plus", "quota": 50}, quiet=True)
            return acct_svc.get_account(token)

        raw_text = "\n".join([
            "a@example.com----passA----MFRGGZDFMZTWQ2LKNNWG23TPOBYXE43U",
            "b@example.com----passB----JBSWY3DPEHPK3PXP----old_ignored_at_value",
        ])

        with (
            patch("services.batch_oauth_service.authorize_account", side_effect=fake_authorize) as mock_auth,
            patch.object(acct_svc, "fetch_remote_info", side_effect=fake_fetch),
            patch("services.batch_oauth_service.log_service"),
            patch("services.account_service.log_service"),
        ):
            job = batch_svc.start_batch(text=raw_text, concurrency=2)
            for _ in range(50):
                cur = batch_svc.get_job(job["job_id"])
                if cur and cur["done"]:
                    break
                time.sleep(0.05)

        final = batch_svc.get_job(job["job_id"])
        assert final is not None
        self.assertTrue(final["done"])
        self.assertEqual(final["succeeded"], 2)
        self.assertEqual(final["failed"], 0)
        self.assertEqual(final["added"], 2)
        self.assertEqual(mock_auth.call_count, 2)
        # Verify old_ignored_at_value was NOT used; fresh OAuth token was stored
        self.assertIsNone(acct_svc.get_account("old_ignored_at_value"))
        b_acc = acct_svc.get_account("fresh_at_for_b@example.com")
        self.assertIsNotNone(b_acc)
        assert b_acc is not None
        self.assertEqual(b_acc["type"], "Plus")
        self.assertEqual(b_acc["quota"], 50)
        self.assertEqual(b_acc["totp_secret"], "JBSWY3DPEHPK3PXP")

    def test_api_endpoints_start_poll_and_cancel(self) -> None:
        app = FastAPI()
        app.include_router(create_router())
        client = TestClient(app)

        fake_job = {
            "job_id": "job_abc",
            "status": "running",
            "done": False,
            "total": 1,
            "processed": 0,
            "succeeded": 0,
            "failed": 0,
            "cancelled": 0,
            "added": 0,
            "updated": 0,
            "invalid": [],
            "duplicates": [],
            "results": [],
        }

        with (
            patch("api.accounts.require_admin", return_value=None),
            patch("api.accounts.batch_oauth_service.start_batch", return_value=fake_job) as mock_start,
            patch("api.accounts.batch_oauth_service.get_job", return_value=fake_job),
            patch("api.accounts.batch_oauth_service.cancel_job", return_value={**fake_job, "status": "cancelled", "done": True}),
        ):
            r1 = client.post("/api/accounts/oauth/batch", json={"text": "a@example.com----p----MFRGGZDFMZTWQ2LKNNWG23TPOBYXE43U", "concurrency": 2})
            self.assertEqual(r1.status_code, 200)
            self.assertEqual(r1.json()["job_id"], "job_abc")
            mock_start.assert_called_once()

            r2 = client.get("/api/accounts/oauth/batch/job_abc")
            self.assertEqual(r2.status_code, 200)
            self.assertEqual(r2.json()["job"]["job_id"], "job_abc")

            r3 = client.post("/api/accounts/oauth/batch/job_abc/cancel")
            self.assertEqual(r3.status_code, 200)
            self.assertTrue(r3.json()["job"]["done"])


if __name__ == "__main__":
    unittest.main()
