import os
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

from sqlalchemy import Boolean, DateTime, ForeignKey, Index, Integer, JSON, String, Text, UniqueConstraint, create_engine, text
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, sessionmaker


def now():
    return datetime.now(timezone.utc).replace(tzinfo=None)


def new_id():
    return str(uuid4())


DATA_DIR = Path(os.environ.get("DATA_DIR", "./data")).expanduser().resolve()
DATA_DIR.mkdir(parents=True, exist_ok=True, mode=0o700)
DATABASE_URL = os.environ.get("DATABASE_URL", f"sqlite:///{DATA_DIR / 'app.db'}")
engine = create_engine(
    DATABASE_URL,
    connect_args={"check_same_thread": False, "timeout": 30} if DATABASE_URL.startswith("sqlite") else {},
    pool_pre_ping=True,
)
SessionLocal = sessionmaker(bind=engine, expire_on_commit=False)


class Base(DeclarativeBase):
    pass


class User(Base):
    __tablename__ = "users"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    username: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    password_hash: Mapped[str] = mapped_column(String(256))
    is_admin: Mapped[bool] = mapped_column(Boolean, default=False)
    last_generation_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    failed_logins: Mapped[int] = mapped_column(Integer, default=0)
    login_locked_until: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=now)


class AuthSession(Base):
    __tablename__ = "auth_sessions"
    token_hash: Mapped[str] = mapped_column(String(64), primary_key=True)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"), index=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime, index=True)


class Exhibition(Base):
    __tablename__ = "exhibitions"
    __table_args__ = (UniqueConstraint("user_id", "source_project", "source_id", name="uq_exhibition_source_user"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"), index=True)
    fields: Mapped[dict] = mapped_column(JSON, default=dict)
    asset_refs: Mapped[list] = mapped_column(JSON, default=list)
    visible: Mapped[bool] = mapped_column(Boolean, default=True)
    revision: Mapped[int] = mapped_column(Integer, default=1)
    source_project: Mapped[str | None] = mapped_column(String(80), nullable=True)
    source_id: Mapped[str | None] = mapped_column(String(160), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=now)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=now, onupdate=now)


class ArticleExhibition(Base):
    __tablename__ = "article_exhibitions"

    article_id: Mapped[str] = mapped_column(ForeignKey("articles.id"), primary_key=True)
    exhibition_id: Mapped[str] = mapped_column(ForeignKey("exhibitions.id"), index=True)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"), index=True)


class Device(Base):
    __tablename__ = "devices"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"), index=True)
    name: Mapped[str] = mapped_column(String(100))
    token_hash: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    revoked: Mapped[bool] = mapped_column(Boolean, default=False)
    last_seen_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=now)


class AccountDevice(Base):
    __tablename__ = "account_devices"
    account_id: Mapped[str] = mapped_column(ForeignKey("accounts.id"), primary_key=True)
    device_id: Mapped[str] = mapped_column(ForeignKey("devices.id"), unique=True, index=True)
    identity_kind: Mapped[str] = mapped_column(String(64), default="")
    identity_value: Mapped[str] = mapped_column(String(255), default="")
    identity_name: Mapped[str] = mapped_column(String(255), default="")
    candidate_kind: Mapped[str] = mapped_column(String(64), default="")
    candidate_value: Mapped[str] = mapped_column(String(255), default="")
    candidate_name: Mapped[str] = mapped_column(String(255), default="")


class AccountIdentity(Base):
    """Verified platform identity shared by a user's local installations."""
    __tablename__ = "account_identities"
    __table_args__ = (UniqueConstraint("user_id", "identity_kind", "identity_value",
                                      name="uq_account_identity_user_value"),)

    account_id: Mapped[str] = mapped_column(ForeignKey("accounts.id"), primary_key=True)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"), index=True)
    identity_kind: Mapped[str] = mapped_column(String(64))
    identity_value: Mapped[str] = mapped_column(String(255))
    identity_name: Mapped[str] = mapped_column(String(255), default="")


class AccountDeviceLink(Base):
    """Per-installation identity state; not used by the legacy publish API."""
    __tablename__ = "account_device_links"
    account_id: Mapped[str] = mapped_column(ForeignKey("accounts.id"), primary_key=True)
    device_id: Mapped[str] = mapped_column(ForeignKey("devices.id"), primary_key=True, index=True)
    identity_kind: Mapped[str] = mapped_column(String(64), default="")
    identity_value: Mapped[str] = mapped_column(String(255), default="")
    identity_name: Mapped[str] = mapped_column(String(255), default="")
    candidate_kind: Mapped[str] = mapped_column(String(64), default="")
    candidate_value: Mapped[str] = mapped_column(String(255), default="")
    candidate_name: Mapped[str] = mapped_column(String(255), default="")


class DesktopInstallation(Base):
    __tablename__ = "desktop_installations"
    __table_args__ = (UniqueConstraint("user_id", "installation_id", name="uq_desktop_installation_user"),)

    device_id: Mapped[str] = mapped_column(ForeignKey("devices.id"), primary_key=True)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"), index=True)
    installation_id: Mapped[str] = mapped_column(String(128))
    active_account_id: Mapped[str | None] = mapped_column(ForeignKey("accounts.id"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=now)


class DesktopIdentityCandidate(Base):
    __tablename__ = "desktop_identity_candidates"

    device_id: Mapped[str] = mapped_column(ForeignKey("desktop_installations.device_id"), primary_key=True)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"), index=True)
    revision_hash: Mapped[str] = mapped_column(String(64))
    identity_kind: Mapped[str] = mapped_column(String(64))
    identity_value: Mapped[str] = mapped_column(String(255))
    identity_name: Mapped[str] = mapped_column(String(255))
    expires_at: Mapped[datetime] = mapped_column(DateTime)


class SchemaMigration(Base):
    __tablename__ = "schema_migrations"
    version: Mapped[str] = mapped_column(String(100), primary_key=True)
    applied_at: Mapped[datetime] = mapped_column(DateTime, default=now)


class JobDevice(Base):
    __tablename__ = "job_devices"
    job_id: Mapped[str] = mapped_column(ForeignKey("jobs.id"), primary_key=True)
    device_id: Mapped[str] = mapped_column(ForeignKey("devices.id"), index=True)
    identity_kind: Mapped[str] = mapped_column(String(64))
    identity_value: Mapped[str] = mapped_column(String(255))
    identity_name: Mapped[str] = mapped_column(String(255), default="")


class DesktopJobClosure(Base):
    __tablename__ = "desktop_job_closures"

    job_id: Mapped[str] = mapped_column(ForeignKey("jobs.id"), primary_key=True)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"), index=True)
    device_id: Mapped[str] = mapped_column(ForeignKey("devices.id"), index=True)
    challenge_hash: Mapped[str] = mapped_column(String(64))
    outcome: Mapped[str] = mapped_column(String(32), default="")
    released_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)


class DesktopClaimRequest(Base):
    __tablename__ = "desktop_claim_requests"
    __table_args__ = (UniqueConstraint("user_id", "device_id", "request_hash", name="uq_desktop_claim_request"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"), index=True)
    device_id: Mapped[str] = mapped_column(ForeignKey("devices.id"), index=True)
    request_hash: Mapped[str] = mapped_column(String(64))
    challenge_hash: Mapped[str] = mapped_column(String(64))
    job_id: Mapped[str | None] = mapped_column(ForeignKey("jobs.id"), nullable=True, unique=True)
    status: Mapped[str] = mapped_column(String(16), default="pending")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=now)


class DesktopJobStateEvent(Base):
    __tablename__ = "desktop_job_state_events"
    __table_args__ = (UniqueConstraint("job_id", "event_hash", name="uq_desktop_job_state_event"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    job_id: Mapped[str] = mapped_column(ForeignKey("jobs.id"), index=True)
    event_hash: Mapped[str] = mapped_column(String(64))
    payload_hash: Mapped[str] = mapped_column(String(64))
    state: Mapped[str] = mapped_column(String(32))
    created_at: Mapped[datetime] = mapped_column(DateTime, default=now)


class PublicationIdentityClaim(Base):
    __tablename__ = "publication_identity_claims"
    job_id: Mapped[str] = mapped_column(ForeignKey("jobs.id"), primary_key=True)
    identity_kind: Mapped[str] = mapped_column(String(64))
    identity_value: Mapped[str] = mapped_column(String(255))
    article_id: Mapped[str] = mapped_column(ForeignKey("articles.id"))
    content_hash: Mapped[str] = mapped_column(String(64))


class ActiveIdentityLock(Base):
    __tablename__ = "active_identity_locks"
    identity_kind: Mapped[str] = mapped_column(String(64), primary_key=True)
    identity_value: Mapped[str] = mapped_column(String(255), primary_key=True)
    job_id: Mapped[str] = mapped_column(ForeignKey("jobs.id"), unique=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=now)


class UnknownRecovery(Base):
    __tablename__ = "unknown_recoveries"
    job_id: Mapped[str] = mapped_column(ForeignKey("jobs.id"), primary_key=True)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"), index=True)
    result: Mapped[str] = mapped_column(String(32))
    note: Mapped[str] = mapped_column(String(1000))
    created_at: Mapped[datetime] = mapped_column(DateTime, default=now)


Index("uq_identity_article_claim", PublicationIdentityClaim.identity_kind,
      PublicationIdentityClaim.identity_value, PublicationIdentityClaim.article_id, unique=True)
Index("uq_identity_content_claim", PublicationIdentityClaim.identity_kind,
      PublicationIdentityClaim.identity_value, PublicationIdentityClaim.content_hash, unique=True)


class Article(Base):
    __tablename__ = "articles"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"), index=True)
    title: Mapped[str] = mapped_column(String(200), default="")
    body: Mapped[str] = mapped_column(Text, default="")
    facts: Mapped[str] = mapped_column(Text, default="")
    asset_ids: Mapped[list] = mapped_column(JSON, default=list)
    approval_hash: Mapped[str] = mapped_column(String(64), default="")
    status: Mapped[str] = mapped_column(String(24), default="draft")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=now)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=now, onupdate=now)


class Asset(Base):
    __tablename__ = "assets"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"), index=True)
    filename: Mapped[str] = mapped_column(String(255))
    content_type: Mapped[str] = mapped_column(String(64))
    size: Mapped[int] = mapped_column(Integer)
    path: Mapped[str] = mapped_column(Text)
    sha256: Mapped[str] = mapped_column(String(64))
    created_at: Mapped[datetime] = mapped_column(DateTime, default=now)


class Account(Base):
    __tablename__ = "accounts"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"), index=True)
    label: Mapped[str] = mapped_column(String(100))
    status: Mapped[str] = mapped_column(String(32), default="login_required")
    active_job_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=now)


class Job(Base):
    __tablename__ = "jobs"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"), index=True)
    article_id: Mapped[str] = mapped_column(ForeignKey("articles.id"), index=True)
    account_id: Mapped[str] = mapped_column(ForeignKey("accounts.id"), index=True)
    content_hash: Mapped[str] = mapped_column(String(64), index=True)
    snapshot: Mapped[dict] = mapped_column(JSON)
    status: Mapped[str] = mapped_column(String(32), default="queued", index=True)
    scheduled_at: Mapped[datetime] = mapped_column(DateTime, index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=now)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=now, onupdate=now)
    error: Mapped[str] = mapped_column(String(1000), default="")
    evidence: Mapped[dict] = mapped_column(JSON, default=dict)


Index("uq_active_job_content", Job.account_id, Job.content_hash, unique=True,
      sqlite_where=text("status IN ('queued', 'preparing', 'submitting', 'confirmed', 'unknown')"),
      postgresql_where=text("status IN ('queued', 'preparing', 'submitting', 'confirmed', 'unknown')"))
Index("uq_active_job_article", Job.account_id, Job.article_id, unique=True,
      sqlite_where=text("status IN ('queued', 'preparing', 'submitting', 'confirmed', 'unknown')"),
      postgresql_where=text("status IN ('queued', 'preparing', 'submitting', 'confirmed', 'unknown')"))


class GenerationPlan(Base):
    __tablename__ = "generation_plans"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"), index=True)
    name: Mapped[str] = mapped_column(String(100))
    topic: Mapped[str] = mapped_column(String(1000))
    facts: Mapped[str] = mapped_column(Text)
    style: Mapped[str] = mapped_column(String(3000), default="")
    model: Mapped[str] = mapped_column(String(200), default="")
    interval_minutes: Mapped[int] = mapped_column(Integer)
    timezone_name: Mapped[str] = mapped_column(String(64), default="Asia/Shanghai")
    next_run_at: Mapped[datetime] = mapped_column(DateTime, index=True)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    running: Mapped[bool] = mapped_column(Boolean, default=False)
    last_error: Mapped[str] = mapped_column(String(1000), default="")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=now)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=now, onupdate=now)


class GenerationRun(Base):
    __tablename__ = "generation_runs"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    plan_id: Mapped[str] = mapped_column(ForeignKey("generation_plans.id"), index=True)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"), index=True)
    slot: Mapped[datetime] = mapped_column(DateTime)
    status: Mapped[str] = mapped_column(String(32), default="running")
    article_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    error: Mapped[str] = mapped_column(String(1000), default="")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=now)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=now, onupdate=now)


Index("uq_generation_slot", GenerationRun.plan_id, GenerationRun.slot, unique=True)


class UserModelConfig(Base):
    __tablename__ = "user_model_configs"
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"), primary_key=True)
    base_url: Mapped[str] = mapped_column(String(2048))
    model: Mapped[str] = mapped_column(String(200))
    encrypted_key: Mapped[str] = mapped_column(Text)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=now, onupdate=now)
