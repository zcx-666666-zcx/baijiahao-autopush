"""Copy legacy account bindings into the dormant multi-device schema.

Stop all application writers before running this command. The existing API
continues to use account_devices until a later, coordinated application change.
"""
import sys

from sqlalchemy import func, insert, select
from sqlalchemy.exc import SQLAlchemyError

from backend.models import (
    Account, AccountDevice, AccountDeviceLink, AccountIdentity, Device, Job,
    SchemaMigration, engine, now,
)


VERSION = "20261203_multi_device_foundation_v1"
FIELDS = ("identity_kind", "identity_value", "identity_name",
          "candidate_kind", "candidate_value", "candidate_name")


def migrate():
    with engine.begin() as connection:
        if connection.dialect.name == "sqlite":
            connection.exec_driver_sql("BEGIN IMMEDIATE")
        elif connection.dialect.name == "postgresql":
            connection.exec_driver_sql("SELECT pg_advisory_xact_lock(hashtext('baijiahao_schema_migrations'))")
        else:
            raise RuntimeError("仅支持 SQLite 或 PostgreSQL。")

        for table in (AccountIdentity.__table__, AccountDeviceLink.__table__, SchemaMigration.__table__):
            table.create(connection, checkfirst=True)

        if connection.scalar(select(SchemaMigration.version).where(SchemaMigration.version == VERSION)):
            return False
        if connection.scalar(select(func.count()).select_from(AccountDeviceLink)) or connection.scalar(
            select(func.count()).select_from(AccountIdentity)
        ):
            raise RuntimeError("新表已有数据且没有迁移记录，请先人工核对。")
        if connection.scalar(select(func.count()).select_from(Account).where(Account.active_job_id.is_not(None))) or connection.scalar(
            select(func.count()).select_from(Job).where(Job.status.in_(("preparing", "submitting")))
        ):
            raise RuntimeError("存在执行中或锁定的账号、任务，请先处理后再迁移。")

        rows = connection.execute(
            select(AccountDevice, Account.user_id.label("account_user_id"),
                   Device.user_id.label("device_user_id"))
            .outerjoin(Account, Account.id == AccountDevice.account_id)
            .outerjoin(Device, Device.id == AccountDevice.device_id)
        ).mappings().all()
        links = []
        identities = []
        seen_identities = set()
        for row in rows:
            if not row["account_user_id"] or row["account_user_id"] != row["device_user_id"]:
                raise RuntimeError("旧绑定的账号和设备归属不一致，请先人工核对。")
            values = {name: row[name] for name in FIELDS}
            if any(value is None for value in values.values()):
                raise RuntimeError("旧绑定含不完整数据，请先人工核对。")
            if bool(values["identity_kind"]) != bool(values["identity_value"]) or bool(
                values["candidate_kind"]
            ) != bool(values["candidate_value"]):
                raise RuntimeError("旧绑定的身份信息不完整，请先人工核对。")
            links.append({"account_id": row["account_id"], "device_id": row["device_id"], **values})
            if values["identity_kind"]:
                key = (row["account_user_id"], values["identity_kind"], values["identity_value"])
                if key in seen_identities:
                    raise RuntimeError("同一用户存在重复的已确认身份，请先人工核对。")
                seen_identities.add(key)
                identities.append({"account_id": row["account_id"], "user_id": row["account_user_id"],
                                   "identity_kind": values["identity_kind"],
                                   "identity_value": values["identity_value"],
                                   "identity_name": values["identity_name"]})
        if identities:
            connection.execute(insert(AccountIdentity), identities)
        if links:
            connection.execute(insert(AccountDeviceLink), links)
        connection.execute(insert(SchemaMigration).values(version=VERSION, applied_at=now()))
    return True


def main():
    try:
        changed = migrate()
    except (RuntimeError, SQLAlchemyError) as error:
        detail = str(error) if isinstance(error, RuntimeError) else "数据库操作失败，请检查数据库和备份。"
        print(f"迁移未完成：{detail}", file=sys.stderr)
        return 1
    print("多设备基础数据已复制；现有发布接口尚未切换。" if changed else "该迁移已完成，无需重复执行。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
