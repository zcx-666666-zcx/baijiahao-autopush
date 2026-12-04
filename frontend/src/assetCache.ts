import type { Asset, User } from './api'

const MAX_CACHE_BYTES = 256 * 1024 * 1024
const MAX_IMAGE_BYTES = 10 * 1024 * 1024
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp'])
const HASH = /^[a-f0-9]{64}$/
const base = new URL(import.meta.env.BASE_URL, window.location.href)

type CachedImage = { key: string; blob: Blob }
type CacheMetadata = { key: string; size: number; lastUsed: number }
let activeIdentity: { token: string; checkedAt: number; promise: Promise<string> } | undefined

function identity(token: string): Promise<string> {
  if (activeIdentity?.token === token && Date.now() - activeIdentity.checkedAt < 60_000) return activeIdentity.promise
  const current = { token, checkedAt: Date.now(), promise: fetch(new URL('api/auth/me', base), {
    headers: { Authorization: `Bearer ${token}` }, cache: 'no-store',
  }).then(async response => {
    if (!response.ok) throw new Error('authentication required')
    const user = await response.json() as User
    if (typeof user.id !== 'string' || !user.id) throw new Error('invalid user')
    return user.id
  }) }
  activeIdentity = current
  void current.promise.catch(() => { if (activeIdentity === current) activeIdentity = undefined })
  return current.promise
}

function database(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('baijiahao-image-cache', 1)
    request.onupgradeneeded = () => {
      request.result.createObjectStore('images', { keyPath: 'key' })
      request.result.createObjectStore('metadata', { keyPath: 'key' })
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
    request.onblocked = () => reject(new Error('cache unavailable'))
  })
}

async function readImage(key: string): Promise<CachedImage | undefined> {
  const db = await database()
  try {
    return await new Promise((resolve, reject) => {
      const request = db.transaction('images', 'readonly').objectStore('images').get(key)
      request.onsuccess = () => resolve(request.result as CachedImage | undefined)
      request.onerror = () => reject(request.error)
    })
  } finally { db.close() }
}

async function removeImage(key: string): Promise<void> {
  const db = await database()
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(['images', 'metadata'], 'readwrite')
      tx.objectStore('images').delete(key)
      tx.objectStore('metadata').delete(key)
      tx.oncomplete = () => resolve()
      tx.onabort = tx.onerror = () => reject(tx.error)
    })
  } finally { db.close() }
}

async function saveImage(entry: CachedImage): Promise<void> {
  const db = await database()
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(['images', 'metadata'], 'readwrite')
      const store = tx.objectStore('images')
      const metadata = tx.objectStore('metadata')
      const request = metadata.getAll()
      request.onsuccess = () => {
        const existing = (request.result as CacheMetadata[]).filter(item => item.key !== entry.key)
        let size = existing.reduce((sum, item) => sum + item.size, entry.blob.size)
        for (const item of existing.sort((a, b) => a.lastUsed - b.lastUsed)) {
          if (size <= MAX_CACHE_BYTES) break
          store.delete(item.key)
          metadata.delete(item.key)
          size -= item.size
        }
        store.put(entry)
        metadata.put({ key: entry.key, size: entry.blob.size, lastUsed: Date.now() })
      }
      tx.oncomplete = () => resolve()
      tx.onabort = tx.onerror = () => reject(tx.error)
    })
  } finally { db.close() }
}

async function touchImage(key: string): Promise<void> {
  const db = await database()
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('metadata', 'readwrite')
      const store = tx.objectStore('metadata')
      const request = store.get(key)
      request.onsuccess = () => { if (request.result) store.put({ ...request.result, lastUsed: Date.now() }) }
      tx.oncomplete = () => resolve()
      tx.onabort = tx.onerror = () => reject(tx.error)
    })
  } finally { db.close() }
}

async function valid(blob: Blob, asset: Asset): Promise<boolean> {
  if (!IMAGE_TYPES.has(blob.type) || blob.type !== asset.content_type || blob.size !== asset.size || blob.size > MAX_IMAGE_BYTES) return false
  const bytes = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())
  const digest = Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('')
  return digest === asset.sha256
}

export async function loadAssetImage(asset: Asset, token: string, signal: AbortSignal): Promise<Blob> {
  // Only the desktop's private workspace is persisted; web browsers retain the server's no-store policy.
  const canCache = window.location.protocol === 'workspace:' && HASH.test(asset.sha256 || '') && !!crypto.subtle
  let key = ''
  if (canCache) {
    const userId = await identity(token)
    key = JSON.stringify([base.origin, userId, asset.id, asset.sha256])
    const cached = await readImage(key).catch(() => undefined)
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
    if (cached) {
      if (await valid(cached.blob, asset).catch(() => false)) {
        void touchImage(key).catch(() => {})
        return cached.blob
      }
      void removeImage(key).catch(() => {})
    }
  }
  const response = await fetch(new URL(`api/assets/${encodeURIComponent(asset.id)}/content`, base), {
    headers: { Authorization: `Bearer ${token}` }, signal, cache: 'no-store',
  })
  if (!response.ok || !IMAGE_TYPES.has(response.headers.get('content-type') || '')) throw new Error('image unavailable')
  const blob = await response.blob()
  if (canCache && !await valid(blob, asset)) throw new Error('image integrity check failed')
  if (key && !signal.aborted) void saveImage({ key, blob }).catch(() => {})
  return blob
}
