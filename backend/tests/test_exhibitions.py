"""Exercise exhibition ownership and imports against an isolated database."""

import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi import FastAPI, Header, HTTPException
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

_import_dir = tempfile.TemporaryDirectory(prefix="exhibitions-test-import-")
with patch.dict(os.environ, {"DATA_DIR": _import_dir.name, "DATABASE_URL": "sqlite:///:memory:"}):
    from backend.exhibitions import create_router, set_article_exhibition
    from backend.models import Article, Asset, Base, User


class ExhibitionApiTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="exhibitions-api-")
        self.engine = create_engine(f"sqlite:///{Path(self.temp.name) / 'isolated.db'}", connect_args={"check_same_thread": False})
        Base.metadata.create_all(self.engine)
        self.sessions = sessionmaker(bind=self.engine, expire_on_commit=False)
        with self.sessions() as db:
            db.add_all([User(id="u1", username="user-1", password_hash="none"),
                        User(id="u2", username="user-2", password_hash="none"),
                        Article(id="article-1", user_id="u1", title="草稿", body="", facts="", asset_ids=[]),
                        Article(id="article-2", user_id="u2", title="草稿", body="", facts="", asset_ids=[]),
                        Asset(id="a1", user_id="u1", filename="one.jpg", content_type="image/jpeg", size=1, path="unused", sha256="a" * 64),
                        Asset(id="a2", user_id="u2", filename="two.jpg", content_type="image/jpeg", size=1, path="unused", sha256="b" * 64)])
            db.commit()

        def db_session():
            with self.sessions() as db:
                yield db

        def current_user(authorization: str = Header(default="")):
            user_id = {"Bearer first": "u1", "Bearer second": "u2"}.get(authorization)
            if not user_id:
                raise HTTPException(401, "请先登录")
            with self.sessions() as db:
                return db.get(User, user_id)

        app = FastAPI()
        app.include_router(create_router(db_session, current_user))
        self.client = TestClient(app)
        self.first = {"Authorization": "Bearer first"}
        self.second = {"Authorization": "Bearer second"}

    def tearDown(self):
        self.client.close()
        self.engine.dispose()
        self.temp.cleanup()

    def create(self, **values):
        return self.client.post("/api/exhibitions", headers=self.first, json={"name": "示例展会", **values})

    def test_users_cannot_read_or_edit_another_users_exhibition(self):
        response = self.create(city="上海", asset_refs=[{"asset_id": "a1", "role": "scene"}])
        self.assertEqual(response.status_code, 201, response.text)
        item = response.json()
        self.assertEqual(self.client.get("/api/exhibitions", headers=self.second).json(), [])
        self.assertEqual(self.client.get(f"/api/exhibitions/{item['id']}", headers=self.second).status_code, 404)
        self.assertEqual(self.client.patch(f"/api/exhibitions/{item['id']}", headers=self.second,
                                          json={"revision": item["revision"], "name": "篡改"}).status_code, 404)

    def test_revision_prevents_overwriting_newer_edits_and_visibility_preserves_record(self):
        item = self.create().json()
        url = f"/api/exhibitions/{item['id']}"
        updated = self.client.patch(url, headers=self.first, json={"revision": item["revision"], "city": "杭州", "visible": False})
        self.assertEqual(updated.status_code, 200, updated.text)
        self.assertEqual(updated.json()["revision"], item["revision"] + 1)
        self.assertFalse(updated.json()["visible"])
        stale = self.client.patch(url, headers=self.first, json={"revision": item["revision"], "city": "上海"})
        self.assertEqual(stale.status_code, 409, stale.text)
        self.assertEqual(self.client.get(url, headers=self.first).json()["city"], "杭州")

    def test_asset_ownership_duplicates_and_roles_are_checked(self):
        for refs in ([{"asset_id": "a2", "role": "scene"}],
                     [{"asset_id": "a1", "role": "scene"}, {"asset_id": "a1", "role": "contact"}],
                     [{"asset_id": "a1", "role": "unknown"}]):
            self.assertIn(self.create(asset_refs=refs).status_code, (400, 404, 422))

    def test_import_preview_and_repeat_do_not_overwrite_existing_record(self):
        record = {"source": {"project": "exhibition-collection", "id": "legacy-1"}, "name": "原始展会", "city": "苏州", "visible": True}
        payload = {"schema_version": 1, "exhibitions": [record]}
        preview = self.client.post("/api/exhibitions/import/preview", headers=self.first, json=payload)
        self.assertEqual(preview.status_code, 200, preview.text)
        self.assertEqual(self.client.get("/api/exhibitions", headers=self.first).json(), [])
        self.assertEqual(self.client.post("/api/exhibitions/import", headers=self.first, json=payload).status_code, 422)
        imported = self.client.post("/api/exhibitions/import", headers=self.first, json={**payload, "confirmed": True})
        self.assertEqual(imported.status_code, 200, imported.text)
        item = self.client.get("/api/exhibitions", headers=self.first).json()[0]
        self.assertEqual(self.client.patch(f"/api/exhibitions/{item['id']}", headers=self.first,
                                           json={"revision": item["revision"], "city": "杭州"}).status_code, 200)
        again = self.client.post("/api/exhibitions/import", headers=self.first, json={**payload, "confirmed": True})
        self.assertEqual(again.status_code, 200, again.text)
        self.assertEqual(again.json()["created"], 0)
        self.assertEqual(self.client.get("/api/exhibitions", headers=self.first).json()[0]["city"], "杭州")
        self.assertEqual(self.client.post("/api/exhibitions/import", headers=self.second, json={**payload, "confirmed": True}).json()["created"], 1)

    def test_import_rejects_duplicate_source_and_unsafe_unknown_fields(self):
        item = {"source": {"project": "exhibition-collection", "id": "same"}, "name": "展"}
        duplicate = {"schema_version": 1, "confirmed": True, "exhibitions": [item, item]}
        self.assertIn(self.client.post("/api/exhibitions/import", headers=self.first, json=duplicate).status_code, (400, 422))
        unsafe = {"schema_version": 1, "confirmed": True, "exhibitions": [{**item, "scene_image_dir": "/Users/private"}]}
        self.assertEqual(self.client.post("/api/exhibitions/import", headers=self.first, json=unsafe).status_code, 422)
        self.assertEqual(self.client.get("/api/exhibitions", headers=self.first).json(), [])

    def test_unicode_source_id_is_preserved_without_accepting_control_characters(self):
        item = {"source": {"project": "exhibition-collection", "id": "旧展会-2026"}, "name": "展会"}
        payload = {"schema_version": 1, "confirmed": True, "exhibitions": [item]}
        self.assertEqual(self.client.post("/api/exhibitions/import", headers=self.first, json=payload).status_code, 200)
        self.assertEqual(self.client.get("/api/exhibitions", headers=self.first).json()[0]["source"]["id"], "旧展会-2026")
        item["source"]["id"] = "bad\nid"
        self.assertEqual(self.client.post("/api/exhibitions/import", headers=self.first, json=payload).status_code, 422)

    def test_article_can_only_be_bound_to_owned_visible_exhibition(self):
        item = self.create().json()
        url = "/api/articles/article-1/exhibition"
        with self.sessions() as db:
            set_article_exhibition(db, "u1", "article-1", item["id"])
            db.commit()
        self.assertEqual(self.client.get(url, headers=self.first).json()["exhibition_id"], item["id"])
        with self.sessions() as db:
            with self.assertRaises(HTTPException) as error:
                set_article_exhibition(db, "u2", "article-2", item["id"])
            self.assertEqual(error.exception.status_code, 404)
        self.client.patch(f"/api/exhibitions/{item['id']}", headers=self.first,
                          json={"revision": item["revision"], "visible": False})
        with self.sessions() as db:
            with self.assertRaises(HTTPException) as error:
                set_article_exhibition(db, "u1", "article-1", item["id"])
            self.assertEqual(error.exception.status_code, 409)
            set_article_exhibition(db, "u1", "article-1", None)
            db.commit()
        self.assertIsNone(self.client.get(url, headers=self.first).json()["exhibition_id"])


if __name__ == "__main__":
    unittest.main()
