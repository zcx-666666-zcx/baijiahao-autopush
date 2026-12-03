"""Disabled-by-default job API for authenticated desktop installations."""

import hashlib
import hmac
import json
import os
from pathlib import Path
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, Header, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field, StrictBool
from sqlalchemy import delete, or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from backend.models import (Account, AccountDeviceLink, AccountIdentity, ActiveIdentityLock,
                            Article, Asset, DesktopClaimRequest, DesktopJobClosure, DesktopJobStateEvent,
                            Job, JobDevice, PublicationIdentityClaim, SchemaMigration, UnknownRecovery, User, now)
from backend.migrations.desktop_job_protocol import VERSION as JOB_PROTOCOL_VERSION


class ClosedReceipt(BaseModel):
    challenge: str = Field(pattern=r"^[A-Za-z0-9_-]{43}$")
    browser_closed: StrictBool


class ClaimInput(BaseModel):
    request_id: str = Field(pattern=r"^[A-Za-z0-9_-]{43}$")
    close_challenge: str = Field(pattern=r"^[A-Za-z0-9_-]{43}$")


class StateEvent(BaseModel):
    event_id: str = Field(pattern=r"^[A-Za-z0-9_-]{43}$")
    state: str
    error: str = Field(default="", max_length=1000)
    details: dict = Field(default_factory=dict)


def create_router(api):
    router = APIRouter(prefix="/api/desktop/jobs")

    def authorize(db, user, authorization, device_token):
        if (not db.get(SchemaMigration, api.MULTI_DEVICE_MIGRATION_VERSION) or
                not db.get(SchemaMigration, JOB_PROTOCOL_VERSION)):
            raise HTTPException(503, "本机任务协议尚未完成数据迁移")
        token_hash = api.desktop_token_hash(device_token)
        api.lock_desktop_user(db, user, authorization)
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
    def claim(data: ClaimInput, authorization: str | None = Header(default=None), x_device_token: str | None = Header(default=None),
              user: User = Depends(api.current_user), db: Session = Depends(api.db_session)):
        device, installation = authorize(db, user, authorization, x_device_token)
        request_hash = hashlib.sha256(data.request_id.encode()).hexdigest()
        challenge_hash = hashlib.sha256(data.close_challenge.encode()).hexdigest()
        previous = db.scalar(select(DesktopClaimRequest).where(
            DesktopClaimRequest.user_id == user.id, DesktopClaimRequest.device_id == device.id,
            DesktopClaimRequest.request_hash == request_hash).with_for_update())
        if previous:
            if not hmac.compare_digest(previous.challenge_hash, challenge_hash):
                raise HTTPException(409, "领取请求与原记录不一致")
            if previous.status == "pending":
                return {"status": "pending", "recovery_only": True}
            if previous.status != "complete":
                raise HTTPException(409, "领取请求状态异常，请人工核查")
            if not previous.job_id:
                return {"job": None, "recovery_only": True}
            row = db.execute(select(Job, JobDevice).join(JobDevice, JobDevice.job_id == Job.id).where(
                Job.id == previous.job_id, Job.user_id == user.id, JobDevice.device_id == device.id)).first()
            if not row:
                raise HTTPException(409, "任务归属异常，请人工核查")
            return {"job": api.local_job_data(row[0], row[1]), "recovery_only": True}
        if os.getenv("DESKTOP_PUBLISH_ENABLED", "false").lower() != "true" or not api.multi_device_enabled():
            raise HTTPException(503, "本机自动发布暂未开放")

        request = DesktopClaimRequest(user_id=user.id, device_id=device.id, request_hash=request_hash,
                                      challenge_hash=challenge_hash)
        db.add(request)
        try:
            # Reserve even a no-job result before attempting any assignment.
            # A crash after this point can only replay the empty result.
            db.commit()
        except IntegrityError:
            db.rollback()
            raise HTTPException(409, "领取请求已存在，请以相同请求重试") from None
        device, installation = authorize(db, user, authorization, x_device_token)
        request = db.scalar(select(DesktopClaimRequest).where(DesktopClaimRequest.id == request.id).with_for_update())
        if request.status != "pending":
            return {"job": None, "recovery_only": True}
        def no_job():
            request.status = "complete"
            db.commit()
            return {"job": None, "recovery_only": False}

        if os.getenv("DESKTOP_PUBLISH_ENABLED", "false").lower() != "true" or not api.multi_device_enabled():
            return no_job()

        # Historical incomplete ownership or identity locks cannot be silently bypassed.
        account, link = active_binding(db, user, device, installation)
        if not account or account.active_job_id:
            return no_job()
        missing_owner = db.scalar(select(Job.id).outerjoin(JobDevice, JobDevice.job_id == Job.id).where(
            Job.user_id == user.id, Job.account_id == account.id,
            Job.status.in_(("preparing", "submitting", "confirmed", "unknown")),
            JobDevice.job_id.is_(None)).limit(1))
        same_identity = (JobDevice.identity_kind == link.identity_kind) & (JobDevice.identity_value == link.identity_value)
        missing_lock = db.scalar(select(Job.id).join(JobDevice, JobDevice.job_id == Job.id)
            .outerjoin(ActiveIdentityLock, ActiveIdentityLock.job_id == Job.id)
            .outerjoin(UnknownRecovery, UnknownRecovery.job_id == Job.id)
            .where(or_((Job.user_id == user.id) & (Job.account_id == account.id), same_identity),
                   Job.status.in_(("preparing", "submitting", "unknown")), ActiveIdentityLock.job_id.is_(None),
                   UnknownRecovery.job_id.is_(None)).limit(1))
        if missing_owner or missing_lock:
            raise HTTPException(409, "存在待核查的历史任务，请先处理")
        jobs = db.scalars(select(Job).where(Job.user_id == user.id, Job.account_id == account.id,
            Job.status == "queued", Job.scheduled_at <= now()).order_by(Job.scheduled_at, Job.created_at).limit(10)).all()
        for job in jobs:
            article = db.scalar(select(Article).where(Article.id == job.article_id, Article.user_id == user.id))
            if (not article or not article.approval_hash or
                    not hmac.compare_digest(article.approval_hash, api.article_hash(article)) or
                    not hmac.compare_digest(job.content_hash, api.publication_hash(article))):
                db.execute(update(Job).where(Job.id == job.id, Job.status == "queued").values(
                    status="failed", error="文章已修改或取消核对，请重新安排", updated_at=now()))
                return no_job()
            digest = api.snapshot_content_hash(job.snapshot)
            duplicate = db.scalar(select(PublicationIdentityClaim.job_id).where(
                PublicationIdentityClaim.identity_kind == link.identity_kind,
                PublicationIdentityClaim.identity_value == link.identity_value,
                or_(PublicationIdentityClaim.article_id == job.article_id,
                    PublicationIdentityClaim.content_hash == digest)).limit(1))
            if duplicate:
                db.execute(update(Job).where(Job.id == job.id, Job.status == "queued").values(
                    status="duplicate_blocked", error="该百家号已有相同文章的发布风险记录", updated_at=now()))
                return no_job()
            locked = db.execute(update(Account).where(Account.id == account.id, Account.user_id == user.id,
                                Account.active_job_id.is_(None)).values(active_job_id=job.id))
            changed = db.execute(update(Job).where(Job.id == job.id, Job.user_id == user.id,
                                 Job.status == "queued").values(status="preparing", updated_at=now()))
            if locked.rowcount != 1 or changed.rowcount != 1:
                db.rollback()
                return {"status": "pending", "recovery_only": True}
            db.add(JobDevice(job_id=job.id, device_id=device.id, identity_kind=link.identity_kind,
                             identity_value=link.identity_value, identity_name=link.identity_name))
            db.add(DesktopJobClosure(job_id=job.id, user_id=user.id, device_id=device.id,
                                     challenge_hash=challenge_hash))
            request.job_id = job.id
            request.status = "complete"
            db.add(PublicationIdentityClaim(job_id=job.id, identity_kind=link.identity_kind,
                   identity_value=link.identity_value, article_id=job.article_id, content_hash=digest))
            db.add(ActiveIdentityLock(job_id=job.id, identity_kind=link.identity_kind,
                                      identity_value=link.identity_value))
            try:
                db.commit()
            except IntegrityError:
                db.rollback()
                return {"status": "pending", "recovery_only": True}
            db.refresh(job)
            return {"job": api.local_job_data(job, link), "recovery_only": False}
        return no_job()

    @router.post("/claim/abandon")
    def abandon_claim(data: ClaimInput, authorization: str | None = Header(default=None),
                      x_device_token: str | None = Header(default=None), user: User = Depends(api.current_user),
                      db: Session = Depends(api.db_session)):
        device, _ = authorize(db, user, authorization, x_device_token)
        request_hash = hashlib.sha256(data.request_id.encode()).hexdigest()
        challenge_hash = hashlib.sha256(data.close_challenge.encode()).hexdigest()
        request = db.scalar(select(DesktopClaimRequest).where(
            DesktopClaimRequest.user_id == user.id, DesktopClaimRequest.device_id == device.id,
            DesktopClaimRequest.request_hash == request_hash).with_for_update())
        if not request:
            raise HTTPException(404, "领取请求不存在")
        if not hmac.compare_digest(request.challenge_hash, challenge_hash):
            raise HTTPException(409, "领取请求与原记录不一致")
        if request.job_id:
            raise HTTPException(409, "请求已有任务，须按任务状态核查")
        if request.status not in {"pending", "complete"}:
            raise HTTPException(409, "领取请求状态异常，请人工核查")
        if request.status == "pending":
            changed = db.execute(update(DesktopClaimRequest).where(
                DesktopClaimRequest.id == request.id, DesktopClaimRequest.status == "pending",
                DesktopClaimRequest.job_id.is_(None)).values(status="complete"))
            if changed.rowcount != 1:
                db.rollback()
                raise HTTPException(409, "领取请求已变化，请重试")
            db.commit()
        return {"job": None, "abandoned": True, "recovery_only": True}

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
    def state(job_id: str, data: StateEvent, authorization: str | None = Header(default=None),
              x_device_token: str | None = Header(default=None), user: User = Depends(api.current_user),
              db: Session = Depends(api.db_session)):
        device, installation = authorize(db, user, authorization, x_device_token)
        owned = db.scalar(select(Job.id).join(JobDevice, JobDevice.job_id == Job.id)
                          .join(DesktopJobClosure, DesktopJobClosure.job_id == Job.id)
                          .where(Job.id == job_id, Job.user_id == user.id, JobDevice.device_id == device.id,
                                 DesktopJobClosure.user_id == user.id, DesktopJobClosure.device_id == device.id))
        if not owned:
            raise HTTPException(404, "任务不存在或不属于本机")
        event_hash = hashlib.sha256(data.event_id.encode()).hexdigest()
        try:
            payload = json.dumps({"state": data.state, "error": data.error, "details": data.details},
                                 ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)
        except (TypeError, ValueError):
            raise HTTPException(400, "任务状态数据无效") from None
        payload_hash = hashlib.sha256(payload.encode()).hexdigest()
        event = db.scalar(select(DesktopJobStateEvent).where(DesktopJobStateEvent.job_id == job_id,
                          DesktopJobStateEvent.event_hash == event_hash))
        if event:
            if not hmac.compare_digest(event.payload_hash, payload_hash):
                raise HTTPException(409, "状态请求与原记录不一致")
            return {"ok": True, "state": event.state, "recovery_only": True}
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
        db.add(DesktopJobStateEvent(job_id=job.id, event_hash=event_hash,
                                    payload_hash=payload_hash, state=data.state))
        # Outcome alone never releases the account or publication identity lock.
        try:
            db.commit()
        except IntegrityError:
            db.rollback()
            raise HTTPException(409, "状态请求已存在，请以相同请求重试") from None
        return {"ok": True, "state": data.state, "recovery_only": False}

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
