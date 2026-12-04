import hashlib
import hmac
import json
import os
import re
import secrets
from datetime import datetime, timedelta, timezone
from pathlib import Path
from uuid import uuid4

import httpx
from fastapi import Depends, FastAPI, File, Header, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel, Field
from sqlalchemy import func, or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from backend.models import Account, AccountDevice, AccountDeviceLink, AccountIdentity, ActiveIdentityLock, Article, ArticleExhibition, Asset, AuthSession, Base, DATA_DIR, DesktopIdentityCandidate, DesktopInstallation, DesktopJobClosure, Device, GenerationPlan, GenerationRun, Job, JobDevice, PublicationIdentityClaim, SchemaMigration, SessionLocal, UnknownRecovery, User, engine, now
from backend.migrations.multi_device import VERSION as MULTI_DEVICE_MIGRATION_VERSION
from backend.publication_evidence import valid_submission_evidence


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
    if os.getenv("CLOUD_PUBLISH_ENABLED", "false").lower() != "true":
        raise HTTPException(403, "云端发布执行已关闭")
    configured = os.getenv("WORKER_TOKEN", "")
    if not configured or len(configured) < 32 or not hmac.compare_digest(bearer(authorization), configured):
        raise HTTPException(401, "执行器认证失败")


def current_device(authorization: str | None = Header(default=None), db: Session = Depends(db_session)) -> Device:
    token = bearer(authorization)
    token_hash = hashlib.sha256(token.encode()).hexdigest()
    device = db.scalar(select(Device).where(Device.token_hash == token_hash, Device.revoked.is_(False)))
    if device is None:
        raise HTTPException(401, "设备认证失败或已撤销")
    if device.last_seen_at is None or device.last_seen_at < now() - timedelta(seconds=30):
        device.last_seen_at = now()
        db.commit()
    return device


def iso(value: datetime) -> str:
    return value.replace(tzinfo=timezone.utc).isoformat()


def article_hash(article: Article) -> str:
    content = {"title": article.title, "body": article.body, "facts": article.facts, "asset_ids": article.asset_ids}
    return hashlib.sha256(json.dumps(content, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def publication_hash(article: Article) -> str:
    content = {"title": article.title, "body": article.body, "asset_ids": article.asset_ids}
    return hashlib.sha256(json.dumps(content, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def snapshot_content_hash(snapshot: dict) -> str:
    content = {"title": snapshot["title"], "body": snapshot["body"],
               "asset_sha256": [item["sha256"] for item in snapshot.get("assets", [])]}
    return hashlib.sha256(json.dumps(content, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def approved_job_article_matches(db, job, user_id):
    article = db.scalar(select(Article).where(Article.id == job.article_id,
                        Article.user_id == user_id).with_for_update())
    snapshot = job.snapshot
    try:
        claim = db.get(PublicationIdentityClaim, job.id)
        snapshot_ids = [asset["id"] for asset in snapshot["assets"]]
        return (article is not None and bool(article.approval_hash) and
                hmac.compare_digest(article.approval_hash, article_hash(article)) and
                hmac.compare_digest(job.content_hash, publication_hash(article)) and
                snapshot["title"] == article.title and snapshot["body"] == article.body and
                snapshot["facts"] == article.facts and snapshot_ids == article.asset_ids and
                claim is not None and hmac.compare_digest(claim.content_hash, snapshot_content_hash(snapshot)))
    except (KeyError, TypeError, ValueError):
        return False


def public_user(user):
    return {"id": user.id, "username": user.username, "is_admin": user.is_admin}


def public_article(item, db=None):
    link = db.get(ArticleExhibition, item.id) if db else None
    return {"id": item.id, "title": item.title, "body": item.body, "facts": item.facts,
            "asset_ids": item.asset_ids, "exhibition_id": link.exhibition_id if link and link.user_id == item.user_id else None,
            "status": item.status, "approved": bool(item.approval_hash and hmac.compare_digest(item.approval_hash, article_hash(item))),
            "created_at": iso(item.created_at), "updated_at": iso(item.updated_at)}


def public_asset(item):
    return {"id": item.id, "filename": item.filename, "content_type": item.content_type,
            "size": item.size, "sha256": item.sha256, "created_at": iso(item.created_at)}


def public_account(item, binding=None):
    return {"id": item.id, "label": item.label, "status": item.status, "busy": bool(item.active_job_id), "created_at": iso(item.created_at),
            "device_id": binding.device_id if binding else None,
            "identity_verified": bool(binding and binding.identity_kind and binding.identity_value),
            "identity": {"kind": binding.identity_kind, "value": binding.identity_value, "display_name": binding.identity_name} if binding and binding.identity_value else None,
            "identity_candidate": {"kind": binding.candidate_kind, "value": binding.candidate_value, "display_name": binding.candidate_name} if binding and binding.candidate_value else None}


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


class LoginCredentials(BaseModel):
    username: str = Field(min_length=3, max_length=64)
    password: str = Field(min_length=8, max_length=128)


class ArticleInput(BaseModel):
    title: str = Field(default="", max_length=200)
    body: str = Field(default="", max_length=50000)
    facts: str = Field(default="", max_length=30000)
    asset_ids: list[str] = Field(default_factory=list, max_length=20)
    exhibition_id: str | None = Field(default=None, max_length=128)


class ArticlePatch(BaseModel):
    title: str | None = Field(default=None, max_length=200)
    body: str | None = Field(default=None, max_length=50000)
    facts: str | None = Field(default=None, max_length=30000)
    asset_ids: list[str] | None = Field(default=None, max_length=20)
    exhibition_id: str | None = Field(default=None, max_length=128)


class AccountInput(BaseModel):
    label: str = Field(min_length=1, max_length=100)


class DeviceInput(BaseModel):
    name: str = Field(min_length=1, max_length=100)


class AccountDeviceInput(BaseModel):
    device_id: str | None = None


class IdentityInput(BaseModel):
    kind: str = Field(min_length=1, max_length=64, pattern=r"^[a-z0-9_]+$")
    value: str = Field(min_length=1, max_length=255)
    display_name: str = Field(default="", max_length=255)


class DesktopInstallationInput(BaseModel):
    installation_id: str = Field(min_length=22, max_length=128, pattern=r"^[A-Za-z0-9_-]+$")
    name: str = Field(min_length=1, max_length=100)


class DesktopIdentityInput(BaseModel):
    kind: str = Field(pattern=r"^baijiahao_id_sha256_v1$")
    value: str = Field(pattern=r"^[a-f0-9]{64}$")
    display_name: str = Field(pattern=r"^百家号 ID 尾号 \d{4}$")


class DesktopIdentityConfirmation(BaseModel):
    candidate_revision: str = Field(min_length=43, max_length=128, pattern=r"^[A-Za-z0-9_-]+$")
    account_id: str | None = Field(default=None, min_length=1, max_length=80, pattern=r"^[A-Za-z0-9_-]+$")
    label: str = Field(default="", max_length=100)
    reviewed: bool = False


class JobInput(BaseModel):
    article_id: str
    account_id: str
    scheduled_at: datetime


class GenerationInput(BaseModel):
    topic: str = Field(default='', max_length=300)
    facts: str = Field(default='', max_length=30000)
    style: str = Field(default="", max_length=1000)
    model: dict = Field(default_factory=dict)
    exhibition_id: str | None = Field(default=None, max_length=128)


class GenerationPlanInput(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    topic: str = Field(min_length=1, max_length=300)
    facts: str = Field(min_length=1, max_length=30000)
    style: str = Field(default="", max_length=1000)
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


class UnknownRecoveryInput(BaseModel):
    browser_closed: bool
    reviewed: bool
    result: str
    note: str = Field(min_length=1, max_length=1000)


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


def registration_enabled() -> bool:
    return os.getenv("REGISTRATION_ENABLED", "false").lower() == "true"


@app.get("/api/auth/settings")
def auth_settings(response: Response):
    response.headers["Cache-Control"] = "no-store"
    return {"registration_enabled": registration_enabled()}


def new_session(db, user):
    token = secrets.token_urlsafe(48)
    db.add(AuthSession(token_hash=hashlib.sha256(token.encode()).hexdigest(), user_id=user.id,
                       expires_at=now() + timedelta(hours=int(os.getenv("TOKEN_HOURS", "168")))))
    db.commit()
    return {"access_token": token, "token_type": "bearer", "user": public_user(user)}


@app.post("/api/auth/register", status_code=201)
def register(data: Credentials, db: Session = Depends(db_session)):
    if not registration_enabled():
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
def login(data: LoginCredentials, db: Session = Depends(db_session)):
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
    lock_desktop_user(db, user)
    session = db.get(AuthSession, hashlib.sha256(bearer(authorization).encode()).hexdigest())
    if session:
        db.delete(session)
        db.commit()
    return {"ok": True}


@app.get("/api/articles")
def list_articles(user: User = Depends(current_user), db: Session = Depends(db_session)):
    return [public_article(a, db) for a in db.scalars(select(Article).where(Article.user_id == user.id).order_by(Article.updated_at.desc()))]


@app.post("/api/articles", status_code=201)
def create_article(data: ArticleInput, user: User = Depends(current_user), db: Session = Depends(db_session)):
    if db.scalar(select(func.count()).select_from(Article).where(Article.user_id == user.id)) >= 500:
        raise HTTPException(429, "草稿数量已达上限")
    checked_assets(db, data.asset_ids, user)
    from backend.exhibitions import set_article_exhibition
    values = data.model_dump()
    exhibition_id = values.pop('exhibition_id')
    obj = Article(user_id=user.id, **values)
    db.add(obj)
    db.flush()
    if exhibition_id is not None:
        set_article_exhibition(db, user.id, obj.id, exhibition_id)
    db.commit()
    return public_article(obj, db)


@app.patch("/api/articles/{article_id}")
def edit_article(article_id: str, data: ArticlePatch, authorization: str | None = Header(default=None),
                 user: User = Depends(current_user), db: Session = Depends(db_session)):
    lock_article_changes(db, user, article_id, authorization)
    obj = owned(db, Article, article_id, user)
    values = data.model_dump(exclude_unset=True)
    has_exhibition = 'exhibition_id' in values
    exhibition_id = values.pop('exhibition_id', None)
    if any(value is None for value in values.values()):
        raise HTTPException(400, "文章字段不能为 null")
    if "asset_ids" in values:
        checked_assets(db, values["asset_ids"], user)
    for key, value in values.items():
        setattr(obj, key, value)
    if has_exhibition:
        from backend.exhibitions import set_article_exhibition
        set_article_exhibition(db, user.id, obj.id, exhibition_id)
    if values or has_exhibition:
        obj.approval_hash = ""
        obj.updated_at = now()
    db.commit()
    return public_article(obj, db)


@app.post("/api/articles/{article_id}/approve")
def approve_article(article_id: str, authorization: str | None = Header(default=None),
                    user: User = Depends(current_user), db: Session = Depends(db_session)):
    lock_article_changes(db, user, article_id, authorization)
    obj = owned(db, Article, article_id, user)
    if not obj.title.strip() or not obj.body.strip() or not obj.facts.strip():
        raise HTTPException(400, "审批前请填写标题、正文和事实依据")
    checked_assets(db, obj.asset_ids, user)
    obj.approval_hash = article_hash(obj)
    db.commit()
    return public_article(obj, db)


@app.delete("/api/articles/{article_id}")
def delete_article(article_id: str, authorization: str | None = Header(default=None),
                   user: User = Depends(current_user), db: Session = Depends(db_session)):
    lock_article_changes(db, user, article_id, authorization)
    obj = owned(db, Article, article_id, user)
    if db.scalar(select(Job.id).where(Job.article_id == obj.id).limit(1)):
        raise HTTPException(409, "文章已有发布记录，不能删除")
    link = db.get(ArticleExhibition, obj.id)
    if link:
        db.delete(link)
    db.delete(obj)
    db.commit()
    return {"ok": True}


def lock_article_changes(db, user, article_id, authorization):
    # Serialize edits with the task's submitting transition for this user.
    bearer(authorization)
    lock_desktop_user(db, user, authorization)
    if db.scalar(select(Job.id).where(Job.user_id == user.id, Job.article_id == article_id,
                                      Job.status == "submitting").limit(1)):
        raise HTTPException(409, "文章正在提交，请稍后再修改")


@app.post("/api/generation")
def generate(data: GenerationInput, user: User = Depends(current_user), db: Session = Depends(db_session)):
    from generation import GenerationError, generate_article
    from backend.model_config import get_model_config
    if set(data.model) - {"model"}:
        raise HTTPException(400, "模型地址与密钥由服务端配置")
    config = get_model_config(db, user.id, data.model.get('model', ''))
    topic, facts = data.topic.strip(), data.facts.strip()
    image_slots = []
    if data.exhibition_id:
        from backend.exhibitions import owned_exhibition
        exhibition = owned_exhibition(db, user.id, data.exhibition_id, require_visible=True)
        fields = exhibition.fields or {}
        topic = topic or str(fields.get('name', '')).strip()
        labels = {'name': '展会名称', 'start_time': '开始时间', 'end_time': '结束时间', 'venue': '场馆',
                  'address': '地址', 'city': '城市', 'organizer': '主办方', 'scale': '规模', 'scope': '展品范围',
                  'highlights': '亮点', 'edition': '届数', 'host': '承办方', 'co_organizer': '协办方',
                  'audience': '观众', 'exhibitors': '参展商', 'zones': '展区', 'events': '活动', 'admission': '入场'}
        extracted = '\n'.join(f'{label}：{fields[key]}' for key, label in labels.items()
                              if isinstance(fields.get(key), str) and fields[key].strip()
                              and not fields[key].strip().endswith('信息缺失'))
        facts = '\n'.join(part for part in (extracted, facts) if part)
        from generation import select_images
        refs = exhibition.asset_refs or []
        ids = [ref.get('asset_id') for ref in refs if isinstance(ref, dict)]
        owned_ids = set(db.scalars(select(Asset.id).where(Asset.user_id == user.id, Asset.id.in_(ids)))) if ids else set()
        image_slots = select_images([{'id': ref.get('asset_id'), 'kind': ref.get('role')} for ref in refs
                                     if isinstance(ref, dict) and ref.get('asset_id') in owned_ids])['image_slots']
        if len(image_slots) != 4:
            image_slots = []
    if not topic or not facts or len(facts) > 30000:
        raise HTTPException(400, '请填写文章主题和不超过 30000 字的参考资料')
    limit = now() - timedelta(minutes=1)
    claimed = db.execute(update(User).where(User.id == user.id,
                         or_(User.last_generation_at.is_(None), User.last_generation_at <= limit))
                         .values(last_generation_at=now()))
    if claimed.rowcount != 1:
        db.rollback()
        raise HTTPException(429, "生成请求过于频繁，请稍后再试")
    db.commit()
    try:
        result = generate_article({'topic': topic, 'facts': facts, 'style': data.style}, config)
    except GenerationError as exc:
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
            result.get("paragraphs", []), history, {"facts": facts})]
    except Exception:
        result.setdefault("warnings", []).append("历史相似度检查未完成，请人工核对。")
    result.update({'facts': facts, 'exhibition_id': data.exhibition_id, 'image_slots': image_slots})
    if data.exhibition_id and not image_slots:
        result.setdefault('warnings', []).append('展会图片不足三张现场图和一张联系方式图，请手动选择。')
    return result


@app.get("/api/generation/plans")
def list_generation_plans(user: User = Depends(current_user), db: Session = Depends(db_session)):
    plans = db.scalars(select(GenerationPlan).where(GenerationPlan.user_id == user.id).order_by(GenerationPlan.next_run_at)).all()
    return [{"id": p.id, "name": p.name, "topic": p.topic, "facts": p.facts, "style": p.style, "model": p.model,
             "interval_minutes": p.interval_minutes, "timezone_name": p.timezone_name, "next_run_at": iso(p.next_run_at),
             "enabled": p.enabled, "running": p.running, "last_error": p.last_error} for p in plans]


@app.post("/api/generation/plans", status_code=201)
def create_generation_plan(data: GenerationPlanInput, user: User = Depends(current_user), db: Session = Depends(db_session)):
    from backend.model_config import get_model_config
    selected_model = get_model_config(db, user.id, data.model)['model']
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
    values['model'] = selected_model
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
    if multi_device_enabled():
        require_multi_device(db)
        result = []
        for account in db.scalars(select(Account).where(Account.user_id == user.id).order_by(Account.created_at)):
            identity = db.scalar(select(AccountIdentity).where(AccountIdentity.account_id == account.id,
                                 AccountIdentity.user_id == user.id))
            item = public_account(account)
            if identity:
                item["identity_verified"] = True
                item["identity"] = {"kind": identity.identity_kind, "value": identity.identity_value,
                                    "display_name": identity.identity_name}
            result.append(item)
        return result
    return [public_account(a, db.get(AccountDevice, a.id)) for a in db.scalars(select(Account).where(Account.user_id == user.id).order_by(Account.created_at))]


@app.post("/api/accounts", status_code=201)
def create_account(data: AccountInput, user: User = Depends(current_user), db: Session = Depends(db_session)):
    require_legacy_binding_writes()
    if db.scalar(select(func.count()).select_from(Account).where(Account.user_id == user.id)) >= 10:
        raise HTTPException(429, "账号数量已达上限")
    if not data.label.strip():
        raise HTTPException(400, "账号名称不能为空")
    obj = Account(user_id=user.id, label=data.label.strip())
    db.add(obj)
    db.commit()
    return public_account(obj)


def public_device(device):
    return {"id": device.id, "name": device.name, "revoked": device.revoked,
            "created_at": iso(device.created_at), "last_seen_at": iso(device.last_seen_at) if device.last_seen_at else None}


def multi_device_enabled():
    return os.getenv("DESKTOP_MULTI_DEVICE_ENABLED", "false").lower() == "true"


def require_legacy_binding_writes():
    if multi_device_enabled():
        raise HTTPException(503, "旧版账号连接接口已停用，请更新客户端")


def require_multi_device(db):
    if not multi_device_enabled():
        raise HTTPException(503, "本机账号连接暂未开放")
    if not db.get(SchemaMigration, MULTI_DEVICE_MIGRATION_VERSION):
        raise HTTPException(503, "本机账号连接尚未完成数据迁移")


@app.get("/api/desktop/capability")
def desktop_capability(user: User = Depends(current_user), db: Session = Depends(db_session)):
    return {"enabled": bool(multi_device_enabled() and db.get(SchemaMigration, MULTI_DEVICE_MIGRATION_VERSION))}


def lock_desktop_user(db, user, authorization=None):
    # Serializes this user's registration and identity changes on SQLite and PostgreSQL.
    locked = db.execute(update(User).where(User.id == user.id).values(username=User.username))
    if locked.rowcount != 1:
        raise HTTPException(401, "登录已失效")
    if authorization is not None:
        session_hash = hashlib.sha256(bearer(authorization).encode()).hexdigest()
        auth_session = db.scalar(select(AuthSession).where(AuthSession.token_hash == session_hash,
                                 AuthSession.user_id == user.id, AuthSession.expires_at > now()).with_for_update())
        if not auth_session:
            raise HTTPException(401, "登录已失效")


def desktop_token_hash(value):
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_-]{43,128}", value):
        raise HTTPException(401, "本机凭据无效，请重新连接")
    return hashlib.sha256(value.encode()).hexdigest()


def authenticated_desktop(db, user, token_hash):
    row = db.execute(
        select(Device, DesktopInstallation).join(DesktopInstallation, DesktopInstallation.device_id == Device.id)
        .where(Device.token_hash == token_hash, Device.user_id == user.id, Device.revoked.is_(False),
               DesktopInstallation.user_id == user.id).with_for_update()
    ).first()
    if not row:
        raise HTTPException(401, "本机凭据无效，请重新连接")
    return row


@app.post("/api/desktop/installation")
def desktop_installation(data: DesktopInstallationInput, x_device_token: str | None = Header(default=None),
                         authorization: str | None = Header(default=None),
                         user: User = Depends(current_user), db: Session = Depends(db_session)):
    require_multi_device(db)
    token_hash = desktop_token_hash(x_device_token)
    if not data.name.strip():
        raise HTTPException(400, "本机名称无效")
    lock_desktop_user(db, user, authorization)
    require_multi_device(db)
    existing = db.scalar(select(DesktopInstallation).where(
        DesktopInstallation.user_id == user.id, DesktopInstallation.installation_id == data.installation_id
    ).with_for_update())
    device = db.scalar(select(Device).where(Device.token_hash == token_hash).with_for_update())
    if existing:
        if not device or device.id != existing.device_id or device.user_id != user.id or device.revoked:
            raise HTTPException(401, "本机凭据无效，请重新连接")
        return {"device_id": device.id}
    if device:
        if device.user_id != user.id or device.revoked or db.get(DesktopInstallation, device.id):
            raise HTTPException(401, "本机凭据无效，请重新连接")
    else:
        if db.scalar(select(func.count()).select_from(Device).where(Device.user_id == user.id, Device.revoked.is_(False))) >= 10:
            raise HTTPException(429, "本机连接数量已达上限")
        device = Device(user_id=user.id, name=data.name.strip(), token_hash=token_hash)
        db.add(device)
    try:
        db.flush()
        db.add(DesktopInstallation(device_id=device.id, user_id=user.id, installation_id=data.installation_id))
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(409, "本机连接状态已变化，请重试") from None
    return {"device_id": device.id}


@app.post("/api/desktop/installations/{device_id}/revoke")
def desktop_revoke_installation(device_id: str, authorization: str | None = Header(default=None),
                                user: User = Depends(current_user), db: Session = Depends(db_session)):
    require_multi_device(db)
    lock_desktop_user(db, user, authorization)
    require_multi_device(db)
    row = db.execute(select(Device, DesktopInstallation).join(
        DesktopInstallation, DesktopInstallation.device_id == Device.id
    ).where(Device.id == device_id, Device.user_id == user.id,
            DesktopInstallation.user_id == user.id).with_for_update()).first()
    if not row:
        raise HTTPException(404, "本机连接不存在")
    device, installation = row
    device.revoked = True
    installation.active_account_id = None
    candidate = db.get(DesktopIdentityCandidate, device.id)
    if candidate:
        db.delete(candidate)
    db.commit()
    return {"revoked": True}


@app.post("/api/desktop/identity/observe")
def desktop_identity_observe(data: DesktopIdentityInput, x_device_token: str | None = Header(default=None),
                             authorization: str | None = Header(default=None),
                             user: User = Depends(current_user), db: Session = Depends(db_session)):
    require_multi_device(db)
    token_hash = desktop_token_hash(x_device_token)
    lock_desktop_user(db, user, authorization)
    require_multi_device(db)
    device, installation = authenticated_desktop(db, user, token_hash)
    if db.scalar(select(Job.id).join(JobDevice, JobDevice.job_id == Job.id).where(
        JobDevice.device_id == device.id, Job.status.in_(("preparing", "submitting"))
    ).limit(1)):
        raise HTTPException(409, "本机任务尚未结束，请稍后再核对账号")
    revision = secrets.token_urlsafe(32)
    candidate = db.get(DesktopIdentityCandidate, device.id)
    if candidate is None:
        candidate = DesktopIdentityCandidate(device_id=device.id, user_id=user.id)
        db.add(candidate)
    elif candidate.user_id != user.id:
        raise HTTPException(409, "本机账号状态异常，请先核对")
    candidate.revision_hash = hashlib.sha256(revision.encode()).hexdigest()
    candidate.identity_kind, candidate.identity_value, candidate.identity_name = data.kind, data.value, data.display_name
    candidate.expires_at = now() + timedelta(minutes=10)
    installation.active_account_id = None
    match = db.scalar(select(AccountIdentity).where(AccountIdentity.user_id == user.id,
                      AccountIdentity.identity_kind == data.kind, AccountIdentity.identity_value == data.value))
    matched_account = db.scalar(select(Account).where(Account.id == match.account_id,
                                Account.user_id == user.id)) if match else None
    if match and not matched_account:
        raise HTTPException(409, "账号归属异常，请先核对")
    db.commit()
    return {"candidate_revision": revision, "matched_account":
            {"id": matched_account.id, "label": matched_account.label} if matched_account else None}


@app.post("/api/desktop/identity/confirm")
def desktop_identity_confirm(data: DesktopIdentityConfirmation, x_device_token: str | None = Header(default=None),
                             authorization: str | None = Header(default=None),
                             user: User = Depends(current_user), db: Session = Depends(db_session)):
    require_multi_device(db)
    if not data.reviewed:
        raise HTTPException(400, "请先核对百家号身份")
    token_hash = desktop_token_hash(x_device_token)
    lock_desktop_user(db, user, authorization)
    require_multi_device(db)
    device, installation = authenticated_desktop(db, user, token_hash)
    candidate = db.scalar(select(DesktopIdentityCandidate).where(
        DesktopIdentityCandidate.device_id == device.id, DesktopIdentityCandidate.user_id == user.id
    ).with_for_update())
    revision_hash = hashlib.sha256(data.candidate_revision.encode()).hexdigest()
    if not candidate or candidate.expires_at <= now() or not hmac.compare_digest(candidate.revision_hash, revision_hash):
        raise HTTPException(409, "账号信息已过期或变化，请重新核对")
    match = db.scalar(select(AccountIdentity).where(AccountIdentity.user_id == user.id,
                      AccountIdentity.identity_kind == candidate.identity_kind,
                      AccountIdentity.identity_value == candidate.identity_value))
    if match and data.account_id and data.account_id != match.account_id:
        raise HTTPException(409, "该百家号已关联其他账号，请重新核对")
    account_id = match.account_id if match else data.account_id
    account = db.scalar(select(Account).where(Account.id == account_id, Account.user_id == user.id).with_for_update()) if account_id else None
    if account_id and not account:
        raise HTTPException(404, "账号不存在")
    if account and account.active_job_id:
        raise HTTPException(409, "账号正在处理任务，请稍后再核对")
    if account and not match and db.get(AccountIdentity, account.id):
        raise HTTPException(409, "该账号已确认其他百家号，请重新核对")
    if not account:
        unresolved = db.scalar(select(Account.id).outerjoin(AccountIdentity, AccountIdentity.account_id == Account.id)
                               .where(Account.user_id == user.id, AccountIdentity.account_id.is_(None)).limit(1))
        if unresolved:
            raise HTTPException(409, "请先核对已有账号，避免重复创建")
        if db.scalar(select(func.count()).select_from(Account).where(Account.user_id == user.id)) >= 10:
            raise HTTPException(429, "百家号账号数量已达上限")
        label = data.label.strip() or f"百家号 尾号 {candidate.identity_name[-4:]}"
        account = Account(user_id=user.id, label=label)
        db.add(account)
    try:
        db.flush()
        if not match:
            db.add(AccountIdentity(account_id=account.id, user_id=user.id, identity_kind=candidate.identity_kind,
                                   identity_value=candidate.identity_value, identity_name=candidate.identity_name))
        link = db.get(AccountDeviceLink, (account.id, device.id))
        if link is None:
            link = AccountDeviceLink(account_id=account.id, device_id=device.id)
            db.add(link)
        link.identity_kind, link.identity_value, link.identity_name = candidate.identity_kind, candidate.identity_value, candidate.identity_name
        link.candidate_kind = link.candidate_value = link.candidate_name = ""
        installation.active_account_id = account.id
        db.delete(candidate)
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(409, "账号连接状态已变化，请重新核对") from None
    return {"account_id": account.id, "label": account.label}


def lock_account_for_binding(db, account):
    locked = db.execute(update(Account).where(Account.id == account.id, Account.user_id == account.user_id,
                        Account.active_job_id.is_(None)).values(active_job_id="binding"))
    if locked.rowcount != 1:
        db.rollback()
        raise HTTPException(409, "账号正在执行任务")


def unlock_account_for_binding(db, account):
    db.execute(update(Account).where(Account.id == account.id, Account.active_job_id == "binding")
               .values(active_job_id=None))


@app.get("/api/devices")
def list_devices(user: User = Depends(current_user), db: Session = Depends(db_session)):
    return [public_device(device) for device in db.scalars(select(Device).where(Device.user_id == user.id).order_by(Device.created_at))]


@app.post("/api/devices", status_code=201)
def create_device(data: DeviceInput, user: User = Depends(current_user), db: Session = Depends(db_session)):
    require_legacy_binding_writes()
    if not data.name.strip():
        raise HTTPException(400, "设备名称不能为空")
    if db.scalar(select(func.count()).select_from(Device).where(Device.user_id == user.id, Device.revoked.is_(False))) >= 10:
        raise HTTPException(429, "设备数量已达上限")
    token = secrets.token_urlsafe(48)
    device = Device(user_id=user.id, name=data.name.strip(), token_hash=hashlib.sha256(token.encode()).hexdigest())
    db.add(device)
    db.commit()
    return {"device": public_device(device), "device_token": token}


@app.post("/api/devices/{device_id}/revoke")
def revoke_device(device_id: str, user: User = Depends(current_user), db: Session = Depends(db_session)):
    require_legacy_binding_writes()
    device = db.scalar(select(Device).where(Device.id == device_id, Device.user_id == user.id))
    if device is None:
        raise HTTPException(404, "设备不存在")
    device.revoked = True
    db.commit()
    return public_device(device)


@app.post("/api/accounts/{account_id}/device")
def bind_account_device(account_id: str, data: AccountDeviceInput, user: User = Depends(current_user), db: Session = Depends(db_session)):
    require_legacy_binding_writes()
    account = owned(db, Account, account_id, user)
    lock_account_for_binding(db, account)
    binding = db.get(AccountDevice, account.id)
    if data.device_id is None:
        if binding:
            db.delete(binding)
        unlock_account_for_binding(db, account)
        db.commit()
        db.refresh(account)
        return public_account(account)
    device = db.scalar(select(Device).where(Device.id == data.device_id, Device.user_id == user.id, Device.revoked.is_(False)))
    if device is None:
        raise HTTPException(404, "设备不存在或已撤销")
    existing = db.scalar(select(AccountDevice).where(AccountDevice.device_id == device.id))
    if existing and existing.account_id != account.id:
        raise HTTPException(409, "验证期内一台设备只能绑定一个百家号账号")
    if binding is None:
        binding = AccountDevice(account_id=account.id, device_id=device.id)
        db.add(binding)
    elif binding.device_id != device.id:
        binding.device_id = device.id
        binding.identity_kind = binding.identity_value = binding.identity_name = ""
        binding.candidate_kind = binding.candidate_value = binding.candidate_name = ""
    unlock_account_for_binding(db, account)
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(409, "设备已绑定其他账号") from None
    db.refresh(account)
    return public_account(account, binding)


@app.post("/api/device/accounts/{account_id}/identity")
def report_account_identity(account_id: str, data: IdentityInput, device: Device = Depends(current_device), db: Session = Depends(db_session)):
    require_legacy_binding_writes()
    binding = db.scalar(select(AccountDevice).where(AccountDevice.account_id == account_id, AccountDevice.device_id == device.id))
    account = db.scalar(select(Account).where(Account.id == account_id, Account.user_id == device.user_id))
    if not account or not binding:
        raise HTTPException(404, "账号未绑定到该设备")
    lock_account_for_binding(db, account)
    binding = db.scalar(select(AccountDevice).where(AccountDevice.account_id == account_id,
                        AccountDevice.device_id == device.id).execution_options(populate_existing=True))
    if not binding:
        raise HTTPException(409, "设备绑定已变化")
    if not data.value.strip() or any(ord(c) < 32 for c in data.value + data.display_name):
        raise HTTPException(400, "账号身份无效")
    if data.kind != "baijiahao_id_sha256_v1" or not re.fullmatch(r"[0-9a-f]{64}", data.value):
        raise HTTPException(400, "不支持的账号身份格式")
    if (binding.identity_kind, binding.identity_value) != (data.kind, data.value):
        binding.identity_kind = binding.identity_value = binding.identity_name = ""
    binding.candidate_kind, binding.candidate_value, binding.candidate_name = data.kind, data.value.strip(), data.display_name.strip()
    unlock_account_for_binding(db, account)
    db.commit()
    return {"pending_confirmation": True}


@app.post("/api/accounts/{account_id}/identity/confirm")
def confirm_account_identity(account_id: str, data: IdentityInput, user: User = Depends(current_user), db: Session = Depends(db_session)):
    require_legacy_binding_writes()
    account = owned(db, Account, account_id, user)
    binding = db.get(AccountDevice, account.id)
    if not binding:
        raise HTTPException(409, "账号未绑定或正在执行任务")
    lock_account_for_binding(db, account)
    binding = db.scalar(select(AccountDevice).where(AccountDevice.account_id == account_id)
                        .execution_options(populate_existing=True))
    if not binding:
        raise HTTPException(409, "设备绑定已变化")
    if (data.kind, data.value, data.display_name) != (binding.candidate_kind, binding.candidate_value, binding.candidate_name):
        raise HTTPException(409, "设备报告的账号身份已变化，请重新确认")
    binding.identity_kind, binding.identity_value, binding.identity_name = data.kind, data.value, data.display_name
    binding.candidate_kind = binding.candidate_value = binding.candidate_name = ""
    unlock_account_for_binding(db, account)
    db.commit()
    db.refresh(account)
    return public_account(account, binding)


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


@app.post("/api/jobs/{job_id}/release-unknown")
def release_unknown(job_id: str, data: UnknownRecoveryInput, user: User = Depends(current_user), db: Session = Depends(db_session)):
    job = owned(db, Job, job_id, user)
    if db.get(DesktopJobClosure, job.id):
        raise HTTPException(409, "本机任务结果未知，账号锁保持；请等待安全恢复功能")
    if not data.browser_closed or not data.reviewed or data.result not in {"published", "not_found", "unconfirmed"} or not data.note.strip():
        raise HTTPException(400, "请确认本机浏览器已关闭并填写核查结果")
    if job.status != "unknown":
        raise HTTPException(409, "仅可处理结果未知的任务")
    if not db.get(PublicationIdentityClaim, job.id):
        raise HTTPException(409, "缺少文章防重复记录，请联系管理员核查")
    lock = db.scalar(select(ActiveIdentityLock).where(ActiveIdentityLock.job_id == job.id))
    if not lock:
        raise HTTPException(409, "任务没有可释放的身份锁")
    db.add(UnknownRecovery(job_id=job.id, user_id=user.id, result=data.result, note=data.note.strip()))
    db.delete(lock)
    db.execute(update(Account).where(Account.id == job.account_id, Account.user_id == user.id,
               Account.active_job_id == job.id).values(active_job_id=None))
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(409, "任务已经处理，请刷新状态") from None
    return {"id": job.id, "status": "unknown", "identity_lock_released": True}


def local_job_data(job, binding):
    assets = [{"id": a["id"], "content_type": a["content_type"], "sha256": a["sha256"]}
              for a in job.snapshot.get("assets", [])]
    return {"id": job.id, "user_id": job.user_id, "account_id": job.account_id,
            "article_id": job.article_id, "status": job.status, "title": job.snapshot["title"],
            "body": job.snapshot["body"], "facts": job.snapshot["facts"], "assets": assets,
            "expected_identity": {"kind": binding.identity_kind, "value": binding.identity_value,
                                  "display_name": binding.identity_name}}


@app.get("/api/device/me")
def device_me(device: Device = Depends(current_device), db: Session = Depends(db_session)):
    require_legacy_binding_writes()
    binding = db.scalar(select(AccountDevice).where(AccountDevice.device_id == device.id))
    account = db.scalar(select(Account).where(Account.id == binding.account_id, Account.user_id == device.user_id)) if binding else None
    return {"user_id": device.user_id, "device": public_device(device),
            "account": public_account(account, binding) if account else None}


@app.post("/api/device/claim")
def device_claim(device: Device = Depends(current_device), db: Session = Depends(db_session)):
    require_legacy_binding_writes()
    legacy_risk = db.scalar(select(Job.id).outerjoin(JobDevice, JobDevice.job_id == Job.id).where(
        Job.status.in_(["preparing", "submitting", "confirmed", "unknown"]), JobDevice.job_id.is_(None)).limit(1))
    if legacy_risk:
        raise HTTPException(409, "存在缺少身份归属的历史发布风险记录，须先由管理员核查迁移")
    unlocked_risk = db.scalar(select(Job.id).join(JobDevice, JobDevice.job_id == Job.id)
                              .outerjoin(ActiveIdentityLock, ActiveIdentityLock.job_id == Job.id)
                              .outerjoin(UnknownRecovery, UnknownRecovery.job_id == Job.id)
                              .where(Job.status.in_(["preparing", "submitting", "unknown"]),
                                     ActiveIdentityLock.job_id.is_(None), UnknownRecovery.job_id.is_(None)).limit(1))
    if unlocked_risk:
        raise HTTPException(409, "存在缺少身份执行锁的历史任务，须先由管理员核查迁移")
    active = db.execute(update(Device).where(Device.id == device.id, Device.revoked.is_(False)).values(last_seen_at=now()))
    if active.rowcount != 1:
        db.rollback()
        raise HTTPException(401, "设备认证失败或已撤销")
    binding = db.scalar(select(AccountDevice).where(AccountDevice.device_id == device.id))
    if not binding or not binding.identity_kind or not binding.identity_value:
        return {"job": None}
    account = db.scalar(select(Account).where(Account.id == binding.account_id, Account.user_id == device.user_id))
    if account is None or account.active_job_id:
        return {"job": None}
    jobs = db.scalars(select(Job).where(Job.user_id == device.user_id, Job.account_id == account.id,
                      Job.status == "queued", Job.scheduled_at <= now()).order_by(Job.scheduled_at, Job.created_at).limit(10)).all()
    for job in jobs:
        locked = db.execute(update(Account).where(Account.id == account.id, Account.user_id == device.user_id,
                            Account.active_job_id.is_(None)).values(active_job_id=job.id))
        if locked.rowcount != 1:
            db.rollback()
            return {"job": None}
        binding = db.scalar(select(AccountDevice).where(AccountDevice.account_id == account.id,
                            AccountDevice.device_id == device.id).execution_options(populate_existing=True))
        valid_device = db.scalar(select(Device.id).where(Device.id == device.id, Device.revoked.is_(False)))
        if not binding or not valid_device or not binding.identity_kind or not binding.identity_value:
            db.rollback()
            return {"job": None}
        claimed = db.execute(update(Job).where(Job.id == job.id, Job.user_id == device.user_id,
                             Job.status == "queued").values(status="preparing", updated_at=now()))
        if claimed.rowcount != 1:
            db.rollback()
            continue
        db.add(JobDevice(job_id=job.id, device_id=device.id, identity_kind=binding.identity_kind,
                         identity_value=binding.identity_value, identity_name=binding.identity_name))
        digest = snapshot_content_hash(job.snapshot)
        prior_jobs = db.scalars(select(Job).join(PublicationIdentityClaim, PublicationIdentityClaim.job_id == Job.id).where(
            PublicationIdentityClaim.identity_kind == binding.identity_kind,
            PublicationIdentityClaim.identity_value == binding.identity_value)).all()
        if any(snapshot_content_hash(prior.snapshot) == digest for prior in prior_jobs):
            db.rollback()
            db.execute(update(Job).where(Job.id == job.id, Job.status == "queued").values(
                status="duplicate_blocked", error="同一百家号身份已有相同内容的发布风险记录", updated_at=now()))
            db.commit()
            continue
        db.add(PublicationIdentityClaim(job_id=job.id, identity_kind=binding.identity_kind,
               identity_value=binding.identity_value, article_id=job.article_id, content_hash=digest))
        db.add(ActiveIdentityLock(job_id=job.id, identity_kind=binding.identity_kind,
                                identity_value=binding.identity_value))
        try:
            db.commit()
        except IntegrityError:
            db.rollback()
            conflict = db.scalar(select(PublicationIdentityClaim.job_id).where(
                PublicationIdentityClaim.identity_kind == binding.identity_kind,
                PublicationIdentityClaim.identity_value == binding.identity_value,
                or_(PublicationIdentityClaim.article_id == job.article_id,
                    PublicationIdentityClaim.content_hash == digest)).limit(1))
            if conflict:
                db.execute(update(Job).where(Job.id == job.id, Job.status == "queued")
                           .values(status="duplicate_blocked", error="同一百家号身份已有相同内容或文章的发布风险记录", updated_at=now()))
            db.commit()
            continue
        db.refresh(job)
        return {"job": local_job_data(job, binding)}
    return {"job": None}


def device_job(db, job_id, device):
    job = db.scalar(select(Job).join(JobDevice, JobDevice.job_id == Job.id).where(
        Job.id == job_id, Job.user_id == device.user_id, JobDevice.device_id == device.id))
    if job is None:
        raise HTTPException(404, "任务不存在或不属于该设备")
    return job


@app.get("/api/device/jobs/active")
def device_active_jobs(device: Device = Depends(current_device), db: Session = Depends(db_session)):
    jobs = db.scalars(select(Job).join(JobDevice, JobDevice.job_id == Job.id)
        .outerjoin(DesktopJobClosure, DesktopJobClosure.job_id == Job.id).where(
        DesktopJobClosure.job_id.is_(None),
        Job.user_id == device.user_id, JobDevice.device_id == device.id,
        Job.status.in_(["preparing", "submitting", "unknown"]))).all()
    return [{"id": job.id, "account_id": job.account_id, "status": job.status} for job in jobs]


@app.post("/api/device/jobs/{job_id}/recover")
def device_recover_job(job_id: str, device: Device = Depends(current_device), db: Session = Depends(db_session)):
    job = device_job(db, job_id, device)
    if db.get(DesktopJobClosure, job.id):
        raise HTTPException(409, "请使用新版任务接口")
    claimed = db.get(JobDevice, job.id)
    if not claimed or job.status not in {"preparing", "submitting", "unknown"}:
        raise HTTPException(409, "任务不处于可查看状态")
    return {"job": local_job_data(job, claimed)}


@app.get("/api/device/jobs/{job_id}/assets/{asset_id}")
def device_job_asset(job_id: str, asset_id: str, device: Device = Depends(current_device), db: Session = Depends(db_session)):
    job = device_job(db, job_id, device)
    if db.get(DesktopJobClosure, job.id):
        raise HTTPException(409, "请使用新版任务接口")
    if job.status != "preparing":
        raise HTTPException(409, "任务不处于准备阶段")
    item = next((a for a in job.snapshot.get("assets", []) if a.get("id") == asset_id), None)
    asset = db.scalar(select(Asset).where(Asset.id == asset_id, Asset.user_id == device.user_id))
    if not item or not asset or not hmac.compare_digest(item["sha256"], asset.sha256):
        raise HTTPException(404, "素材不属于该任务")
    if not Path(asset.path).is_file():
        raise HTTPException(404, "图片文件不存在")
    return FileResponse(asset.path, media_type=asset.content_type,
                        headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"})


@app.post("/internal/worker/claim", dependencies=[Depends(worker_auth)])
def claim(db: Session = Depends(db_session)):
    raise HTTPException(403, "云端发布执行已停用")


def transition_job(job, data, db):
    allowed = {"preparing": {"submitting", "needs_login", "failed"},
               "submitting": {"confirmed", "unknown"}}
    if data.state not in allowed.get(job.status, set()):
        raise HTTPException(409, "任务状态不能转换")
    if data.state == "confirmed":
        if not valid_submission_evidence(data.details):
            raise HTTPException(400, "缺少可核验的发布凭据")
    old_state = job.status
    changed = db.execute(update(Job).where(Job.id == job.id, Job.status == old_state)
                         .values(status=data.state, error=data.error, evidence=data.details, updated_at=now()))
    if changed.rowcount != 1:
        db.rollback()
        raise HTTPException(409, "任务状态已变化")
    if data.state in {"confirmed", "unknown", "needs_login", "failed"} and data.details.get("browser_closed") is True:
        values = {"active_job_id": None}
        if data.state == "needs_login":
            values["status"] = "login_required"
        db.execute(update(Account).where(Account.id == job.account_id, Account.active_job_id == job.id).values(**values))
        if data.state in {"confirmed", "needs_login", "failed"}:
            identity_lock = db.scalar(select(ActiveIdentityLock).where(ActiveIdentityLock.job_id == job.id))
            if identity_lock:
                db.delete(identity_lock)
        if data.state in {"needs_login", "failed"} and old_state == "preparing":
            claim = db.get(PublicationIdentityClaim, job.id)
            if claim:
                db.delete(claim)
    db.commit()
    return {"ok": True, "state": data.state}


@app.post("/api/device/jobs/{job_id}/state")
def device_job_state(job_id: str, data: StateInput, device: Device = Depends(current_device), db: Session = Depends(db_session)):
    user = db.get(User, device.user_id)
    if not user:
        raise HTTPException(401, "设备认证失败或已撤销")
    lock_desktop_user(db, user)
    active = db.execute(update(Device).where(Device.id == device.id, Device.revoked.is_(False)).values(last_seen_at=now()))
    if active.rowcount != 1:
        db.rollback()
        raise HTTPException(401, "设备认证失败或已撤销")
    job = device_job(db, job_id, device)
    if db.get(DesktopJobClosure, job.id):
        raise HTTPException(409, "请使用新版任务接口")
    binding = db.scalar(select(AccountDevice).where(AccountDevice.account_id == job.account_id,
                                                    AccountDevice.device_id == device.id))
    account = db.scalar(select(Account).where(Account.id == job.account_id, Account.user_id == device.user_id))
    if not binding or not account or account.active_job_id != job.id:
        raise HTTPException(409, "设备未持有该任务")
    claimed = db.get(JobDevice, job.id)
    if data.state == "submitting":
        observed = data.details.get("observed_identity")
        if not isinstance(observed, dict) or observed.get("kind") != claimed.identity_kind or observed.get("value") != claimed.identity_value:
            raise HTTPException(409, "百家号身份未通过核对")
        if not approved_job_article_matches(db, job, device.user_id):
            raise HTTPException(409, "文章已修改或取消核对，请重新安排")
    return transition_job(job, data, db)


@app.post("/internal/worker/jobs/{job_id}/state", dependencies=[Depends(worker_auth)])
def worker_state(job_id: str, data: StateInput, db: Session = Depends(db_session)):
    raise HTTPException(403, "云端发布执行已停用")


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
    raise HTTPException(403, "云端浏览器已关闭")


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


# Dependencies are injected after the application is defined to avoid a cycle.
from backend.desktop_jobs import create_router as create_desktop_job_router
from backend.exhibitions import create_router as create_exhibitions_router
from backend.model_config import create_router as create_model_config_router
from backend.legacy_import import create_router as create_legacy_import_router
import sys

app.include_router(create_desktop_job_router(sys.modules[__name__]))
app.include_router(create_exhibitions_router(db_session, current_user))
app.include_router(create_model_config_router(db_session, current_user, lock_desktop_user))
app.include_router(create_legacy_import_router(current_user=current_user, db_session=db_session, data_dir=DATA_DIR, lock_user=lock_desktop_user))
