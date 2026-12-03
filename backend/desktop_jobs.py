"""Disabled-by-default job API for authenticated desktop installations."""

import hashlib
import hmac
import os
import secrets
from pathlib import Path
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, Header, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field, StrictBool
from sqlalchemy import delete, or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from backend.models import (Account, AccountDeviceLink, AccountIdentity, ActiveIdentityLock,
                            Article, Asset, DesktopInstallation, DesktopJobClosure, Device, Job, JobDevice,
                            PublicationIdentityClaim, UnknownRecovery, User, now)


class ClosedReceipt(BaseModel):
    challenge: str = Field(pattern=r"^[A-Za-z0-9_-]{43}$")
    browser_closed: StrictBool


def create_router(api):
    router = APIRouter(prefix="/api/desktop/jobs")

    def authorize(db, user, authorization, device_token):
        if os.getenv("DESKTOP_PUBLISH_ENABLED", "false").lower() != "true":
            raise HTTPException(503, "本机自动发布暂未开放")
        api.require_multi_device(db)
        token_hash = api.desktop_token_hash(device_token)
        api.lock_desktop_user(db, user, authorization)
        api.require_multi_device(db)
        device, installation = api.authenticated_desktop(db, user, token_hash)
        return device, installation

    def active_binding(db, user, device, installation):
        if not installation.active_account_id:
            return None, None
        account = db.scalar(select(Account).where(Account.id == installation.active_account_id,
                            Account.user_id == user.id).with_for_update())
        link = db.get(AccountDeviceLink, (installation.active_account_id, device.id))
        identity = db.get(AccountIdentity, installation.active_account_id)
        if (not account or not link or not identity or identity.user_id != user.id or
                not identity.identity_kind or not identity.identity_value or
                link.identity_kind != identity.identity_kind or link.identity_value != identity.identity_value):
            return None, None
        return account, link

    def held_job(db, user, device, job_id):
        row = db.execute(select(Job, JobDevice, Account).join(JobDevice, JobDevice.job_id == Job.id)
                         .join(Account, Account.id == Job.account_id)
                         .where(Job.id == job_id, Job.user_id == user.id, Account.user_id == user.id,
                                JobDevice.device_id == device.id).with_for_update()).first()
        if not row:
            raise HTTPException(404, "任务不存在或不属于本机")
        job, owner, account = row
        if account.active_job_id != job.id:
            raise HTTPException(409, "本机不再持有该任务")
        claim = db.get(PublicationIdentityClaim, job.id)
        lock = db.get(ActiveIdentityLock, (owner.identity_kind, owner.identity_value))
        if (not claim or claim.identity_kind != owner.identity_kind or claim.identity_value != owner.identity_value or
                claim.article_id != job.article_id or not lock or lock.job_id != job.id):
            raise HTTPException(409, "任务缺少防重复记录，请人工核查")
        return job, owner, account

    @router.post("/claim")
    def claim(authorization: str | None = Header(default=None), x_device_token: str | None = Header(default=None),
              user: User = Depends(api.current_user), db: Session = Depends(api.db_session)):
        device, installation = authorize(db, user, authorization, x_device_token)
        # Historical incomplete ownership or identity locks cannot be silently bypassed.
        missing_owner = db.scalar(select(Job.id).outerjoin(JobDevice, JobDevice.job_id == Job.id).where(
            Job.status.in_(("preparing", "submitting", "confirmed", "unknown")), JobDevice.job_id.is_(None)).limit(1))
        missing_lock = db.scalar(select(Job.id).join(JobDevice, JobDevice.job_id == Job.id)
            .outerjoin(ActiveIdentityLock, ActiveIdentityLock.job_id == Job.id)
            .outerjoin(UnknownRecovery, UnknownRecovery.job_id == Job.id)
            .where(Job.status.in_(("preparing", "submitting", "unknown")), ActiveIdentityLock.job_id.is_(None),
                   UnknownRecovery.job_id.is_(None)).limit(1))
        if missing_owner or missing_lock:
            raise HTTPException(409, "存在待核查的历史任务，请先处理")
        account, link = active_binding(db, user, device, installation)
        if not account or account.active_job_id:
            return {"job": None}
        jobs = db.scalars(select(Job).where(Job.user_id == user.id, Job.account_id == account.id,
            Job.status == "queued", Job.scheduled_at <= now()).order_by(Job.scheduled_at, Job.created_at).limit(10)).all()
        for job in jobs:
            article = db.scalar(select(Article).where(Article.id == job.article_id, Article.user_id == user.id))
            if (not article or not article.approval_hash or
                    not hmac.compare_digest(article.approval_hash, api.article_hash(article)) or
                    not hmac.compare_digest(job.content_hash, api.publication_hash(article))):
                db.execute(update(Job).where(Job.id == job.id, Job.status == "queued").values(
                    status="failed", error="文章已修改或取消核对，请重新安排", updated_at=now()))
                db.commit()
                return {"job": None}
            digest = api.snapshot_content_hash(job.snapshot)
            duplicate = db.scalar(select(PublicationIdentityClaim.job_id).where(
                PublicationIdentityClaim.identity_kind == link.identity_kind,
                PublicationIdentityClaim.identity_value == link.identity_value,
                or_(PublicationIdentityClaim.article_id == job.article_id,
                    PublicationIdentityClaim.content_hash == digest)).limit(1))
            if duplicate:
                db.execute(update(Job).where(Job.id == job.id, Job.status == "queued").values(
                    status="duplicate_blocked", error="该百家号已有相同文章的发布风险记录", updated_at=now()))
                db.commit()
                return {"job": None}
            locked = db.execute(update(Account).where(Account.id == account.id, Account.user_id == user.id,
                                Account.active_job_id.is_(None)).values(active_job_id=job.id))
            changed = db.execute(update(Job).where(Job.id == job.id, Job.user_id == user.id,
                                 Job.status == "queued").values(status="preparing", updated_at=now()))
            if locked.rowcount != 1 or changed.rowcount != 1:
                db.rollback()
                return {"job": None}
            challenge = secrets.token_urlsafe(32)
            db.add(JobDevice(job_id=job.id, device_id=device.id, identity_kind=link.identity_kind,
                             identity_value=link.identity_value, identity_name=link.identity_name))
            db.add(DesktopJobClosure(job_id=job.id, user_id=user.id, device_id=device.id,
                                     challenge_hash=hashlib.sha256(challenge.encode()).hexdigest()))
            db.add(PublicationIdentityClaim(job_id=job.id, identity_kind=link.identity_kind,
                   identity_value=link.identity_value, article_id=job.article_id, content_hash=digest))
            db.add(ActiveIdentityLock(job_id=job.id, identity_kind=link.identity_kind,
                                      identity_value=link.identity_value))
            try:
                db.commit()
            except IntegrityError:
                db.rollback()
                return {"job": None}
            db.refresh(job)
            return {"job": api.local_job_data(job, link), "close_challenge": challenge}
        return {"job": None}

    @router.get("/{job_id}/assets/{asset_id}")
    def asset(job_id: str, asset_id: str, authorization: str | None = Header(default=None),
              x_device_token: str | None = Header(default=None), user: User = Depends(api.current_user),
              db: Session = Depends(api.db_session)):
        device, _ = authorize(db, user, authorization, x_device_token)
        job, _, _ = held_job(db, user, device, job_id)
        if job.status != "preparing":
            raise HTTPException(409, "任务不处于准备阶段")
        item = next((a for a in job.snapshot.get("assets", []) if a.get("id") == asset_id), None)
        asset = db.scalar(select(Asset).where(Asset.id == asset_id, Asset.user_id == user.id))
        if not item or not asset or not hmac.compare_digest(item.get("sha256", ""), asset.sha256):
            raise HTTPException(404, "图片不属于该任务")
        if not Path(asset.path).is_file():
            raise HTTPException(404, "图片文件不存在")
        return FileResponse(asset.path, media_type=asset.content_type,
                            headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"})

    @router.post("/{job_id}/state")
    def state(job_id: str, data: api.StateInput, authorization: str | None = Header(default=None),
              x_device_token: str | None = Header(default=None), user: User = Depends(api.current_user),
              db: Session = Depends(api.db_session)):
        device, installation = authorize(db, user, authorization, x_device_token)
        job, owner, _ = held_job(db, user, device, job_id)
        transitions = {"preparing": {"submitting", "needs_login", "failed"},
                       "submitting": {"confirmed", "unknown"}}
        if data.state not in transitions.get(job.status, set()):
            raise HTTPException(409, "任务状态不能转换，禁止重复提交")
        if data.state == "submitting":
            account, link = active_binding(db, user, device, installation)
            observed = data.details.get("observed_identity")
            if (not account or account.id != job.account_id or not link or
                    link.identity_kind != owner.identity_kind or link.identity_value != owner.identity_value or
                    not isinstance(observed, dict) or observed.get("kind") != owner.identity_kind or
                    observed.get("value") != owner.identity_value):
                raise HTTPException(409, "百家号身份未通过核对")
        if data.state == "confirmed":
            url = urlsplit(str(data.details.get("url", "")))
            if not (url.scheme == "https" and url.hostname == "baijiahao.baidu.com" and
                    not url.username and not url.password and data.details.get("publish_confirmed") is True and
                    data.details.get("clicked") is True and data.details.get("evidence") in ("success_url", "success_text")):
                raise HTTPException(400, "缺少可核验的发布凭据")
        changed = db.execute(update(Job).where(Job.id == job.id, Job.status == job.status).values(
            status=data.state, error=data.error, evidence=data.details, updated_at=now()))
        if changed.rowcount != 1:
            db.rollback()
            raise HTTPException(409, "任务状态已变化")
        # Outcome alone never releases the account or publication identity lock.
        db.commit()
        return {"ok": True, "state": data.state}

    @router.post("/{job_id}/closed")
    def closed(job_id: str, data: ClosedReceipt, authorization: str | None = Header(default=None),
               x_device_token: str | None = Header(default=None), user: User = Depends(api.current_user),
               db: Session = Depends(api.db_session)):
        device, _ = authorize(db, user, authorization, x_device_token)
        if data.browser_closed is not True:
            raise HTTPException(409, "浏览器尚未确认关闭")
        row = db.execute(select(Job, JobDevice, DesktopJobClosure).join(JobDevice, JobDevice.job_id == Job.id)
                         .join(DesktopJobClosure, DesktopJobClosure.job_id == Job.id)
                         .where(Job.id == job_id, Job.user_id == user.id, JobDevice.device_id == device.id,
                                DesktopJobClosure.user_id == user.id, DesktopJobClosure.device_id == device.id)
                         .with_for_update()).first()
        if not row:
            raise HTTPException(404, "任务不存在或不属于本机")
        job, owner, receipt = row
        digest = hashlib.sha256(data.challenge.encode()).hexdigest()
        if not hmac.compare_digest(receipt.challenge_hash, digest):
            raise HTTPException(403, "浏览器关闭回执无效")
        if job.status not in {"confirmed", "failed", "needs_login"}:
            raise HTTPException(409, "任务结果不确定，账号锁保持")
        if receipt.released_at is not None:
            if receipt.outcome != job.status:
                raise HTTPException(409, "关闭回执与任务结果不一致")
            return {"ok": True, "released": True}
        job, owner, account = held_job(db, user, device, job_id)
        # A successful release leaves the immutable publication claim intact.
        # Authentication and a challenge bind this client attestation; they do
        # not independently prove that the remote browser was actually closed.
        timestamp = now()
        changed_receipt = db.execute(update(DesktopJobClosure).where(
            DesktopJobClosure.job_id == job.id, DesktopJobClosure.user_id == user.id,
            DesktopJobClosure.device_id == device.id, DesktopJobClosure.challenge_hash == digest,
            DesktopJobClosure.released_at.is_(None)).values(released_at=timestamp, outcome=job.status))
        changed_job = db.execute(update(Job).where(Job.id == job.id, Job.user_id == user.id,
                                 Job.status == job.status).values(updated_at=timestamp))
        changed_account = db.execute(update(Account).where(Account.id == account.id, Account.user_id == user.id,
                                     Account.active_job_id == job.id).values(active_job_id=None))
        removed_lock = db.execute(delete(ActiveIdentityLock).where(
            ActiveIdentityLock.identity_kind == owner.identity_kind,
            ActiveIdentityLock.identity_value == owner.identity_value, ActiveIdentityLock.job_id == job.id))
        if any(result.rowcount != 1 for result in (changed_receipt, changed_job, changed_account, removed_lock)):
            db.rollback()
            raise HTTPException(409, "任务或账号状态已变化，请人工核查")
        db.commit()
        return {"ok": True, "released": True}

    return router
