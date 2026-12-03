import os
import tempfile
import unittest
from unittest.mock import patch

from sqlalchemy import create_engine, func, inspect, select
from sqlalchemy.orm import Session


# Importing the models creates the configured data directory, so never inherit
# the developer's or server's database configuration while loading them.
_import_dir = tempfile.TemporaryDirectory(prefix="baijiahao-migration-import-")
with patch.dict(os.environ, {"DATA_DIR": _import_dir.name, "DATABASE_URL": "sqlite:///:memory:"}):
    from backend.models import (
        Account, AccountDevice, AccountDeviceLink, AccountIdentity, Article, Base,
        DesktopClaimRequest, DesktopJobClosure, Device, Job, SchemaMigration, User,
    )
    from backend.migrations import desktop_job_protocol, multi_device


class MigrationTests(unittest.TestCase):
    def setUp(self):
        self.tempdir = tempfile.TemporaryDirectory(prefix="baijiahao-migration-test-")
        self.engine = create_engine(f"sqlite:///{self.tempdir.name}/app.db")
        legacy_tables = [User.__table__, Device.__table__, Account.__table__, Article.__table__,
                         Job.__table__, AccountDevice.__table__]
        Base.metadata.create_all(self.engine, tables=legacy_tables)
        self.engine_patches = [patch.object(multi_device, "engine", self.engine),
                               patch.object(desktop_job_protocol, "engine", self.engine)]
        for engine_patch in self.engine_patches:
            engine_patch.start()

    def tearDown(self):
        for engine_patch in reversed(self.engine_patches):
            engine_patch.stop()
        self.engine.dispose()
        self.tempdir.cleanup()

    def add_binding(self, session, suffix, *, user_id="user-1", device_user=None, identity="id-1"):
        session.add(Account(id=f"account-{suffix}", user_id=user_id, label=f"账号 {suffix}"))
        session.add(Device(id=f"device-{suffix}", user_id=device_user or user_id,
                           name=f"电脑 {suffix}", token_hash=f"token-{suffix}"))
        session.add(AccountDevice(account_id=f"account-{suffix}", device_id=f"device-{suffix}",
                                  identity_kind="baijiahao_id_sha256_v1" if identity else "",
                                  identity_value=identity or "", identity_name="尾号 1234" if identity else "",
                                  candidate_kind="baijiahao_id_sha256_v1", candidate_value="candidate",
                                  candidate_name="待核对"))

    def seed_user(self, session, user_id="user-1"):
        session.add(User(id=user_id, username=user_id, password_hash="unused"))

    def test_legacy_identity_and_candidate_are_preserved_and_second_run_is_idempotent(self):
        with Session(self.engine) as session:
            self.seed_user(session)
            self.add_binding(session, "1")
            session.commit()

        self.assertTrue(multi_device.migrate())
        self.assertFalse(multi_device.migrate())

        with Session(self.engine) as session:
            legacy = session.get(AccountDevice, "account-1")
            link = session.get(AccountDeviceLink, ("account-1", "device-1"))
            identity = session.get(AccountIdentity, "account-1")
            self.assertEqual(legacy.identity_value, "id-1")
            self.assertEqual(link.identity_value, legacy.identity_value)
            self.assertEqual(link.candidate_value, legacy.candidate_value)
            self.assertEqual(link.candidate_name, legacy.candidate_name)
            self.assertEqual(identity.user_id, "user-1")
            self.assertEqual(identity.identity_value, legacy.identity_value)
            self.assertEqual(session.scalar(select(func.count()).select_from(AccountDeviceLink)), 1)
            self.assertIsNotNone(session.get(SchemaMigration, multi_device.VERSION))

    def test_duplicate_confirmed_identity_rolls_back_without_changing_legacy_data(self):
        with Session(self.engine) as session:
            self.seed_user(session)
            self.add_binding(session, "1", identity="duplicate")
            self.add_binding(session, "2", identity="duplicate")
            session.commit()

        with self.assertRaisesRegex(RuntimeError, "重复"):
            multi_device.migrate()

        with Session(self.engine) as session:
            self.assertEqual(session.scalar(select(func.count()).select_from(AccountDevice)), 2)
            if inspect(self.engine).has_table("account_device_links"):
                self.assertEqual(session.scalar(select(func.count()).select_from(AccountDeviceLink)), 0)
            if inspect(self.engine).has_table("schema_migrations"):
                self.assertIsNone(session.get(SchemaMigration, multi_device.VERSION))

    def test_cross_user_binding_stops_migration(self):
        with Session(self.engine) as session:
            self.seed_user(session)
            self.seed_user(session, "user-2")
            self.add_binding(session, "1", device_user="user-2")
            session.commit()

        with self.assertRaisesRegex(RuntimeError, "归属不一致"):
            multi_device.migrate()
        with Session(self.engine) as session:
            self.assertEqual(session.get(AccountDevice, "account-1").device_id, "device-1")

    def test_locked_account_blocks_migration(self):
        with Session(self.engine) as session:
            self.seed_user(session)
            self.add_binding(session, "1")
            session.flush()
            session.get(Account, "account-1").active_job_id = "running-job"
            session.commit()

        with self.assertRaisesRegex(RuntimeError, "锁定"):
            multi_device.migrate()

    def test_job_protocol_migration_is_idempotent(self):
        self.assertTrue(desktop_job_protocol.migrate())
        self.assertFalse(desktop_job_protocol.migrate())
        with Session(self.engine) as session:
            self.assertIsNotNone(session.get(SchemaMigration, desktop_job_protocol.VERSION))
            self.assertEqual(session.scalar(select(func.count()).select_from(DesktopClaimRequest)), 0)

    def test_job_protocol_rejects_existing_records_without_recording_migration(self):
        Base.metadata.create_all(self.engine, tables=[DesktopJobClosure.__table__])
        with Session(self.engine) as session:
            session.add(DesktopJobClosure(job_id="job-1", user_id="user-1", device_id="device-1",
                                          challenge_hash="a" * 64, outcome=""))
            session.commit()

        with self.assertRaisesRegex(RuntimeError, "已有本机任务协议记录"):
            desktop_job_protocol.migrate()
        with Session(self.engine) as session:
            self.assertIsNotNone(session.get(DesktopJobClosure, "job-1"))
            if inspect(self.engine).has_table("schema_migrations"):
                self.assertIsNone(session.get(SchemaMigration, desktop_job_protocol.VERSION))


if __name__ == "__main__":
    unittest.main()
