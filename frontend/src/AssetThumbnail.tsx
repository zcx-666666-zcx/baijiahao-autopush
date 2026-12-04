import { useEffect, useState } from 'react'
import { ImageOff } from 'lucide-react'
import type { Asset } from './api'
import { loadAssetImage } from './assetCache'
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
    void loadAssetImage(asset, token, abort.signal).then(blob => {
      if (abort.signal.aborted) return
      objectUrl = URL.createObjectURL(blob)
      setUrl(objectUrl)
    }).catch(() => { if (!abort.signal.aborted) setFailed(true) })
    return () => { abort.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl) }
  }, [asset.id, asset.sha256, token])

  return <span className={`asset-thumbnail ${className}`}>
    {url ? <img src={url} alt={asset.filename} /> : failed ? <ImageOff size={20} aria-label="图片无法显示" /> : <span className="asset-thumbnail-loading" aria-label="图片加载中" />}
  </span>
}
