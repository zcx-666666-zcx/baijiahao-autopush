import { useEffect, useState, type FormEvent } from 'react'
import { CalendarClock, Plus, X } from 'lucide-react'
import { body, request } from './api'

type Plan = { id: string; name: string; topic: string; interval_minutes: number; next_run_at: string; enabled: boolean; running: boolean; last_error: string }
type Run = { id: string; status: string; error: string; created_at: string }

const frequencies: Record<string, string> = {
  '60': '每小时', '360': '每 6 小时', '720': '每 12 小时', '1440': '每天', '10080': '每周',
}

function frequency(minutes: number) {
  return frequencies[String(minutes)] || `每 ${minutes} 分钟`
}

const runStatus: Record<string, string> = {
  completed: '已生成', succeeded: '已生成', running: '生成中', interrupted: '已中断',
  failed: '生成失败', cancelled: '已取消',
}

export default function GenerationPlans({ token, localMode = false }: { token: string; localMode?: boolean }) {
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
  const [customInterval, setCustomInterval] = useState('1440')
  const [next, setNext] = useState('')
  const [runs, setRuns] = useState<Run[] | null>(null)
  const [runsName, setRunsName] = useState('')

  const refresh = async () => {
    try { setPlans(await request<Plan[]>('/generation/plans', token)); setError('') }
    catch (e) { setError(e instanceof Error ? e.message : '获取计划失败') }
  }
  useEffect(() => { void refresh() }, [token])

  const create = async (event: FormEvent) => {
    event.preventDefault(); setBusy(true); setError('')
    try {
      await request('/generation/plans', token, {
        method: 'POST', body: body({
          name, topic, facts, style, model,
          interval_minutes: Number(interval === 'custom' ? customInterval : interval),
          next_run_at: new Date(next).toISOString(),
          timezone_name: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai',
        }),
      })
      setOpen(false); setName(''); setTopic(''); setFacts(''); setStyle(''); setModel('')
      setInterval('1440'); setCustomInterval('1440'); setNext(''); await refresh()
    } catch (e) { setError(e instanceof Error ? e.message : '创建计划失败') }
    finally { setBusy(false) }
  }

  const disable = async (id: string) => {
    if (!window.confirm('停止这个计划？已生成的文章会保留。')) return
    setBusy(true)
    try { await request(`/generation/plans/${id}/disable`, token, { method: 'POST' }); await refresh() }
    catch (e) { setError(e instanceof Error ? e.message : '停止失败') }
    finally { setBusy(false) }
  }
  const enable = async (id: string) => {
    setBusy(true)
    try { await request(`/generation/plans/${id}/enable`, token, { method: 'POST' }); await refresh() }
    catch (e) { setError(e instanceof Error ? e.message : '启动失败') }
    finally { setBusy(false) }
  }
  const interrupt = async (id: string) => {
    if (!window.confirm('确认这次生成已经中断？本次生成可能仍会产生费用。')) return
    setBusy(true)
    try { await request(`/generation/plans/${id}/mark-interrupted`, token, { method: 'POST' }); await refresh() }
    catch (e) { setError(e instanceof Error ? e.message : '操作失败') }
    finally { setBusy(false) }
  }
  const showRuns = async (plan: Plan) => {
    try { setRuns(await request<Run[]>(`/generation/plans/${plan.id}/runs`, token)); setRunsName(plan.name) }
    catch (e) { setError(e instanceof Error ? e.message : '获取记录失败') }
  }

  return <>
    <div className="page-heading">
      <div><h1>定时写文章</h1><p>{localMode ? '本机保存模式暂不支持定时生成。' : '按计划生成文章草稿，检查后再发布。'}</p></div>
      {!localMode && <button className="button primary" onClick={() => setOpen(true)}><Plus size={17} />新建计划</button>}
    </div>
    {error && !open && <div className="alert global-alert"><span>{error}</span><button className="icon-button" onClick={() => setError('')} aria-label="关闭" title="关闭"><X size={16} /></button></div>}
    <div className="list-caption"><strong>我的计划</strong><span>{plans.length} 项</span></div>
    {localMode && <div className="hint">原有云端计划仍可在这里查看和停止；生成结果保存在云端，不会自动出现在本机文章中。</div>}
    {plans.length ? <div className="table-wrap"><table>
      <thead><tr><th>计划名称</th><th>主题</th><th>生成频率</th><th>下次生成</th><th>状态</th><th>提示</th><th /></tr></thead>
      <tbody>{plans.map(plan => <tr key={plan.id}>
        <td className="strong-cell">{plan.name}</td><td>{plan.topic}</td><td>{frequency(plan.interval_minutes)}</td>
        <td>{new Date(plan.next_run_at).toLocaleString('zh-CN')}</td><td>{plan.running ? '生成中' : plan.enabled ? '已开启' : '已停止'}</td><td className="job-error">{plan.last_error || '—'}</td>
        <td><div className="table-actions"><button className="text-button" onClick={() => void showRuns(plan)}>查看记录</button>
          {plan.running && <button className="text-button danger" disabled={busy} onClick={() => void interrupt(plan.id)}>标记中断</button>}
          {plan.enabled ? <button className="text-button danger" disabled={busy} onClick={() => void disable(plan.id)}>停止</button> : !localMode && <button className="text-button" disabled={busy || plan.running} onClick={() => void enable(plan.id)}>开启</button>}
        </div></td>
      </tr>)}</tbody>
    </table></div> : <div className="empty"><span className="empty-icon"><CalendarClock size={24} /></span><strong>还没有生成计划</strong>{!localMode && <><p>创建计划后，文章草稿会按时生成。</p><button className="button secondary" onClick={() => setOpen(true)}><Plus size={16} />新建计划</button></>}</div>}

    {open && <div className="modal-backdrop"><section className="modal" role="dialog" aria-modal="true" aria-label="新建生成计划">
      <div className="modal-head"><div><h2>新建生成计划</h2><p>生成后请检查内容和图片。</p></div><button className="icon-button" onClick={() => setOpen(false)} disabled={busy} aria-label="关闭" title="关闭"><X size={19} /></button></div>
      <form className="modal-form" onSubmit={create}>
        {error && <div className="alert">{error}</div>}
        <label>计划名称<input required value={name} onChange={e => setName(e.target.value)} placeholder="例如：每日展会介绍" /></label>
        <label>文章主题<input required maxLength={300} value={topic} onChange={e => setTopic(e.target.value)} /></label>
        <label>参考资料<textarea required maxLength={30000} rows={4} value={facts} onChange={e => setFacts(e.target.value)} placeholder="填写文章需要用到的事实和资料" /></label>
        <label>写作要求（选填）<input maxLength={1000} value={style} onChange={e => setStyle(e.target.value)} placeholder="例如：简洁、专业" /></label>
        <label>生成频率<select value={interval} onChange={e => setInterval(e.target.value)}>{Object.entries(frequencies).map(([value, label]) => <option value={value} key={value}>{label}</option>)}<option value="custom">自定义</option></select></label>
        {interval === 'custom' && <label>间隔时间（分钟）<input type="number" min="15" max="43200" required value={customInterval} onChange={e => setCustomInterval(e.target.value)} /></label>}
        <label>第一次生成时间<input type="datetime-local" required value={next} onChange={e => setNext(e.target.value)} /></label>
        <details><summary>更多设置</summary><label>模型名称（选填）<input value={model} onChange={e => setModel(e.target.value)} placeholder="留空使用默认设置" /></label></details>
        <div className="modal-actions"><button className="button secondary" type="button" disabled={busy} onClick={() => setOpen(false)}>取消</button><button className="button primary" disabled={busy}>创建计划</button></div>
      </form>
    </section></div>}

    {runs && <div className="modal-backdrop"><section className="modal" role="dialog" aria-modal="true" aria-label="生成记录">
      <div className="modal-head"><div><h2>生成记录</h2><p>{runsName}</p></div><button className="icon-button" onClick={() => setRuns(null)} aria-label="关闭" title="关闭"><X size={19} /></button></div>
      <div className="modal-form">{runs.length ? runs.map(run => <div className="run-row" key={run.id}><strong>{runStatus[run.status] || '状态待确认'}</strong><span>{new Date(run.created_at).toLocaleString('zh-CN')}</span>{run.error && <p>{run.error}</p>}</div>) : <p>暂无记录</p>}<div className="modal-actions"><button className="button secondary" onClick={() => setRuns(null)}>关闭</button></div></div>
    </section></div>}
  </>
}
