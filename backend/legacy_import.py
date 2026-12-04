"""Explicit, user-scoped import of a reviewed legacy export bundle."""
from __future__ import annotations

import hashlib
import io
import json
import os
import re
import stat
import tempfile
import threading
import warnings
import zipfile
from datetime import timedelta
from pathlib import Path
from uuid import uuid4

from fastapi import APIRouter, Depends, File, Form, Header, HTTPException, UploadFile
from PIL import Image, UnidentifiedImageError
from sqlalchemy import DateTime, ForeignKey, JSON, String, func, select, update
from sqlalchemy.orm import Mapped, mapped_column

from backend.exhibitions import LIMITS
from backend.models import Article, ArticleExhibition, Asset, Base, Exhibition, User, now

MAX_ARCHIVE = 100 * 1024 * 1024
MAX_UNCOMPRESSED = 100 * 1024 * 1024
MAX_IMAGE = 10 * 1024 * 1024
MAX_MANIFEST = 8 * 1024 * 1024
MAX_PIXELS = 25_000_000
MAX_TOTAL_PIXELS = 100_000_000
MAX_CLEANED_BYTES = 100 * 1024 * 1024
IMPORT_GATE = threading.BoundedSemaphore(1)
PROJECT = 'exhibition-collection'
ID = re.compile(r'^[A-Za-z0-9_-]{1,128}$')
HASH = re.compile(r'^[a-f0-9]{64}$')
IMAGE_PATH = re.compile(r'^images/([a-f0-9]{64})\.png$')


class ImportPreview(Base):
    __tablename__ = 'legacy_import_previews'
    user_id: Mapped[str] = mapped_column(ForeignKey('users.id'), primary_key=True)
    sha256: Mapped[str] = mapped_column(String(64), primary_key=True)
    expires_at: Mapped[object] = mapped_column(DateTime)


class ImportBatch(Base):
    __tablename__ = 'legacy_import_batches'
    user_id: Mapped[str] = mapped_column(ForeignKey('users.id'), primary_key=True)
    sha256: Mapped[str] = mapped_column(String(64), primary_key=True)
    result: Mapped[dict] = mapped_column(JSON)


class ImportedArticle(Base):
    __tablename__ = 'legacy_import_articles'
    user_id: Mapped[str] = mapped_column(ForeignKey('users.id'), primary_key=True)
    project: Mapped[str] = mapped_column(String(80), primary_key=True)
    source_id: Mapped[str] = mapped_column(String(128), primary_key=True)
    article_id: Mapped[str] = mapped_column(ForeignKey('articles.id'))


def invalid(message='迁移包格式不正确'):
    raise HTTPException(400, message)


def object_pairs(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            invalid('迁移包含重复字段')
        result[key] = value
    return result


def exact_keys(value, allowed, required):
    if not isinstance(value, dict) or not required <= value.keys() or value.keys() - allowed:
        invalid()


def text_field(value, limit, required=False):
    if not isinstance(value, str) or len(value) > limit or (required and not value.strip()):
        invalid()
    return value


def source_id(value, *, article=False):
    exact_keys(value, {'project', 'id'}, {'project', 'id'})
    identifier = value['id']
    if (value['project'] != PROJECT or not isinstance(identifier, str) or
            (article and not HASH.fullmatch(identifier)) or
            (not article and (not identifier.strip() or len(identifier) > 160 or
                              any(ord(c) < 32 or ord(c) == 127 for c in identifier)))):
        invalid()
    return identifier


def read_archive(stream):
    try:
        with zipfile.ZipFile(stream) as archive:
            items = archive.infolist()
            names = [item.filename for item in items]
            if (not 1 <= len(items) <= 401 or len(names) != len(set(names)) or 'manifest.json' not in names or
                    any(item.is_dir() or item.flag_bits & 1 or stat.S_ISLNK(item.external_attr >> 16) or
                        item.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED) or
                        (item.filename != 'manifest.json' and not IMAGE_PATH.fullmatch(item.filename))
                        for item in items) or sum(item.file_size for item in items) > MAX_UNCOMPRESSED):
                invalid('迁移包包含不允许的文件或内容过大')
            manifest_info = archive.getinfo('manifest.json')
            if manifest_info.file_size > MAX_MANIFEST:
                invalid('迁移包资料过大')
            manifest = json.loads(archive.read(manifest_info).decode('utf-8'), object_pairs_hook=object_pairs,
                                  parse_constant=lambda _: invalid())
            exact_keys(manifest, {'schema_version', 'exhibitions', 'articles'},
                       {'schema_version', 'exhibitions', 'articles'})
            exhibitions, articles = manifest['exhibitions'], manifest['articles']
            if type(manifest['schema_version']) is not int or manifest['schema_version'] != 1 or not isinstance(exhibitions, list) or not isinstance(articles, list) or not 1 <= len(exhibitions) <= 100 or len(articles) > 100:
                invalid()
            expo_ids, article_ids, referenced = set(), set(), set()
            for expo in exhibitions:
                exact_keys(expo, set(LIMITS) | {'source', 'visible'}, {'source', 'name', 'visible'})
                identifier = source_id(expo['source'])
                if identifier in expo_ids or type(expo['visible']) is not bool:
                    invalid()
                expo_ids.add(identifier)
                for key, limit in LIMITS.items():
                    text_field(expo.get(key, ''), limit, required=key == 'name')
            expo_images = {identifier: {} for identifier in expo_ids}
            for article in articles:
                exact_keys(article, {'source', 'exhibition_source_id', 'title', 'body', 'facts', 'images'},
                           {'source', 'exhibition_source_id', 'title', 'body', 'facts', 'images'})
                identifier = source_id(article['source'], article=True)
                if identifier in article_ids or article['exhibition_source_id'] not in expo_ids:
                    invalid()
                article_ids.add(identifier)
                text_field(article['title'], 200, True)
                body = text_field(article['body'], 50000, True)
                text_field(article['facts'], 30000, True)
                if len([p for p in re.split(r'\n\s*\n', body) if p.strip()]) != 4 or not isinstance(article['images'], list) or len(article['images']) != 4:
                    invalid('文章必须包含四段正文和四张图片')
                digests = []
                for index, image in enumerate(article['images']):
                    exact_keys(image, {'path', 'sha256', 'role'}, {'path', 'sha256', 'role'})
                    match = IMAGE_PATH.fullmatch(image['path']) if isinstance(image['path'], str) else None
                    if not match or image['sha256'] != match[1] or image['role'] != ('contact' if index == 1 else 'scene'):
                        invalid('文章图片格式不正确')
                    existing_role = expo_images[article['exhibition_source_id']].setdefault(match[1], image['role'])
                    if existing_role != image['role']:
                        invalid('同一图片不能同时作为现场图和联系方式图')
                    digests.append(match[1]); referenced.add(image['path'])
            if any(len(refs) > 50 for refs in expo_images.values()):
                invalid('单场展会图片不能超过50张，请减少所选文章')
            if set(names) != referenced | {'manifest.json'}:
                invalid('迁移包图片与文章不一致')
            images = {}
            pixels = 0
            cleaned_bytes = 0
            for name in referenced:
                info = archive.getinfo(name)
                if not 0 < info.file_size <= MAX_IMAGE:
                    invalid('图片大小不正确')
                data = archive.read(info)
                if hashlib.sha256(data).hexdigest() != IMAGE_PATH.fullmatch(name)[1]:
                    invalid('图片校验失败')
                try:
                    with warnings.catch_warnings():
                        warnings.simplefilter('error', Image.DecompressionBombWarning)
                        with Image.open(io.BytesIO(data)) as image:
                            if image.format != 'PNG' or image.width * image.height > MAX_PIXELS or getattr(image, 'n_frames', 1) != 1:
                                invalid('图片格式或尺寸不正确')
                            pixels += image.width * image.height
                            if pixels > MAX_TOTAL_PIXELS:
                                invalid('图片总尺寸过大，请减少所选内容')
                            image.load()
                            clean = image.convert('RGBA' if 'A' in image.getbands() else 'RGB')
                            out = io.BytesIO()
                            clean.save(out, 'PNG', optimize=True)
                            images[name] = out.getvalue()
                except (OSError, ValueError, UnidentifiedImageError, Image.DecompressionBombError, Image.DecompressionBombWarning):
                    invalid('图片格式或尺寸不正确')
                if len(images[name]) > MAX_IMAGE:
                    invalid('图片大小不正确')
                cleaned_bytes += len(images[name])
                if cleaned_bytes > MAX_CLEANED_BYTES:
                    invalid('图片总大小过大，请减少所选内容')
            for expo_id in expo_ids:
                clean_roles = {}
                for article in articles:
                    if article['exhibition_source_id'] != expo_id:
                        continue
                    for image in article['images']:
                        digest = hashlib.sha256(images[image['path']]).digest()
                        if clean_roles.setdefault(digest, image['role']) != image['role']:
                            invalid('同一图片不能同时作为现场图和联系方式图')
            return manifest, images
    except HTTPException:
        raise
    except (OSError, ValueError, KeyError, TypeError, UnicodeError, zipfile.BadZipFile, RuntimeError, EOFError):
        invalid()


async def read_upload(file):
    stream = tempfile.SpooledTemporaryFile(max_size=2 * 1024 * 1024)
    digest = hashlib.sha256()
    size = 0
    try:
        while chunk := await file.read(1024 * 1024):
            size += len(chunk)
            if size > MAX_ARCHIVE:
                raise HTTPException(413, '迁移包不能超过100 MB')
            digest.update(chunk)
            stream.write(chunk)
        stream.seek(0)
        manifest, images = read_archive(stream)
        return digest.hexdigest(), manifest, images
    finally:
        stream.close()
        await file.close()


def summary(digest, manifest):
    exhibitions, articles = manifest['exhibitions'], manifest['articles']
    return {'sha256': digest, 'counts': {'exhibitions': len(exhibitions), 'articles': len(articles),
            'images': len({image['sha256'] for article in articles for image in article['images']}),
            'contact_images': len(articles)},
            'exhibitions': [{'source_id': item['source']['id'], 'name': item['name']} for item in exhibitions],
            'articles': [{'title': item['title'], 'exhibition_source_id': item['exhibition_source_id'],
                          'image_count': len(item['images']), 'has_contact_image': True} for item in articles],
            'warnings': ['所选文章包含联系方式图片，请确认后再导入。'] if articles else []}


def create_router(*, current_user, db_session, data_dir, lock_user=None):
    router = APIRouter()

    def gate():
        if not IMPORT_GATE.acquire(blocking=False):
            raise HTTPException(429, '当前正在处理其他迁移包，请稍后重试')
        try:
            yield
        finally:
            IMPORT_GATE.release()

    def lock(db, user, authorization):
        if lock_user:
            lock_user(db, user, authorization)
        elif db.execute(update(User).where(User.id == user.id).values(username=User.username)).rowcount != 1:
            raise HTTPException(401, '登录已失效')

    @router.post('/api/import/preview')
    async def preview(file: UploadFile = File(...), authorization: str | None = Header(default=None), _gate=Depends(gate),
                      user=Depends(current_user), db=Depends(db_session)):
        digest, manifest, _ = await read_upload(file)
        lock(db, user, authorization)
        receipt = db.get(ImportPreview, (user.id, digest))
        if not receipt:
            receipt = ImportPreview(user_id=user.id, sha256=digest, expires_at=now() + timedelta(minutes=30))
            db.add(receipt)
        else:
            receipt.expires_at = now() + timedelta(minutes=30)
        db.commit()
        return summary(digest, manifest)

    @router.post('/api/import/commit')
    async def commit(file: UploadFile = File(...), preview_sha256: str = Form(...), _gate=Depends(gate),
                     authorization: str | None = Header(default=None), user=Depends(current_user), db=Depends(db_session)):
        digest, manifest, images = await read_upload(file)
        if not HASH.fullmatch(preview_sha256) or digest != preview_sha256:
            raise HTTPException(409, '文件与预览不一致，请重新预览')
        lock(db, user, authorization)
        existing = db.get(ImportBatch, (user.id, digest))
        if existing:
            return {'sha256': digest, 'imported': existing.result, 'already_imported': True}
        receipt = db.get(ImportPreview, (user.id, digest))
        if not receipt or receipt.expires_at <= now():
            raise HTTPException(409, '请先预览迁移包并确认导入')
        created = []
        try:
            expo_map = {}
            counts = {'exhibitions': 0, 'articles': 0, 'assets': 0, 'skipped_exhibitions': 0, 'skipped_articles': 0}
            new_expos = set()
            for item in manifest['exhibitions']:
                old_id = item['source']['id']
                expo = db.scalar(select(Exhibition).where(Exhibition.user_id == user.id,
                                 Exhibition.source_project == PROJECT, Exhibition.source_id == old_id))
                if expo:
                    counts['skipped_exhibitions'] += 1
                else:
                    expo = Exhibition(user_id=user.id, source_project=PROJECT, source_id=old_id,
                                      fields={key: item.get(key, '') for key in LIMITS}, asset_refs=[], visible=item['visible'])
                    db.add(expo); db.flush(); counts['exhibitions'] += 1; new_expos.add(expo.id)
                expo_map[old_id] = expo
            new_articles = [item for item in manifest['articles'] if not db.get(ImportedArticle, (user.id, PROJECT, item['source']['id']))]
            counts['skipped_articles'] = len(manifest['articles']) - len(new_articles)
            paths = {img['path'] for item in new_articles for img in item['images']}
            assets = {}
            assets_by_sha = {}
            missing = {}
            for name in paths:
                content = images[name]; sha = hashlib.sha256(content).hexdigest()
                if sha in assets_by_sha:
                    assets[name] = assets_by_sha[sha]
                    continue
                asset = db.scalar(select(Asset).where(Asset.user_id == user.id, Asset.sha256 == sha).limit(1))
                if asset:
                    assets[name] = assets_by_sha[sha] = asset
                else:
                    if sha not in missing:
                        missing[sha] = (content, [])
                    missing[sha][1].append(name)
            current = db.scalar(select(func.count()).select_from(Asset).where(Asset.user_id == user.id))
            duplicate_slots = sum(len(item['images']) - len({hashlib.sha256(images[image['path']]).digest()
                                                              for image in item['images']})
                                  for item in new_articles)
            if current + len(missing) + duplicate_slots > 200:
                raise HTTPException(409, '图片数量超过上限，请减少导入内容')
            folder = Path(data_dir) / 'assets'
            folder.mkdir(mode=0o700, parents=True, exist_ok=True)
            if not folder.is_dir() or folder.is_symlink():
                raise HTTPException(500, '素材目录不可用')
            for sha, (content, names) in missing.items():
                path = folder / (str(uuid4()) + '.png')
                with path.open('xb') as output:
                    created.append(path)
                    os.chmod(path, 0o600)
                    output.write(content)
                    output.flush()
                    os.fsync(output.fileno())
                asset = Asset(user_id=user.id, filename=path.name, content_type='image/png', size=len(content),
                              path=str(path), sha256=sha)
                db.add(asset); db.flush(); assets_by_sha[sha] = asset
                for name in names:
                    assets[name] = asset
                counts['assets'] += 1
            for item in new_articles:
                expo = expo_map[item['exhibition_source_id']]
                selected_assets = []
                used_ids = set()
                for image in item['images']:
                    asset = assets[image['path']]
                    if asset.id in used_ids:
                        content = images[image['path']]
                        path = folder / (str(uuid4()) + '.png')
                        with path.open('xb') as output:
                            created.append(path)
                            os.chmod(path, 0o600)
                            output.write(content)
                            output.flush()
                            os.fsync(output.fileno())
                        asset = Asset(user_id=user.id, filename=path.name, content_type='image/png',
                                      size=len(content), path=str(path), sha256=hashlib.sha256(content).hexdigest())
                        db.add(asset); db.flush(); counts['assets'] += 1
                    selected_assets.append(asset)
                    used_ids.add(asset.id)
                article = Article(user_id=user.id, title=item['title'], body=item['body'], facts=item['facts'],
                                  asset_ids=[asset.id for asset in selected_assets],
                                  approval_hash='', status='draft')
                db.add(article); db.flush()
                db.add(ArticleExhibition(article_id=article.id, exhibition_id=expo.id, user_id=user.id))
                db.add(ImportedArticle(user_id=user.id, project=PROJECT, source_id=item['source']['id'], article_id=article.id))
                refs = list(expo.asset_refs or [])
                original = len(refs)
                existing_ids = {ref.get('asset_id') for ref in refs if isinstance(ref, dict)}
                for image in item['images']:
                    asset_id = assets[image['path']].id
                    if asset_id not in existing_ids and len(refs) < 50:
                        refs.append({'asset_id': asset_id, 'role': image['role']})
                        existing_ids.add(asset_id)
                if len(refs) != original:
                    expo.asset_refs = refs
                    if expo.id not in new_expos:
                        expo.revision += 1
                        expo.updated_at = now()
                counts['articles'] += 1
            db.add(ImportBatch(user_id=user.id, sha256=digest, result=counts))
            db.delete(receipt)
            db.commit()
        except BaseException:
            db.rollback()
            for path in created:
                path.unlink(missing_ok=True)
            raise
        return {'sha256': digest, 'imported': counts, 'already_imported': False}

    return router
