"""Explicit legacy ZIP import, exercised only against isolated SQLite data."""
import hashlib
import io
import json
import os
import tempfile
import unittest
import zipfile
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker

_home = tempfile.TemporaryDirectory(prefix='bjh-import-module-')
with patch.dict(os.environ, {'DATA_DIR': _home.name, 'DATABASE_URL': 'sqlite:///:memory:'}):
    from backend.models import Base, User, Exhibition, Article, ArticleExhibition, Asset
    from backend.legacy_import import create_router


def package(extra=None):
    images = []
    for i in range(4):
        image = io.BytesIO()
        Image.new('RGBA', (4, 4), (i, 2, 3, 100)).save(image, 'PNG')
        raw = image.getvalue()
        images.append((hashlib.sha256(raw).hexdigest(), raw))
    manifest = {'schema_version': 1, 'exhibitions': [
        {'source': {'project': 'exhibition-collection', 'id': 'expo1'}, 'name': '展会', 'visible': True}
    ], 'articles': [{'source': {'project': 'exhibition-collection', 'id': 'a' * 64},
                    'exhibition_source_id': 'expo1', 'title': '测试文章', 'body': '一\n\n二\n\n三\n\n四',
                    'facts': '资料', 'images': [{'path': f'images/{digest}.png', 'sha256': digest,
                        'role': 'contact' if i == 1 else 'scene'} for i, (digest, _) in enumerate(images)]}]}
    if extra:
        extra(manifest)
    result = io.BytesIO()
    with zipfile.ZipFile(result, 'w') as z:
        z.writestr('manifest.json', json.dumps(manifest, ensure_ascii=False))
        for digest, raw in images:
            z.writestr(f'images/{digest}.png', raw)
    return result.getvalue()


class LegacyImportTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='bjh-import-test-')
        self.engine = create_engine(f'sqlite:///{self.temp.name}/db.sqlite', connect_args={'check_same_thread': False})
        Base.metadata.create_all(self.engine)
        self.sessions = sessionmaker(self.engine, expire_on_commit=False)
        with self.sessions.begin() as db:
            db.add_all([User(id='u1', username='one', password_hash='x'), User(id='u2', username='two', password_hash='x')])
        self.user_id = 'u1'
        def db_session():
            with self.sessions() as db:
                yield db
        def current_user():
            with self.sessions() as db:
                return db.get(User, self.user_id)
        api = FastAPI()
        api.include_router(create_router(current_user=current_user, db_session=db_session, data_dir=self.temp.name))
        self.client = TestClient(api)

    def tearDown(self):
        self.client.close(); self.engine.dispose(); self.temp.cleanup()

    def preview(self, raw):
        return self.client.post('/api/import/preview', files={'file': ('bundle.zip', raw, 'application/zip')})

    def commit(self, raw, digest):
        return self.client.post('/api/import/commit', files={'file': ('bundle.zip', raw, 'application/zip')},
                                data={'preview_sha256': digest})

    def test_preview_then_commit_is_private_unapproved_and_idempotent(self):
        raw = package(); preview = self.preview(raw)
        self.assertEqual(preview.status_code, 200, preview.text)
        self.assertEqual(preview.json()['counts']['contact_images'], 1)
        digest = preview.json()['sha256']
        first = self.commit(raw, digest); self.assertEqual(first.status_code, 200, first.text)
        second = self.commit(raw, digest); self.assertTrue(second.json()['already_imported'])
        with self.sessions() as db:
            self.assertEqual(len(db.scalars(select(Exhibition)).all()), 1)
            articles = db.scalars(select(Article)).all(); self.assertEqual(len(articles), 1)
            self.assertEqual((articles[0].user_id, articles[0].approval_hash, articles[0].status), ('u1', '', 'draft'))
            self.assertEqual(len(db.scalars(select(ArticleExhibition)).all()), 1)
            self.assertEqual(len(db.scalars(select(Asset)).all()), 4)
        self.user_id = 'u2'
        self.assertEqual(self.commit(raw, digest).status_code, 409)
        self.assertEqual(self.preview(raw).status_code, 200)
        other = self.commit(raw, digest)
        self.assertFalse(other.json()['already_imported'])

    def test_later_article_import_adds_images_to_existing_exhibition(self):
        expo_only = package(lambda m: m.update(articles=[]))
        # A bundle with no articles contains no image entries.
        output = io.BytesIO()
        with zipfile.ZipFile(io.BytesIO(expo_only)) as old, zipfile.ZipFile(output, 'w') as new:
            new.writestr('manifest.json', old.read('manifest.json'))
        expo_only = output.getvalue()
        first = self.preview(expo_only)
        self.assertEqual(first.status_code, 200, first.text)
        self.assertEqual(self.commit(expo_only, first.json()['sha256']).status_code, 200)
        raw = package()
        second = self.preview(raw)
        self.assertEqual(second.status_code, 200, second.text)
        self.assertEqual(self.commit(raw, second.json()['sha256']).status_code, 200)
        with self.sessions() as db:
            expo = db.scalar(select(Exhibition))
            self.assertEqual(len(expo.asset_refs), 4)
            self.assertEqual([ref['role'] for ref in expo.asset_refs], ['scene', 'contact', 'scene', 'scene'])

    def test_changed_archive_and_malicious_entry_rejected_before_write(self):
        raw = package(); preview = self.preview(raw).json()
        self.assertEqual(self.commit(raw + b'x', preview['sha256']).status_code, 409)
        out = io.BytesIO()
        with zipfile.ZipFile(out, 'w') as z:
            z.writestr('../escape', 'bad'); z.writestr('manifest.json', '{}')
        self.assertEqual(self.preview(out.getvalue()).status_code, 400)
        with self.sessions() as db:
            self.assertEqual(db.scalars(select(Article)).all(), [])

    def test_bad_image_hash_and_unexpected_secret_rejected(self):
        raw = package(lambda m: m['articles'][0]['images'][0].update(sha256='b' * 64))
        self.assertEqual(self.preview(raw).status_code, 400)
        raw = package(lambda m: m['exhibitions'][0].update(api_key='do-not-import'))
        self.assertEqual(self.preview(raw).status_code, 400)

    def test_repeated_scene_image_preserves_four_distinct_slots(self):
        def repeat_scene(manifest):
            manifest['articles'][0]['images'][2] = dict(manifest['articles'][0]['images'][0])
        raw = package(repeat_scene)
        # Remove the original unreferenced entry, keeping the bundle strict.
        output = io.BytesIO()
        with zipfile.ZipFile(io.BytesIO(raw)) as old, zipfile.ZipFile(output, 'w') as new:
            manifest = json.loads(old.read('manifest.json'))
            paths = {image['path'] for image in manifest['articles'][0]['images']}
            new.writestr('manifest.json', json.dumps(manifest, ensure_ascii=False))
            for path in paths:
                new.writestr(path, old.read(path))
        raw = output.getvalue()
        preview = self.preview(raw)
        self.assertEqual(preview.status_code, 200, preview.text)
        result = self.commit(raw, preview.json()['sha256'])
        self.assertEqual(result.status_code, 200, result.text)
        with self.sessions() as db:
            article = db.scalar(select(Article))
            self.assertEqual(len(set(article.asset_ids)), 4)
            first, repeated = db.get(Asset, article.asset_ids[0]), db.get(Asset, article.asset_ids[2])
            self.assertEqual(first.sha256, repeated.sha256)
            self.assertEqual(article.approval_hash, '')

    def test_bad_png_metadata_is_removed_and_alpha_preserved(self):
        raw = package(); digest = self.preview(raw).json()['sha256']
        self.assertEqual(self.commit(raw, digest).status_code, 200)
        with self.sessions() as db:
            assets = db.scalars(select(Asset)).all()
            for asset in assets:
                with Image.open(asset.path) as image:
                    self.assertEqual(image.mode, 'RGBA')
                    self.assertEqual(image.getpixel((0, 0))[3], 100)

    def test_write_failure_rolls_back_and_removes_created_files(self):
        raw = package(); digest = self.preview(raw).json()['sha256']
        with patch('backend.legacy_import.os.fsync', side_effect=OSError('disk failure')):
            with self.assertRaises(OSError):
                self.commit(raw, digest)
        with self.sessions() as db:
            self.assertEqual(db.scalars(select(Article)).all(), [])
            self.assertEqual(db.scalars(select(Exhibition)).all(), [])
            self.assertEqual(db.scalars(select(Asset)).all(), [])
        from pathlib import Path
        self.assertEqual(list((Path(self.temp.name) / 'assets').glob('*')), [])

    def test_zip_bomb_size_is_rejected(self):
        raw = package()
        with patch('backend.legacy_import.MAX_UNCOMPRESSED', 10):
            self.assertEqual(self.preview(raw).status_code, 400)

    def test_decoded_pixel_budget_and_cleaned_size_are_bounded(self):
        raw = package()
        with patch('backend.legacy_import.MAX_TOTAL_PIXELS', 10):
            self.assertEqual(self.preview(raw).status_code, 400)
        with patch('backend.legacy_import.MAX_CLEANED_BYTES', 10):
            self.assertEqual(self.preview(raw).status_code, 400)

    def test_busy_import_fails_without_waiting(self):
        from backend.legacy_import import IMPORT_GATE
        self.assertTrue(IMPORT_GATE.acquire(blocking=False))
        try:
            self.assertEqual(self.preview(package()).status_code, 429)
        finally:
            IMPORT_GATE.release()

    def test_unicode_source_identifier_is_supported(self):
        def update(m):
            m['exhibitions'][0]['source']['id'] = '国际展会'
            m['articles'][0]['exhibition_source_id'] = '国际展会'
        raw = package(update); preview = self.preview(raw)
        self.assertEqual(preview.status_code, 200, preview.text)
        self.assertEqual(self.commit(raw, preview.json()['sha256']).status_code, 200)

    def test_real_export_format_can_be_imported(self):
        from test_legacy_export import LegacyExportTests
        fixture = LegacyExportTests('test_selected_article_has_ordered_images_without_metadata')
        fixture.setUp()
        try:
            fixture.export(article_paths=[fixture.article], include_contact_image=True)
            raw = fixture.out.read_bytes()
            preview = self.preview(raw)
            self.assertEqual(preview.status_code, 200, preview.text)
            imported = self.commit(raw, preview.json()['sha256'])
            self.assertEqual(imported.status_code, 200, imported.text)
            with self.sessions() as db:
                article = db.scalar(select(Article))
                self.assertEqual(article.body, '第一段\n\n第二段\n\n第三段\n\n第四段')
                self.assertEqual(len(article.asset_ids), 4)
        finally:
            fixture.tearDown()


if __name__ == '__main__':
    unittest.main()
