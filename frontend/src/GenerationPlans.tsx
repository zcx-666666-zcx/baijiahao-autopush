import { useEffect, useState, type FormEvent } from 'react'
import { CalendarClock, Plus } from 'lucide-react'
import { body, request } from './api'

type Plan = { id: string; name: string; topic: string; interval_minutes: number; next_run_at: string; enabled: boolean; running: boolean; last_error: string }
type Run = { id: string; status: string; error: string; created_at: string }
export default function GenerationPlans({ token }: { token: string }) {
  const [plans, setPlans] = useState<Plan[]>([])
  const [open, setOpen] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [name, setName] = useState('')
  const [topic, setTopic] = useState('')
  const [facts, setFacts] = useState('')
  const [style, setStyle] = useState('')
  const [model, setModel] = useState('')
  const [interval, setInterval] = useState('1440')
  const [next, setNext] = useState('')
  const [runs, setRuns] = useState<Run[] | null>(null)
  const [runsName, setRunsName] = useState('')
  const refresh = async () => { try { setPlans(await request<Plan[]>('/generation/plans', token)); setError('') } catch (e) { setError(e instanceof Error ? e.message : '获取计划失败') } }
  useEffect(() => { void refresh() }, [token])
  const create = async (event: FormEvent) => {
    event.preventDefault(); setBusy(true); setError('')
    try { await request('/generation/plans', token, { method: 'POST', body: body({ name, topic, facts, style, model, interval_minutes: Number(interval), next_run_at: new Date(next).toISOString(), timezone_name: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai' }) }); setOpen(false); setName(''); setTopic(''); setFacts(''); setStyle(''); setModel(''); setNext(''); await refresh() }
    catch (e) { setError(e instanceof Error ? e.message : '创建计划失败') } finally { setBusy(false) }
  }
  const disable = async (id: string) => { if (!window.confirm('确认停止此生成计划？')) return; setBusy(true); try { await request(`/generation/plans/${id}/disable`, token, { method: 'POST' }); await refresh() } catch (e) { setError(e instanceof Error ? e.message : '停止失败') } finally { setBusy(false) } }
  const enable = async (id: string) => { setBusy(true); try { await request(`/generation/plans/${id}/enable`, token, { method: 'POST' }); await refresh() } catch (e) { setError(e instanceof Error ? e.message : '启用失败') } finally { setBusy(false) } }
  const interrupt = async (id: string) => { if (!window.confirm('确认该任务已中断？模型调用可能已计费。')) return; setBusy(true); try { await request(`/generation/plans/${id}/mark-interrupted`, token, { method: 'POST' }); await refresh() } catch (e) { setError(e instanceof Error ? e.message : '标记中断失败') } finally { setBusy(false) } }
  const showRuns = async (plan: Plan) => { try { setRuns(await request<Run[]>(`/generation/plans/${plan.id}/runs`, token)); setRunsName(plan.name) } catch (e) { setError(e instanceof Error ? e.message : '获取记录失败') } }
  return <><div className="page-heading"><div><div className="section-kicker">内容管理</div><h1>定时生成</h1><p>按计划生成草稿，审校后可安排发布。</p></div><button className="button primary" onClick={() => setOpen(true)}><Plus size={17} />创建计划</button></div>{error && <div className="alert global-alert">{error}<button className="icon-button" onClick={() => setError('')}>×</button></div>}<div className="list-caption"><strong>生成计划</strong><span>{plans.length} 项</span></div>{plans.length ? <div className="table-wrap"><table><thead><tr><th>计划名称</th><th>主题</th><th>间隔</th><th>下次执行</th><th>状态</th><th>最近错误</th><th /></tr></thead><tbody>{plans.map(plan => <tr key={plan.id}><td className="strong-cell">{plan.name}</td><td>{plan.topic}</td><td>{plan.interval_minutes} 分钟</td><td>{new Date(plan.next_run_at).toLocaleString('zh-CN')}</td><td>{plan.running ? '生成中' : plan.enabled ? '已启用' : '已停止'}</td><td className="job-error">{plan.last_error || '—'}</td><td><div className="table-actions"><button className="text-button" onClick={() => void showRuns(plan)}>记录</button>{plan.running && <button className="text-button danger" disabled={busy} onClick={() => void interrupt(plan.id)}>标记中断</button>}{plan.enabled ? <button className="text-button danger" disabled={busy} onClick={() => void disable(plan.id)}>停止</button> : <button className="text-button" disabled={busy || plan.running} onClick={() => void enable(plan.id)}>启用</button>}</div></td></tr>)}</tbody></table></div> : <div className="empty"><span className="empty-icon"><CalendarClock size={24} /></span><strong>还没有生成计划</strong><p>创建计划后，系统会按间隔生成草稿。</p></div>}{open && <div className="modal-backdrop"><section className="modal" role="dialog" aria-modal="true" aria-label="创建生成计划"><div className="modal-head"><div><h2>创建生成计划</h2><p>生成结果会保存为未审校的草稿。</p></div></div><form className="modal-form" onSubmit={create}><label>计划名称<input required value={name} onChange={e => setName(e.target.value)} /></label><label>文章主题<input required value={topic} onChange={e => setTopic(e.target.value)} /></label><label>参考事实<textarea required rows={4} value={facts} onChange={e => setFacts(e.target.value)} /></label><label>写作要求<input value={style} onChange={e => setStyle(e.target.value)} /></label><label>模型名称（留空使用服务端默认）<input value={model} onChange={e => setModel(e.target.value)} /></label><label>间隔（分钟）<input type="number" min="15" max="43200" required value={interval} onChange={e => setInterval(e.target.value)} /></label><label>首次执行时间<input type="datetime-local" required value={next} onChange={e => setNext(e.target.value)} /></label><div className="modal-actions"><button className="button secondary" type="button" onClick={() => setOpen(false)}>取消</button><button className="button primary" disabled={busy}>创建计划</button></div></form></section></div>}{runs && <div className="modal-backdrop"><section className="modal" role="dialog" aria-modal="true" aria-label="生成记录"><div className="modal-head"><div><h2>生成记录</h2><p>{runsName}</p></div></div><div className="modal-form">{runs.length ? runs.map(run => <div className="run-row" key={run.id}><strong>{run.status === 'succeeded' ? '已生成' : run.status === 'running' ? '进行中' : run.status === 'interrupted' ? '已中断' : run.status === 'failed' ? '失败' : run.status}</strong><span>{new Date(run.created_at).toLocaleString('zh-CN')}</span>{run.error && <p>{run.error}</p>}</div>) : <p>暂无记录</p>}<div className="modal-actions"><button className="button secondary" onClick={() => setRuns(null)}>关闭</button></div></div></section></div>}</>
}
