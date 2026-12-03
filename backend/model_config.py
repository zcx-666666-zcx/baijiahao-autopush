"""Per-user model credentials encrypted with a separately managed server key."""
import base64
import os
import secrets
from urllib.parse import urlsplit, urlunsplit

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from sqlalchemy.orm import Session

from backend.models import UserModelConfig, now


def master_key():
    try:
        key = base64.b64decode(os.environ.get('MODEL_CREDENTIAL_KEY', ''), altchars=b'-_', validate=True)
    except (ValueError, TypeError):
        key = b''
    if len(key) != 32:
        raise HTTPException(503, '模型凭据服务未配置，请联系管理员')
    return key


def canonical_provider(value):
    try:
        if not isinstance(value, str) or len(value) > 2048 or any(c in value for c in '\r\n\\'):
            raise ValueError
        parsed = urlsplit(value.strip())
        if (parsed.scheme != 'https' or not parsed.hostname or parsed.username is not None or
                parsed.password is not None or parsed.query or parsed.fragment or
                parsed.port not in (None, 443) or '%' in parsed.path or
                any(part in ('.', '..') for part in parsed.path.split('/'))):
            raise ValueError
        return urlunsplit(('https', parsed.hostname.lower(), parsed.path.rstrip('/'), '', ''))
    except (ValueError, TypeError):
        raise HTTPException(400, '模型服务地址无效') from None


def providers():
    configured = [os.environ.get('OPENAI_BASE_URL', ''), *os.environ.get('OPENAI_ALLOWED_BASE_URLS', '').split(',')]
    result = []
    for value in configured:
        if not value.strip():
            continue
        try:
            normalized = canonical_provider(value)
        except HTTPException:
            continue
        if normalized not in result:
            result.append(normalized)
    return result


def encrypt_key(value, user_id, base_url):
    nonce = secrets.token_bytes(12)
    aad = ('model-config-v1\0' + user_id + '\0' + base_url).encode()
    return base64.urlsafe_b64encode(nonce + AESGCM(master_key()).encrypt(nonce, value.encode(), aad)).decode()


def decrypt_key(value, user_id, base_url):
    try:
        raw = base64.b64decode(value.encode(), altchars=b'-_', validate=True)
        aad = ('model-config-v1\0' + user_id + '\0' + base_url).encode()
        return AESGCM(master_key()).decrypt(raw[:12], raw[12:], aad).decode()
    except HTTPException:
        raise
    except (ValueError, TypeError, UnicodeError, InvalidTag):
        raise HTTPException(503, '无法读取模型凭据，请联系管理员检查加密配置') from None


def get_model_config(db: Session, user_id: str, requested_model=''):
    config = db.get(UserModelConfig, user_id)
    if not config:
        raise HTTPException(400, '请先配置模型服务和密钥')
    if config.base_url not in providers():
        raise HTTPException(400, '模型服务已不可用，请重新选择')
    if requested_model and (not isinstance(requested_model, str) or len(requested_model) > 200 or
                            any(ord(c) < 32 for c in requested_model)):
        raise HTTPException(400, '模型名称无效')
    return {'base_url': config.base_url, 'model': requested_model.strip() or config.model,
            'api_key': decrypt_key(config.encrypted_key, user_id, config.base_url)}


def create_router(db_session, current_user, lock_user):
    router = APIRouter(prefix='/api/generation')

    @router.get('/providers')
    def list_providers(response: Response, user=Depends(current_user)):
        response.headers['Cache-Control'] = 'no-store'
        values = providers()
        return {'providers': [{'base_url': item, 'label': urlsplit(item).hostname} for item in values],
                'configured': bool(values)}

    @router.get('/model-config')
    def read_config(response: Response, user=Depends(current_user), db=Depends(db_session)):
        response.headers['Cache-Control'] = 'no-store'
        config = db.get(UserModelConfig, user.id)
        if not config:
            return {'base_url': '', 'model': '', 'has_api_key': False, 'configured': False}
        ready = False
        try:
            ready = bool(get_model_config(db, user.id))
        except HTTPException:
            pass
        return {'base_url': config.base_url, 'model': config.model, 'has_api_key': bool(config.encrypted_key), 'configured': ready}

    @router.put('/model-config')
    async def save_config(request: Request, response: Response, user=Depends(current_user), db=Depends(db_session)):
        response.headers['Cache-Control'] = 'no-store'
        size = 0
        chunks = []
        async for chunk in request.stream():
            size += len(chunk)
            if size > 16384:
                raise HTTPException(413, '模型配置过大')
            chunks.append(chunk)
        try:
            import json
            data = json.loads(b''.join(chunks))
        except (ValueError, UnicodeError):
            raise HTTPException(400, '模型配置格式无效') from None
        if not isinstance(data, dict) or set(data) - {'base_url', 'model', 'api_key'}:
            raise HTTPException(400, '模型配置格式无效')
        lock_user(db, user, request.headers.get('authorization'))
        base = canonical_provider(data.get('base_url'))
        if base not in providers():
            raise HTTPException(400, '请选择管理员提供的模型服务')
        model, key = data.get('model'), data.get('api_key')
        if not isinstance(model, str) or not model.strip() or len(model.strip()) > 200 or any(ord(c) < 32 for c in model):
            raise HTTPException(400, '请填写有效的模型名称')
        if key is not None and (not isinstance(key, str) or len(key) > 4096 or any(ord(c) < 32 for c in key)):
            raise HTTPException(400, '模型密钥格式无效')
        key = key.strip() if key else ''
        old = db.get(UserModelConfig, user.id)
        if not key and (not old or old.base_url != base):
            raise HTTPException(400, '请选择该服务对应的模型密钥')
        encrypted = encrypt_key(key, user.id, base) if key else old.encrypted_key
        # Refuse updates when the existing encryption key is unavailable.
        if not key:
            decrypt_key(encrypted, user.id, base)
        if old:
            old.base_url, old.model, old.encrypted_key, old.updated_at = base, model.strip(), encrypted, now()
        else:
            db.add(UserModelConfig(user_id=user.id, base_url=base, model=model.strip(), encrypted_key=encrypted))
        db.commit()
        return {'base_url': base, 'model': model.strip(), 'has_api_key': True, 'configured': True}

    @router.delete('/model-config')
    def delete_config(request: Request, response: Response, user=Depends(current_user), db=Depends(db_session)):
        response.headers['Cache-Control'] = 'no-store'
        lock_user(db, user, request.headers.get('authorization'))
        config = db.get(UserModelConfig, user.id)
        if config:
            db.delete(config)
            db.commit()
        return {'ok': True}
    return router
