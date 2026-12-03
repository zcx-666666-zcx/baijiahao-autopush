import { useEffect, useState } from 'react'
import { ImageOff } from 'lucide-react'
import type { Asset } from './api'
import './AssetThumbnail.css'

export default function AssetThumbnail({ asset, token, className = '' }: {
  asset: Asset; token: string; className?: string
}) {
  const [url, setUrl] = useState('')
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    const abort = new AbortController()
    let objectUrl = ''
    setUrl('')
    setFailed(false)
    const base = new URL(import.meta.env.BASE_URL, window.location.href)
    void fetch(new URL(`api/assets/${encodeURIComponent(asset.id)}/content`, base), {
      headers: { Authorization: `Bearer ${token}` }, signal: abort.signal,
    }).then(async response => {
      if (!response.ok || !response.headers.get('content-type')?.startsWith('image/')) throw new Error('image unavailable')
      const blob = await response.blob()
      if (abort.signal.aborted) return
      objectUrl = URL.createObjectURL(blob)
      setUrl(objectUrl)
    }).catch(() => { if (!abort.signal.aborted) setFailed(true) })
    return () => { abort.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl) }
  }, [asset.id, token])

  return <span className={`asset-thumbnail ${className}`}>
    {url ? <img src={url} alt={asset.filename} /> : failed ? <ImageOff size={20} aria-label="图片无法显示" /> : <span className="asset-thumbnail-loading" aria-label="图片加载中" />}
  </span>
}
