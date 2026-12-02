import { useCallback, useEffect, useRef, useState, type FormEvent, type PointerEvent, type ReactNode } from 'react'
import { ArrowLeft, CalendarClock, Check, ChevronRight, CircleAlert, FileText, Images, LayoutDashboard, LogOut, Menu, Plus, RefreshCw, Send, Settings2, Sparkles, Trash2, Upload, UserRound, X } from 'lucide-react'
import { APIError, body, request, type Account, type Article, type Asset, type Job, type Session, type User } from './api'
import GenerationPlans from './GenerationPlans'
import AssetOrder from './AssetOrder'

type Page = 'overview' | 'articles' | 'assets' | 'accounts' | 'jobs' | 'plans'
type ArticleDraft = { title: string; body: string; facts: string; asset_ids: string[] }
const emptyDraft = (): ArticleDraft => ({ title: '', body: '', facts: '', asset_ids: [] })
const pageNames: Record<Page, string> = { overview: '工作台', articles: '文章管理', assets: '素材库', accounts: '百家号账号', jobs: '发布任务', plans: '定时生成' }
const statuses: Record<string, string> = { draft: '待审校', approved: '已审校', confirmed: '已确认提交', pending: '待发布', scheduled: '已计划', queued: '等待执行', claimed: '执行中', running: '执行中', preparing: '准备中', submitting: '提交中', submit_risk: '结果待核实', unknown: '结果待核实', published: '已提交', succeeded: '已提交', completed: '已完成', failed: '执行失败', cancelled: '已取消', pending_login: '待登录', login_required: '需要登录', ready: '已连接', active: '已连接', connected: '已连接', disconnected: '未连接', disabled: '已停用' }
const statusClass = (status: string) => ['published', 'succeeded', 'completed', 'ready', 'active', 'connected'].includes(status) ? 'good' : ['failed', 'unknown', 'submit_risk', 'login_required'].includes(status) ? 'warn' : 'neutral'
const statusLabel = (status: string) => statuses[status] || status || '未知'
const date = (value: string | null | undefined) => value ? new Date(value).toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—'
const size = (value: number) => value >= 1024 * 1024 ? `${(value / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(value / 1024))} KB`

function Badge({ status }: { status: string }) { return <span className={`badge ${statusClass(status)}`}><span className="badge-dot" />{statusLabel(status)}</span> }
function Empty({ icon, title, text, action }: { icon: ReactNode; title: string; text: string; action?: ReactNode }) {
  return <div className="empty"><span className="empty-icon">{icon}</span><strong>{title}</strong><p>{text}</p>{action}</div>
}
function Modal({ title, subtitle, close, children }: { title: string; subtitle?: string; close: () => void; children: ReactNode }) {
  return <div className="modal-backdrop" onMouseDown={close}><section className="modal" role="dialog" aria-modal="true" aria-label={title} onMouseDown={event => event.stopPropagation()}><div className="modal-head"><div><h2>{title}</h2>{subtitle && <p>{subtitle}</p>}</div><button className="icon-button" onClick={close} aria-label="关闭" title="关闭"><X size={19} /></button></div>{children}</section></div>
}

function BrowserSession({ account, token, close }: { account: Account; token: string; close: (ended: boolean) => void }) {
  const [image, setImage] = useState('')
  const [text, setText] = useState('')
  const [error, setError] = useState('')
  const [working, setWorking] = useState(false)
  const [ended, setEnded] = useState(false)
  const pointerStart = useRef<{ x: number; y: number } | null>(null)
  useEffect(() => {
    let stopped = false
    let previous = ''
    let timer = 0
    const load = async () => {
      try {
        const response = await fetch(`/api/accounts/${account.id}/browser/screenshot`, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' })
        if (response.status === 410) {
          setImage(''); setEnded(true); setError('浏览器会话已结束，请关闭窗口并重新发起登录接管。')
          if (previous) { URL.revokeObjectURL(previous); previous = '' }
          return
        }
        if (!response.ok) throw new Error(`浏览器画面获取失败（${response.status}）`)
        const next = URL.createObjectURL(await response.blob())
        if (stopped) { URL.revokeObjectURL(next); return }
        setImage(next); if (previous) URL.revokeObjectURL(previous); previous = next; setError('')
      } catch (e) { if (!stopped) setError(e instanceof Error ? e.message : '浏览器画面获取失败') }
      if (!stopped) timer = window.setTimeout(load, 1500)
    }
    void load()
    return () => { stopped = true; window.clearTimeout(timer); if (previous) URL.revokeObjectURL(previous) }
  }, [account.id, token])
  const action = async (data: unknown) => {
    setWorking(true); setError('')
    try { await request(`/accounts/${account.id}/browser/action`, token, { method: 'POST', body: body(data) }) }
    catch (e) { setError(e instanceof Error ? e.message : '操作失败') } finally { setWorking(false) }
  }
  const position = (event: PointerEvent<HTMLImageElement>) => {
    const rect = event.currentTarget.getBoundingClientRect()
    return { x: Math.round(Math.max(0, Math.min(rect.width - 1, event.clientX - rect.left)) * event.currentTarget.naturalWidth / rect.width), y: Math.round(Math.max(0, Math.min(rect.height - 1, event.clientY - rect.top)) * event.currentTarget.naturalHeight / rect.height) }
  }
  const pointerDown = (event: PointerEvent<HTMLImageElement>) => { if (working) return; pointerStart.current = position(event); event.currentTarget.setPointerCapture(event.pointerId) }
  const pointerUp = (event: PointerEvent<HTMLImageElement>) => { const start = pointerStart.current; pointerStart.current = null; if (!start || working) return; const end = position(event); if (Math.hypot(start.x - end.x, start.y - end.y) < 5) void action({ action: 'click', ...start }); else void action({ action: 'drag', ...start, endX: end.x, endY: end.y }) }
  return <Modal title={`登录百家号：${account.label}`} subtitle="登录完成后，点击完成接管。" close={() => close(ended)}><div className="browser-session">{error && <div className="alert"><CircleAlert size={17} />{error}</div>}<div className="browser-frame">{image ? <img src={image} onPointerDown={pointerDown} onPointerUp={pointerUp} onPointerCancel={() => { pointerStart.current = null }} draggable={false} alt="云端浏览器当前画面" /> : <span>{ended ? '会话已结束' : '正在连接浏览器…'}</span>}</div><form className="browser-input" onSubmit={event => { event.preventDefault(); if (text) { void action({ action: 'text', text }); setText('') } }}><input value={text} disabled={ended} onChange={event => setText(event.target.value)} placeholder="向当前焦点输入文字" /><button className="button secondary" disabled={working || ended}>输入</button></form><div className="browser-controls"><button className="button secondary" disabled={working || ended} onClick={() => void action({ action: 'key', key: 'Enter' })}>回车</button><button className="button secondary" disabled={working || ended} onClick={() => void action({ action: 'key', key: 'Backspace' })}>退格</button><button className="button secondary" disabled={working || ended} onClick={() => void action({ action: 'scroll', deltaY: -450 })}>向上</button><button className="button secondary" disabled={working || ended} onClick={() => void action({ action: 'scroll', deltaY: 450 })}>向下</button><button className="button primary browser-finish" disabled={working} onClick={() => close(ended)}>{ended ? '关闭窗口' : '完成接管'}</button></div></div></Modal>
}

function Auth({ onSession }: { onSession: (session: Session) => void }) {
  const [register, setRegister] = useState(false)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const submit = async (event: FormEvent) => {
    event.preventDefault(); setBusy(true); setError('')
    try { onSession(await request<Session>(`/auth/${register ? 'register' : 'login'}`, '', { method: 'POST', body: body({ username, password }) })) }
    catch (e) { setError(e instanceof Error ? e.message : '请求失败') } finally { setBusy(false) }
  }
  return <main className="auth-page"><div className="auth-brand"><span className="brand-mark"><FileText size={22} /></span><span>百家号内容工作台<small>内容创作与发布</small></span></div><div className="auth-content"><div className="auth-intro"><span className="auth-line" /><p>创作、管理、发布</p><h1>让每一次发布<br />都有条不紊。</h1><div className="auth-intro-detail">从素材到文章，从计划到发布，<br />在一个工作台中管理你的内容。</div><div className="auth-preview"><div><FileText size={18} /><span>文章草稿</span><strong>创作中</strong></div><div><CalendarClock size={18} /><span>发布计划</span><strong>按计划执行</strong></div><div><UserRound size={18} /><span>账号管理</span><strong>独立工作区</strong></div></div></div><form className="auth-form" onSubmit={submit}><div className="auth-form-top"><span className="form-symbol"><FileText size={21} /></span><h2>{register ? '创建账号' : '欢迎回来'}</h2><p>{register ? '创建工作台账号，开始管理内容。' : '登录后继续管理你的内容与发布计划。'}</p></div>{error && <div className="alert"><CircleAlert size={17} />{error}</div>}<label>用户名<input value={username} onChange={e => setUsername(e.target.value)} autoComplete="username" required placeholder="输入用户名" /></label><label>密码<input value={password} onChange={e => setPassword(e.target.value)} type="password" autoComplete={register ? 'new-password' : 'current-password'} required placeholder="输入密码" /></label><button className="button primary full" disabled={busy}>{busy ? '正在处理…' : register ? '创建账号' : '登录工作台'}<ChevronRight size={17} /></button><div className="auth-switch">{register ? '已有账号？' : '还没有账号？'} <button type="button" className="text-button" onClick={() => { setRegister(!register); setError('') }}>{register ? '去登录' : '创建账号'}</button></div></form></div><footer className="auth-footer">百家号内容工作台</footer></main>
}

export default function App() {
  const [token, setToken] = useState(() => sessionStorage.getItem('bjh_token') || '')
  const [user, setUser] = useState<User | null>(null)
  const [page, setPage] = useState<Page>('overview')
  const [mobileNav, setMobileNav] = useState(false)
  const [articles, setArticles] = useState<Article[]>([])
  const [assets, setAssets] = useState<Asset[]>([])
  const [accounts, setAccounts] = useState<Account[]>([])
  const [jobs, setJobs] = useState<Job[]>([])
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [editor, setEditor] = useState<ArticleDraft | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [browserAccount, setBrowserAccount] = useState<Account | null>(null)
  const [generate, setGenerate] = useState(false)
  const [accountDialog, setAccountDialog] = useState(false)
  const [jobDialog, setJobDialog] = useState(false)
  const [accountLabel, setAccountLabel] = useState('')
  const [jobArticle, setJobArticle] = useState('')
  const [jobAccount, setJobAccount] = useState('')
  const [scheduledAt, setScheduledAt] = useState('')
  const [topic, setTopic] = useState('')
  const [facts, setFacts] = useState('')
  const [style, setStyle] = useState('')
  const [warnings, setWarnings] = useState<string[]>([])
  const [modelOpen, setModelOpen] = useState(false)
  const [modelName, setModelName] = useState('')

  const refresh = useCallback(async (isInitial = false) => {
    if (!token) return
    if (isInitial) setLoading(true)
    try {
      const [me, a, s, c, j] = await Promise.all([request<User>('/auth/me', token), request<Article[]>('/articles', token), request<Asset[]>('/assets', token), request<Account[]>('/accounts', token), request<Job[]>('/jobs', token)])
      setUser(me); setArticles(a); setAssets(s); setAccounts(c); setJobs(j); setError('')
    } catch (e) {
      if (e instanceof APIError && e.status === 401) { sessionStorage.removeItem('bjh_token'); setToken(''); setUser(null) }
      else setError(e instanceof Error ? e.message : '加载失败')
    } finally { setLoading(false) }
  }, [token])
  useEffect(() => { void refresh(true) }, [refresh])
  useEffect(() => { if (!token) return; const timer = window.setInterval(() => void refresh(), 15000); return () => window.clearInterval(timer) }, [token, refresh])
  const run = async (action: () => Promise<void>, message?: string) => { setBusy(true); setError(''); setNotice(''); try { await action(); if (message) setNotice(message); await refresh() } catch (e) { setError(e instanceof Error ? e.message : '操作失败') } finally { setBusy(false) } }
  const changePage = (next: Page) => { setPage(next); setMobileNav(false); setNotice(''); setError('') }
  const openEditor = (article?: Article) => { setEditingId(article?.id ?? null); setEditor(article ? { title: article.title, body: article.body, facts: article.facts || '', asset_ids: article.asset_ids || [] } : emptyDraft()); setWarnings([]); setPage('articles') }
  const saveArticle = (event: FormEvent) => { event.preventDefault(); if (!editor) return; void run(async () => { await request(editingId ? `/articles/${editingId}` : '/articles', token, { method: editingId ? 'PATCH' : 'POST', body: body(editor) }); setEditor(null) }, editingId ? '文章已保存' : '文章已创建') }
  const deleteArticle = (article: Article) => { if (!window.confirm(`确认删除文章“${article.title}”？`)) return; void run(async () => { await request(`/articles/${article.id}`, token, { method: 'DELETE' }) }, '文章已删除') }
  const upload = (file: File | undefined) => { if (!file) return; void run(async () => { const form = new FormData(); form.append('file', file); await request('/assets', token, { method: 'POST', body: form }) }, '素材已上传') }
  const createAccount = (event: FormEvent) => { event.preventDefault(); void run(async () => { await request('/accounts', token, { method: 'POST', body: body({ label: accountLabel }) }); setAccountDialog(false); setAccountLabel('') }, '账号已创建') }
  const createJob = (event: FormEvent) => { event.preventDefault(); void run(async () => { await request('/jobs', token, { method: 'POST', body: body({ article_id: jobArticle, account_id: jobAccount, scheduled_at: new Date(scheduledAt).toISOString() }) }); setJobDialog(false); setJobArticle(''); setJobAccount(''); setScheduledAt('') }, '发布任务已创建') }
  const cancelJob = (job: Job) => { if (!window.confirm('确认取消此发布任务？')) return; void run(async () => { await request(`/jobs/${job.id}/cancel`, token, { method: 'POST' }) }, '任务已取消') }
  const markUnknown = (job: Job) => { if (!window.confirm('确认将任务标为结果未知？系统会永久禁止这篇文章重复提交，账号也可能仍被锁定。')) return; void run(async () => { await request(`/jobs/${job.id}/mark-unknown`, token, { method: 'POST' }) }, '已标记为结果未知，请人工核查百家号后台') }
  const generateArticle = (event: FormEvent) => { event.preventDefault(); void run(async () => { const model = modelName ? { model: modelName } : undefined; const result = await request<{ title: string; body: string; warnings?: string[] }>('/generation', token, { method: 'POST', body: body({ topic, facts, style, model }) }); setEditingId(null); setEditor({ title: result.title, body: result.body, facts, asset_ids: [] }); setWarnings(result.warnings || []); setGenerate(false); setPage('articles') }, '已生成草稿，请检查内容后保存') }
  const approveArticle = (article: Article) => { if (!window.confirm('确认已检查文章事实、内容及所选图片，可以安排发布？')) return; void run(async () => { await request(`/articles/${article.id}/approve`, token, { method: 'POST' }) }, '文章已审校') }
  const startBrowser = (account: Account) => { void run(async () => { await request(`/accounts/${account.id}/browser/start`, token, { method: 'POST' }); setBrowserAccount(account) }) }
  const finishBrowser = (ended: boolean) => { if (!browserAccount) return; const account = browserAccount; setBrowserAccount(null); if (ended) { void refresh(); return } void run(async () => { await request(`/accounts/${account.id}/browser/finish`, token, { method: 'POST' }) }, '已结束浏览器接管') }
  const logout = () => { void request('/auth/logout', token, { method: 'POST' }).catch(() => undefined); sessionStorage.removeItem('bjh_token'); setToken(''); setUser(null); setArticles([]); setAssets([]); setAccounts([]); setJobs([]) }
  if (!token) return <Auth onSession={session => { sessionStorage.setItem('bjh_token', session.access_token); setToken(session.access_token); setUser(session.user) }} />

  const nav: { id: Page; icon: ReactNode }[] = [{ id: 'overview', icon: <LayoutDashboard size={18} /> }, { id: 'articles', icon: <FileText size={18} /> }, { id: 'plans', icon: <Sparkles size={18} /> }, { id: 'assets', icon: <Images size={18} /> }, { id: 'accounts', icon: <UserRound size={18} /> }, { id: 'jobs', icon: <CalendarClock size={18} /> }]
  const articleName = (id: string) => articles.find(item => item.id === id)?.title || `文章 #${id}`
  const accountName = (id: string) => accounts.find(item => item.id === id)?.label || `账号 #${id}`
  const ongoing = jobs.filter(job => ['queued', 'scheduled', 'pending', 'claimed', 'running', 'preparing', 'submitting'].includes(job.status)).length
  return <div className="app-shell"><aside className={`sidebar ${mobileNav ? 'sidebar-open' : ''}`}><div className="sidebar-brand"><span className="brand-mark"><FileText size={20} /></span><span>内容工作台<small>百家号</small></span><button className="icon-button mobile-only" onClick={() => setMobileNav(false)} aria-label="关闭导航"><X size={18} /></button></div><div className="nav-label">工作空间</div><nav>{nav.map(item => <button className={`nav-item ${page === item.id ? 'selected' : ''}`} key={item.id} onClick={() => changePage(item.id)}>{item.icon}<span>{pageNames[item.id]}</span>{page === item.id && <ChevronRight className="nav-arrow" size={15} />}</button>)}</nav><div className="sidebar-bottom"><div className="account-avatar">{(user?.username || '用').slice(0, 1).toUpperCase()}</div><div className="sidebar-user"><strong>{user?.username || '加载中'}</strong><span>{user?.is_admin ? '管理员' : '工作台用户'}</span></div><button className="icon-button" aria-label="退出登录" title="退出登录" onClick={logout}><LogOut size={17} /></button></div></aside>{mobileNav && <div className="mobile-overlay" onClick={() => setMobileNav(false)} />}
    <div className="main-area"><header className="topbar"><div><button className="icon-button mobile-only" onClick={() => setMobileNav(true)} aria-label="打开导航"><Menu size={20} /></button><span className="crumb">工作空间</span><ChevronRight size={14} className="crumb-chevron" /><strong>{pageNames[page]}</strong></div><button className="icon-button" onClick={() => void refresh()} title="刷新数据" aria-label="刷新数据"><RefreshCw size={17} /></button></header><main className="content">
      {error && <div className="alert global-alert"><CircleAlert size={17} /><span>{error}</span><button className="icon-button" onClick={() => setError('')} aria-label="关闭"><X size={15} /></button></div>}{notice && <div className="notice"><Check size={16} /><span>{notice}</span><button className="icon-button" onClick={() => setNotice('')} aria-label="关闭"><X size={15} /></button></div>}
      {loading ? <div className="loading">正在加载工作台…</div> : <>
      {page === 'overview' && <><div className="page-heading"><div><div className="section-kicker">内容概览</div><h1>工作台</h1><p>管理你的文章、账号与发布安排。</p></div><div className="heading-actions"><button className="button secondary" onClick={() => setGenerate(true)}><Sparkles size={16} />生成文章</button><button className="button primary" onClick={() => openEditor()}><Plus size={17} />新建文章</button></div></div><div className="metrics"><button onClick={() => changePage('articles')}><span className="metric-icon blue"><FileText size={19} /></span><span><small>文章总数</small><strong>{articles.length}</strong></span><ChevronRight size={16} /></button><button onClick={() => changePage('assets')}><span className="metric-icon green"><Images size={19} /></span><span><small>素材数量</small><strong>{assets.length}</strong></span><ChevronRight size={16} /></button><button onClick={() => changePage('accounts')}><span className="metric-icon orange"><UserRound size={19} /></span><span><small>百家号账号</small><strong>{accounts.length}</strong></span><ChevronRight size={16} /></button><button onClick={() => changePage('jobs')}><span className="metric-icon violet"><CalendarClock size={19} /></span><span><small>进行中的任务</small><strong>{ongoing}</strong></span><ChevronRight size={16} /></button></div><section className="section-block"><div className="section-heading"><div><h2>最近发布任务</h2><p>查看任务进展与执行结果</p></div><button className="button subtle" onClick={() => changePage('jobs')}>查看全部 <ChevronRight size={16} /></button></div>{jobs.length ? <div className="table-wrap"><table><thead><tr><th>文章</th><th>百家号账号</th><th>计划时间</th><th>状态</th></tr></thead><tbody>{jobs.slice(0, 6).map(job => <tr key={job.id}><td className="strong-cell">{articleName(job.article_id)}</td><td>{accountName(job.account_id)}</td><td>{date(job.scheduled_at)}</td><td><Badge status={job.status} /></td></tr>)}</tbody></table></div> : <Empty icon={<CalendarClock size={24} />} title="还没有发布任务" text="准备好文章和账号后，就可以安排发布。" action={<button className="button secondary" onClick={() => setJobDialog(true)}><Plus size={16} />创建发布任务</button>} />}</section></>}
      {page === 'articles' && (editor ? <><div className="editor-top"><button className="back-button" onClick={() => setEditor(null)}><ArrowLeft size={17} />返回文章列表</button></div><div className="page-heading compact"><div><h1>{editingId ? '编辑文章' : '新建文章'}</h1><p>整理文章内容和发布素材。</p></div></div>{warnings.length > 0 && <div className="alert"><CircleAlert size={17} /><span>{warnings.join('；')}</span></div>}<form onSubmit={saveArticle} className="editor-layout"><div className="editor-main"><label>文章标题<input value={editor.title} onChange={e => setEditor({ ...editor, title: e.target.value })} required maxLength={200} placeholder="输入文章标题" /></label><label>事实依据<textarea value={editor.facts} onChange={e => setEditor({ ...editor, facts: e.target.value })} required placeholder="记录文章中的事实来源和核对依据" rows={5} /></label><label>正文<textarea className="body-input" value={editor.body} onChange={e => setEditor({ ...editor, body: e.target.value })} required placeholder="输入或粘贴文章正文" /></label><div className="editor-count">{editor.body.length} 字</div></div><aside className="editor-side"><h2>关联素材</h2><p>按发布顺序选择四张图片：三张现场图、最后一张联系方式图。正文需为四段。</p>{assets.length ? <div className="asset-options">{assets.map(asset => <label key={asset.id} className="asset-option"><input type="checkbox" checked={editor.asset_ids.includes(asset.id)} onChange={event => setEditor({ ...editor, asset_ids: event.target.checked ? [...editor.asset_ids, asset.id] : editor.asset_ids.filter(id => id !== asset.id) })} /><Images size={17} /><span title={asset.filename}>{asset.filename}</span>{editor.asset_ids.includes(asset.id) && <strong>第 {editor.asset_ids.indexOf(asset.id) + 1} 张</strong>}</label>)}</div> : <p className="muted">还没有素材，可先到素材库上传。</p>}<AssetOrder ids={editor.asset_ids} assets={assets} onChange={asset_ids => setEditor({ ...editor, asset_ids })} /><div className="editor-actions"><button className="button secondary" type="button" onClick={() => setEditor(null)}>取消</button><button className="button primary" disabled={busy}>保存文章</button></div></aside></form></> : <><div className="page-heading"><div><div className="section-kicker">内容管理</div><h1>文章管理</h1><p>创作、编辑并管理你的文章。</p></div><div className="heading-actions"><button className="button secondary" onClick={() => setGenerate(true)}><Sparkles size={16} />生成文章</button><button className="button primary" onClick={() => openEditor()}><Plus size={17} />新建文章</button></div></div><div className="list-caption"><strong>全部文章</strong><span>{articles.length} 篇</span></div>{articles.length ? <div className="table-wrap"><table><thead><tr><th>文章标题</th><th>素材</th><th>更新时间</th><th>状态</th><th></th></tr></thead><tbody>{articles.map(article => <tr key={article.id}><td><button className="row-title" onClick={() => openEditor(article)}>{article.title}</button><div className="row-secondary">{article.body.slice(0, 64)}</div></td><td>{article.asset_ids?.length || 0} 张</td><td>{date(article.updated_at)}</td><td><Badge status={article.approved ? "approved" : "draft"} /></td><td><div className="table-actions"><button className="text-button" onClick={() => openEditor(article)}>编辑</button>{!article.approved && <button className="text-button" onClick={() => approveArticle(article)}>审校</button>}<button className="icon-button danger" aria-label={`删除 ${article.title}`} title="删除文章" onClick={() => deleteArticle(article)}><Trash2 size={16} /></button></div></td></tr>)}</tbody></table></div> : <Empty icon={<FileText size={24} />} title="开始创作第一篇文章" text="新建文章，或使用生成工具创建草稿。" action={<button className="button primary" onClick={() => openEditor()}><Plus size={16} />新建文章</button>} />}</>)}
      {page === 'plans' && <GenerationPlans token={token} />}
      {page === 'assets' && <><div className="page-heading"><div><div className="section-kicker">内容管理</div><h1>素材库</h1><p>上传和管理文章中使用的图片。</p></div><label className={`button primary upload-button ${busy ? 'disabled' : ''}`}><Upload size={16} />上传图片<input type="file" accept="image/*" disabled={busy} onChange={e => { upload(e.target.files?.[0]); e.target.value = '' }} /></label></div><div className="list-caption"><strong>全部素材</strong><span>{assets.length} 个文件</span></div>{assets.length ? <div className="asset-grid">{assets.map(asset => <div className="asset-card" key={asset.id}><div className="asset-card-icon"><Images size={25} /></div><strong title={asset.filename}>{asset.filename}</strong><span>{size(asset.size)} · {date(asset.created_at)}</span></div>)}</div> : <Empty icon={<Images size={24} />} title="素材库还是空的" text="上传图片后，就可以在文章中选择使用。" />}</>}
      {page === 'accounts' && <><div className="page-heading"><div><div className="section-kicker">发布管理</div><h1>百家号账号</h1><p>管理用于发布的百家号账号。</p></div><button className="button primary" onClick={() => setAccountDialog(true)}><Plus size={17} />添加账号</button></div><div className="list-caption"><strong>账号列表</strong><span>{accounts.length} 个账号</span></div>{accounts.length ? <div className="account-list">{accounts.map(account => <div className="account-row" key={account.id}><div className="account-logo">百</div><div className="account-detail"><strong>{account.label}</strong><span>创建于 {date(account.created_at)}</span></div><Badge status={account.status} /><button className="button secondary" onClick={() => startBrowser(account)}>登录接管</button></div>)}</div> : <Empty icon={<UserRound size={24} />} title="还没有百家号账号" text="添加账号后，可以为文章安排发布任务。" action={<button className="button primary" onClick={() => setAccountDialog(true)}><Plus size={16} />添加账号</button>} />}</>}
      {page === 'jobs' && <><div className="page-heading"><div><div className="section-kicker">发布管理</div><h1>发布任务</h1><p>查看计划、执行状态与需要处理的任务。</p></div><button className="button primary" onClick={() => setJobDialog(true)}><Plus size={17} />创建任务</button></div><div className="list-caption"><strong>全部任务</strong><span>{jobs.length} 项</span></div>{jobs.length ? <div className="table-wrap"><table><thead><tr><th>文章</th><th>发布账号</th><th>计划时间</th><th>状态</th><th>详情</th><th></th></tr></thead><tbody>{jobs.map(job => <tr key={job.id}><td className="strong-cell">{articleName(job.article_id)}</td><td>{accountName(job.account_id)}</td><td>{date(job.scheduled_at)}</td><td><Badge status={job.status} /></td><td className="job-error">{job.error || '—'}</td><td>{['pending', 'queued', 'scheduled'].includes(job.status) && <button className="text-button danger" onClick={() => cancelJob(job)}>取消</button>}{['preparing', 'submitting'].includes(job.status) && <button className="text-button danger" onClick={() => markUnknown(job)}>标记未知</button>}{job.status === 'unknown' && <span className="muted">禁止重复提交</span>}</td></tr>)}</tbody></table></div> : <Empty icon={<CalendarClock size={24} />} title="还没有发布任务" text="选择文章、账号和发布时间来创建任务。" action={<button className="button primary" onClick={() => setJobDialog(true)}><Plus size={16} />创建任务</button>} />}</>}
      </>}
      </main></div>
      {accountDialog && <Modal title="添加百家号账号" subtitle="为账号设置一个容易识别的名称。" close={() => setAccountDialog(false)}><form className="modal-form" onSubmit={createAccount}><label>账号名称<input required value={accountLabel} onChange={e => setAccountLabel(e.target.value)} placeholder="例如：品牌官方账号" /></label><div className="modal-actions"><button type="button" className="button secondary" onClick={() => setAccountDialog(false)}>取消</button><button className="button primary" disabled={busy}>添加账号</button></div></form></Modal>}
      {jobDialog && <Modal title="创建发布任务" subtitle="选择文章、账号及计划发布时间。" close={() => setJobDialog(false)}><form className="modal-form" onSubmit={createJob}><label>选择文章<select required value={jobArticle} onChange={e => setJobArticle(e.target.value)}><option value="">请选择文章</option>{articles.map(article => <option key={article.id} value={article.id}>{article.title}</option>)}</select></label><label>百家号账号<select required value={jobAccount} onChange={e => setJobAccount(e.target.value)}><option value="">请选择账号</option>{accounts.map(account => <option key={account.id} value={account.id}>{account.label}</option>)}</select></label><label>发布时间<input required type="datetime-local" value={scheduledAt} onChange={e => setScheduledAt(e.target.value)} /></label>{(!articles.length || !accounts.length) && <div className="hint">请先创建文章并添加百家号账号。</div>}<div className="modal-actions"><button type="button" className="button secondary" onClick={() => setJobDialog(false)}>取消</button><button className="button primary" disabled={busy || !articles.length || !accounts.length}><Send size={16} />创建任务</button></div></form></Modal>}
      {generate && <Modal title="生成文章" subtitle="提供主题和事实资料，生成后可继续编辑。" close={() => setGenerate(false)}><form className="modal-form" onSubmit={generateArticle}><label>文章主题<input required value={topic} onChange={e => setTopic(e.target.value)} placeholder="例如：展会亮点介绍" /></label><label>参考事实<textarea required value={facts} onChange={e => setFacts(e.target.value)} placeholder="输入需要准确体现的信息" rows={4} /></label><label>写作要求<input value={style} onChange={e => setStyle(e.target.value)} placeholder="例如：专业、简洁" /></label><button type="button" className="text-button settings-toggle" onClick={() => setModelOpen(!modelOpen)}><Settings2 size={15} />{modelOpen ? '收起模型设置' : '自定义模型设置'}</button>{modelOpen && <div className="model-settings"><label>模型名称<input value={modelName} onChange={e => setModelName(e.target.value)} /></label></div>}<div className="modal-actions"><button type="button" className="button secondary" onClick={() => setGenerate(false)}>取消</button><button className="button primary" disabled={busy}><Sparkles size={16} />{busy ? '正在生成…' : '生成草稿'}</button></div></form></Modal>}
      {browserAccount && <BrowserSession account={browserAccount} token={token} close={finishBrowser} />}
    </div>
}
