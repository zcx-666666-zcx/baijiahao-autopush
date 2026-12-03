"""Isolated regression tests for tenant-owned model credentials."""
import base64
import os
import tempfile
import unittest
from datetime import timedelta
from unittest.mock import patch

from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

_import_dir = tempfile.TemporaryDirectory(prefix='model-test-import-')
with patch.dict(os.environ, {'DATA_DIR': _import_dir.name, 'DATABASE_URL': 'sqlite:///:memory:'}):
    from backend import app as api
    from backend.models import Base, User, AuthSession, now
    import hashlib


class ModelConfigurationTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='model-test-')
        self.engine = create_engine(f'sqlite:///{self.tmp.name}/test.db', connect_args={'check_same_thread': False})
        Base.metadata.create_all(self.engine)
        self.sessions = sessionmaker(bind=self.engine, expire_on_commit=False)
        self.env = patch.dict(os.environ, {
            'MODEL_CREDENTIAL_KEY': base64.urlsafe_b64encode(b'x' * 32).decode(),
            'OPENAI_BASE_URL': 'https://model.example/v1',
            'OPENAI_ALLOWED_BASE_URLS': 'https://other.example/v1',
            'OPENAI_API_KEY': 'SHARED_SECRET_NEVER_USE',
            'OPENAI_MODEL': 'shared-default',
        }, clear=False)
        self.env.start()
        with self.sessions.begin() as db:
            for user_id in ('u1', 'u2'):
                db.add(User(id=user_id, username=user_id, password_hash='not-used'))
                db.add(AuthSession(user_id=user_id, token_hash=hashlib.sha256((user_id * 22).encode()).hexdigest(),
                                   expires_at=now() + timedelta(days=1)))
        def get_db():
            with self.sessions() as db:
                yield db
        api.app.dependency_overrides[api.db_session] = get_db
        self.client = TestClient(api.app)

    def tearDown(self):
        self.client.close()
        api.app.dependency_overrides.pop(api.db_session, None)
        self.env.stop()
        self.engine.dispose()
        self.tmp.cleanup()

    def headers(self, user='u1'):
        return {'Authorization': 'Bearer ' + user * 22}

    def put(self, payload, user='u1'):
        return self.client.put('/api/generation/model-config', headers=self.headers(user), json=payload)

    def test_config_is_encrypted_and_user_isolated(self):
        result = self.put({'base_url': 'https://model.example/v1', 'model': 'sample', 'api_key': 'private-key-123'})
        self.assertEqual(result.status_code, 200, result.text)
        self.assertNotIn('private-key-123', result.text)
        self.assertEqual(self.client.get('/api/generation/model-config', headers=self.headers('u2')).json()['has_api_key'], False)
        with self.engine.connect() as connection:
            rows = connection.exec_driver_sql('SELECT * FROM user_model_configs').fetchall()
            self.assertNotIn('private-key-123', repr(rows))

    def test_disallows_unknown_provider_and_key_reuse_across_provider(self):
        self.assertEqual(self.put({'base_url': 'https://attacker.invalid', 'model': 'sample', 'api_key': 'secret'}).status_code, 400)
        self.assertEqual(self.put({'base_url': 'https://model.example/v1', 'model': 'sample', 'api_key': 'secret'}).status_code, 200)
        self.assertEqual(self.put({'base_url': 'https://other.example/v1', 'model': 'sample', 'api_key': ''}).status_code, 400)

    def test_missing_master_key_rejects_without_falling_back(self):
        with patch.dict(os.environ, {'MODEL_CREDENTIAL_KEY': ''}):
            self.assertEqual(self.put({'base_url': 'https://model.example/v1', 'model': 'sample', 'api_key': 'secret'}).status_code, 503)
            response = self.client.post('/api/generation', headers=self.headers(), json={'topic': 'test', 'facts': 'facts'})
            self.assertIn(response.status_code, (400, 503))

    def test_generation_uses_user_key_without_shared_fallback(self):
        self.assertEqual(self.put({'base_url': 'https://model.example/v1', 'model': 'tenant-model', 'api_key': 'tenant-secret'}).status_code, 200)
        with patch('generation.generate_article', return_value={'title': 'test', 'body': 'body', 'paragraphs': ['body'], 'warnings': []}) as generate:
            result = self.client.post('/api/generation', headers=self.headers(), json={'topic': 'test', 'facts': 'facts'})
        self.assertEqual(result.status_code, 200, result.text)
        self.assertEqual(generate.call_args.args[1]['api_key'], 'tenant-secret')
        self.assertEqual(generate.call_args.args[1]['model'], 'tenant-model')
        with patch('generation.generate_article') as other:
            result = self.client.post('/api/generation', headers=self.headers('u2'), json={'topic': 'test', 'facts': 'facts'})
        self.assertNotEqual(result.status_code, 200)
        other.assert_not_called()

    def test_invalid_key_types_and_size_do_not_echo_input(self):
        for key in (['sensitive-token'], 'SENSITIVE' * 1000):
            result = self.put({'base_url': 'https://model.example/v1', 'model': 'm', 'api_key': key})
            self.assertEqual(result.status_code, 400)
            self.assertNotIn('sensitive-token', result.text)
            self.assertNotIn('SENSITIVE', result.text)

    def test_ciphertext_cannot_be_moved_to_other_user(self):
        self.assertEqual(self.put({'base_url': 'https://model.example/v1', 'model': 'm', 'api_key': 'tenant-secret'}).status_code, 200)
        from backend.models import UserModelConfig
        with self.sessions.begin() as db:
            original = db.get(UserModelConfig, 'u1')
            db.add(UserModelConfig(user_id='u2', base_url=original.base_url, model=original.model,
                                   encrypted_key=original.encrypted_key))
        response = self.client.post('/api/generation', headers=self.headers('u2'), json={'topic': 'test', 'facts': 'facts'})
        self.assertEqual(response.status_code, 503)
        self.assertNotIn('tenant-secret', response.text)

    def test_generation_uses_owned_exhibition_facts_and_images(self):
        from backend.models import Exhibition, Asset
        with self.sessions.begin() as db:
            db.add(Exhibition(id='fair1', user_id='u1', fields={'name': '真实展会', 'city': '城市信息缺失', 'venue': '真实场馆'},
                              asset_refs=[{'asset_id': 'p1', 'role': 'scene'}, {'asset_id': 'p2', 'role': 'scene'},
                                          {'asset_id': 'p3', 'role': 'scene'}, {'asset_id': 'contact', 'role': 'contact'}], visible=True))
            for asset_id in ('p1', 'p2', 'p3', 'contact'):
                db.add(Asset(id=asset_id, user_id='u1', filename='x.png', content_type='image/png', size=5,
                             path='/tmp/example', sha256='a' * 64))
        self.assertEqual(self.put({'base_url': 'https://model.example/v1', 'model': 'tenant-model', 'api_key': 'tenant-secret'}).status_code, 200)
        with patch('generation.generate_article', return_value={'title': 'test', 'body': 'body', 'paragraphs': ['body'], 'warnings': []}) as generate:
            result = self.client.post('/api/generation', headers=self.headers(), json={'exhibition_id': 'fair1'})
        self.assertEqual(result.status_code, 200, result.text)
        self.assertEqual(result.json()['exhibition_id'], 'fair1')
        self.assertEqual(result.json()['image_slots'], ['p1', 'contact', 'p2', 'p3'])
        self.assertIn('真实场馆', generate.call_args.args[0]['facts'])
        self.assertNotIn('信息缺失', generate.call_args.args[0]['facts'])
        with patch('generation.generate_article') as other:
            result = self.client.post('/api/generation', headers=self.headers('u2'), json={'exhibition_id': 'fair1'})
        self.assertNotEqual(result.status_code, 200)
        other.assert_not_called()

    def test_scheduler_uses_plan_owner_credential_without_fallback(self):
        from backend import scheduler
        from backend.models import GenerationPlan, GenerationRun
        self.assertEqual(self.put({'base_url': 'https://model.example/v1', 'model': 'm1', 'api_key': 'u1-secret'}).status_code, 200)
        self.assertEqual(self.put({'base_url': 'https://model.example/v1', 'model': 'm2', 'api_key': 'u2-secret'}, 'u2').status_code, 200)
        with self.sessions.begin() as db:
            for user in ('u1', 'u2'):
                db.add(GenerationPlan(id='plan-' + user, user_id=user, name='plan', topic='topic', facts='facts',
                                      model='model-' + user, interval_minutes=30, next_run_at=now(), running=True))
                db.add(GenerationRun(id='run-' + user, user_id=user, plan_id='plan-' + user, slot=now(), status='running'))
        with patch.object(scheduler, 'SessionLocal', self.sessions), patch('generation.generate_article',
                return_value={'title': 'title', 'body': 'body'}) as generate:
            scheduler.process_run('run-u1')
            self.assertEqual(generate.call_args.args[1]['api_key'], 'u1-secret')
            self.assertEqual(generate.call_args.args[1]['model'], 'model-u1')
            scheduler.process_run('run-u2')
            self.assertEqual(generate.call_args.args[1]['api_key'], 'u2-secret')
            self.assertEqual(generate.call_args.args[1]['model'], 'model-u2')

    def test_scheduler_missing_or_mismatched_user_does_not_use_shared_key(self):
        from backend import scheduler
        from backend.models import GenerationPlan, GenerationRun
        with self.sessions.begin() as db:
            db.add(GenerationPlan(id='plan-a', user_id='u1', name='plan', topic='topic', facts='facts',
                                  model='model', interval_minutes=30, next_run_at=now(), running=True))
            db.add(GenerationRun(id='run-a', user_id='u1', plan_id='plan-a', slot=now(), status='running'))
            db.add(GenerationPlan(id='plan-b', user_id='u1', name='plan', topic='topic', facts='facts',
                                  model='model', interval_minutes=30, next_run_at=now(), running=True))
            db.add(GenerationRun(id='run-b', user_id='u2', plan_id='plan-b', slot=now(), status='running'))
        with patch.object(scheduler, 'SessionLocal', self.sessions), patch('generation.generate_article') as generate:
            scheduler.process_run('run-a')
            scheduler.process_run('run-b')
            generate.assert_not_called()
        with self.sessions() as db:
            self.assertEqual(db.get(GenerationRun, 'run-a').status, 'failed')
            self.assertFalse(db.get(GenerationPlan, 'plan-a').enabled)

    def test_exhibition_link_is_user_owned_and_changes_invalidate_approval(self):
        from backend.models import Exhibition, Article
        with self.sessions.begin() as db:
            db.add(Exhibition(id='fair1', user_id='u1', fields={'name': 'Fair'}, asset_refs=[], visible=True))
            db.add(Exhibition(id='otherfair', user_id='u2', fields={'name': 'Other'}, asset_refs=[], visible=True))
        payload = {'title': 'Title', 'body': 'Body', 'facts': 'Facts', 'asset_ids': [], 'exhibition_id': 'fair1'}
        created = self.client.post('/api/articles', headers=self.headers(), json=payload)
        self.assertEqual(created.status_code, 201, created.text)
        article_id = created.json()['id']
        self.assertEqual(created.json()['exhibition_id'], 'fair1')
        self.assertEqual(self.client.post(f'/api/articles/{article_id}/approve', headers=self.headers()).status_code, 200)
        invalid = self.client.patch(f'/api/articles/{article_id}', headers=self.headers(), json={'exhibition_id': 'otherfair'})
        self.assertEqual(invalid.status_code, 404)
        with self.sessions() as db:
            self.assertTrue(db.get(Article, article_id).approval_hash)
        cleared = self.client.patch(f'/api/articles/{article_id}', headers=self.headers(), json={'exhibition_id': None})
        self.assertEqual(cleared.status_code, 200, cleared.text)
        self.assertIsNone(cleared.json()['exhibition_id'])
        self.assertFalse(cleared.json()['approved'])


if __name__ == '__main__':
    unittest.main()
