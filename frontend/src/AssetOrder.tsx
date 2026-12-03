import { ArrowDown, ArrowUp } from 'lucide-react'
import type { Asset } from './api'

export default function AssetOrder({ ids, assets, onChange }: { ids: string[]; assets: Asset[]; onChange: (ids: string[]) => void }) {
  if (!ids.length) return null
  const move = (index: number, direction: number) => {
    const next = [...ids]
    const target = index + direction
    if (target < 0 || target >= next.length) return
    ;[next[index], next[target]] = [next[target], next[index]]
    onChange(next)
  }
  return <div className="asset-order"><strong>图片顺序</strong>{ids.map((id, index) => {
    const name = assets.find(asset => asset.id === id)?.filename || '图片不可用，请重新选择'
    return <div className="asset-order-row" key={id}><span>{index + 1}. {name}</span><button type="button" className="icon-button" aria-label={`上移 ${name}`} title="上移" disabled={index === 0} onClick={() => move(index, -1)}><ArrowUp size={15} /></button><button type="button" className="icon-button" aria-label={`下移 ${name}`} title="下移" disabled={index === ids.length - 1} onClick={() => move(index, 1)}><ArrowDown size={15} /></button></div>
  })}</div>
}
