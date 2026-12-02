import hashlib
import hmac
import json
import os
import re
import secrets
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlsplit
from uuid import uuid4

import httpx
from fastapi import Depends, FastAPI, File, Header, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel, Field
from sqlalchemy import func, or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from backend.models import Account, Article, Asset, AuthSession, Base, DATA_DIR, GenerationPlan, GenerationRun, Job, SessionLocal, User, engine, now


app = FastAPI(title="百家号助手")
origins = [s.strip() for s in os.getenv("CORS_ORIGINS", "").split(",") if s.strip()]
if origins:
    app.add_middleware(CORSMiddleware, allow_origins=origins, allow_credentials=False,
                       allow_methods=["GET", "POST", "PATCH", "DELETE"], allow_headers=["Authorization", "Content-Type"])


def db_session():
    with SessionLocal() as db:
        yield db


def password_hash(password: str) -> str:
    salt = secrets.token_bytes(16)
    digest = hashlib.scrypt(password.encode(), salt=salt, n=2**14, r=8, p=1)
    return f"scrypt${salt.hex()}${digest.hex()}"


def password_ok(password: str, encoded: str) -> bool:
    try:
        kind, salt, expected = encoded.split("$")
        actual = hashlib.scrypt(password.encode(), salt=bytes.fromhex(salt), n=2**14, r=8, p=1).hex()
        return kind == "scrypt" and hmac.compare_digest(actual, expected)
    except (ValueError, TypeError):
        return False


def bearer(authorization: str | None) -> str:
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(401, "请先登录")
    return authorization[7:]


def current_user(authorization: str | None = Header(default=None), db: Session = Depends(db_session)) -> User:
    token = bearer(authorization)
    session = db.get(AuthSession, hashlib.sha256(token.encode()).hexdigest())
    if not session or session.expires_at <= now():
        raise HTTPException(401, "登录已失效")
    user = db.get(User, session.user_id)
    if not user:
        raise HTTPException(401, "登录已失效")
    return user


def worker_auth(authorization: str | None = Header(default=None)):
    configured = os.getenv("WORKER_TOKEN", "")
    if not configured or len(configured) < 32 or not hmac.compare_digest(bearer(authorization), configured):
        raise HTTPException(401, "执行器认证失败")


def iso(value: datetime) -> str:
    return value.replace(tzinfo=timezone.utc).isoformat()


def article_hash(article: Article) -> str:
    content = {"title": article.title, "body": article.body, "facts": article.facts, "asset_ids": article.asset_ids}
    return hashlib.sha256(json.dumps(content, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def publication_hash(article: Article) -> str:
    content = {"title": article.title, "body": article.body, "asset_ids": article.asset_ids}
    return hashlib.sha256(json.dumps(content, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def public_user(user):
    return {"id": user.id, "username": user.username, "is_admin": user.is_admin}


def public_article(item):
    return {"id": item.id, "title": item.title, "body": item.body, "facts": item.facts,
            "asset_ids": item.asset_ids, "status": item.status, "approved": bool(item.approval_hash and hmac.compare_digest(item.approval_hash, article_hash(item))),
            "created_at": iso(item.created_at), "updated_at": iso(item.updated_at)}


def public_asset(item):
    return {"id": item.id, "filename": item.filename, "content_type": item.content_type,
            "size": item.size, "created_at": iso(item.created_at)}


def public_account(item):
    return {"id": item.id, "label": item.label, "status": item.status, "busy": bool(item.active_job_id), "created_at": iso(item.created_at)}


def public_job(item):
    return {"id": item.id, "article_id": item.article_id, "account_id": item.account_id,
            "status": item.status, "scheduled_at": iso(item.scheduled_at), "created_at": iso(item.created_at),
            "updated_at": iso(item.updated_at), "error": item.error, "evidence": item.evidence}


def owned(db, cls, item_id, user):
    obj = db.scalar(select(cls).where(cls.id == item_id, cls.user_id == user.id))
    if obj is None:
        raise HTTPException(404, "资源不存在")
    return obj


def checked_assets(db, ids, user):
    if len(ids) > 20 or len(ids) != len(set(ids)):
        raise HTTPException(400, "图片数量过多或存在重复")
    assets = [owned(db, Asset, asset_id, user) for asset_id in ids]
    return assets


class Credentials(BaseModel):
    username: str = Field(min_length=3, max_length=64)
    password: str = Field(min_length=10, max_length=128)


class ArticleInput(BaseModel):
    title: str = Field(default="", max_length=200)
    body: str = Field(default="", max_length=50000)
    facts: str = Field(default="", max_length=30000)
    asset_ids: list[str] = Field(default_factory=list, max_length=20)


class ArticlePatch(BaseModel):
    title: str | None = Field(default=None, max_length=200)
    body: str | None = Field(default=None, max_length=50000)
    facts: str | None = Field(default=None, max_length=30000)
    asset_ids: list[str] | None = Field(default=None, max_length=20)


class AccountInput(BaseModel):
    label: str = Field(min_length=1, max_length=100)


class JobInput(BaseModel):
    article_id: str
    account_id: str
    scheduled_at: datetime


class GenerationInput(BaseModel):
    topic: str = Field(min_length=1, max_length=1000)
    facts: str = Field(min_length=1, max_length=30000)
    style: str = Field(default="", max_length=3000)
    model: dict = Field(default_factory=dict)


class GenerationPlanInput(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    topic: str = Field(min_length=1, max_length=1000)
    facts: str = Field(min_length=1, max_length=30000)
    style: str = Field(default="", max_length=3000)
    model: str = Field(default="", max_length=200)
    interval_minutes: int = Field(ge=15, le=60 * 24 * 30)
    timezone_name: str = Field(default="Asia/Shanghai", max_length=64)
    next_run_at: datetime


class StateInput(BaseModel):
    state: str
    error: str = Field(default="", max_length=1000)
    details: dict = Field(default_factory=dict)


class BrowserAction(BaseModel):
    action: str
    x: int | None = None
    y: int | None = None
    endX: int | None = None
    endY: int | None = None
    key: str | None = Field(default=None, max_length=50)
    text: str | None = Field(default=None, max_length=1000)
    deltaY: int | None = None


class BrowserSessionInput(BaseModel):
    session_id: str | None = Field(default=None, pattern=r"^[a-zA-Z0-9_-]{16,80}$")


class BrowserClosedInput(BaseModel):
    user_id: str
    session_id: str = Field(pattern=r"^[a-zA-Z0-9_-]{16,80}$")
    status: str


@app.on_event("startup")
def startup():
    Base.metadata.create_all(engine)
    username, password = os.getenv("BOOTSTRAP_ADMIN_USERNAME", ""), os.getenv("BOOTSTRAP_ADMIN_PASSWORD", "")
    if username and password:
        if len(username) < 3 or len(password) < 10:
            raise RuntimeError("管理员用户名或密码长度不足")
        with SessionLocal() as db:
            existing = db.scalar(select(User).where(User.username == username))
            if not existing:
                db.add(User(username=username, password_hash=password_hash(password), is_admin=True))
                db.commit()


@app.get("/api/health")
def health():
    return {"ok": True}


def new_session(db, user):
    token = secrets.token_urlsafe(48)
    db.add(AuthSession(token_hash=hashlib.sha256(token.encode()).hexdigest(), user_id=user.id,
                       expires_at=now() + timedelta(hours=int(os.getenv("TOKEN_HOURS", "168")))))
    db.commit()
    return {"access_token": token, "token_type": "bearer", "user": public_user(user)}


@app.post("/api/auth/register", status_code=201)
def register(data: Credentials, db: Session = Depends(db_session)):
    if os.getenv("REGISTRATION_ENABLED", "false").lower() != "true":
        raise HTTPException(403, "当前未开放注册")
    if db.scalar(select(func.count()).select_from(User)) >= int(os.getenv("MAX_USERS", "20")):
        raise HTTPException(403, "当前注册名额已满")
    name = data.username.strip()
    if not re.fullmatch(r"[a-zA-Z0-9_.-]{3,64}", name):
        raise HTTPException(400, "用户名需为 3 至 64 位字母、数字或 ._- ")
    if name == os.getenv("BOOTSTRAP_ADMIN_USERNAME", ""):
        raise HTTPException(409, "用户名不可用")
    user = User(username=name, password_hash=password_hash(data.password), is_admin=False)
    db.add(user)
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(409, "用户名已存在") from None
    return new_session(db, user)


@app.post("/api/auth/login")
def login(data: Credentials, db: Session = Depends(db_session)):
    user = db.scalar(select(User).where(User.username == data.username.strip()))
    if user and user.login_locked_until and user.login_locked_until > now():
        raise HTTPException(429, "登录尝试过多，请稍后再试")
    if not user or not password_ok(data.password, user.password_hash):
        if user:
            user.failed_logins += 1
            if user.failed_logins >= 10:
                user.login_locked_until = now() + timedelta(minutes=15)
                user.failed_logins = 0
            db.commit()
        raise HTTPException(401, "用户名或密码错误")
    user.failed_logins = 0
    user.login_locked_until = None
    return new_session(db, user)


@app.get("/api/auth/me")
def me(user: User = Depends(current_user)):
    return public_user(user)


@app.post("/api/auth/logout")
def logout(authorization: str | None = Header(default=None), user: User = Depends(current_user), db: Session = Depends(db_session)):
    session = db.get(AuthSession, hashlib.sha256(bearer(authorization).encode()).hexdigest())
    if session:
        db.delete(session)
        db.commit()
    return {"ok": True}


@app.get("/api/articles")
def list_articles(user: User = Depends(current_user), db: Session = Depends(db_session)):
    return [public_article(a) for a in db.scalars(select(Article).where(Article.user_id == user.id).order_by(Article.updated_at.desc()))]


@app.post("/api/articles", status_code=201)
def create_article(data: ArticleInput, user: User = Depends(current_user), db: Session = Depends(db_session)):
    if db.scalar(select(func.count()).select_from(Article).where(Article.user_id == user.id)) >= 500:
        raise HTTPException(429, "草稿数量已达上限")
    checked_assets(db, data.asset_ids, user)
    obj = Article(user_id=user.id, **data.model_dump())
    db.add(obj)
    db.commit()
    return public_article(obj)


@app.patch("/api/articles/{article_id}")
def edit_article(article_id: str, data: ArticlePatch, user: User = Depends(current_user), db: Session = Depends(db_session)):
    obj = owned(db, Article, article_id, user)
    values = data.model_dump(exclude_unset=True)
    if any(value is None for value in values.values()):
        raise HTTPException(400, "文章字段不能为 null")
    if "asset_ids" in values:
        checked_assets(db, values["asset_ids"], user)
    for key, value in values.items():
        setattr(obj, key, value)
    if values:
        obj.approval_hash = ""
        obj.updated_at = now()
    db.commit()
    return public_article(obj)


@app.post("/api/articles/{article_id}/approve")
def approve_article(article_id: str, user: User = Depends(current_user), db: Session = Depends(db_session)):
    obj = owned(db, Article, article_id, user)
    if not obj.title.strip() or not obj.body.strip() or not obj.facts.strip():
        raise HTTPException(400, "审批前请填写标题、正文和事实依据")
    checked_assets(db, obj.asset_ids, user)
    obj.approval_hash = article_hash(obj)
    db.commit()
    return public_article(obj)


@app.delete("/api/articles/{article_id}")
def delete_article(article_id: str, user: User = Depends(current_user), db: Session = Depends(db_session)):
    obj = owned(db, Article, article_id, user)
    if db.scalar(select(Job.id).where(Job.article_id == obj.id).limit(1)):
        raise HTTPException(409, "文章已有发布记录，不能删除")
    db.delete(obj)
    db.commit()
    return {"ok": True}


@app.post("/api/generation")
def generate(data: GenerationInput, user: User = Depends(current_user), db: Session = Depends(db_session)):
    from generation import GenerationError, generate_article
    if set(data.model) - {"model"}:
        raise HTTPException(400, "模型地址与密钥由服务端配置")
    limit = now() - timedelta(minutes=1)
    claimed = db.execute(update(User).where(User.id == user.id,
                         or_(User.last_generation_at.is_(None), User.last_generation_at <= limit))
                         .values(last_generation_at=now()))
    if claimed.rowcount != 1:
        db.rollback()
        raise HTTPException(429, "生成请求过于频繁，请稍后再试")
    db.commit()
    try:
        result = generate_article(data.model_dump(exclude={"model"}), data.model)
    except (GenerationError, ValueError) as exc:
        raise HTTPException(400, str(exc)[:500]) from None
    except Exception:
        raise HTTPException(502, "生成服务暂不可用") from None
    try:
        from generation.quality import fingerprint, similarity_warnings
        history = []
        for prior in db.scalars(select(Article).where(Article.user_id == user.id).order_by(Article.updated_at.desc()).limit(500)):
            paragraphs = [part.strip() for part in prior.body.split("\n\n") if part.strip()]
            if paragraphs and sum(map(len, paragraphs)) <= 30000:
                history.append({"fingerprint": fingerprint(paragraphs)})
        result["warnings"] = [*result.get("warnings", []), *similarity_warnings(
            result.get("paragraphs", []), history, {"facts": data.facts})]
    except Exception:
        result.setdefault("warnings", []).append("历史相似度检查未完成，请人工核对。")
    return result


@app.get("/api/generation/plans")
def list_generation_plans(user: User = Depends(current_user), db: Session = Depends(db_session)):
    plans = db.scalars(select(GenerationPlan).where(GenerationPlan.user_id == user.id).order_by(GenerationPlan.next_run_at)).all()
    return [{"id": p.id, "name": p.name, "topic": p.topic, "facts": p.facts, "style": p.style, "model": p.model,
             "interval_minutes": p.interval_minutes, "timezone_name": p.timezone_name, "next_run_at": iso(p.next_run_at),
             "enabled": p.enabled, "running": p.running, "last_error": p.last_error} for p in plans]


@app.post("/api/generation/plans", status_code=201)
def create_generation_plan(data: GenerationPlanInput, user: User = Depends(current_user), db: Session = Depends(db_session)):
    if db.scalar(select(func.count()).select_from(GenerationPlan).where(GenerationPlan.user_id == user.id, GenerationPlan.enabled.is_(True))) >= 5:
        raise HTTPException(429, "启用的生成计划不能超过 5 个")
    if data.next_run_at.tzinfo is None:
        raise HTTPException(400, "计划时间必须包含时区")
    try:
        from zoneinfo import ZoneInfo
        ZoneInfo(data.timezone_name)
    except Exception:
        raise HTTPException(400, "时区无效") from None
    values = data.model_dump()
    values["next_run_at"] = data.next_run_at.astimezone(timezone.utc).replace(tzinfo=None)
    obj = GenerationPlan(user_id=user.id, **values)
    db.add(obj)
    db.commit()
    return {"id": obj.id, "name": obj.name, "next_run_at": iso(obj.next_run_at), "enabled": obj.enabled}


@app.post("/api/generation/plans/{plan_id}/disable")
def disable_generation_plan(plan_id: str, user: User = Depends(current_user), db: Session = Depends(db_session)):
    obj = db.scalar(select(GenerationPlan).where(GenerationPlan.id == plan_id, GenerationPlan.user_id == user.id))
    if obj is None:
        raise HTTPException(404, "计划不存在")
    obj.enabled = False
    obj.updated_at = now()
    db.commit()
    return {"id": obj.id, "enabled": False}


@app.post("/api/generation/plans/{plan_id}/enable")
def enable_generation_plan(plan_id: str, user: User = Depends(current_user), db: Session = Depends(db_session)):
    obj = db.scalar(select(GenerationPlan).where(GenerationPlan.id == plan_id, GenerationPlan.user_id == user.id))
    if obj is None:
        raise HTTPException(404, "计划不存在")
    if obj.running:
        raise HTTPException(409, "已有运行中的生成任务，请先核实运行状态")
    count = db.scalar(select(func.count()).select_from(GenerationPlan).where(
        GenerationPlan.user_id == user.id, GenerationPlan.enabled.is_(True), GenerationPlan.id != obj.id))
    if count >= 5:
        raise HTTPException(429, "启用的生成计划不能超过 5 个")
    obj.enabled = True
    obj.last_error = ""
    obj.next_run_at = max(obj.next_run_at, now() + timedelta(minutes=obj.interval_minutes))
    obj.updated_at = now()
    db.commit()
    return {"id": obj.id, "enabled": True, "next_run_at": iso(obj.next_run_at)}


@app.post("/api/generation/plans/{plan_id}/mark-interrupted")
def mark_generation_interrupted(plan_id: str, user: User = Depends(current_user), db: Session = Depends(db_session)):
    obj = db.scalar(select(GenerationPlan).where(GenerationPlan.id == plan_id, GenerationPlan.user_id == user.id))
    if obj is None:
        raise HTTPException(404, "计划不存在")
    active = db.scalar(select(GenerationRun).where(GenerationRun.plan_id == obj.id,
                       GenerationRun.user_id == user.id, GenerationRun.status == "running").order_by(GenerationRun.created_at.desc()))
    if not obj.running or active is None:
        raise HTTPException(409, "没有待处理的运行记录")
    if active.created_at > now() - timedelta(minutes=10):
        raise HTTPException(409, "运行可能仍在进行中，请等待至少 10 分钟后再处理")
    claimed = db.execute(update(GenerationRun).where(GenerationRun.id == active.id, GenerationRun.status == "running")
                         .values(status="interrupted", error="用户将超时运行标记为中断；模型调用可能已经计费", updated_at=now()))
    if claimed.rowcount != 1:
        db.rollback()
        raise HTTPException(409, "运行状态已变化")
    obj.running = False
    obj.enabled = False
    obj.last_error = "上次运行已标记为中断；确认后可重新启用"
    obj.updated_at = now()
    db.commit()
    return {"id": obj.id, "running": False, "enabled": False}


@app.get("/api/generation/plans/{plan_id}/runs")
def list_generation_runs(plan_id: str, user: User = Depends(current_user), db: Session = Depends(db_session)):
    plan = db.scalar(select(GenerationPlan).where(GenerationPlan.id == plan_id, GenerationPlan.user_id == user.id))
    if plan is None:
        raise HTTPException(404, "计划不存在")
    runs = db.scalars(select(GenerationRun).where(GenerationRun.plan_id == plan_id, GenerationRun.user_id == user.id)
                      .order_by(GenerationRun.created_at.desc()).limit(100)).all()
    return [{"id": r.id, "status": r.status, "slot": iso(r.slot), "article_id": r.article_id,
             "error": r.error, "created_at": iso(r.created_at)} for r in runs]


@app.get("/api/assets")
def list_assets(user: User = Depends(current_user), db: Session = Depends(db_session)):
    return [public_asset(a) for a in db.scalars(select(Asset).where(Asset.user_id == user.id).order_by(Asset.created_at.desc()))]


@app.post("/api/assets", status_code=201)
async def upload_asset(file: UploadFile = File(...), user: User = Depends(current_user), db: Session = Depends(db_session)):
    if db.scalar(select(func.count()).select_from(Asset).where(Asset.user_id == user.id)) >= 200:
        raise HTTPException(429, "素材数量已达上限")
    data = await file.read(10 * 1024 * 1024 + 1)
    if len(data) > 10 * 1024 * 1024:
        raise HTTPException(413, "图片大小不能超过 10 MB")
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        content_type, suffix = "image/png", ".png"
    elif data.startswith(b"\xff\xd8\xff"):
        content_type, suffix = "image/jpeg", ".jpg"
    elif data.startswith(b"RIFF") and data[8:12] == b"WEBP":
        content_type, suffix = "image/webp", ".webp"
    else:
        raise HTTPException(400, "仅支持 PNG、JPEG 或 WebP 图片")
    folder = DATA_DIR / "assets"
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    path = folder / (str(uuid4()) + suffix)
    path.write_bytes(data)
    path.chmod(0o600)
    obj = Asset(user_id=user.id, filename=Path(file.filename or "image").name[:255], content_type=content_type,
                size=len(data), path=str(path), sha256=hashlib.sha256(data).hexdigest())
    db.add(obj)
    try:
        db.commit()
    except Exception:
        path.unlink(missing_ok=True)
        raise
    return public_asset(obj)


@app.get("/api/assets/{asset_id}/content")
def asset_content(asset_id: str, user: User = Depends(current_user), db: Session = Depends(db_session)):
    obj = owned(db, Asset, asset_id, user)
    if not Path(obj.path).is_file():
        raise HTTPException(404, "图片文件不存在")
    return FileResponse(obj.path, media_type=obj.content_type, headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"})


@app.get("/api/accounts")
def list_accounts(user: User = Depends(current_user), db: Session = Depends(db_session)):
    return [public_account(a) for a in db.scalars(select(Account).where(Account.user_id == user.id).order_by(Account.created_at))]


@app.post("/api/accounts", status_code=201)
def create_account(data: AccountInput, user: User = Depends(current_user), db: Session = Depends(db_session)):
    if db.scalar(select(func.count()).select_from(Account).where(Account.user_id == user.id)) >= 10:
        raise HTTPException(429, "账号数量已达上限")
    if not data.label.strip():
        raise HTTPException(400, "账号名称不能为空")
    obj = Account(user_id=user.id, label=data.label.strip())
    db.add(obj)
    db.commit()
    return public_account(obj)


@app.get("/api/jobs")
def list_jobs(user: User = Depends(current_user), db: Session = Depends(db_session)):
    return [public_job(j) for j in db.scalars(select(Job).where(Job.user_id == user.id).order_by(Job.created_at.desc()))]


@app.post("/api/jobs", status_code=201)
def create_job(data: JobInput, user: User = Depends(current_user), db: Session = Depends(db_session)):
    if db.scalar(select(func.count()).select_from(Job).where(Job.user_id == user.id, Job.status == "queued")) >= 100:
        raise HTTPException(429, "待执行任务数量已达上限")
    article = owned(db, Article, data.article_id, user)
    account = owned(db, Account, data.account_id, user)
    digest = article_hash(article)
    if not article.approval_hash or not hmac.compare_digest(article.approval_hash, digest):
        raise HTTPException(409, "文章须先完成事实审校；修改后需要重新审批")
    assets = checked_assets(db, article.asset_ids, user)
    submission_digest = publication_hash(article)
    duplicate = db.scalar(select(Job.id).where(Job.account_id == account.id,
                           or_(Job.content_hash == submission_digest, Job.article_id == article.id),
                           Job.status.in_(["queued", "preparing", "submitting", "confirmed", "unknown"])).limit(1))
    if duplicate:
        raise HTTPException(409, "同一账号的相同内容已有任务或发布记录")
    when = data.scheduled_at
    if when.tzinfo is None:
        raise HTTPException(400, "计划时间必须包含时区")
    when = when.astimezone(timezone.utc).replace(tzinfo=None)
    obj = Job(user_id=user.id, article_id=article.id, account_id=account.id, scheduled_at=when,
              content_hash=submission_digest, snapshot={"title": article.title, "body": article.body, "facts": article.facts,
              "assets": [{"id": a.id, "path": a.path, "content_type": a.content_type, "sha256": a.sha256} for a in assets]})
    db.add(obj)
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(409, "同一账号的相同内容已有任务或发布记录") from None
    return public_job(obj)


@app.post("/api/jobs/{job_id}/cancel")
def cancel_job(job_id: str, user: User = Depends(current_user), db: Session = Depends(db_session)):
    obj = owned(db, Job, job_id, user)
    result = db.execute(update(Job).where(Job.id == obj.id, Job.status == "queued").values(status="cancelled", updated_at=now()))
    if result.rowcount != 1:
        db.rollback()
        raise HTTPException(409, "任务已经开始，不能取消")
    db.commit()
    db.refresh(obj)
    return public_job(obj)


@app.post("/api/jobs/{job_id}/mark-unknown")
def mark_job_unknown(job_id: str, user: User = Depends(current_user), db: Session = Depends(db_session)):
    obj = owned(db, Job, job_id, user)
    if obj.status not in {"preparing", "submitting"}:
        raise HTTPException(409, "任务无需此操作")
    if obj.updated_at > now() - timedelta(minutes=10):
        raise HTTPException(409, "任务可能仍在运行，请等待至少 10 分钟")
    changed = db.execute(update(Job).where(Job.id == obj.id, Job.status.in_(["preparing", "submitting"]),
                         Job.updated_at == obj.updated_at).values(status="unknown", updated_at=now(),
                         error="用户将超时任务标为结果未知，原文章禁止重复提交；账号仍被锁定"))
    if changed.rowcount != 1:
        db.rollback()
        raise HTTPException(409, "任务状态已变化")
    db.commit()
    return {"id": obj.id, "status": "unknown", "account_locked": True}


@app.post("/internal/worker/claim", dependencies=[Depends(worker_auth)])
def claim(db: Session = Depends(db_session)):
    candidates = db.scalars(select(Job).where(Job.status == "queued", Job.scheduled_at <= now())
                            .order_by(Job.scheduled_at, Job.created_at).limit(100)).all()
    for job in candidates:
        account_locked = db.execute(update(Account).where(Account.id == job.account_id, Account.user_id == job.user_id,
                                    Account.active_job_id.is_(None), Account.status == "connected")
                                    .values(active_job_id=job.id))
        if account_locked.rowcount != 1:
            db.rollback()
            continue
        claimed = db.execute(update(Job).where(Job.id == job.id, Job.status == "queued")
                             .values(status="preparing", updated_at=now()))
        if claimed.rowcount != 1:
            db.rollback()
            continue
        db.commit()
        return {"job": {"id": job.id, "user_id": job.user_id, "account_id": job.account_id,
                        "article_id": job.article_id, **job.snapshot}}
    return {"job": None}


@app.post("/internal/worker/jobs/{job_id}/state", dependencies=[Depends(worker_auth)])
def worker_state(job_id: str, data: StateInput, db: Session = Depends(db_session)):
    job = db.get(Job, job_id)
    if job is None:
        raise HTTPException(404, "任务不存在")
    allowed = {"preparing": {"submitting", "needs_login", "failed"},
               "submitting": {"confirmed", "unknown"}}
    if data.state not in allowed.get(job.status, set()):
        raise HTTPException(409, "任务状态不能转换")
    if data.state == "confirmed":
        url = urlsplit(str(data.details.get("url", "")))
        if not (url.scheme == "https" and url.hostname == "baijiahao.baidu.com" and not url.username and not url.password
                and data.details.get("publish_confirmed") is True and data.details.get("clicked") is True
                and data.details.get("evidence") in ("success_url", "success_text")):
            raise HTTPException(400, "缺少可核验的发布凭据")
    old_state = job.status
    changed = db.execute(update(Job).where(Job.id == job_id, Job.status == old_state)
                         .values(status=data.state, error=data.error, evidence=data.details, updated_at=now()))
    if changed.rowcount != 1:
        db.rollback()
        raise HTTPException(409, "任务状态已变化")
    if data.state in {"confirmed", "unknown", "needs_login", "failed"} and data.details.get("browser_closed") is True:
        values = {"active_job_id": None}
        if data.state == "needs_login":
            values["status"] = "login_required"
        db.execute(update(Account).where(Account.id == job.account_id, Account.active_job_id == job.id).values(**values))
    db.commit()
    return {"ok": True, "state": data.state}


@app.post("/internal/worker/sessions/{account_id}/closed", dependencies=[Depends(worker_auth)])
def browser_closed(account_id: str, data: BrowserClosedInput, db: Session = Depends(db_session)):
    if data.status not in {"connected", "login_required"}:
        raise HTTPException(400, "账号状态无效")
    changed = db.execute(update(Account).where(Account.id == account_id, Account.user_id == data.user_id,
                         Account.active_job_id == "login:" + data.session_id)
                         .values(active_job_id=None, status=data.status))
    db.commit()
    return {"ok": True, "released": changed.rowcount == 1}


def worker_url() -> str:
    return os.getenv("WORKER_URL", "http://127.0.0.1:8001").rstrip("/")


async def worker_request(method: str, path: str, payload=None):
    token = os.getenv("WORKER_TOKEN", "")
    if len(token) < 32:
        raise HTTPException(503, "浏览器执行器尚未配置")
    try:
        async with httpx.AsyncClient(timeout=60, follow_redirects=False) as client:
            response = await client.request(method, worker_url() + path, json=payload,
                                            headers={"Authorization": "Bearer " + token})
    except httpx.RequestError:
        raise HTTPException(503, "浏览器执行器不可用；请检查任务状态") from None
    if response.status_code == 410:
        raise HTTPException(410, "浏览器会话已结束，请重新连接")
    if response.status_code >= 400:
        raise HTTPException(502, "浏览器操作失败，请检查账号状态")
    return response


@app.get("/api/accounts/{account_id}/browser/status")
def browser_status(account_id: str, user: User = Depends(current_user), db: Session = Depends(db_session)):
    account = owned(db, Account, account_id, user)
    value = account.active_job_id or ""
    return {"busy": bool(value), "mode": "login" if value.startswith("login:") else ("job" if value else None),
            "session_id": value[6:] if value.startswith("login:") else None, "status": account.status}


@app.post("/api/accounts/{account_id}/browser/start")
async def browser_start(account_id: str, data: BrowserSessionInput | None = None,
                        user: User = Depends(current_user), db: Session = Depends(db_session)):
    account = owned(db, Account, account_id, user)
    if account.active_job_id is None:
        session_id = (data.session_id if data else None) or secrets.token_urlsafe(18)
        changed = db.execute(update(Account).where(Account.id == account.id, Account.active_job_id.is_(None))
                             .values(active_job_id="login:" + session_id))
        if changed.rowcount != 1:
            db.rollback()
            raise HTTPException(409, "账号正在使用")
        db.commit()
    elif not account.active_job_id.startswith("login:"):
        raise HTTPException(409, "该账号正在执行发布任务")
    session_id = account.active_job_id[6:]
    response = await worker_request("POST", f"/sessions/{account.id}/start", {"user_id": user.id, "session_id": session_id})
    result = response.json()
    result["session_id"] = session_id
    return result


@app.get("/api/accounts/{account_id}/browser/screenshot")
async def browser_screenshot(account_id: str, user: User = Depends(current_user), db: Session = Depends(db_session)):
    account = owned(db, Account, account_id, user)
    if not account.active_job_id or not account.active_job_id.startswith("login:"):
        raise HTTPException(410, "浏览器会话已结束，请重新连接")
    session_id = account.active_job_id[6:]
    response = await worker_request("GET", f"/sessions/{account.id}/screenshot?user_id={user.id}&session_id={session_id}")
    media_type = response.headers.get("content-type", "").split(";")[0]
    if media_type not in {"image/jpeg", "image/png"} or len(response.content) > 5 * 1024 * 1024:
        raise HTTPException(502, "浏览器画面无效")
    return Response(response.content, media_type=media_type, headers={"Cache-Control": "private, no-store"})


@app.post("/api/accounts/{account_id}/browser/action")
async def browser_action(account_id: str, data: BrowserAction, user: User = Depends(current_user), db: Session = Depends(db_session)):
    account = owned(db, Account, account_id, user)
    if not account.active_job_id or not account.active_job_id.startswith("login:"):
        raise HTTPException(409, "账号没有等待接管的浏览器")
    if data.action not in {"click", "drag", "key", "text", "scroll"}:
        raise HTTPException(400, "不支持的操作")
    if data.action in {"click", "drag"} and (data.x is None or data.y is None or not 0 <= data.x <= 1280 or not 0 <= data.y <= 800):
        raise HTTPException(400, "无效的坐标")
    if data.action == "drag" and (data.endX is None or data.endY is None or not 0 <= data.endX <= 1280 or not 0 <= data.endY <= 800):
        raise HTTPException(400, "无效的坐标")
    if data.action == "key" and data.key not in {"Enter", "Backspace", "Tab", "Escape", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Delete"}:
        raise HTTPException(400, "不支持的按键")
    if data.action == "text" and data.text is None:
        raise HTTPException(400, "请输入文本")
    if data.action == "scroll" and (data.deltaY is None or abs(data.deltaY) > 3000):
        raise HTTPException(400, "无效的滚动距离")
    response = await worker_request("POST", f"/sessions/{account.id}/action", {"user_id": user.id, "session_id": account.active_job_id[6:], **data.model_dump(exclude_none=True)})
    return response.json()


@app.post("/api/accounts/{account_id}/browser/finish")
async def browser_finish(account_id: str, user: User = Depends(current_user), db: Session = Depends(db_session)):
    account = owned(db, Account, account_id, user)
    if not account.active_job_id or not account.active_job_id.startswith("login:"):
        raise HTTPException(409, "账号没有等待接管的浏览器")
    response = await worker_request("POST", f"/sessions/{account.id}/finish", {"user_id": user.id, "session_id": account.active_job_id[6:]})
    data = response.json()
    if data.get("closed") is not True or data.get("status") not in {"connected", "login_required"}:
        raise HTTPException(502, "浏览器未确认关闭，账号仍被锁定")
    db.execute(update(Account).where(Account.id == account.id, Account.active_job_id == account.active_job_id)
               .values(active_job_id=None, status=data["status"]))
    db.commit()
    return {"closed": True, "status": data["status"]}
