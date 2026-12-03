import { useState, type FormEvent } from 'react'
import { X } from 'lucide-react'
import { body, request, type Job } from './api'

export default function ReleaseUnknown({ job, token, close, done }: { job: Job; token: string; close: () => void; done: () => Promise<void> }) {
  const [closed, setClosed] = useState(false)
  const [reviewed, setReviewed] = useState(false)
  const [result, setResult] = useState('')
  const [note, setNote] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!closed || !reviewed || !result || !note.trim()) return
    setBusy(true); setError('')
    try {
      await request(`/jobs/${job.id}/release-unknown`, token, { method: 'POST', body: body({ browser_closed: true, reviewed: true, result, note: note.trim() }) })
      await done(); close()
    } catch (e) { setError(e instanceof Error ? e.message : '提交失败') } finally { setBusy(false) }
  }
  return <div className="modal-backdrop"><section className="modal" role="dialog" aria-modal="true" aria-label="人工核查发布结果"><div className="modal-head"><div><h2>人工核查发布结果</h2><p>释放账号前，请确认原任务已停止并核查平台。</p></div><button className="icon-button" onClick={close} disabled={busy} aria-label="关闭"><X size={19} /></button></div><form className="modal-form" onSubmit={submit}>
    {error && <div className="alert">{error}</div>}
    <div className="hint">系统无法验证以下声明。原任务和文章防重复提交记录会保留；释放后只能处理其他文章。</div>
    <label className="review-check"><input type="checkbox" checked={closed} onChange={e => setClosed(e.target.checked)} />我已停止本地客户端并关闭该任务空间。</label>
    <label className="review-check"><input type="checkbox" checked={reviewed} onChange={e => setReviewed(e.target.checked)} />我已核查百家号后台及相关记录。</label>
    <label>核查结果<select required value={result} onChange={e => setResult(e.target.value)}><option value="">请选择核查结果</option><option value="published">已找到发布记录</option><option value="not_found">未找到发布记录</option><option value="unconfirmed">仍无法确认</option></select></label>
    <label>核查说明<textarea required maxLength={1000} rows={3} value={note} onChange={e => setNote(e.target.value)} placeholder="记录核查的时间、位置和结果" /></label>
    <div className="modal-actions"><button type="button" className="button secondary" disabled={busy} onClick={close}>取消</button><button className="button primary" disabled={busy || !closed || !reviewed || !result || !note.trim()}>记录核查并释放账号</button></div>
  </form></section></div>
}
