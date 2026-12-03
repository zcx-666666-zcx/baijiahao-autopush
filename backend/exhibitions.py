"""User-owned exhibition facts and explicit, non-destructive imports."""

from datetime import timezone
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from sqlalchemy import select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from backend.models import Article, ArticleExhibition, Asset, Exhibition, now


LIMITS = {
    "name": 200, "start_time": 120, "end_time": 120, "venue": 300, "address": 300,
    "city": 120, "organizer": 300, "scale": 200, "scope": 4000, "highlights": 4000,
    "edition": 200, "host": 300, "co_organizer": 300, "audience": 4000,
    "exhibitors": 4000, "zones": 4000, "events": 4000, "admission": 4000,
}


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class AssetRef(StrictModel):
    asset_id: str = Field(min_length=1, max_length=128, pattern=r"^[A-Za-z0-9_-]+$")
    role: Literal["scene", "contact", "poster", "other"]


class ExhibitionInput(StrictModel):
    name: str = Field(min_length=1, max_length=200)
    start_time: str = Field(default="", max_length=120)
    end_time: str = Field(default="", max_length=120)
    venue: str = Field(default="", max_length=300)
    address: str = Field(default="", max_length=300)
    city: str = Field(default="", max_length=120)
    organizer: str = Field(default="", max_length=300)
    scale: str = Field(default="", max_length=200)
    scope: str = Field(default="", max_length=4000)
    highlights: str = Field(default="", max_length=4000)
    edition: str = Field(default="", max_length=200)
    host: str = Field(default="", max_length=300)
    co_organizer: str = Field(default="", max_length=300)
    audience: str = Field(default="", max_length=4000)
    exhibitors: str = Field(default="", max_length=4000)
    zones: str = Field(default="", max_length=4000)
    events: str = Field(default="", max_length=4000)
    admission: str = Field(default="", max_length=4000)
    visible: bool = True
    asset_refs: list[AssetRef] = Field(default_factory=list, max_length=50)

    @model_validator(mode="after")
    def check_name_and_refs(self):
        if not self.name.strip():
            raise ValueError("展会名称不能为空")
        ids = [item.asset_id for item in self.asset_refs]
        if len(ids) != len(set(ids)):
            raise ValueError("同一素材不能重复添加")
        return self


class ExhibitionPatch(StrictModel):
    revision: int = Field(ge=1)
    name: str | None = Field(default=None, max_length=200)
    start_time: str | None = Field(default=None, max_length=120)
    end_time: str | None = Field(default=None, max_length=120)
    venue: str | None = Field(default=None, max_length=300)
    address: str | None = Field(default=None, max_length=300)
    city: str | None = Field(default=None, max_length=120)
    organizer: str | None = Field(default=None, max_length=300)
    scale: str | None = Field(default=None, max_length=200)
    scope: str | None = Field(default=None, max_length=4000)
    highlights: str | None = Field(default=None, max_length=4000)
    edition: str | None = Field(default=None, max_length=200)
    host: str | None = Field(default=None, max_length=300)
    co_organizer: str | None = Field(default=None, max_length=300)
    audience: str | None = Field(default=None, max_length=4000)
    exhibitors: str | None = Field(default=None, max_length=4000)
    zones: str | None = Field(default=None, max_length=4000)
    events: str | None = Field(default=None, max_length=4000)
    admission: str | None = Field(default=None, max_length=4000)
    visible: bool | None = None
    asset_refs: list[AssetRef] | None = Field(default=None, max_length=50)

    @model_validator(mode="after")
    def reject_null_values(self):
        if any(value is None for value in self.model_dump(exclude_unset=True).values()):
            raise ValueError("字段不能为 null")
        if self.name is not None and not self.name.strip():
            raise ValueError("展会名称不能为空")
        if self.asset_refs is not None:
            ids = [item.asset_id for item in self.asset_refs]
            if len(ids) != len(set(ids)):
                raise ValueError("同一素材不能重复添加")
        return self


class Source(StrictModel):
    project: Literal["exhibition-collection"]
    id: str = Field(min_length=1, max_length=160)

    @field_validator("id")
    @classmethod
    def safe_identifier(cls, value: str):
        if not value.strip() or any(ord(char) < 32 or ord(char) == 127 for char in value):
            raise ValueError("来源标识无效")
        return value


class ImportExhibition(ExhibitionInput):
    source: Source
    # A local export must not attach images that the user has not uploaded.
    asset_refs: list[AssetRef] = Field(default_factory=list, max_length=0)


class ImportPayload(StrictModel):
    schema_version: Literal[1]
    exhibitions: list[ImportExhibition] = Field(max_length=500)

    @model_validator(mode="after")
    def unique_sources(self):
        keys = [(item.source.project, item.source.id) for item in self.exhibitions]
        if len(keys) != len(set(keys)):
            raise ValueError("导入文件中存在重复展会")
        return self


class ConfirmedImport(ImportPayload):
    confirmed: Literal[True]


def owned_exhibition(db: Session, user_id: str, exhibition_id: str, *, require_visible: bool = False):
    record = db.scalar(select(Exhibition).where(Exhibition.id == exhibition_id, Exhibition.user_id == user_id))
    if record is None:
        raise HTTPException(404, "展会不存在")
    if require_visible and not record.visible:
        raise HTTPException(409, "展会已停用")
    return record


def set_article_exhibition(db: Session, user_id: str, article_id: str, exhibition_id: str | None, *, require_visible: bool = True):
    article = db.scalar(select(Article).where(Article.id == article_id, Article.user_id == user_id))
    if not article:
        raise HTTPException(404, "文章不存在")
    if exhibition_id is not None:
        owned_exhibition(db, user_id, exhibition_id, require_visible=require_visible)
    current = db.get(ArticleExhibition, article_id)
    if current and current.user_id != user_id:
        raise HTTPException(409, "文章关联状态异常")
    if exhibition_id is None:
        if current:
            db.delete(current)
    elif current:
        current.exhibition_id = exhibition_id
    else:
        db.add(ArticleExhibition(article_id=article_id, exhibition_id=exhibition_id, user_id=user_id))


def public(record: Exhibition):
    return {**{key: record.fields.get(key, "") for key in LIMITS},
            "id": record.id, "visible": record.visible, "asset_refs": record.asset_refs,
            "revision": record.revision,
            "source": {"project": record.source_project, "id": record.source_id} if record.source_project else None,
            "created_at": record.created_at.replace(tzinfo=timezone.utc).isoformat(),
            "updated_at": record.updated_at.replace(tzinfo=timezone.utc).isoformat()}


def check_assets(db: Session, user_id: str, refs: list[dict]):
    ids = [item["asset_id"] for item in refs]
    if ids:
        existing = set(db.scalars(select(Asset.id).where(Asset.user_id == user_id, Asset.id.in_(ids))))
        if existing != set(ids):
            raise HTTPException(404, "图片不存在")


def imported_fields(item: ImportExhibition):
    return {key: getattr(item, key) for key in LIMITS}


def create_router(db_session, current_user):
    router = APIRouter()

    @router.get("/api/exhibitions")
    def list_exhibitions(user=Depends(current_user), db: Session = Depends(db_session)):
        rows = db.scalars(select(Exhibition).where(Exhibition.user_id == user.id).order_by(Exhibition.created_at.desc()))
        return [public(item) for item in rows]

    @router.post("/api/exhibitions", status_code=201)
    def create_exhibition(data: ExhibitionInput, user=Depends(current_user), db: Session = Depends(db_session)):
        values = data.model_dump()
        refs = values.pop("asset_refs")
        visible = values.pop("visible")
        check_assets(db, user.id, refs)
        record = Exhibition(user_id=user.id, fields=values, asset_refs=refs, visible=visible)
        db.add(record)
        db.commit()
        return public(record)

    def import_status(data: ImportPayload, user_id: str, db: Session):
        sources = {item.source.id for item in data.exhibitions}
        existing = set(db.scalars(select(Exhibition.source_id).where(
            Exhibition.user_id == user_id, Exhibition.source_project == "exhibition-collection",
            Exhibition.source_id.in_(sources)))) if sources else set()
        return [{"source_id": item.source.id, "name": item.name, "action": "skip" if item.source.id in existing else "create"}
                for item in data.exhibitions]

    @router.post("/api/exhibitions/import/preview")
    def preview_import(data: ImportPayload, user=Depends(current_user), db: Session = Depends(db_session)):
        return {"items": import_status(data, user.id, db)}

    @router.post("/api/exhibitions/import")
    def import_exhibitions(data: ConfirmedImport, user=Depends(current_user), db: Session = Depends(db_session)):
        status = import_status(data, user.id, db)
        for item, entry in zip(data.exhibitions, status):
            if entry["action"] == "create":
                db.add(Exhibition(user_id=user.id, fields=imported_fields(item), asset_refs=[], visible=item.visible,
                                  source_project=item.source.project, source_id=item.source.id))
        try:
            db.commit()
        except IntegrityError:
            db.rollback()
            raise HTTPException(409, "导入期间数据已变化，请重新预览") from None
        return {"created": sum(item["action"] == "create" for item in status),
                "skipped": sum(item["action"] == "skip" for item in status)}

    @router.get("/api/exhibitions/{exhibition_id}")
    def get_exhibition(exhibition_id: str, user=Depends(current_user), db: Session = Depends(db_session)):
        return public(owned_exhibition(db, user.id, exhibition_id))

    @router.patch("/api/exhibitions/{exhibition_id}")
    def edit_exhibition(exhibition_id: str, data: ExhibitionPatch, user=Depends(current_user), db: Session = Depends(db_session)):
        record = owned_exhibition(db, user.id, exhibition_id)
        values = data.model_dump(exclude_unset=True)
        revision = values.pop("revision")
        fields = dict(record.fields)
        for key in LIMITS:
            if key in values:
                fields[key] = values.pop(key)
        refs = values.pop("asset_refs", record.asset_refs)
        check_assets(db, user.id, refs)
        visible = values.pop("visible", record.visible)
        result = db.execute(update(Exhibition).where(Exhibition.id == exhibition_id,
                            Exhibition.user_id == user.id, Exhibition.revision == revision)
                            .values(fields=fields, asset_refs=refs, visible=visible,
                                    revision=revision + 1, updated_at=now()))
        if result.rowcount != 1:
            db.rollback()
            raise HTTPException(409, "展会已被修改，请刷新后重试")
        db.commit()
        db.refresh(record)
        return public(record)

    @router.get("/api/articles/{article_id}/exhibition")
    def article_exhibition(article_id: str, user=Depends(current_user), db: Session = Depends(db_session)):
        article = db.scalar(select(Article).where(Article.id == article_id, Article.user_id == user.id))
        if not article:
            raise HTTPException(404, "文章不存在")
        link = db.get(ArticleExhibition, article_id)
        return {"exhibition_id": link.exhibition_id if link and link.user_id == user.id else None}

    return router
