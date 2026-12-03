import { useState, type ChangeEvent } from 'react'
import { FileArchive, Upload, X } from 'lucide-react'
import { request } from './api'
import './ImportLegacy.css'

type Preview = {
  sha256: string
  counts: { exhibitions: number; articles: number; images: number; contact_images: number }
  exhibitions: { source_id: string; name: string }[]
  articles: { title: string; exhibition_source_id: string; image_count: number; has_contact_image: boolean }[]
  warnings: string[]
}
type ImportResult = {
  imported: { exhibitions: number; articles: number; assets: number; skipped_exhibitions: number; skipped_articles: number }
  already_imported: boolean
}

export default function ImportLegacy({ token, onClose, onImported }: {
  token: string; onClose: () => void; onImported: () => void
}) {
  const [file, setFile] = useState<File | null>(null)
  const [preview, setPreview] = useState<Preview | null>(null)
  const [result, setResult] = useState<ImportResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  function choose(event: ChangeEvent<HTMLInputElement>) {
    setFile(event.target.files?.[0] || null)
    setPreview(null); setResult(null); setError('')
  }

  async function inspect() {
    if (!file || busy) return
    setBusy(true); setError(''); setPreview(null); setResult(null)
    try {
      const form = new FormData()
      form.append('file', file)
      setPreview(await request<Preview>('/import/preview', token, { method: 'POST', body: form }))
    } catch (reason) { setError(reason instanceof Error ? reason.message : '预览失败，请检查迁移包') }
    finally { setBusy(false) }
  }

  async function commit() {
    if (!file || !preview || busy) return
    setBusy(true); setError('')
    try {
      const form = new FormData()
      form.append('file', file)
      form.append('preview_sha256', preview.sha256)
      const value = await request<ImportResult>('/import/commit', token, { method: 'POST', body: form })
      setResult(value); setPreview(null); onImported()
    } catch (reason) { setError(reason instanceof Error ? reason.message : '导入失败，请重试') }
    finally { setBusy(false) }
  }

  return <div className="modal-backdrop"><section className="modal import-modal" role="dialog" aria-modal="true" aria-label="导入原有资料">
    <div className="modal-head"><div><h2>导入原有资料</h2><p>选择迁移工具生成的 ZIP 文件。</p></div><button className="icon-button" onClick={onClose} disabled={busy} aria-label="关闭" title="关闭"><X size={19} /></button></div>
    <div className="modal-form">
      {error && <div className="alert" role="alert">{error}</div>}
      {result ? <div role="status" className="import-result"><strong>{result.already_imported ? '该迁移包已经导入' : '导入完成'}</strong>
        <p>展会 {result.imported.exhibitions} 场，文章 {result.imported.articles} 篇，图片 {result.imported.assets} 张。</p>
        <p>已有资料：跳过展会 {result.imported.skipped_exhibitions} 场，文章 {result.imported.skipped_articles} 篇。</p>
      </div> : <>
        <label className="import-file"><FileArchive size={19} /><span>{file?.name || '选择迁移包（ZIP）'}</span><input type="file" accept=".zip,application/zip" onChange={choose} disabled={busy} /></label>
        <button type="button" className="button secondary" disabled={!file || busy} onClick={() => void inspect()}><Upload size={15} />{busy && !preview ? '正在预览…' : '预览内容'}</button>
        {preview && <div className="import-preview">
          <div className="import-counts"><span>展会 <strong>{preview.counts.exhibitions}</strong></span><span>文章 <strong>{preview.counts.articles}</strong></span><span>图片 <strong>{preview.counts.images}</strong></span><span>文章含联系方式图 <strong>{preview.counts.contact_images}</strong> 篇</span></div>
          {preview.warnings.map((warning, index) => <p className="hint" key={`${index}-${warning}`}>{warning}</p>)}
          <h3>展会</h3><ul>{preview.exhibitions.map(item => <li key={item.source_id}>{item.name}</li>)}</ul>
          <h3>文章</h3><ul>{preview.articles.map((item, index) => <li key={`${index}-${item.title}`}><span>{item.title}</span><small>{item.image_count} 张图片{item.has_contact_image ? '，含联系方式图' : ''}</small></li>)}</ul>
        </div>}
      </>}
      <div className="modal-actions"><button type="button" className="button secondary" disabled={busy} onClick={onClose}>{result ? '完成' : '取消'}</button>{preview && <button type="button" className="button primary" disabled={busy} onClick={() => void commit()}>{busy ? '正在导入…' : '确认导入'}</button>}</div>
    </div>
  </section></div>
}
