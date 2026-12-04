import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { Archive, Pencil, Plus, RefreshCw, RotateCcw, Sparkles, Upload, X } from 'lucide-react'
import { body, request, type Asset } from './api'
import AssetThumbnail from './AssetThumbnail'
import './Exhibitions.css'

type AssetRole = 'scene' | 'contact' | 'poster' | 'other'
type AssetRef = { asset_id: string; role: AssetRole }
type ExhibitionFields = {
  name: string; start_time: string; end_time: string; venue: string; address: string; city: string
  organizer: string; scale: string; scope: string; highlights: string; edition: string; host: string
  co_organizer: string; audience: string; exhibitors: string; zones: string; events: string; admission: string
  visible: boolean; asset_refs: AssetRef[]
}
export type Exhibition = ExhibitionFields & { id: string; revision: number; created_at: string; updated_at: string }
type TextField = Exclude<keyof ExhibitionFields, 'visible' | 'asset_refs'>

const emptyFields = (): ExhibitionFields => ({
  name: '', start_time: '', end_time: '', venue: '', address: '', city: '', organizer: '', scale: '',
  scope: '', highlights: '', edition: '', host: '', co_organizer: '', audience: '', exhibitors: '',
  zones: '', events: '', admission: '', visible: true, asset_refs: [],
})
const roles: Record<AssetRole, string> = { scene: '现场图', contact: '联系方式图', poster: '海报', other: '其他图片' }
const maxLengths: Record<TextField, number> = {
  name: 200, start_time: 120, end_time: 120, venue: 300, address: 300, city: 120,
  organizer: 300, scale: 200, scope: 4000, highlights: 4000, edition: 200, host: 300,
  co_organizer: 300, audience: 4000, exhibitors: 4000, zones: 4000, events: 4000, admission: 4000,
}
const longFields: { key: TextField; label: string }[] = [
  { key: 'scope', label: '展品范围' }, { key: 'highlights', label: '展会亮点' },
  { key: 'audience', label: '观众信息' }, { key: 'exhibitors', label: '参展商信息' },
  { key: 'zones', label: '展区设置' }, { key: 'events', label: '同期活动' },
  { key: 'admission', label: '参观与入场' },
]

function toFields(item: Exhibition): ExhibitionFields {
  const fields = emptyFields()
  for (const key of Object.keys(fields) as (keyof ExhibitionFields)[]) {
    if (key === 'asset_refs') fields.asset_refs = item.asset_refs.map(ref => ({ ...ref }))
    else if (key === 'visible') fields.visible = item.visible
    else fields[key] = item[key] || ''
  }
  return fields
}

export default function Exhibitions({ token, onGenerate, onImport, importLabel = '导入原有资料', localMode = false, refreshKey = 0 }: {
  token: string; onGenerate?: (item: Exhibition) => void; onImport?: () => void; importLabel?: string; localMode?: boolean; refreshKey?: number
}) {
  const [items, setItems] = useState<Exhibition[]>([])
  const [assets, setAssets] = useState<Asset[]>([])
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<'active' | 'inactive' | 'all'>('active')
  const [draft, setDraft] = useState<ExhibitionFields | null>(null)
  const [editing, setEditing] = useState<Exhibition | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(true)
  const uploadRef = useRef<HTMLInputElement>(null)

  async function refresh() {
    setBusy(true); setError('')
    try {
      const [nextItems, nextAssets] = await Promise.all([
        request<Exhibition[]>('/exhibitions', token), request<Asset[]>('/assets', token),
      ])
      setItems(nextItems); setAssets(nextAssets)
    } catch (reason) { setError(reason instanceof Error ? reason.message : '无法读取展会') }
    finally { setBusy(false) }
  }

  useEffect(() => {
    let current = true
    Promise.all([request<Exhibition[]>('/exhibitions', token), request<Asset[]>('/assets', token)])
      .then(([nextItems, nextAssets]) => { if (current) { setItems(nextItems); setAssets(nextAssets) } })
      .catch(reason => { if (current) setError(reason instanceof Error ? reason.message : '无法读取展会') })
      .finally(() => { if (current) setLoading(false) })
    return () => { current = false }
  }, [token, refreshKey])

  const filtered = useMemo(() => {
    const term = query.trim().toLocaleLowerCase()
    return items.filter(item => (filter === 'all' || item.visible === (filter === 'active')) &&
      (!term || [item.name, item.city, item.venue].some(value => value?.toLocaleLowerCase().includes(term))))
  }, [items, query, filter])

  function openEditor(item?: Exhibition) {
    setEditing(item || null)
    setDraft(item ? toFields(item) : emptyFields())
    setError('')
    setNotice('')
  }

  function change(key: TextField, value: string) {
    setDraft(current => current ? { ...current, [key]: value } : current)
  }

  async function save(event: FormEvent) {
    event.preventDefault()
    if (!draft || busy) return
    setBusy(true); setError(''); setNotice('')
    try {
      const payload = editing ? { ...draft, revision: editing.revision } : draft
      const saved = await request<Exhibition>(editing ? `/exhibitions/${encodeURIComponent(editing.id)}` : '/exhibitions', token, {
        method: editing ? 'PATCH' : 'POST', body: body(payload),
      })
      setItems(current => editing ? current.map(item => item.id === saved.id ? saved : item) : [saved, ...current])
      setDraft(null); setEditing(null)
      setNotice('展会已保存')
    } catch (reason) { setError(reason instanceof Error ? reason.message : '保存失败，请重试') }
    finally { setBusy(false) }
  }

  async function toggle(item: Exhibition) {
    if (busy || (item.visible && !window.confirm(`停用“${item.name}”？已保存的资料会保留。`))) return
    setBusy(true); setError(''); setNotice('')
    try {
      const saved = await request<Exhibition>(`/exhibitions/${encodeURIComponent(item.id)}`, token, {
        method: 'PATCH', body: body({ visible: !item.visible, revision: item.revision }),
      })
      setItems(current => current.map(record => record.id === saved.id ? saved : record))
      setNotice(item.visible ? '展会已停用' : '展会已恢复')
    } catch (reason) { setError(reason instanceof Error ? reason.message : '操作失败，请重试') }
    finally { setBusy(false) }
  }

  async function upload(file?: File) {
    if (!file || busy || !draft) return
    if (draft.asset_refs.length >= 50) { setError('每场展会最多选择 50 张图片'); return }
    setBusy(true); setError('')
    try {
      const form = new FormData()
      form.append('file', file)
      const asset = await request<Asset>('/assets', token, { method: 'POST', body: form })
      setAssets(current => [asset, ...current.filter(item => item.id !== asset.id)])
      setDraft(current => current ? { ...current, asset_refs: [...current.asset_refs, { asset_id: asset.id, role: 'scene' }] } : current)
    } catch (reason) { setError(reason instanceof Error ? reason.message : '图片添加失败，请重试') }
    finally { setBusy(false); if (uploadRef.current) uploadRef.current.value = '' }
  }

  const textInput = (key: TextField, label: string, required = false) => <label>{label}
    <input required={required} maxLength={maxLengths[key]} value={draft?.[key] || ''} onChange={event => change(key, event.target.value)} />
  </label>

  return <div className="exhibitions">
    <div className="page-heading"><div><h1>展会管理</h1><p>{localMode ? '展会资料和图片保存在这台电脑。' : '整理展会资料和图片。'}</p></div>
      <div className="heading-actions">{onImport && <button className="button secondary" onClick={onImport}><Upload size={16} />{importLabel}</button>}<button className="icon-button" title="刷新" aria-label="刷新展会" disabled={busy} onClick={() => void refresh()}><RefreshCw size={17} /></button><button className="button primary" onClick={() => openEditor()}><Plus size={17} />添加展会</button></div></div>
    {error && !draft && <div className="alert" role="alert">{error}</div>}
    {notice && <div className="notice" role="status">{notice}</div>}
    <div className="exhibition-toolbar">
      <label className="exhibition-search"><span className="exhibition-sr-only">搜索展会</span><input placeholder="搜索展会、城市或场馆" value={query} onChange={event => setQuery(event.target.value)} /></label>
      <label className="exhibition-filter"><span className="exhibition-sr-only">展会状态</span><select value={filter} onChange={event => setFilter(event.target.value as typeof filter)}><option value="active">使用中</option><option value="inactive">已停用</option><option value="all">全部</option></select></label>
    </div>
    <div className="list-caption"><strong>展会列表</strong><span>{filtered.length} 场</span></div>
    {loading ? <div className="loading">正在加载展会…</div> : filtered.length ? <div className="table-wrap"><table>
      <thead><tr><th>展会名称</th><th>展会时间</th><th>城市与场馆</th><th>状态</th><th /></tr></thead>
      <tbody>{filtered.map(item => <tr key={item.id}><td><button className="row-title" title={item.name} onClick={() => openEditor(item)}>{item.name}</button></td>
        <td>{item.start_time || '待填写'}{item.end_time ? ` 至 ${item.end_time}` : ''}</td><td>{[item.city, item.venue].filter(Boolean).join(' / ') || '待填写'}</td>
        <td><span className={`badge ${item.visible ? 'good' : 'neutral'}`}>{item.visible ? '使用中' : '已停用'}</span></td>
        <td><div className="table-actions">{onGenerate && item.visible && <button className="icon-button" title="生成文章" aria-label={`为${item.name}生成文章`} onClick={() => onGenerate(item)}><Sparkles size={16} /></button>}<button className="icon-button" title="编辑" aria-label={`编辑${item.name}`} onClick={() => openEditor(item)}><Pencil size={16} /></button>
          <button className="icon-button" disabled={busy} title={item.visible ? '停用' : '恢复'} aria-label={`${item.visible ? '停用' : '恢复'}${item.name}`} onClick={() => void toggle(item)}>{item.visible ? <Archive size={16} /> : <RotateCcw size={16} />}</button></div></td></tr>)}</tbody>
    </table></div> : <div className="empty"><strong>{items.length ? '没有符合条件的展会' : '还没有展会'}</strong><p>{items.length ? '调整搜索条件后重试。' : '添加展会后可保存展会资料和图片。'}</p>{!items.length && <button className="button secondary" onClick={() => openEditor()}><Plus size={16} />添加展会</button>}</div>}

    {draft && <div className="modal-backdrop"><section className="modal exhibition-modal" role="dialog" aria-modal="true" aria-label={editing ? '编辑展会' : '添加展会'}>
      <div className="modal-head"><div><h2>{editing ? '编辑展会' : '添加展会'}</h2></div><button className="icon-button" disabled={busy} onClick={() => setDraft(null)} aria-label="关闭" title="关闭"><X size={19} /></button></div>
      <form className="modal-form exhibition-form" onSubmit={event => void save(event)}>
        {error && <div className="alert" role="alert">{error}</div>}
        <div className="exhibition-grid">{textInput('name', '展会名称', true)}{textInput('edition', '届次')}{textInput('start_time', '开始时间')}{textInput('end_time', '结束时间')}{textInput('city', '城市')}{textInput('venue', '场馆')}{textInput('address', '详细地址')}{textInput('scale', '展会规模')}{textInput('organizer', '主办方')}{textInput('host', '承办方')}{textInput('co_organizer', '协办方')}</div>
        <div className="exhibition-details">{longFields.map(field => <label key={field.key}>{field.label}<textarea rows={3} maxLength={maxLengths[field.key]} value={draft[field.key]} onChange={event => change(field.key, event.target.value)} /></label>)}</div>
        <section className="exhibition-assets"><div className="exhibition-section-heading"><h2>展会图片</h2><span>{draft.asset_refs.length} / 50 张</span><button type="button" className="button secondary exhibition-upload" disabled={busy || draft.asset_refs.length >= 50} onClick={() => uploadRef.current?.click()}><Upload size={15} />{localMode ? '添加图片' : '上传图片'}</button><input ref={uploadRef} type="file" accept="image/jpeg,image/png,image/webp" hidden onChange={event => void upload(event.target.files?.[0])} /></div>
          {assets.length ? <div className="exhibition-assets-list">{assets.map(asset => {
            const selected = draft.asset_refs.find(ref => ref.asset_id === asset.id)
            return <div className="exhibition-asset" key={asset.id}><label className="exhibition-asset-choice"><input type="checkbox" checked={Boolean(selected)} disabled={busy || (!selected && draft.asset_refs.length >= 50)} onChange={event => setDraft(current => current ? { ...current, asset_refs: event.target.checked ? [...current.asset_refs, { asset_id: asset.id, role: 'scene' }] : current.asset_refs.filter(ref => ref.asset_id !== asset.id) } : current)} /><AssetThumbnail asset={asset} token={token} className="exhibition-thumbnail" /><span title={asset.filename}>{asset.filename}</span></label>
              {selected && <select aria-label={`${asset.filename}的图片类型`} value={selected.role} onChange={event => setDraft(current => current ? { ...current, asset_refs: current.asset_refs.map(ref => ref.asset_id === asset.id ? { ...ref, role: event.target.value as AssetRole } : ref) } : current)}>{Object.entries(roles).map(([role, label]) => <option key={role} value={role}>{label}</option>)}</select>}</div>
          })}</div> : <p className="exhibition-muted">还没有图片，请先添加图片。</p>}
        </section>
        <div className="modal-actions"><button type="button" className="button secondary" disabled={busy} onClick={() => setDraft(null)}>取消</button><button className="button primary" disabled={busy}>{busy ? '正在保存…' : '保存展会'}</button></div>
      </form>
    </section></div>}
  </div>
}
