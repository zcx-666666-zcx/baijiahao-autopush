import type { Asset } from './api'

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp'])
const base = new URL(import.meta.env.BASE_URL, window.location.href)

export async function loadAssetImage(asset: Asset, token: string, signal: AbortSignal): Promise<Blob> {
  const response = await fetch(new URL(`api/assets/${encodeURIComponent(asset.id)}/content`, base), {
    headers: { Authorization: `Bearer ${token}` }, signal, cache: 'no-store',
  })
  if (!response.ok || !IMAGE_TYPES.has(response.headers.get('content-type') || '')) throw new Error('image unavailable')
  return response.blob()
}
