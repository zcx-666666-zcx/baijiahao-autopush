import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { ArrowLeft, CalendarClock, Check, ChevronRight, CircleAlert, Eye, EyeOff, FileText, Images, LayoutDashboard, LogOut, Menu, PanelsTopLeft, Plus, RefreshCw, Settings2, Sparkles, Trash2, Upload, UserRound, X } from 'lucide-react'
import { APIError, body, request, type Account, type Article, type Asset, type Job, type Session, type User } from './api'
import GenerationPlans from './GenerationPlans'
import AssetOrder from './AssetOrder'
import AssetThumbnail from './AssetThumbnail'
import Exhibitions, { type Exhibition } from './Exhibitions'
import ModelSettings from './ModelSettings'
import ImportLegacy from './ImportLegacy'
import { localGenerationInput } from './localGeneration'

type Page = 'overview' | 'exhibitions' | 'articles' | 'assets' | 'accounts' | 'jobs' | 'plans' | 'model'
type ArticleDraft = { title: string; body: string; facts: string; asset_ids: string[]; exhibition_id: string | null }
const emptyDraft = (): ArticleDraft => ({ title: '', body: '', facts: '', asset_ids: [], exhibition_id: null })
const pageNames: Record<Page, string> = { overview: '工作台', exhibitions: '展会管理', articles: '我的文章', assets: '我的图片', accounts: '百家号', jobs: '发布记录', plans: '定时写文章', model: '模型设置' }
const statuses: Record<string, string> = { draft: '待核对', approved: '已核对', confirmed: '已确认提交', pending: '待发布', scheduled: '已计划', queued: '等待执行', claimed: '执行中', running: '执行中', preparing: '准备中', submitting: '提交中', submit_risk: '结果待核实', unknown: '结果待核实', published: '已提交', succeeded: '已提交', completed: '已完成', failed: '执行失败', cancelled: '已取消', pending_login: '待登录', login_required: '需要登录', ready: '已连接', active: '已连接', connected: '已连接', disconnected: '未连接', disabled: '已停用' }
const statusClass = (status: string) => ['published', 'succeeded', 'completed', 'ready', 'active', 'connected', 'confirmed'].includes(status) ? 'good' : ['failed', 'unknown', 'submit_risk', 'login_required'].includes(status) ? 'warn' : 'neutral'
const statusLabel = (status: string) => status === 'paused' ? '暂未执行' : statuses[status] || status || '未知'
const date = (value: string | null | undefined) => value ? new Date(value).toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—'
const size = (value: number) => value >= 1024 * 1024 ? `${(value / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(value / 1024))} KB`

function Badge({ status }: { status: string }) { return <span className={`badge ${statusClass(status)}`}><span className="badge-dot" />{statusLabel(status)}</span> }
function Empty({ icon, title, text, action }: { icon: ReactNode; title: string; text: string; action?: ReactNode }) {
  return <div className="empty"><span className="empty-icon">{icon}</span><strong>{title}</strong><p>{text}</p>{action}</div>
}
function Modal({ title, subtitle, close, children }: { title: string; subtitle?: string; close: () => void; children: ReactNode }) {
  return <div className="modal-backdrop" onMouseDown={close}><section className="modal" role="dialog" aria-modal="true" aria-label={title} onMouseDown={event => event.stopPropagation()}><div className="modal-head"><div><h2>{title}</h2>{subtitle && <p>{subtitle}</p>}</div><button className="icon-button" onClick={close} aria-label="关闭" title="关闭"><X size={19} /></button></div>{children}</section></div>
}

function Auth({ onSession }: { onSession: (session: Session) => void }) {
  const [register, setRegister] = useState(false)
  const [registrationEnabled, setRegistrationEnabled] = useState(false)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    void request<{ registration_enabled?: unknown }>('/auth/settings', '').then(settings => {
      if (active) setRegistrationEnabled(settings.registration_enabled === true)
    }).catch(() => {})
    return () => { active = false }
  }, [])
  const submit = async (event: FormEvent) => {
    event.preventDefault(); setBusy(true); setError('')
    try { onSession(await request<Session>(`/auth/${register ? 'register' : 'login'}`, '', { method: 'POST', body: body({ username, password }) })) }
    catch (e) { setError(e instanceof Error ? e.message : '请求失败') } finally { setBusy(false) }
  }
  return <main className="auth-page"><div className="auth-brand"><span className="brand-mark"><FileText size={22} /></span><span>百家号内容工作台</span></div><div className="auth-content auth-content-simple"><form className="auth-form" onSubmit={submit}><div className="auth-form-top"><span className="auth-form-icon"><FileText size={21} /></span><h1>{register ? '创建账号' : '欢迎回来'}</h1><p>{register ? '创建工作台账号，开始管理内容。' : '登录工作台，继续管理你的内容。'}</p></div>{error && <div className="alert"><CircleAlert size={17} />{error}</div>}<label>用户名<input value={username} onChange={e => setUsername(e.target.value)} autoComplete="username" required placeholder="输入用户名" /></label><label htmlFor="auth-password">密码</label><div className="password-field"><input id="auth-password" value={password} onChange={e => setPassword(e.target.value)} type={showPassword ? 'text' : 'password'} autoComplete={register ? 'new-password' : 'current-password'} required placeholder="输入密码" /><button type="button" className="icon-button password-toggle" onClick={() => setShowPassword(value => !value)} aria-label={showPassword ? '隐藏密码' : '显示密码'} aria-pressed={showPassword} title={showPassword ? '隐藏密码' : '显示密码'}>{showPassword ? <EyeOff size={18} /> : <Eye size={18} />}</button></div><button className="button primary full" disabled={busy}>{busy ? '正在处理…' : register ? '创建账号' : '登录'}</button>{registrationEnabled && <div className="auth-switch">{register ? '已有账号？' : '还没有账号？'} <button type="button" className="text-button" onClick={() => { setRegister(!register); setError(''); setShowPassword(false) }}>{register ? '去登录' : '创建账号'}</button></div>}</form></div></main>
}

type DesktopSession = { restore: () => Promise<string | null>; save: (token: string) => Promise<boolean>; clear: (expected: string) => Promise<boolean> }
const desktopSession = () => (window as Window & { desktop?: { session?: DesktopSession } }).desktop?.session

export default function App() {
  const [token, setToken] = useState(() => sessionStorage.getItem('bjh_token') || '')
  const [restoring, setRestoring] = useState(() => !!desktopSession())
  useEffect(() => {
    const session = desktopSession()
    if (!session) return
    let active = true
    void session.restore().then(saved => {
      if (active && saved) { sessionStorage.setItem('bjh_token', saved); setToken(saved) }
    }).catch(() => {}).finally(() => { if (active) setRestoring(false) })
    return () => { active = false }
  }, [])
  const endSession = useCallback((expected: string) => {
    if (sessionStorage.getItem('bjh_token') !== expected) return
    sessionStorage.removeItem('bjh_token')
    setToken(current => current === expected ? '' : current)
    void desktopSession()?.clear(expected).catch(() => {})
  }, [])
  if (restoring) return <main className="auth-page auth-restoring" aria-live="polite"><span className="brand-mark"><FileText size={22} /></span><span>正在打开工作台…</span></main>
  if (!token) return <Auth onSession={session => { sessionStorage.setItem('bjh_token', session.access_token); void desktopSession()?.save(session.access_token).catch(() => {}); setToken(session.access_token) }} />
  return <Workspace key={token} token={token} endSession={endSession} />
}

function Workspace({ token, endSession }: { token: string; endSession: (expected: string) => void }) {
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
  const [generate, setGenerate] = useState(false)
  const [topic, setTopic] = useState('')
  const [facts, setFacts] = useState('')
  const [style, setStyle] = useState('')
  const [warnings, setWarnings] = useState<string[]>([])
  const [exhibitions, setExhibitions] = useState<Exhibition[]>([])
  const [exhibitionId, setExhibitionId] = useState('')
  const [importOpen, setImportOpen] = useState(false)
  const [exhibitionRefreshKey, setExhibitionRefreshKey] = useState(0)
  const [migrationError, setMigrationError] = useState('')
  const migrationStarted = useRef(false)
  const desktop = (window as Window & { desktop?: { migrateCloud?: () => Promise<{ ok: boolean; exhibitions?: number; articles?: number; assets?: number; skipped?: number; alreadyComplete?: boolean; message?: string }> } }).desktop
  const localMode = window.location.protocol === 'workspace:'

  const refresh = useCallback(async (isInitial = false) => {
    if (!token) return
    if (isInitial) setLoading(true)
    try {
      const [a, s, j] = await Promise.all([request<Article[]>('/articles', token), request<Asset[]>('/assets', token), request<Job[]>('/jobs', token)])
      if (sessionStorage.getItem('bjh_token') !== token) return
      setArticles(a); setAssets(s); setJobs(j); setError('')
    } catch (e) {
      if (sessionStorage.getItem('bjh_token') !== token) return
      if (e instanceof APIError && e.status === 401) endSession(token)
      else setError(e instanceof Error ? e.message : '加载失败')
    } finally { setLoading(false) }
    const [identity, accountList] = await Promise.allSettled([request<User>('/auth/me', token), request<Account[]>('/accounts', token)])
    if (sessionStorage.getItem('bjh_token') !== token) return
    if (identity.status === 'fulfilled') setUser(identity.value)
    else if (identity.reason instanceof APIError && identity.reason.status === 401) endSession(token)
    if (accountList.status === 'fulfilled') setAccounts(accountList.value)
  }, [token, endSession])
  useEffect(() => { void refresh(true) }, [refresh])
  useEffect(() => { if (!token) return; const timer = window.setInterval(() => void refresh(), 15000); return () => window.clearInterval(timer) }, [token, refresh])
  useEffect(() => {
    if (!localMode || !user || !desktop?.migrateCloud || migrationStarted.current) return
    migrationStarted.current = true
    void desktop.migrateCloud().then(result => {
      if (!result.ok) { setMigrationError(result.message || '原有资料迁移未完成，请重试'); return }
      setMigrationError('')
      if (!result.alreadyComplete) {
        setNotice(`已迁移展会 ${result.exhibitions ?? 0} 场、文章 ${result.articles ?? 0} 篇、图片 ${result.assets ?? 0} 张`)
        setExhibitionRefreshKey(value => value + 1)
        void refresh()
      }
    }).catch(() => setMigrationError('原有资料迁移未完成，请重试'))
  }, [user, localMode, desktop, refresh])
  useEffect(() => {
    if (!generate && !editor) return
    let active = true
    void request<Exhibition[]>('/exhibitions', token)
      .then(items => { if (active) setExhibitions(items.filter(item => item.visible || item.id === editor?.exhibition_id)) })
      .catch(reason => { if (active) setError(reason instanceof Error ? reason.message : '无法读取展会') })
    return () => { active = false }
  }, [generate, token, editor?.exhibition_id])
  const run = async (action: () => Promise<void>, message?: string) => { setBusy(true); setError(''); setNotice(''); try { await action(); if (message) setNotice(message); await refresh() } catch (e) { setError(e instanceof Error ? e.message : '操作失败') } finally { setBusy(false) } }
  const changePage = (next: Page) => { setPage(next); setMobileNav(false); setNotice(''); setError('') }
  const startGenerate = () => { setExhibitionId(''); setTopic(''); setFacts(''); setStyle(''); setGenerate(true) }
  const openEditor = (article?: Article) => { setEditingId(article?.id ?? null); setEditor(article ? { title: article.title, body: article.body, facts: article.facts || '', asset_ids: article.asset_ids || [], exhibition_id: article.exhibition_id || null } : emptyDraft()); setWarnings([]); setPage('articles') }
  const saveArticle = (event: FormEvent) => { event.preventDefault(); if (!editor) return; void run(async () => { await request(editingId ? `/articles/${editingId}` : '/articles', token, { method: editingId ? 'PATCH' : 'POST', body: body(editor) }); setEditor(null) }, editingId ? '文章已保存' : '文章已创建') }
  const deleteArticle = (article: Article) => { if (!window.confirm(`确认删除文章“${article.title}”？`)) return; void run(async () => { await request(`/articles/${article.id}`, token, { method: 'DELETE' }) }, '文章已删除') }
  const upload = (file: File | undefined) => { if (!file) return; void run(async () => { const form = new FormData(); form.append('file', file); await request('/assets', token, { method: 'POST', body: form }) }, localMode ? '图片已保存到本机' : '图片已上传') }
  const generateArticle = (event: FormEvent) => { event.preventDefault(); void run(async () => {
    const selected = exhibitions.find(item => item.id === exhibitionId)
    if (localMode && exhibitionId && !selected) throw new Error('所选展会不可用，请重新选择')
    const local = localMode ? localGenerationInput({ topic, facts, style, exhibition: selected }, assets.map(item => item.id)) : null
    const result = await request<{ title: string; body: string; facts: string; exhibition_id: string | null; image_slots?: string[]; warnings?: string[] }>('/generation', token, { method: 'POST', body: body(local?.payload || { topic, facts, style, ...(exhibitionId ? { exhibition_id: exhibitionId } : {}) }) })
    setEditingId(null); setEditor({ title: result.title, body: result.body, facts: result.facts, asset_ids: local ? local.imageSlots : result.image_slots || [], exhibition_id: local ? exhibitionId || null : result.exhibition_id })
    setWarnings([...result.warnings || [], ...(local && selected && !local.imageSlots.length ? ['展会图片不足三张现场图和一张联系方式图，请手动选择。'] : [])]); setGenerate(false); setPage('articles')
  }, '已生成草稿，请检查内容后保存') }
  const migrateCloud = () => { if (!desktop?.migrateCloud) { setError('当前版本无法迁移资料'); return }; void run(async () => {
    const result = await desktop.migrateCloud!()
    if (!result.ok) throw new Error(result.message || '迁移失败，请重试')
    setMigrationError('')
    setNotice(result.message || `已迁移展会 ${result.exhibitions ?? 0} 场、文章 ${result.articles ?? 0} 篇、图片 ${result.assets ?? 0} 张`)
    setExhibitionRefreshKey(value => value + 1)
  }) }
  const approveArticle = (article: Article) => { if (!window.confirm('确认已检查文章事实、内容及所选图片？')) return; void run(async () => { await request(`/articles/${article.id}/approve`, token, { method: 'POST' }) }, '文章已核对') }
  const openBaijiahao = async () => {
    const desktop = (window as Window & { desktop?: { openBaijiahao?: () => Promise<{ ok: boolean; message?: string }> } }).desktop
    if (!desktop?.openBaijiahao) { setError('请在电脑客户端打开百家号'); return }
    try { const result = await desktop.openBaijiahao(); if (!result.ok) setError(result.message || '无法打开百家号') }
    catch { setError('无法打开百家号，请重试') }
  }
  const logout = () => { endSession(token); void request('/auth/logout', token, { method: 'POST' }).catch(() => undefined) }

  const nav: { id: Page; icon: ReactNode }[] = [{ id: 'overview', icon: <LayoutDashboard size={18} /> }, { id: 'exhibitions', icon: <PanelsTopLeft size={18} /> }, { id: 'articles', icon: <FileText size={18} /> }, { id: 'plans', icon: <Sparkles size={18} /> }, { id: 'assets', icon: <Images size={18} /> }, { id: 'accounts', icon: <UserRound size={18} /> }, { id: 'jobs', icon: <CalendarClock size={18} /> }, { id: 'model', icon: <Settings2 size={18} /> }]
  const articleName = (id: string) => articles.find(item => item.id === id)?.title || '文章不可用'
  const accountName = (id?: string) => accounts.find(item => item.id === id)?.label || '账号不可用'
  const jobStatus = (status: string) => localMode && status === 'preparing' ? 'unknown' : ['pending', 'queued', 'scheduled'].includes(status) ? 'paused' : status
  const jobDetail = (job: Job) => localMode && ['preparing', 'unknown'].includes(job.status) ? '请核实结果，暂勿重复发布' : localMode && job.status === 'confirmed' ? '已到达提交成功页，公开状态请在百家号核实' : job.error || '—'
  return <div className="app-shell"><aside className={`sidebar ${mobileNav ? 'sidebar-open' : ''}`}><div className="sidebar-brand"><span className="brand-mark"><FileText size={20} /></span><span>内容工作台<small>百家号</small></span><button className="icon-button mobile-only" onClick={() => setMobileNav(false)} aria-label="关闭导航"><X size={18} /></button></div><div className="nav-label">工作空间</div><nav>{nav.map(item => <button className={`nav-item ${page === item.id ? 'selected' : ''}`} key={item.id} onClick={() => changePage(item.id)}>{item.icon}<span>{pageNames[item.id]}</span>{page === item.id && <ChevronRight className="nav-arrow" size={15} />}</button>)}</nav><div className="sidebar-bottom"><div className="account-avatar">{(user?.username || '用').slice(0, 1).toUpperCase()}</div><div className="sidebar-user"><strong>{user?.username || '加载中'}</strong><span>{user?.is_admin ? '管理员' : '工作台用户'}</span></div><button className="icon-button" aria-label="退出登录" title="退出登录" onClick={logout}><LogOut size={17} /></button></div></aside>{mobileNav && <div className="mobile-overlay" onClick={() => setMobileNav(false)} />}
    <div className="main-area"><header className="topbar"><div><button className="icon-button mobile-only" onClick={() => setMobileNav(true)} aria-label="打开导航"><Menu size={20} /></button><span className="crumb">工作空间</span><ChevronRight size={14} className="crumb-chevron" /><strong>{pageNames[page]}</strong></div><button className="icon-button" onClick={() => void refresh()} title="刷新数据" aria-label="刷新数据"><RefreshCw size={17} /></button></header><main className="content">
      {error && <div className="alert global-alert"><CircleAlert size={17} /><span>{error}</span><button className="icon-button" onClick={() => setError('')} aria-label="关闭"><X size={15} /></button></div>}{migrationError && <div className="alert global-alert"><CircleAlert size={17} /><span>{migrationError}</span><button className="text-button" disabled={busy} onClick={migrateCloud}>重试迁移</button></div>}{notice && <div className="notice"><Check size={16} /><span>{notice}</span><button className="icon-button" onClick={() => setNotice('')} aria-label="关闭"><X size={15} /></button></div>}
      {loading ? <div className="loading">正在加载工作台…</div> : <>
      {page === 'overview' && <><div className="page-heading"><div><h1>工作台</h1><p>管理文章和查看发布记录。</p></div><div className="heading-actions"><button className="button secondary" onClick={startGenerate}><Sparkles size={16} />生成文章</button><button className="button primary" onClick={() => openEditor()}><Plus size={17} />新建文章</button></div></div><div className="metrics"><button onClick={() => changePage('articles')}><span className="metric-icon blue"><FileText size={19} /></span><span><small>文章</small><strong>{articles.length}</strong></span><ChevronRight size={16} /></button><button onClick={() => changePage('assets')}><span className="metric-icon green"><Images size={19} /></span><span><small>图片</small><strong>{assets.length}</strong></span><ChevronRight size={16} /></button><button onClick={() => void openBaijiahao()}><span className="metric-icon orange"><UserRound size={19} /></span><span><small>百家号</small><strong>打开</strong></span><ChevronRight size={16} /></button><button onClick={() => changePage('jobs')}><span className="metric-icon violet"><CalendarClock size={19} /></span><span><small>发布记录</small><strong>{jobs.length}</strong></span><ChevronRight size={16} /></button></div><section className="section-block"><div className="section-heading"><h2>最近的发布记录</h2><button className="button subtle" onClick={() => changePage('jobs')}>查看全部 <ChevronRight size={16} /></button></div>{jobs.length ? <div className="table-wrap"><table><thead><tr><th>文章</th>{!localMode && <th>百家号账号</th>}<th>{localMode ? '记录时间' : '计划时间'}</th><th>状态</th></tr></thead><tbody>{jobs.slice(0, 6).map(job => <tr key={job.id}><td className="strong-cell">{articleName(job.article_id)}</td>{!localMode && <td>{accountName(job.account_id)}</td>}<td>{date(localMode ? job.created_at : job.scheduled_at)}</td><td><Badge status={jobStatus(job.status)} /></td></tr>)}</tbody></table></div> : <Empty icon={<CalendarClock size={24} />} title="还没有发布记录" text="发布记录会显示在这里。" />}</section></>}
      {page === 'articles' && (editor ? <><div className="editor-top"><button className="back-button" onClick={() => setEditor(null)}><ArrowLeft size={17} />返回文章列表</button></div><div className="page-heading compact"><div><h1>{editingId ? '编辑文章' : '新建文章'}</h1><p>整理文章内容和发布素材。</p></div></div>{warnings.length > 0 && <div className="alert"><CircleAlert size={17} /><span>{warnings.join('；')}</span></div>}<form onSubmit={saveArticle} className="editor-layout"><div className="editor-main"><label>所属展会<select value={editor.exhibition_id || ""} onChange={e => setEditor({ ...editor, exhibition_id: e.target.value || null })}><option value="">不关联展会</option>{exhibitions.map(item => <option key={item.id} value={item.id}>{item.name}{item.visible ? "" : "（已停用）"}</option>)}</select></label><label>文章标题<input value={editor.title} onChange={e => setEditor({ ...editor, title: e.target.value })} required maxLength={200} placeholder="输入文章标题" /></label><label>参考资料<textarea value={editor.facts} onChange={e => setEditor({ ...editor, facts: e.target.value })} required placeholder="填写文章内容的来源，方便核对" rows={5} /></label><label>正文<textarea className="body-input" value={editor.body} onChange={e => setEditor({ ...editor, body: e.target.value })} required placeholder="输入或粘贴文章正文" /></label><div className="editor-count">{editor.body.length} 字</div></div><aside className="editor-side"><h2>文章图片</h2><p>按顺序选择四张图片：第 1、3、4 张为现场图，第 2 张为联系方式图。正文需为四段。</p>{assets.length ? <div className="asset-options">{assets.map(asset => <label key={asset.id} className="asset-option"><input type="checkbox" checked={editor.asset_ids.includes(asset.id)} onChange={event => setEditor({ ...editor, asset_ids: event.target.checked ? [...editor.asset_ids, asset.id] : editor.asset_ids.filter(id => id !== asset.id) })} /><AssetThumbnail asset={asset} token={token} className="article-thumbnail" /><span title={asset.filename}>{asset.filename}</span>{editor.asset_ids.includes(asset.id) && <strong>第 {editor.asset_ids.indexOf(asset.id) + 1} 张</strong>}</label>)}</div> : <p className="muted">还没有图片，请先上传。</p>}<AssetOrder ids={editor.asset_ids} assets={assets} onChange={asset_ids => setEditor({ ...editor, asset_ids })} /><div className="editor-actions"><button className="button secondary" type="button" onClick={() => setEditor(null)}>取消</button><button className="button primary" disabled={busy}>保存文章</button></div></aside></form></> : <><div className="page-heading"><div><div className="section-kicker">内容管理</div><h1>我的文章</h1><p>创作、编辑并管理你的文章。</p></div><div className="heading-actions"><button className="button secondary" onClick={startGenerate}><Sparkles size={16} />生成文章</button><button className="button primary" onClick={() => openEditor()}><Plus size={17} />新建文章</button></div></div><div className="list-caption"><strong>全部文章</strong><span>{articles.length} 篇</span></div>{articles.length ? <div className="table-wrap"><table><thead><tr><th>文章标题</th><th>素材</th><th>更新时间</th><th>状态</th><th></th></tr></thead><tbody>{articles.map(article => <tr key={article.id}><td><button className="row-title" onClick={() => openEditor(article)}>{article.title}</button><div className="row-secondary">{article.body.slice(0, 64)}</div></td><td>{article.asset_ids?.length || 0} 张</td><td>{date(article.updated_at)}</td><td><Badge status={article.approved ? "approved" : "draft"} /></td><td><div className="table-actions"><button className="text-button" onClick={() => openEditor(article)}>编辑</button>{!article.approved && <button className="text-button" onClick={() => approveArticle(article)}>核对</button>}<button className="icon-button danger" aria-label={`删除 ${article.title}`} title="删除文章" onClick={() => deleteArticle(article)}><Trash2 size={16} /></button></div></td></tr>)}</tbody></table></div> : <Empty icon={<FileText size={24} />} title="开始创作第一篇文章" text="新建文章，或使用生成工具创建草稿。" action={<button className="button primary" onClick={() => openEditor()}><Plus size={16} />新建文章</button>} />}</>)}
      {page === 'exhibitions' && <Exhibitions token={token} refreshKey={exhibitionRefreshKey} onImport={localMode ? migrateCloud : () => setImportOpen(true)} importLabel={localMode ? '迁移原有资料' : '导入原有资料'} localMode={localMode} onGenerate={item => { setExhibitionId(item.id); setTopic(item.name); setFacts(''); setStyle(''); setGenerate(true) }} />}
      {page === 'plans' && <GenerationPlans token={token} localMode={localMode} />}
      {page === 'model' && <ModelSettings token={token} />}
      {page === 'assets' && <><div className="page-heading"><div><div className="section-kicker">内容管理</div><h1>我的图片</h1><p>{localMode ? '图片保存在这台电脑。' : '上传和管理文章中使用的图片。'}</p></div><label className={`button primary upload-button ${busy ? 'disabled' : ''}`}><Upload size={16} />{localMode ? '添加图片' : '上传图片'}<input type="file" accept="image/jpeg,image/png,image/webp" disabled={busy} onChange={e => { upload(e.target.files?.[0]); e.target.value = '' }} /></label></div><div className="list-caption"><strong>全部图片</strong><span>{assets.length} 个文件</span></div>{assets.length ? <div className="asset-grid">{assets.map(asset => <div className="asset-card" key={asset.id}><AssetThumbnail asset={asset} token={token} className="asset-card-icon" /><strong title={asset.filename}>{asset.filename}</strong><span>{size(asset.size)} · {date(asset.created_at)}</span></div>)}</div> : <Empty icon={<Images size={24} />} title="还没有图片" text="添加图片后，就可以在文章中选择使用。" />}</>}
      {page === 'accounts' && <><div className="page-heading"><div><h1>百家号</h1><p>在应用内打开百家号。</p></div><button className="button primary" onClick={() => void openBaijiahao()}><UserRound size={17} />打开百家号</button></div></>}
      {page === 'jobs' && <><div className="page-heading"><div><h1>发布记录</h1><p>{localMode ? '查看这台电脑的发布记录。' : '查看文章的发布状态。'}</p></div></div>{!localMode && <div className="hint release-paused">自动发布暂未开放，等待中的安排不会自动执行。</div>}<div className="list-caption"><strong>全部记录</strong><span>{jobs.length} 项</span></div>{jobs.length ? <div className="table-wrap"><table><thead><tr><th>文章</th>{!localMode && <th>百家号账号</th>}<th>{localMode ? '记录时间' : '计划时间'}</th><th>状态</th><th>详情</th></tr></thead><tbody>{jobs.map(job => <tr key={job.id}><td className="strong-cell">{articleName(job.article_id)}</td>{!localMode && <td>{accountName(job.account_id)}</td>}<td>{date(localMode ? job.created_at : job.scheduled_at)}</td><td><Badge status={jobStatus(job.status)} /></td><td className="job-error">{jobDetail(job)}</td></tr>)}</tbody></table></div> : <Empty icon={<CalendarClock size={24} />} title="还没有发布记录" text="发布记录会显示在这里。" />}</>}
      </>}
      </main></div>
      {importOpen && <ImportLegacy token={token} onClose={() => setImportOpen(false)} onImported={() => { setExhibitionRefreshKey(value => value + 1); void refresh() }} />}
      {generate && <Modal title="生成文章" subtitle="选取展会或填写资料，生成后请核对。" close={() => setGenerate(false)}><form className="modal-form" onSubmit={generateArticle}>
        {localMode && <p className="hint">生成时，所选展会资料会发送给模型服务；文章保存于本机。</p>}
        <label>选择展会<select value={exhibitionId} onChange={event => { const id = event.target.value; setExhibitionId(id); const selected = exhibitions.find(item => item.id === id); if (selected) setTopic(selected.name) }}><option value="">不选择，手动填写</option>{exhibitions.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
        <label>文章主题<input required={!exhibitionId} maxLength={300} value={topic} onChange={e => setTopic(e.target.value)} placeholder={exhibitionId ? '留空使用展会名称' : '例如：展会亮点介绍'} /></label>
        <label>{exhibitionId ? '补充资料（选填）' : '参考资料'}<textarea required={!exhibitionId} value={facts} onChange={e => setFacts(e.target.value)} placeholder={exhibitionId ? '需要补充的事实资料' : '输入需要准确体现的信息'} rows={4} /></label>
        <label>写作要求<input maxLength={1000} value={style} onChange={e => setStyle(e.target.value)} placeholder="例如：专业、简洁" /></label>
        <button type="button" className="text-button settings-toggle" onClick={() => { setGenerate(false); changePage('model') }}><Settings2 size={15} />模型设置</button>
        <div className="modal-actions"><button type="button" className="button secondary" onClick={() => setGenerate(false)}>取消</button><button className="button primary" disabled={busy}><Sparkles size={16} />{busy ? '正在生成…' : '生成草稿'}</button></div>
      </form></Modal>}

    </div>
}
