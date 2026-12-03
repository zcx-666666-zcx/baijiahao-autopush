"""Install the dormant desktop job protocol after stopping application writers."""

from sqlalchemy import func, insert, select

from backend.models import DesktopClaimRequest, DesktopJobClosure, DesktopJobStateEvent, SchemaMigration, engine, now

VERSION = "20261203_desktop_job_recovery_v1"


def migrate():
    with engine.begin() as connection:
        if connection.dialect.name == "sqlite":
            connection.exec_driver_sql("BEGIN IMMEDIATE")
        elif connection.dialect.name == "postgresql":
            connection.exec_driver_sql("SELECT pg_advisory_xact_lock(hashtext('baijiahao_schema_migrations'))")
        else:
            raise RuntimeError("仅支持 SQLite 或 PostgreSQL。")
        for table in (DesktopJobClosure.__table__, DesktopClaimRequest.__table__, DesktopJobStateEvent.__table__, SchemaMigration.__table__):
            table.create(connection, checkfirst=True)
        if connection.scalar(select(SchemaMigration.version).where(SchemaMigration.version == VERSION)):
            return False
        for table in (DesktopJobClosure.__table__, DesktopClaimRequest.__table__, DesktopJobStateEvent.__table__):
            if connection.scalar(select(func.count()).select_from(table)):
                raise RuntimeError("已有本机任务协议记录，请先人工核查，不自动迁移。")
        connection.execute(insert(SchemaMigration).values(version=VERSION, applied_at=now()))
    return True


if __name__ == "__main__":
    print("本机任务恢复协议迁移已完成。" if migrate() else "本机任务恢复协议迁移已存在。")
