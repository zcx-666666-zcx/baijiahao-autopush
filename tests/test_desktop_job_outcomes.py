"""Desktop job state checks against an isolated SQLite database."""

import hashlib
import os
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from threading import Barrier
from unittest.mock import patch

from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

# Importing the application constructs its default engine. Point it at a
# temporary directory even when this file is run from the project root.
_import_dir = tempfile.TemporaryDirectory(prefix="baijiahao-test-import-")
with patch.dict(os.environ, {"DATA_DIR": _import_dir.name, "DATABASE_URL": "sqlite:///:memory:"}):
    from backend import app as api
    from backend.migrations.desktop_job_protocol import VERSION as JOB_VERSION
    from backend.models import (
        Account, AccountDevice, AccountDeviceLink, AccountIdentity, ActiveIdentityLock, Article,
        AuthSession, Base, DesktopInstallation, DesktopJobClosure, Device, Job,
        JobDevice, PublicationIdentityClaim, SchemaMigration, User, now,
    )


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


class DesktopJobOutcomeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="baijiahao-job-test-")
        self.engine = create_engine(
            f"sqlite:///{self.temp.name}/isolated.db", connect_args={"check_same_thread": False}
        )
        Base.metadata.create_all(self.engine)
        self.sessions = sessionmaker(bind=self.engine, expire_on_commit=False)
        self.session_token = "s" * 43
        self.device_token = "d" * 43
        self.challenge = "c" * 43
        self.identity = "a" * 64
        self.job_id = "job-1"
        self.environment = patch.dict(os.environ, {"DESKTOP_PUBLISH_ENABLED": "false", "DESKTOP_MULTI_DEVICE_ENABLED": "false"})
        self.environment.start()

        with self.sessions() as db:
            article = Article(id="article-1", user_id="user-1", title="test", body="body", facts="facts", asset_ids=[])
            article.approval_hash = api.article_hash(article)
            snapshot = {"title": article.title, "body": article.body, "facts": article.facts, "assets": []}
            db.add_all([
                User(id="user-1", username="isolated-user", password_hash="unused"),
                AuthSession(token_hash=digest(self.session_token), user_id="user-1", expires_at=now() + timedelta(hours=1)),
                Device(id="device-1", user_id="user-1", name="test device", token_hash=digest(self.device_token)),
                Account(id="account-1", user_id="user-1", label="test account", active_job_id=self.job_id),
                article,
                AccountIdentity(account_id="account-1", user_id="user-1", identity_kind="baijiahao_id_sha256_v1", identity_value=self.identity),
                AccountDeviceLink(account_id="account-1", device_id="device-1", identity_kind="baijiahao_id_sha256_v1", identity_value=self.identity),
                DesktopInstallation(device_id="device-1", user_id="user-1", installation_id="installation-1", active_account_id="account-1"),
                SchemaMigration(version=api.MULTI_DEVICE_MIGRATION_VERSION),
                SchemaMigration(version=JOB_VERSION),
                Job(id=self.job_id, user_id="user-1", article_id="article-1", account_id="account-1", content_hash=api.publication_hash(article),
                    snapshot=snapshot, status="submitting", scheduled_at=now()),
                JobDevice(job_id=self.job_id, device_id="device-1", identity_kind="baijiahao_id_sha256_v1", identity_value=self.identity),
                DesktopJobClosure(job_id=self.job_id, user_id="user-1", device_id="device-1", challenge_hash=digest(self.challenge)),
                PublicationIdentityClaim(job_id=self.job_id, article_id="article-1", identity_kind="baijiahao_id_sha256_v1",
                                         identity_value=self.identity, content_hash=api.snapshot_content_hash(snapshot)),
                ActiveIdentityLock(job_id=self.job_id, identity_kind="baijiahao_id_sha256_v1", identity_value=self.identity),
            ])
            db.commit()

        def isolated_db():
            with self.sessions() as db:
                yield db

        api.app.dependency_overrides[api.db_session] = isolated_db
        self.client = TestClient(api.app, raise_server_exceptions=False)
        self.headers = {"Authorization": f"Bearer {self.session_token}", "X-Device-Token": self.device_token}

    def tearDown(self):
        self.client.close()
        api.app.dependency_overrides.pop(api.db_session, None)
        api.app.dependency_overrides.pop(api.current_user, None)
        self.environment.stop()
        self.engine.dispose()
        self.temp.cleanup()

    def state(self, url, *, event="e" * 43, evidence="success_url"):
        return self.client.post(f"/api/desktop/jobs/{self.job_id}/state", headers=self.headers, json={
            "event_id": event, "state": "confirmed", "details": {
                "url": url, "publish_confirmed": True, "clicked": True, "evidence": evidence,
            },
        })

    def submit(self):
        return self.client.post(f"/api/desktop/jobs/{self.job_id}/state", headers=self.headers, json={
            "event_id": "t" * 43, "state": "submitting", "details": {
                "observed_identity": {"kind": "baijiahao_id_sha256_v1", "value": self.identity},
            },
        })

    def preparing(self):
        with self.sessions() as db:
            db.get(Job, self.job_id).status = "preparing"
            db.commit()

    def assert_locked(self, expected_status="submitting"):
        with self.sessions() as db:
            self.assertEqual(db.get(Job, self.job_id).status, expected_status)
            self.assertEqual(db.get(Account, "account-1").active_job_id, self.job_id)
            self.assertEqual(db.get(ActiveIdentityLock, ("baijiahao_id_sha256_v1", self.identity)).job_id, self.job_id)

    def test_homepage_is_not_success_url_and_cannot_release_lock(self):
        response = self.state("https://baijiahao.baidu.com/")
        self.assertEqual(response.status_code, 400, response.text)
        self.assert_locked()
        close = self.client.post(f"/api/desktop/jobs/{self.job_id}/closed", headers=self.headers,
                                 json={"challenge": self.challenge, "browser_closed": True})
        self.assertEqual(close.status_code, 409, close.text)
        self.assert_locked()

    def test_invalid_port_is_rejected(self):
        response = self.state("https://baijiahao.baidu.com:444/builder/rc/clue")
        self.assertEqual(response.status_code, 400, response.text)
        self.assert_locked()

    def test_malformed_url_is_rejected(self):
        response = self.state("https://[invalid")
        self.assertEqual(response.status_code, 400, response.text)
        self.assert_locked()

    def test_success_path_prefix_is_not_a_success_url(self):
        response = self.state("https://baijiahao.baidu.com/builder/rc/clue-extra")
        self.assertEqual(response.status_code, 400, response.text)
        self.assert_locked()

    def test_path_traversal_is_not_a_success_url(self):
        response = self.state("https://baijiahao.baidu.com/builder/rc/clue/../edit")
        self.assertEqual(response.status_code, 400, response.text)
        self.assert_locked()

    def test_homepage_is_not_success_text_evidence(self):
        response = self.state("https://baijiahao.baidu.com/", evidence="success_text")
        self.assertEqual(response.status_code, 400, response.text)
        self.assert_locked()

    def test_success_text_keeps_existing_editor_page_semantics(self):
        response = self.state("https://baijiahao.baidu.com/builder/rc/edit", evidence="success_text")
        self.assertEqual(response.status_code, 200, response.text)
        self.assert_locked("confirmed")

    def test_success_url_replay_cannot_repeat_transition(self):
        url = "https://baijiahao.baidu.com/builder/rc/clue?status=success"
        first = self.state(url)
        self.assertEqual(first.status_code, 200, first.text)
        self.assertFalse(first.json()["recovery_only"])
        replay = self.state(url)
        self.assertEqual(replay.status_code, 200, replay.text)
        self.assertTrue(replay.json()["recovery_only"])
        self.assertEqual(self.state(url, event="f" * 43).status_code, 409)
        self.assert_locked("confirmed")

    def test_unknown_cannot_be_closed(self):
        response = self.client.post(f"/api/desktop/jobs/{self.job_id}/state", headers=self.headers, json={
            "event_id": "u" * 43, "state": "unknown", "details": {},
        })
        self.assertEqual(response.status_code, 200, response.text)
        close = self.client.post(f"/api/desktop/jobs/{self.job_id}/closed", headers=self.headers,
                                 json={"challenge": self.challenge, "browser_closed": True})
        self.assertEqual(close.status_code, 409, close.text)
        self.assert_locked("unknown")

    def test_submit_rejects_revoked_approval_and_keeps_locks(self):
        self.preparing()
        with self.sessions() as db:
            db.get(Article, "article-1").approval_hash = ""
            db.commit()
        response = self.submit()
        self.assertEqual(response.status_code, 409, response.text)
        self.assert_locked("preparing")

    def test_submit_rejects_changed_article_even_if_reapproved(self):
        self.preparing()
        with self.sessions() as db:
            article = db.get(Article, "article-1")
            article.body = "changed"
            article.approval_hash = api.article_hash(article)
            db.commit()
        response = self.submit()
        self.assertEqual(response.status_code, 409, response.text)
        self.assert_locked("preparing")

    def test_submit_accepts_unchanged_approved_article(self):
        self.preparing()
        response = self.submit()
        self.assertEqual(response.status_code, 200, response.text)
        self.assert_locked("submitting")

    def test_cannot_change_or_reapprove_article_while_submitting(self):
        headers = {"Authorization": f"Bearer {self.session_token}"}
        edited = self.client.patch("/api/articles/article-1", headers=headers, json={"body": "edited"})
        self.assertEqual(edited.status_code, 409, edited.text)
        approved = self.client.post("/api/articles/article-1/approve", headers=headers)
        self.assertEqual(approved.status_code, 409, approved.text)
        deleted = self.client.delete("/api/articles/article-1", headers=headers)
        self.assertEqual(deleted.status_code, 409, deleted.text)
        with self.sessions() as db:
            article = db.get(Article, "article-1")
            self.assertEqual(article.body, "body")
            self.assertEqual(article.approval_hash, api.article_hash(article))
        self.assert_locked("submitting")

    def test_edit_during_preparation_invalidates_submit(self):
        self.preparing()
        edited = self.client.patch("/api/articles/article-1", headers={"Authorization": f"Bearer {self.session_token}"},
                                   json={"body": "edited"})
        self.assertEqual(edited.status_code, 200, edited.text)
        result = self.submit()
        self.assertEqual(result.status_code, 409, result.text)
        self.assert_locked("preparing")

    def test_unknown_job_preserves_existing_article_edit_behavior(self):
        with self.sessions() as db:
            db.get(Job, self.job_id).status = "unknown"
            db.commit()
        edited = self.client.patch("/api/articles/article-1", headers={"Authorization": f"Bearer {self.session_token}"},
                                   json={"body": "edited"})
        self.assertEqual(edited.status_code, 200, edited.text)
        self.assert_locked("unknown")

    def test_revoked_session_cannot_modify_approve_delete_or_submit_after_user_lock(self):
        # Model a request that passed authentication before logout won the user lock.
        self.preparing()
        with self.sessions() as db:
            cached_user = db.get(User, "user-1")
            db.expunge(cached_user)
            db.delete(db.get(AuthSession, digest(self.session_token)))
            db.commit()
        api.app.dependency_overrides[api.current_user] = lambda: cached_user
        headers = {"Authorization": f"Bearer {self.session_token}"}
        operations = (
            lambda: self.client.patch("/api/articles/article-1", headers=headers, json={"body": "edited"}),
            lambda: self.client.post("/api/articles/article-1/approve", headers=headers),
            lambda: self.client.delete("/api/articles/article-1", headers=headers),
            self.submit,
        )
        for operation in operations:
            with self.subTest(operation=operation):
                response = operation()
                self.assertEqual(response.status_code, 401, response.text)
        self.assert_locked("preparing")

    def test_concurrent_edit_and_submit_cannot_both_succeed(self):
        self.preparing()
        barrier = Barrier(2)

        def edit():
            barrier.wait(timeout=10)
            return self.client.patch("/api/articles/article-1", headers={"Authorization": f"Bearer {self.session_token}"},
                                     json={"body": "edited"})

        def submit():
            barrier.wait(timeout=10)
            return self.submit()

        with ThreadPoolExecutor(max_workers=2) as executor:
            edit_future = executor.submit(edit)
            submit_future = executor.submit(submit)
            edited = edit_future.result(timeout=20)
            submitted = submit_future.result(timeout=20)
        self.assertIn((edited.status_code, submitted.status_code), {(200, 409), (409, 200)},
                      (edited.text, submitted.text))

    def test_confirmed_close_is_idempotent_and_retains_publication_claim(self):
        response = self.state("https://baijiahao.baidu.com/builder/rc/clue")
        self.assertEqual(response.status_code, 200, response.text)
        body = {"challenge": self.challenge, "browser_closed": True}
        first = self.client.post(f"/api/desktop/jobs/{self.job_id}/closed", headers=self.headers, json=body)
        self.assertEqual(first.status_code, 200, first.text)
        self.assertTrue(first.json()["released"])
        replay = self.client.post(f"/api/desktop/jobs/{self.job_id}/closed", headers=self.headers, json=body)
        self.assertEqual(replay.status_code, 200, replay.text)
        with self.sessions() as db:
            self.assertIsNone(db.get(Account, "account-1").active_job_id)
            self.assertIsNone(db.get(ActiveIdentityLock, ("baijiahao_id_sha256_v1", self.identity)))
            self.assertIsNotNone(db.get(PublicationIdentityClaim, self.job_id))

    def test_other_device_cannot_report_or_close_job(self):
        with self.sessions() as db:
            db.add(Device(id="device-2", user_id="user-1", name="other device", token_hash=digest("x" * 43)))
            db.add(DesktopInstallation(device_id="device-2", user_id="user-1", installation_id="installation-2"))
            db.commit()
        headers = {**self.headers, "X-Device-Token": "x" * 43}
        response = self.client.post(f"/api/desktop/jobs/{self.job_id}/state", headers=headers, json={
            "event_id": "o" * 43, "state": "unknown", "details": {},
        })
        self.assertEqual(response.status_code, 404, response.text)
        close = self.client.post(f"/api/desktop/jobs/{self.job_id}/closed", headers=headers,
                                 json={"challenge": self.challenge, "browser_closed": True})
        self.assertEqual(close.status_code, 404, close.text)
        self.assert_locked()

    def legacy_state(self, url, evidence="success_url"):
        with self.sessions() as db:
            db.delete(db.get(DesktopJobClosure, self.job_id))
            db.add(AccountDevice(account_id="account-1", device_id="device-1",
                                 identity_kind="baijiahao_id_sha256_v1", identity_value=self.identity))
            db.commit()
        return self.client.post(f"/api/device/jobs/{self.job_id}/state", headers={"Authorization": f"Bearer {self.device_token}"}, json={
            "state": "confirmed", "details": {
                "url": url, "publish_confirmed": True, "clicked": True, "evidence": evidence,
                "browser_closed": True,
            },
        })

    def test_legacy_homepage_cannot_confirm_or_release_lock(self):
        response = self.legacy_state("https://baijiahao.baidu.com/")
        self.assertEqual(response.status_code, 400, response.text)
        self.assert_locked()

    def test_legacy_homepage_success_text_cannot_confirm(self):
        response = self.legacy_state("https://baijiahao.baidu.com/", evidence="success_text")
        self.assertEqual(response.status_code, 400, response.text)
        self.assert_locked()

    def test_legacy_success_url_still_confirms(self):
        response = self.legacy_state("https://baijiahao.baidu.com/builder/rc/clue")
        self.assertEqual(response.status_code, 200, response.text)
        with self.sessions() as db:
            self.assertEqual(db.get(Job, self.job_id).status, "confirmed")
            self.assertIsNone(db.get(Account, "account-1").active_job_id)

    def test_legacy_submit_rejects_changed_article(self):
        self.preparing()
        with self.sessions() as db:
            db.delete(db.get(DesktopJobClosure, self.job_id))
            db.add(AccountDevice(account_id="account-1", device_id="device-1",
                                 identity_kind="baijiahao_id_sha256_v1", identity_value=self.identity))
            article = db.get(Article, "article-1")
            article.body = "changed"
            article.approval_hash = api.article_hash(article)
            db.commit()
        response = self.client.post(f"/api/device/jobs/{self.job_id}/state",
                                    headers={"Authorization": f"Bearer {self.device_token}"},
                                    json={"state": "submitting", "details": {
                                        "observed_identity": {"kind": "baijiahao_id_sha256_v1", "value": self.identity},
                                    }})
        self.assertEqual(response.status_code, 409, response.text)
        self.assert_locked("preparing")


if __name__ == "__main__":
    unittest.main()
