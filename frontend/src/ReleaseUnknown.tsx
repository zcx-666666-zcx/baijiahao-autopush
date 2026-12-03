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
  return <div className="modal-backdrop"><section className="modal" role="dialog" aria-modal="true" aria-label="核实发布结果"><div className="modal-head"><div><h2>核实发布结果</h2><p>请先到百家号查看这篇文章是否已经发布。</p></div><button className="icon-button" onClick={close} disabled={busy} aria-label="关闭"><X size={19} /></button></div><form className="modal-form" onSubmit={submit}>
    {error && <div className="alert">{error}</div>}
    <div className="hint">确认后可继续处理其他文章。这篇文章的记录会保留，不会自动再次发布。请先在执行该任务的电脑上停止客户端并关闭发布窗口，系统无法替你确认它们是否已关闭。</div>
    <label className="review-check"><input type="checkbox" checked={closed} onChange={e => setClosed(e.target.checked)} />我已在执行该任务的电脑上停止客户端，并关闭浏览器中的发布窗口。</label>
    <label className="review-check"><input type="checkbox" checked={reviewed} onChange={e => setReviewed(e.target.checked)} />我已在百家号后台查看过这篇文章。</label>
    <label>查看结果<select required value={result} onChange={e => setResult(e.target.value)}><option value="">请选择</option><option value="published">找到了发布记录</option><option value="not_found">没有找到发布记录</option><option value="unconfirmed">仍不确定</option></select></label>
    <label>备注<textarea required maxLength={1000} rows={3} value={note} onChange={e => setNote(e.target.value)} placeholder="例如：12 月 3 日在百家号文章列表查看，未找到" /></label>
    <div className="modal-actions"><button type="button" className="button secondary" disabled={busy} onClick={close}>取消</button><button className="button primary" disabled={busy || !closed || !reviewed || !result || !note.trim()}>确认并继续处理其他文章</button></div>
  </form></section></div>
}
