import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Bookmark, BriefcaseBusiness, Check, ChevronRight, Clock3, Download, FileText, Globe2, Image as ImageIcon, LayoutPanelLeft, LayoutPanelTop, Maximize2, PanelLeftClose, PanelRightClose, Plus, RefreshCw, Search, Send, Settings2, Sparkles, Star, Trash2, Upload, X } from 'lucide-react';
import './style.css';

const api = window.studio;
const pages = [
  { id: 'exhibitions', label: '展会管理', icon: BriefcaseBusiness },
  { id: 'articles', label: '我的文章', icon: FileText },
  { id: 'images', label: '图片素材', icon: ImageIcon },
  { id: 'model', label: '模型设置', icon: Settings2 },
  { id: 'updates', label: '版本更新', icon: Download },
  { id: 'publish', label: '一键发布', icon: Send },
];
const fields = [
  ['city', '城市'], ['venue', '场馆'], ['address', '详细地址'], ['start', '开始日期'], ['end', '结束日期'],
  ['organizer', '主办单位'], ['scale', '展会规模'], ['scope', '展品范围'], ['highlights', '展会亮点'],
];
const blankExhibition = () => ({ name: '', details: Object.fromEntries(fields.map(([key]) => [key, ''])), imageRefs: [] });
const blankArticle = () => ({ title: '', body: '', exhibitionId: '', imageIds: [] });
const attemptLabels = {
  preparing: '准备中', submitting: '提交中', unknown: '结果待核实', confirmed: '已核对提交',
  public_verified: '已核验 · 待归档', archived: '已归档', cancelled: '已结束'
};
const platformStatusLabels = { submitted: '待发布', review: '审核中', published: '已发布' };
const attemptTime = value => { const date = new Date(value); return Number.isNaN(date.valueOf()) ? '时间不可用' : date.toLocaleString('zh-CN', { hour12: false }); };
const automationLabels = { running: '进行中', success: '已完成', error: '未完成', idle: '已停止', pending: '待核实' };
const submitDispatchLabels = {
  sent: '已发出一次点击',
  uncertain: '点击是否发出待核实',
  not_sent: '本轮未发出点击'
};
const automationSteps = {
  start: '开始准备', text: '填写标题和正文', options: '设置发布选项', inspect: '检查页面', submit: '提交', cancel: '结束准备',
  'verify-public': '核验公开页面',
  'archive-publication': '本机归档',
  'body-image-1': '正文图片 1', 'body-image-2': '正文图片 2', 'body-image-3': '正文图片 3', 'body-image-4': '正文图片 4',
  'cover-image-1': '封面图片 1', 'cover-image-3': '封面图片 2', 'cover-image-4': '封面图片 3'
};
const automationStepName = step => automationSteps[step] || step || '浏览器操作';
const publicationStages = [
  { label: '打开页面与账号', keys: ['start'] },
  { label: '填写标题和正文', keys: ['text'] },
  { label: '插入正文图片', keys: ['body-image-1', 'body-image-2', 'body-image-3', 'body-image-4'] },
  { label: '选择三张封面', keys: ['cover-image-1', 'cover-image-3', 'cover-image-4'] },
  { label: '设置及页面检查', keys: ['options', 'inspect'] },
  { label: '提交与结果核实', keys: ['submit'] }
];

function IconButton({ title, children, ...props }) {
  return <button type="button" className="icon-button" title={title} aria-label={title} {...props}>{children}</button>;
}
function ImagePreview({ image, selected, onClick }) {
  const [src, setSrc] = useState('');
  const [failed, setFailed] = useState(false);
  const element = useRef(null);
  useEffect(() => {
    let alive = true;
    const observer = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) { observer.disconnect(); api.thumbnail(image.id).then(value => { if (alive) setSrc(value); }).catch(() => { if (alive) setFailed(true); }); } }, { rootMargin: '150px' });
    if (element.current) observer.observe(element.current);
    return () => { alive = false; observer.disconnect(); };
  }, [image.id]);
  const Tile = onClick ? 'button' : 'div';
  return <Tile ref={element} type={onClick ? 'button' : undefined} className={`image-tile ${selected ? 'selected' : ''}`} onClick={onClick} title={image.name}>
    <span className="thumbnail">{src ? <img src={src} alt="" /> : failed ? <span className="thumbnail-error">无法显示</span> : <ImageIcon size={21} />}{selected && <span className="image-selected"><Check size={13} /></span>}</span>
    <span className="image-name">{image.name}</span>
  </Tile>;
}
function ImageGrid({ images, selectedIds = [], onSelect }) {
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const grid = useRef(null);
  const matches = useMemo(() => {
    const term = query.trim().toLocaleLowerCase();
    return term ? images.filter(image => image.name.toLocaleLowerCase().includes(term)) : images;
  }, [images, query]);
  const selected = useMemo(() => new Set(selectedIds), [selectedIds]);
  const pageSize = 48;
  const lastPage = Math.max(0, Math.ceil(matches.length / pageSize) - 1);
  const current = Math.min(page, lastPage);
  const shown = matches.slice(current * pageSize, (current + 1) * pageSize);
  const changePage = value => { setPage(value); grid.current?.scrollIntoView({ block: 'start' }); };
  return <div className="image-browser" ref={grid}>
    <div className="image-grid-tools"><label className="search"><Search size={15}/><input aria-label="搜索图片" placeholder="搜索图片名称" value={query} onChange={event => { setQuery(event.target.value); setPage(0); }}/></label><span>{matches.length ? `${current * pageSize + 1}-${current * pageSize + shown.length} / ${matches.length}` : '0 张'}</span></div>
    {shown.length ? <div className="image-grid">{shown.map(image => <ImagePreview key={image.id} image={image} selected={selected.has(image.id)} onClick={onSelect ? () => onSelect(image.id) : undefined}/>)}</div> : <div className="empty compact">没有匹配的图片</div>}
    {matches.length > pageSize && <div className="image-pagination"><IconButton title="上一页" disabled={current === 0} onClick={() => changePage(current - 1)}><ArrowLeft size={16}/></IconButton><span>{current + 1} / {lastPage + 1}</span><IconButton title="下一页" disabled={current === lastPage} onClick={() => changePage(current + 1)}><ArrowRight size={16}/></IconButton></div>}
  </div>;
}
function Workspace({ onFull, onCollapse, onOpenPublisher, onOpenHistory, showSplit, automationEvents, clearAutomationEvents }) {
  const [page, setPage] = useState('exhibitions');
  const [exhibitions, setExhibitions] = useState([]);
  const [articles, setArticles] = useState([]);
  const [images, setImages] = useState([]);
  const [editor, setEditor] = useState(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState('');
  const [model, setModel] = useState({ configured: false, model: '', key: '', baseUrl: '', protocol: 'chat', endpoint: '' });
  const [modelChanged, setModelChanged] = useState(false);
  const [savedModel, setSavedModel] = useState(null);
  const [generation, setGeneration] = useState(null);
  const [generationProgress, setGenerationProgress] = useState(null);
  const stopGeneration = useRef(false);
  const [publication, setPublication] = useState(null);
  const [publicationAccount, setPublicationAccount] = useState(null);
  const [preparation, setPreparation] = useState(null);
  const [insertingBodyImages, setInsertingBodyImages] = useState(false);
  const [insertingCoverImages, setInsertingCoverImages] = useState(false);
  const [runningPipeline, setRunningPipeline] = useState(false);
  const [pageInspection, setPageInspection] = useState(null);
  const [historyInspection, setHistoryInspection] = useState(null);
  const [resolutionDraft, setResolutionDraft] = useState(null);
  const [update, setUpdate] = useState({ phase: 'idle', version: '', message: '' });
  const [updateBusy, setUpdateBusy] = useState(false);
  const [agentState, setAgentState] = useState({ active: false, metadata: '' });
  const reload = useCallback(async () => {
    const [e, a, i] = await Promise.all([api.data('listExhibitions'), api.data('listArticles'), api.data('listImages')]);
    setExhibitions(e); setArticles(a); setImages(i);
  }, []);
  useEffect(() => {
    reload().catch(error => setMessage(error.message));
    api.model('settings').then(settings => {
      setSavedModel(settings);
      setModel({ ...settings, key: '' });
      setModelChanged(false);
    }).catch(error => setMessage(error.message));
  }, [reload]);
  useEffect(() => { const unsubscribe = api.onUpdateState(setUpdate); api.update('state').then(setUpdate).catch(error => setMessage(error.message)); return unsubscribe; }, []);
  useEffect(() => { api.publicationPrepare('state').then(setPreparation).catch(error => setMessage(error.message)); }, []);
  useEffect(() => { api.agentControl('state').then(setAgentState).catch(error => setMessage(error.message)); }, []);
  useLayoutEffect(() => { api.workStatus({ unsaved: Boolean(editor || generation), busy }); }, [editor, generation, busy]);
  const perform = async action => {
    if (busy) return;
    setBusy(true); setMessage('');
    try { await action(); await reload(); }
    catch (error) { setMessage(error.message || '操作未完成'); }
    finally { setBusy(false); }
  };
  const save = event => {
    event.preventDefault();
    void perform(async () => {
      await api.data(page === 'exhibitions' ? 'saveExhibition' : 'saveArticle', editor);
      setEditor(null); setMessage('已保存');
    });
  };
  const upload = () => void perform(async () => { await api.addImages(); });
  const importCollection = () => void perform(async () => {
    const result = await api.importCollection();
    if (result) setMessage(`已导入 ${result.exhibitions} 场展会、${result.articles} 篇文章，关联 ${result.linkedImages} 张展会图片，跳过 ${result.skipped} 篇；${result.errors.length} 项未能导入${result.errors.length ? `：${result.errors.slice(0, 3).map(item => `${item.file}（${item.message}）`).join('；')}` : ''}`);
  });
  const go = id => { if (busy) return; if (preparation && id !== page) { setMessage('请先结束发布准备'); return; } if ((editor || generation) && !window.confirm('当前内容尚未保存，确定离开吗？')) return; setPage(id); setEditor(null); setGeneration(null); setPublication(null); setQuery(''); setMessage(''); };
  const closeEditor = () => { if (!busy && window.confirm('当前内容尚未保存，确定放弃吗？')) setEditor(null); };
  const closeGeneration = () => { if (!busy && window.confirm('当前输入尚未保存，确定放弃吗？')) setGeneration(null); };
  const openArticle = id => void perform(async () => {
    if (preparation) throw new Error('请先结束发布准备');
    const item = await api.data('getArticle', id);
    setEditor({ id: item.id, title: item.title, body: item.body, exhibitionId: item.exhibition_id || '', imageIds: item.imageIds });
  });
  const updateAction = async action => {
    if (updateBusy) return;
    if (['install', 'apply'].includes(action) && !window.confirm('安装更新时应用将退出并重启，请确认已保存所有内容。')) return;
    setUpdateBusy(true); setMessage('');
    try { const value = await api.update(action); if (value) setUpdate(value); }
    catch (error) { setMessage(error.message || '更新未完成'); }
    finally { setUpdateBusy(false); }
  };
  const toggleAgentControl = async () => {
    try { const value = await api.agentControl(agentState.active ? 'stop' : 'start'); setAgentState(value); setMessage(value.active ? '本机 AI 控制已开启；接入文件位于本机数据目录' : '本机 AI 控制已关闭'); }
    catch (error) { setMessage(error.message || 'AI 控制操作失败'); }
  };
  const inspectPublication = id => void perform(async () => {
    if (preparation && preparation.articleId !== id) throw new Error('请先结束当前文章的发布准备');
    if (!preparation) clearAutomationEvents();
    setPageInspection(null);
    setHistoryInspection(null);
    setResolutionDraft(null);
    setPublicationAccount(null);
    const preview = await api.data('publicationPreview', id);
    if (preparation?.articleId === id) preview.warnings = preview.warnings.filter(warning => warning !== '存在未结束或结果待核实的发布记录，请先核实');
    setPage('publish');
    setPublication(preview);
  });
  const startPreparation = () => void perform(async () => { setPreparation(await api.publicationPrepare('start', publication.id)); setMessage('已开始准备，请核对百家号账号名称'); });
  const startAndFill = () => void perform(async () => {
    setPageInspection(null);
    const started = await api.publicationPrepare('start', publication.id);
    setPreparation(started);
    await api.prepareText(publication.id);
    setMessage('标题和正文已填写并核对，请继续添加图片和封面');
  });
  const cancelPreparation = () => void perform(async () => { const result = await api.publicationPrepare('cancel'); setPreparation(null); setPublication(null); setPageInspection(null); setMessage(result?.state === 'unknown' ? '准备已结束，请先在百家号核实该稿件状态，暂勿重复发布' : '已结束准备'); });
  const inspectPage = () => void perform(async () => { setPageInspection(null); setPageInspection(await api.publicationPrepare('inspect', publication.id)); });
  const submitPublication = () => void perform(async () => {
    const result = await api.publicationPrepare('submit', publication.id);
    if (result.cancelled) return;
    setPreparation(null);
    setPageInspection(null);
    setPublication(await api.data('publicationPreview', publication.id));
    if (!result.saved) {
      setMessage(result.problem);
    } else if (result.notice) {
      setMessage(`百家号提示「${result.notice}」，请在作品管理中核对本次作品。`);
    } else {
      const dispatch = result.clicked ? 'sent' : result.dispatchStarted ? 'uncertain' : 'not_sent';
      setMessage(`${submitDispatchLabels[dispatch]}。请核对右侧页面${result.problem ? `（${result.problem}）` : ''}。`);
    }
  });
  const inspectHistory = attemptId => void perform(async () => {
    setHistoryInspection(null);
    setResolutionDraft(null);
    const result = await api.publicationHistory(publication.id, attemptId);
    setHistoryInspection({ attemptId, ...result });
  });
  const saveResolution = event => {
    event.preventDefault();
    if (!resolutionDraft?.confirmed) return;
    void perform(async () => {
      const { attemptId, candidate, notes } = resolutionDraft;
      const result = candidate
        ? await api.resolveSubmitted(publication.id, attemptId, candidate.id, candidate.platformStatus, notes)
        : await api.resolveNotPublished(publication.id, attemptId, notes);
      if (result?.cancelled) return;
      setPublication(await api.data('publicationPreview', publication.id));
      setHistoryInspection(null); setResolutionDraft(null);
      setMessage(candidate ? '已保存作品核对记录，文章仍受防重复发布保护' : '已记录人工核对结果，请再次检查文章后再准备发布');
    });
  };
  const verifyPublicPage = attemptId => void perform(async () => {
    const { archivedAt, archiveError } = await api.verifyPublicPublication(publication.id, attemptId);
    setPublication(await api.data('publicationPreview', publication.id));
    setMessage(archivedAt ? '公开页面已核验，原稿与四张图片已归档'
      : `公开页面已核验，本机归档待处理（${archiveError || '归档未完成'}）`);
  });
  const archivePublication = attemptId => void perform(async () => {
    await api.archivePublication(publication.id, attemptId);
    setPublication(await api.data('publicationPreview', publication.id));
    setMessage('原稿与四张图片已归档');
  });
  const disableMedia = () => void perform(async () => {
    setPageInspection(null);
    await api.publicationPrepare('disable-media', publication.id);
    setMessage('已关闭自动生成视频和播客，请继续核对其他选项');
  });
  const inspectAccount = () => void perform(async () => { setPublicationAccount(null); setPublicationAccount(await api.publicationAccount()); });
  const prepareText = () => void perform(async () => {
    setPageInspection(null);
    await api.prepareText(publication.id);
    setMessage('标题和正文已填写并核对，请继续添加图片和封面');
  });
  const selectPublicationImage = (index, kind) => void perform(async () => {
    setPageInspection(null);
    await api.selectPublicationImage(publication.id, index, kind);
    setMessage('图片已上传并尝试自动确认，请核对右侧页面结果');
  });
  const prepareBodyImage = index => void perform(async () => {
    setPageInspection(null);
    await api.openBodyImage(publication.id, index);
    await api.selectPublicationImage(publication.id, index, 'body');
    setMessage('图片已上传并尝试自动确认，请核对右侧页面结果');
  });
  const insertRemainingBodyImages = () => void perform(async () => {
    setPageInspection(null);
    setInsertingBodyImages(true);
    try {
      const result = await api.publicationPrepare('insert-body-images', publication.id);
      setMessage(result.stopped
        ? `已核对 ${result.completed} 张正文图。请检查右侧页面后继续。`
        : '已核对四张正文图的位置与加载状态。请检查图片内容，再设置封面。');
    } finally {
      setInsertingBodyImages(false);
    }
  });
  const stopBodyImages = () => {
    void api.publicationPrepare('stop-body-images', publication.id).catch(error => setMessage(error.message));
  };
  const insertRemainingCoverImages = () => void perform(async () => {
    setPageInspection(null);
    setInsertingCoverImages(true);
    try {
      const result = await api.publicationPrepare('insert-cover-images', publication.id);
      setMessage(result.stopped
        ? `已核对 ${result.completed} 张封面。请检查右侧页面后继续。`
        : '已核对三张封面的加载状态。请检查封面内容，再设置选项并提交。');
    } finally {
      setInsertingCoverImages(false);
    }
  });
  const stopCoverImages = () => {
    void api.publicationPrepare('stop-cover-images', publication.id).catch(error => setMessage(error.message));
  };
  const runUntilSubmit = () => void perform(async () => {
    if (!window.confirm('将依次填写正文、插入四张图、设置三张封面并关闭自动视频/播客。图片和封面仍需你在右侧确认，不会自动点击发布。')) return;
    setPageInspection(null);
    setRunningPipeline(true);
    setInsertingBodyImages(true);
    setInsertingCoverImages(true);
    try {
      const result = await api.publicationPrepare('prepare-until-submit', publication.id);
      setPreparation(await api.publicationPrepare('state'));
      if (result.page) setPageInspection(result.page);
      if (result.stopped) {
        setMessage(`已停止在「${({ start: '开始准备', text: '填写正文', body: '正文图片', cover: '封面', options: '发布选项', inspect: '页面核对' })[result.stage] || result.stage}」。请检查右侧页面后继续。`);
      } else if (result.ready) {
        setMessage('提交前检查已通过。请再核对右侧内容后，手动点击「提交一次」。');
      } else {
        setMessage('流程已执行到页面核对。封面、图片或选项仍需人工确认后再提交。');
      }
    } finally {
      setRunningPipeline(false);
      setInsertingBodyImages(false);
      setInsertingCoverImages(false);
    }
  });
  const stopPipeline = () => {
    void api.publicationPrepare('stop-pipeline', publication.id).catch(error => setMessage(error.message));
  };
  const term = query.trim().toLocaleLowerCase();
  const shownExhibitions = exhibitions.filter(item => `${item.name} ${item.details.city || ''} ${item.details.venue || ''}`.toLocaleLowerCase().includes(term));
  const shownArticles = articles.filter(item => item.title.toLocaleLowerCase().includes(term));
  const stageStart = automationEvents.findLastIndex(event => event.step === 'start' && event.phase === 'running');
  const stageEvents = stageStart < 0 ? [] : automationEvents.slice(stageStart);
  const resolvedAttempts = publication?.attempts?.filter(attempt => attempt.confirmed_work_id || attempt.resolution === 'user_confirmed_not_published') ?? [];
  const confirmableWorks = historyInspection?.truncated ? [] : (historyInspection?.candidates ?? []).filter(
    item => item.platformStatus && historyInspection.candidates.filter(other => other.id === item.id).length === 1
  );
  return <section className="workspace">
    <header className="workspace-top"><div className="brand"><span className="brand-mark"><LayoutPanelTop size={17}/></span><strong>展会云</strong><span>工作台</span></div><div className="top-actions">{showSplit && <><IconButton title="展开工作区" onClick={onFull}><Maximize2 size={16}/></IconButton><IconButton title="收起工作区" onClick={onCollapse}><PanelLeftClose size={16}/></IconButton></>}</div></header>
    <div className="workspace-content">
      <nav className="side-nav" aria-label="工作台导航">{pages.map(({ id, label, icon: Icon }) => <button key={id} type="button" className={`nav-button ${page === id ? 'active' : ''}`} onClick={() => go(id)}><Icon size={17}/><span>{label}</span></button>)}</nav>
      <main className="business">
        <div className="page-title"><div><span className="section-label">内容管理</span><h1>{publication ? '发布准备' : generation ? '生成文章' : editor ? (editor.id ? '编辑' : '新建') + (page === 'exhibitions' ? '展会' : '文章') : pages.find(item => item.id === page)?.label}</h1></div>
          {publication ? <IconButton title="返回列表" disabled={busy} onClick={() => setPublication(null)}><X size={18}/></IconButton> : generation ? <IconButton title="返回列表" disabled={busy} onClick={closeGeneration}><X size={18}/></IconButton> : editor ? <IconButton title="返回列表" disabled={busy} onClick={closeEditor}><X size={18}/></IconButton> : page === 'images' ? <button className="button primary" onClick={upload} disabled={busy}><Upload size={16}/>添加图片</button> : ['model', 'updates', 'publish'].includes(page) ? null : <div className="heading-buttons">{page === 'articles' && <button className="button secondary" onClick={() => setGeneration({ exhibitionId: '', notes: '', count: 1 })}><Sparkles size={16}/>生成</button>}<button className="button primary" onClick={() => setEditor(page === 'exhibitions' ? blankExhibition() : blankArticle())}><Plus size={16}/>{page === 'exhibitions' ? '新建展会' : '新建文章'}</button></div>}
        </div>
        {message && <div className="message" role="status">{message}<IconButton title="关闭提示" onClick={() => setMessage('')}><X size={14}/></IconButton></div>}
        {preparation && <div className="message" role="status"><span>正在准备文章，账号校验码 {preparation.suffix}</span><button type="button" className="text-button" disabled={busy} onClick={cancelPreparation}>结束准备</button></div>}
        {editor && page === 'exhibitions' && <form className="editor" onSubmit={save}>
          <label>展会名称<input required maxLength={200} value={editor.name} onChange={e => setEditor({ ...editor, name: e.target.value })}/></label>
          {fields.map(([key, label]) => <label key={key}>{label}{['scope','highlights'].includes(key) ? <textarea rows={3} value={editor.details[key] || ''} onChange={e => setEditor({ ...editor, details: { ...editor.details, [key]: e.target.value } })}/> : <input value={editor.details[key] || ''} onChange={e => setEditor({ ...editor, details: { ...editor.details, [key]: e.target.value } })}/>}</label>)}
          <div className="field-heading"><strong>展会图片</strong><button type="button" className="text-button" onClick={upload} disabled={busy}>添加图片</button></div>
          {images.length ? <ImageGrid images={images} selectedIds={editor.imageRefs.map(ref => ref.id)} onSelect={id => setEditor({ ...editor, imageRefs: editor.imageRefs.some(ref => ref.id === id) ? editor.imageRefs.filter(ref => ref.id !== id) : [...editor.imageRefs, { id, role: 'scene' }] })}/> : <div className="empty compact">暂无图片</div>}
          {editor.imageRefs.length > 0 && <div className="exhibition-image-roles">{editor.imageRefs.map(ref => <label className="exhibition-image-role" key={ref.id}><span title={images.find(image => image.id === ref.id)?.name}>{images.find(image => image.id === ref.id)?.name || '图片'}</span><select aria-label="图片用途" value={ref.role} onChange={event => setEditor({ ...editor, imageRefs: editor.imageRefs.map(item => item.id === ref.id ? { ...item, role: event.target.value } : item) })}><option value="scene">现场图</option><option value="contact">联系方式图</option><option value="other">其他</option></select></label>)}</div>}
          <div className="form-actions"><button type="button" className="button secondary" disabled={busy} onClick={closeEditor}>取消</button><button className="button primary" disabled={busy}>保存展会</button></div>
        </form>}
        {editor && page === 'articles' && <form className="editor" onSubmit={save}>
          <label>所属展会<select value={editor.exhibitionId} onChange={e => setEditor({ ...editor, exhibitionId: e.target.value })}><option value="">未关联</option>{exhibitions.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}</select></label>
          <label>文章标题<input required maxLength={200} value={editor.title} onChange={e => setEditor({ ...editor, title: e.target.value })}/></label>
          <label>文章正文<textarea rows={12} value={editor.body} onChange={e => setEditor({ ...editor, body: e.target.value })}/></label>
          <div className="field-heading"><strong>文章图片</strong><button type="button" className="text-button" onClick={upload}>添加图片</button></div>
          {images.length ? <ImageGrid images={images} selectedIds={editor.imageIds} onSelect={id => setEditor({ ...editor, imageIds: editor.imageIds.includes(id) ? editor.imageIds.filter(item => item !== id) : [...editor.imageIds, id] })}/> : <div className="empty compact">暂无图片</div>}
          {editor.imageIds.length > 0 && <div className="ordered-images">{editor.imageIds.map((id, index) => <div className="ordered-image" key={id}><span>{index + 1}. {images.find(image => image.id === id)?.name || '图片'}</span><IconButton title="上移图片" disabled={index === 0} onClick={() => { const ordered = [...editor.imageIds]; [ordered[index - 1], ordered[index]] = [ordered[index], ordered[index - 1]]; setEditor({ ...editor, imageIds: ordered }); }}><ArrowUp size={15}/></IconButton><IconButton title="下移图片" disabled={index === editor.imageIds.length - 1} onClick={() => { const ordered = [...editor.imageIds]; [ordered[index], ordered[index + 1]] = [ordered[index + 1], ordered[index]]; setEditor({ ...editor, imageIds: ordered }); }}><ArrowDown size={15}/></IconButton></div>)}</div>}
          <div className="form-actions"><button type="button" className="button secondary" disabled={busy} onClick={closeEditor}>取消</button><button className="button primary" disabled={busy}>保存文章</button></div>
        </form>}
        {generation && <form className="editor" onSubmit={event => { event.preventDefault(); void perform(async () => {
          const selected = exhibitions.find(item => item.id === generation.exhibitionId);
          if (!selected) throw new Error('请选择展会');
          const count = Number(generation.count);
          if (!Number.isInteger(count) || count < 1 || count > 20) throw new Error('生成数量须为 1 至 20 篇');
          const scene = selected.imageRefs.filter(ref => ref.role === 'scene');
          const contact = selected.imageRefs.find(ref => ref.role === 'contact');
          let completed = 0;
          const priorTitles = [];
          stopGeneration.current = false;
          try {
            for (let index = 0; index < count; index++) {
              if (stopGeneration.current) break;
              setGenerationProgress({ completed, count, stopping: false });
              const draft = await api.model('generate', { exhibition: { ...selected.details, name: selected.name }, notes: generation.notes, priorTitles });
              const imageIds = scene.length >= 3 && contact ? [scene[index % scene.length].id, contact.id, scene[(index + 1) % scene.length].id, scene[(index + 2) % scene.length].id] : [];
              const article = { ...blankArticle(), ...draft, exhibitionId: selected.id, imageIds, aiGenerated: true };
              if (count === 1) {
                setEditor(article); setGeneration(null);
                setMessage(imageIds.length ? '草稿已生成，请核对正文和图片后保存' : '草稿已生成，请选择三张现场图和一张联系方式图后保存');
              } else {
                await api.data('saveArticle', article);
                completed++;
                priorTitles.push(draft.title);
                setGenerationProgress({ completed, count, stopping: stopGeneration.current });
              }
            }
            if (count > 1) {
              setGeneration(null);
              setMessage(`已保存 ${completed} 篇草稿${completed < count ? '，生成已停止' : ''}；请核对正文和图片`);
            }
          } catch (error) {
            if (count > 1) {
              await reload().catch(() => {});
              setGeneration(null);
              throw new Error(`已确认保存 ${completed} 篇；第 ${completed + 1} 篇未完成或保存结果未知：${error.message || '操作失败'}。重试前请核对文章列表。`);
            }
            throw error;
          } finally { setGenerationProgress(null); }
        }); }}><label>选择展会<select required disabled={busy} value={generation.exhibitionId} onChange={event => setGeneration({ ...generation, exhibitionId: event.target.value })}><option value="">请选择</option>{exhibitions.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}</select></label><label>生成数量<input type="number" min="1" max="20" step="1" required disabled={busy} value={generation.count} onChange={event => setGeneration({ ...generation, count: event.target.value })}/></label><label>补充要求<textarea rows={4} maxLength={6000} disabled={busy} value={generation.notes} onChange={event => setGeneration({ ...generation, notes: event.target.value })}/></label><p className="model-note">{savedModel?.configured ? `模型 ${savedModel.model} 将通过 ${savedModel.endpoint} 接收展会资料、补充要求和本批已生成标题。供应商可能收取费用。` : '请先在模型设置中保存供应商 Base URL、模型名称和 API Key。'}</p>{generationProgress && <p className="model-note" role="status">已保存 {generationProgress.completed} / {generationProgress.count} 篇{generationProgress.stopping ? '，当前请求结束后停止' : '，正在生成下一篇'}</p>}<div className="form-actions">{busy && generationProgress && Number(generation.count) > 1 ? <button type="button" className="button secondary" disabled={generationProgress.stopping} onClick={() => { stopGeneration.current = true; setGenerationProgress(current => current && { ...current, stopping: true }); }}>停止生成</button> : <button type="button" className="button secondary" disabled={busy} onClick={closeGeneration}>取消</button>}<button className="button primary" disabled={busy || !savedModel?.configured}>{busy ? '正在生成…' : '生成草稿'}</button></div></form>}
        {publication && <section className="publication-preview"><h2>{publication.title}</h2><div className="publication-stats"><span>正文 {publication.paragraphs} 段</span><span>图片 {publication.images} 张</span></div>{publication.warnings.length ? <div className="publication-warning">{publication.warnings.map((warning, index) => <p key={index}>{warning}</p>)}</div> : <p className="publication-ready">本地格式检查通过，请核对事实与图片内容。</p>}
          {(runningPipeline || insertingBodyImages || insertingCoverImages) && <div className="pipeline-banner" role="status"><span className="automation-indicator running"/><div><strong>{runningPipeline ? '一键准备进行中' : insertingBodyImages ? '正在连续插入正文图' : '正在连续设置封面'}</strong><span>右侧浏览器会同步显示当前操作；可随时停止。</span></div>{runningPipeline ? <button type="button" className="text-button" onClick={stopPipeline}>停止</button> : insertingBodyImages ? <button type="button" className="text-button" onClick={stopBodyImages}>停止</button> : <button type="button" className="text-button" onClick={stopCoverImages}>停止</button>}</div>}
          <section className="publication-stages" aria-label="发布步骤"><h2>发布步骤</h2><ol>{publicationStages.map(stage => {
            const events = stageEvents.filter(event => stage.keys.includes(event.step));
            const latest = events.at(-1);
            const allDone = stage.keys.every(key => events.filter(event => event.step === key).at(-1)?.phase === 'success');
            const isBody = stage.keys[0].startsWith('body-image');
            const isCover = stage.keys[0].startsWith('cover-image');
            const bodyVerified = isBody && allDone && stage.keys.every(key =>
              events.findLast(event => event.step === key)?.message.endsWith('位置与加载已核对')
            );
            const coverVerified = isCover && allDone && stage.keys.every(key =>
              events.findLast(event => event.step === key)?.message.endsWith('加载已核对')
            );
            let status = latest ? '部分执行' : '未执行';
            if (stage.keys[0] === 'submit' && latest?.message === '已取消提交') status = '已取消';
            else if (latest?.phase === 'idle') status = '已停止';
            else if (latest?.phase === 'pending') status = '结果待核实';
            else if (latest?.phase === 'error') status = '未完成';
            else if (latest?.phase === 'running') status = '进行中';
            else if (bodyVerified) status = '位置与加载已核对';
            else if (coverVerified) status = '加载已核对';
            else if (allDone && (isBody || isCover)) status = '等待页面确认';
            else if (allDone) status = stage.keys[0] === 'submit' ? '结果待核实' : '步骤已执行';
            return <li key={stage.label} className={latest?.phase === 'running' ? 'stage-running' : allDone ? 'stage-done' : undefined}><span>{stage.label}</span><small>{status}</small></li>;
          })}</ol></section>
          {automationEvents.length > 0 && <section className="automation-history" aria-label="浏览器操作记录"><h2>操作记录</h2><ol>{automationEvents.slice(-12).map(event => <li key={event.id}><span className={`automation-indicator ${event.phase}`}/><div><strong>{automationStepName(event.step)}</strong><span>{event.message || automationLabels[event.phase]}</span></div><time dateTime={event.time}>{new Date(event.time).toLocaleTimeString('zh-CN', { hour12: false })}</time></li>)}</ol></section>}
          <p className="model-note">先打开百家号并登录，再填写标题和正文。百家号可能自动保存草稿；图片、封面和发布仍需核对。</p><div className="form-actions"><button type="button" className="button secondary" disabled={Boolean(preparation)} onClick={onOpenPublisher}>打开百家号</button><button type="button" className="button secondary" disabled={busy} onClick={inspectAccount}>识别账号</button>{!preparation && <button type="button" className="button primary" disabled={busy || publication.warnings.length > 0} onClick={startPreparation}>开始准备</button>}<button type="button" className="button primary" disabled={busy || !preparation || preparation.articleId !== publication.id || publication.warnings.length > 0} onClick={prepareText}>填写标题和正文</button></div>{publicationAccount && <p className="model-note">上次识别的校验码 {publicationAccount.suffix}；请在百家号页面确认账号名称。</p>}<div className="publication-images"><strong>文章图片</strong><p className="model-note">在百家号打开本地图片弹窗后选择图片，并在页面确认上传和插入。</p>{['现场图 1', '联系方式图', '现场图 2', '现场图 3'].map((label, index) => <button type="button" className="button secondary" key={label} disabled={busy || !preparation || preparation.articleId !== publication.id || publication.warnings.length > 0} onClick={() => selectPublicationImage(index, 'body')}>{label}</button>)}</div><div className="publication-images"><strong>三图封面</strong><p className="model-note">在百家号选择三图，依次打开封面弹窗并选择现场图；每张图片需在页面裁剪和确认。</p>{[0, 2, 3].map((index, position) => <button type="button" className="button secondary" key={index} disabled={busy || !preparation || preparation.articleId !== publication.id || publication.warnings.length > 0} onClick={() => selectPublicationImage(index, 'cover')}>封面 {position + 1}</button>)}</div></section>}
        {publication?.aiGenerated && <div className="publication-warning" role="status"><p>这篇文章由本机模型生成。请按文章实际内容核对百家号的 AI 内容声明{pageInspection?.aiDeclaration === true ? '；当前页面已勾选。' : pageInspection?.aiDeclaration === false ? '；当前页面未勾选。' : '；当前声明状态尚未确认。'}</p></div>}
        {publication?.attempts?.length > 0 && <section className="publication-records" aria-label="本机发布记录"><h2>本机发布记录</h2>{publication.attempts.map(attempt => <div key={attempt.id}><div className="publication-record"><span><strong>{attemptLabels[attempt.state] || '状态未知'}</strong><small>账号校验码 {attempt.account_suffix || '不可用'}</small></span><time dateTime={attempt.updated_at}>{attemptTime(attempt.updated_at)}</time></div>{['unknown','submitting'].includes(attempt.state) && <div className="reconcile-actions"><button type="button" className="button secondary" disabled={busy || Boolean(preparation)} onClick={onOpenHistory}>打开作品管理</button><button type="button" className="button secondary" disabled={busy || Boolean(preparation)} onClick={() => inspectHistory(attempt.id)}>核对当前页</button></div>}{historyInspection?.attemptId === attempt.id && <div className="page-inspection" role="status"><p>{historyInspection.loaded ? '检查时当前页完全同名的作品：' : '页面为空或尚未加载，不能确认结果。'}</p>{historyInspection.candidates.map((item, index) => <p key={`${item.id}-${index}`}>作品 ID {item.id}：{item.status}</p>)}{historyInspection.loaded && !historyInspection.candidates.length && <p>检查时当前页没有找到同名作品。</p>}{historyInspection.truncated && <p>仅显示前 10 项。</p>}<p className="model-note">仅检查当时的当前页；同名作品也可能是历史记录。请核对账号、时间及内容，并检查其他页面和草稿。此操作不会更改发布状态。</p></div>}</div>)}{publication.attempts.some(attempt => attempt.state === 'unknown' || attempt.state === 'submitting') && <p className="model-note">请在百家号核实作品和草稿，核实前不要重复发布。</p>}</section>}
        {publication?.attempts?.some(attempt => attempt.submission) && <section className="publication-records">
          <h2>提交观察记录</h2>
          {publication.attempts.filter(attempt => attempt.submission).map(({ id, submission }) => <div className="page-inspection" key={id}>
            <strong>{submitDispatchLabels[submission.dispatch] ?? '点击状态待核实'}</strong>
            <p>{submission.notice ? `百家号提示「${submission.notice}」` : '未观察到明确的平台受理提示'}</p>
            <time dateTime={submission.observedAt}>{attemptTime(submission.observedAt)}</time>
          </div>)}
        </section>}
        {resolvedAttempts.length > 0 && <section className="publication-records">
          <h2>人工核对记录</h2>
          {resolvedAttempts.map(attempt => <div className="page-inspection" key={attempt.id}>
            <strong>{attempt.confirmed_work_id ? `作品管理状态 ${platformStatusLabels[attempt.confirmed_platform_status]}` : '用户确认未发布'}</strong>
            {attempt.confirmed_work_id && <>
              <p>作品 ID {attempt.confirmed_work_id}</p>
              {attempt.public_verified_at
                ? <p>公开页面已核验 <time dateTime={attempt.public_verified_at}>{attemptTime(attempt.public_verified_at)}</time></p>
                : <div className="reconcile-actions">
                  <span>公开页面待核验</span>
                  <button type="button" className="button secondary" disabled={busy || Boolean(preparation)}
                    onClick={() => verifyPublicPage(attempt.id)}>核验公开页面</button>
                </div>}
              {attempt.archived_at && <p>本机已归档 <time dateTime={attempt.archived_at}>{attemptTime(attempt.archived_at)}</time></p>}
              {attempt.public_verified_at && !attempt.archived_at && <div className="reconcile-actions">
                <span>本机归档待处理</span>
                <button type="button" className="button secondary" disabled={busy || Boolean(preparation)}
                  onClick={() => archivePublication(attempt.id)}>重试本机归档</button>
              </div>}
            </>}
            <p>{attempt.confirmed_work_id ? attempt.confirmation_notes : attempt.resolution_notes}</p>
            <small>{attemptTime(attempt.confirmed_at || attempt.resolved_at)}</small>
          </div>)}
        </section>}
        {publication && historyInspection?.loaded && publication.attempts.some(attempt => attempt.id === historyInspection.attemptId && attempt.state === 'unknown') && !preparation && <section className="publication-records">
          <h2>记录人工核对</h2>
          {resolutionDraft?.attemptId !== historyInspection.attemptId ? <>
            <p className="model-note">同名作品可能来自历史提交。请核对账号、内容及提交时间。确认未提交前，请检查作品、待发布、审核和草稿。</p>
            <div className="reconcile-actions">
              {confirmableWorks.map(candidate => <button type="button" className="button secondary" key={candidate.id} disabled={busy}
                onClick={() => setResolutionDraft({ attemptId: historyInspection.attemptId, candidate, notes: '', confirmed: false })}>
                确认作品 {candidate.id}
              </button>)}
              <button type="button" className="button secondary" disabled={busy}
                onClick={() => setResolutionDraft({ attemptId: historyInspection.attemptId, candidate: null, notes: '', confirmed: false })}>记录未提交</button>
            </div>
          </> : <form className="editor" onSubmit={saveResolution}>
            {resolutionDraft.candidate && <p className="model-note">作品 ID {resolutionDraft.candidate.id} · {resolutionDraft.candidate.status}</p>}
            <label>核对说明<textarea required minLength={10} maxLength={500} rows={3} disabled={busy} value={resolutionDraft.notes}
              onChange={event => setResolutionDraft({ ...resolutionDraft, notes: event.target.value })} placeholder="记录核对的范围与证据"/></label>
            <label className="resolution-check"><input type="checkbox" disabled={busy} checked={resolutionDraft.confirmed}
              onChange={event => setResolutionDraft({ ...resolutionDraft, confirmed: event.target.checked })}/>
              <span>{resolutionDraft.candidate ? '我已核对账号、内容和时间，确认这是本次提交对应的作品' : '我已核对，确认本次没有提交或发布该文章'}</span>
            </label>
            <div className="form-actions">
              <button type="button" className="button secondary" disabled={busy} onClick={() => setResolutionDraft(null)}>取消</button>
              <button className="button primary" disabled={busy || !resolutionDraft.confirmed || resolutionDraft.notes.trim().length < 10}>保存核对结果</button>
            </div>
          </form>}
        </section>}
        {publication && <div className="publication-images">
          <strong>一键准备到提交前</strong>
          <p className="model-note">自动执行：开始准备 → 填写正文 → 连续插图并确认上传 → 连续封面并确认裁剪 → 关闭自动视频/播客 → 页面核对。仍不会自动点击发布。</p>
          {runningPipeline
            ? <button type="button" className="button secondary" onClick={stopPipeline}>停止一键准备</button>
            : <button type="button" className="button primary" disabled={busy || insertingBodyImages || insertingCoverImages || publication.warnings.length > 0} onClick={runUntilSubmit}>执行到提交前</button>}
        </div>}
        {publication && preparation?.articleId === publication.id && <div className="publication-images">
          <strong>按顺序插入正文图</strong>
          <p className="model-note">在右侧确认每张图片，应用会检查位置和加载状态，再打开下一张的上传窗口。</p>
          {insertingBodyImages && !runningPipeline
            ? <button type="button" className="button secondary" onClick={stopBodyImages}>停止连续插图</button>
            : <button type="button" className="button primary" disabled={busy || runningPipeline || insertingCoverImages || publication.warnings.length > 0} onClick={insertRemainingBodyImages}>连续插入正文图</button>}
          {['现场图 1', '联系方式图', '现场图 2', '现场图 3'].map((label, index) => <button type="button" className="button secondary" key={label} disabled={busy || runningPipeline || insertingBodyImages || insertingCoverImages || publication.warnings.length > 0} onClick={() => prepareBodyImage(index)}>{label}</button>)}
        </div>}
        {publication && preparation?.articleId === publication.id && <div className="publication-images">
          <strong>按顺序设置三图封面</strong>
          <p className="model-note">应用会选择三图模式并打开封面槽。你在右侧裁剪确认后，应用核对加载状态，再继续下一张。</p>
          {insertingCoverImages && !runningPipeline
            ? <button type="button" className="button secondary" onClick={stopCoverImages}>停止连续封面</button>
            : <button type="button" className="button primary" disabled={busy || runningPipeline || insertingBodyImages || publication.warnings.length > 0} onClick={insertRemainingCoverImages}>连续设置封面</button>}
          {[0, 2, 3].map((index, position) => <button type="button" className="button secondary" key={index} disabled={busy || runningPipeline || insertingBodyImages || insertingCoverImages || publication.warnings.length > 0} onClick={() => selectPublicationImage(index, 'cover')}>封面 {position + 1}</button>)}
        </div>}
        {publication && preparation?.articleId === publication.id && <div className="publication-images"><button type="button" className="button primary" disabled={busy || runningPipeline || insertingBodyImages || insertingCoverImages || publication.warnings.length > 0} onClick={submitPublication}>提交一次</button></div>}
        {publication && !preparation && <div className="publication-images"><button type="button" className="button primary" disabled={busy || runningPipeline || publication.warnings.length > 0} onClick={startAndFill}>开始并填写标题正文</button></div>}
        {publication && preparation?.articleId === publication.id && <div className="publication-images">
          <strong>页面核对</strong><button type="button" className="button secondary" disabled={busy || runningPipeline} onClick={inspectPage}>检查当前页面</button><button type="button" className="button secondary" disabled={busy || runningPipeline} onClick={disableMedia}>关闭自动视频和播客</button>
          {pageInspection && <div className="page-inspection" role="status">
            <p>标题：{pageInspection.titleMatches ? '与本地一致' : '不一致'}</p>
            <p>正文：{pageInspection.textMatches ? '与本地一致' : '不一致'}（{pageInspection.paragraphs} 段）</p>
            <p>正文图片：{pageInspection.images} 张</p>
            <p>正文图片加载：{pageInspection.bodyImagesLoaded ? '已加载' : '未完成或无法识别'}</p>
            <p>图片插入位置：{pageInspection.imagePositionsMatch ? '符合段落位置' : '不符合或尚未完成'}</p>
            <p>三图模式：{pageInspection.threeCovers === null ? '无法识别' : pageInspection.threeCovers ? '已选择' : '未选择'}</p>
            <p>空封面占位：{pageInspection.emptyCovers === null ? '无法识别' : `${pageInspection.emptyCovers} 个`}</p>
            <p>封面图片加载：{pageInspection.coversLoaded ? '已加载' : '未完成或无法识别'}</p>
            <p>自动生成视频：{pageInspection.autoVideo === null ? '无法识别' : pageInspection.autoVideo ? '开启' : '关闭'}</p>
            <p>自动生成播客：{pageInspection.autoPodcast === null ? '无法识别' : pageInspection.autoPodcast ? '开启' : '关闭'}</p>
            <p>AI 内容声明：{pageInspection.aiDeclaration === null ? '无法识别' : pageInspection.aiDeclaration ? '已勾选' : '未勾选'}</p>
            <p className="model-note">结果仅反映检查时的页面。图片内容、顺序和封面仍需核对。</p>
          </div>}
        </div>}
        {!editor && !generation && !publication && ['exhibitions', 'articles', 'publish'].includes(page) && <label className="search"><Search size={15}/><input placeholder={page === 'exhibitions' ? '搜索展会、城市或场馆' : '搜索文章'} value={query} onChange={event => setQuery(event.target.value)}/></label>}
        {!editor && !generation && page === 'exhibitions' && <div className="record-list"><div className="list-heading row-heading"><span>全部展会 <span>{shownExhibitions.length}</span></span><button type="button" className="text-button" onClick={importCollection} disabled={busy}>导入原有资料</button></div>{shownExhibitions.length ? shownExhibitions.map(item => <button className="record" key={item.id} onClick={() => setEditor({ ...item, details: { ...item.details }, imageRefs: item.imageRefs.map(ref => ({ ...ref })) })}><span className="record-icon"><BriefcaseBusiness size={17}/></span><span className="record-text"><strong>{item.name}</strong><small>{[item.details.city, item.details.venue].filter(Boolean).join(' · ') || '展会资料'}</small></span><ChevronRight size={16}/></button>) : <div className="empty publish-empty"><p>还没有展会资料。</p><p className="model-note">可导入原有展会合集资料，或新建一场展会并添加至少 3 张现场图和 1 张联系方式图，再去配置模型、生成文章。</p><div className="heading-buttons"><button type="button" className="button secondary" disabled={busy} onClick={importCollection}>导入原有资料</button><button type="button" className="button primary" disabled={busy} onClick={() => setEditor(blankExhibition())}>新建展会</button><button type="button" className="button secondary" disabled={busy} onClick={() => go('model')}>去模型设置</button></div></div>}</div>}
        {!editor && !generation && !publication && page === 'articles' && <div className="record-list"><div className="list-heading">全部文章 <span>{shownArticles.length}</span></div>{shownArticles.length ? shownArticles.map(item => <div className="article-row" key={item.id}><button className="record" disabled={busy} onClick={() => openArticle(item.id)}><span className="record-icon article-icon"><FileText size={17}/></span><span className="record-text"><strong>{item.title}</strong><small>{exhibitions.find(e => e.id === item.exhibition_id)?.name || '未关联展会'} · 草稿</small></span></button><button type="button" className="text-button" disabled={busy} onClick={() => inspectPublication(item.id)}>发布准备</button></div>) : <div className="empty publish-empty"><p>还没有文章草稿。</p><p className="model-note">先准备展会资料并配置第三方模型，再生成百家号草稿；生成后可到「一键发布」执行准备到提交前。</p><div className="heading-buttons"><button type="button" className="button secondary" disabled={busy} onClick={() => go('exhibitions')}>去展会管理</button><button type="button" className="button secondary" disabled={busy} onClick={() => go('model')}>去模型设置</button><button type="button" className="button primary" disabled={busy || !exhibitions.length} onClick={() => setGeneration({ exhibitionId: exhibitions[0]?.id || '', notes: '', count: 1 })}>生成草稿</button></div></div>}</div>}
        {!publication && page === 'publish' && <div className="record-list"><div className="list-heading row-heading"><span>百家号文章 <span>{shownArticles.length}</span></span><button type="button" className="text-button" disabled={busy || Boolean(preparation)} onClick={onOpenPublisher}>打开百家号</button></div>{shownArticles.length ? shownArticles.map(item => <button type="button" className="record" key={item.id} disabled={busy || Boolean(preparation && preparation.articleId !== item.id)} onClick={() => inspectPublication(item.id)}><span className="record-icon article-icon"><FileText size={17}/></span><span className="record-text"><strong>{item.title}</strong><small>{exhibitions.find(e => e.id === item.exhibition_id)?.name || '未关联展会'}</small></span><span className={`publication-list-state ${item.publication_state === 'unknown' ? 'attention' : ''}`}>{item.publication_state ? attemptLabels[item.publication_state] : '草稿'}</span><ChevronRight size={16}/></button>) : <div className="empty publish-empty"><p>还没有可发布的文章。</p><p className="model-note">先在「展会管理」导入或新建展会，再到「我的文章」生成草稿；配好模型后即可一键准备到提交前。</p><div className="heading-buttons"><button type="button" className="button secondary" disabled={busy} onClick={() => go('exhibitions')}>去展会管理</button><button type="button" className="button primary" disabled={busy} onClick={() => go('articles')}>去生成文章</button></div></div>}</div>}
        {!editor && page === 'images' && <><div className="list-heading">全部图片 <span>{images.length}</span></div>{images.length ? <ImageGrid images={images}/> : <div className="empty">暂无图片</div>}</>}
        {page === 'model' && <form className="editor" onSubmit={event => {
          event.preventDefault();
          void perform(async () => {
            const settings = await api.model('save', model);
            setSavedModel(settings);
            setModel({ ...settings, key: '' });
            setModelChanged(false);
            setMessage('模型设置已保存');
          });
        }}>
          <label>供应商 Base URL<input required type="url" disabled={busy} value={model.baseUrl ?? ''} placeholder="https://api.example.com/v1"
            onChange={event => { setModel({ ...model, baseUrl: event.target.value }); setModelChanged(true); }}/></label>
          <label>接口协议<select disabled={busy} value={model.protocol ?? 'chat'}
            onChange={event => { setModel({ ...model, protocol: event.target.value }); setModelChanged(true); }}>
            <option value="chat">OpenAI Chat Completions</option>
            <option value="responses">OpenAI Responses</option>
          </select></label>
          <label>模型名称<input required disabled={busy} value={model.model} placeholder="供应商的模型 ID"
            onChange={event => { setModel({ ...model, model: event.target.value }); setModelChanged(true); }}/></label>
          <label>API Key<input type="password" disabled={busy} autoComplete="off" value={model.key}
            placeholder={model.configured && model.baseUrl === savedModel?.baseUrl ? '留空保留当前密钥' : '填写供应商密钥'}
            onChange={event => { setModel({ ...model, key: event.target.value }); setModelChanged(true); }}/></label>
          <p className="model-note">填写任意兼容 OpenAI 协议的第三方供应商地址。密钥使用系统加密保存在这台电脑，不会上传到展会云服务器。</p>
          <div className="form-actions">
            <button type="button" className="button secondary" disabled={busy || !model.configured || modelChanged} onClick={() => void perform(async () => {
              const result = await api.model('test');
              setMessage(`模型 ${result.model} 连接成功`);
            })}>测试连接</button>
            <button className="button primary" disabled={busy}>保存设置</button>
          </div>
        </form>}
        {page === 'updates' && <div className="update-page"><div className="update-line"><span>当前版本</span><strong>{update.version || '加载中'}</strong></div>{update.latest && <div className="update-line"><span>最新版本</span><strong>{update.latest}</strong></div>}<p className="model-note" role="status">{({ idle: '检查更新以获取最新 Windows 便携版。', checking: '正在检查更新…', current: '已是最新版本。', available: '发现新版本。', downloading: `正在下载 ${update.progress || 0}%`, downloaded: '更新已下载，可以安装。', error: update.message })[update.phase]}</p><div className="form-actions">{update.phase === 'downloaded' ? <button className="button primary" disabled={updateBusy} onClick={() => updateAction('install')}>安装并重启</button> : <><button className="button secondary" disabled={updateBusy || ['checking', 'downloading'].includes(update.phase)} onClick={() => updateAction('check')}>检查更新</button><button className="button primary" disabled={updateBusy || ['checking', 'downloading'].includes(update.phase)} onClick={() => updateAction('apply')}>一键更新</button></>}</div><div className="agent-card"><strong>本机 AI 控制</strong><p className="model-note">仅本机程序可连接，关闭应用后接入文件会失效。百家号页面不会开放通用修改。</p><button type="button" className="button secondary" onClick={toggleAgentControl}>{agentState.active ? '关闭 AI 控制' : '开启 AI 控制'}</button>{agentState.active && <code>{agentState.metadata}</code>}</div></div>}
      </main>
    </div>
  </section>;
}

function Browser({ mode, onWorkspaceOnly, onBrowserOnly, onSplit, openRequest, onOpenHandled, automationEvents }) {
  const [state, setState] = useState({ tabs: [], active: null });
  const [address, setAddress] = useState('');
  const [focused, setFocused] = useState(false);
  const [error, setError] = useState('');
  const [panel, setPanel] = useState(null);
  const [visits, setVisits] = useState([]);
  const [bookmarks, setBookmarks] = useState([]);
  const viewport = useRef(null);
  const active = state.tabs.find(tab => tab.id === state.active);
  useEffect(() => { const unsubscribe = api.onBrowserState(setState); api.browserState().then(setState).catch(e => setError(e.message)); return unsubscribe; }, []);
  const refreshLibrary = useCallback(async () => {
    const [history, saved] = await Promise.all([api.browserLibrary('listVisits'), api.browserLibrary('listBookmarks')]);
    setVisits(history); setBookmarks(saved);
  }, []);
  useEffect(() => { refreshLibrary().catch(e => setError(e.message)); return () => { void api.browserPanel(false); }; }, [refreshLibrary]);
  useEffect(() => { if (!focused) setAddress(active?.url || ''); }, [active?.url, focused]);
  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element) return;
    let frame = 0;
    const update = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(() => { const r = element.getBoundingClientRect(); void api.browserBounds({ x: r.x, y: r.y, width: r.width, height: r.height }); }); };
    const observer = new ResizeObserver(update); observer.observe(element); window.addEventListener('resize', update); update();
    return () => { cancelAnimationFrame(frame); observer.disconnect(); window.removeEventListener('resize', update); void api.browserBounds({ x: 0, y: 0, width: 0, height: 0 }); };
  }, [mode]);
  const command = async (action, value) => {
    try {
      if (panel && ['new', 'activate', 'navigate', 'home'].includes(action)) { await api.browserPanel(false); setPanel(null); }
      return await api.browser(action, value);
    } catch (e) { setError(e.message || '操作未完成'); }
  };
  useEffect(() => {
    if (!openRequest) return;
    let cancelled = false;
    (async () => {
      try { await api.browserPanel(false); if (!cancelled) { setPanel(null); await api.browser('new', openRequest.url); } }
      catch (error) { if (!cancelled) setError(error.message || '无法打开百家号'); }
      finally { if (!cancelled) onOpenHandled(openRequest.id); }
    })();
    return () => { cancelled = true; };
  }, [openRequest, onOpenHandled]);
  const showPanel = async name => {
    const next = panel === name ? null : name;
    try { await api.browserPanel(Boolean(next)); setPanel(next); if (next) await refreshLibrary(); }
    catch (e) { setError(e.message || '无法打开'); }
  };
  const openEntry = url => command('navigate', url);
  const libraryAction = async (action, value) => { try { await api.browserLibrary(action, value); await refreshLibrary(); } catch (e) { setError(e.message || '操作未完成'); } };
  const starred = bookmarks.some(item => item.url === active?.url);
  const activity = [...automationEvents].reverse().find(event => !event.tabId || event.tabId === state.active);
  return <section className={`browser ${window.studio.platform === 'win32' ? 'windows' : ''}`}>
    <div className="tab-strip"><div className="tabs">{state.tabs.map(tab => <div className={`tab ${tab.id === state.active ? 'active' : ''}`} key={tab.id}><button type="button" className="tab-label" onClick={() => command('activate', tab.id)}><Globe2 size={14}/><span>{tab.title}</span></button><IconButton title="关闭标签页" onClick={() => command('close', tab.id)}><X size={14}/></IconButton></div>)}</div><IconButton title="新建标签页" onClick={() => command('new')}><Plus size={17}/></IconButton><span className="drag-area"/><IconButton title={mode === 'split' ? '展开浏览器' : '恢复双栏'} onClick={mode === 'split' ? onBrowserOnly : onSplit}>{mode === 'split' ? <Maximize2 size={15}/> : <LayoutPanelLeft size={16}/>}</IconButton>{mode === 'split' && <IconButton title="收起浏览器" onClick={onWorkspaceOnly}><PanelRightClose size={16}/></IconButton>}</div>
    <div className="browser-tools"><IconButton title="后退" disabled={!active?.back} onClick={() => command('back')}><ArrowLeft size={17}/></IconButton><IconButton title="前进" disabled={!active?.forward} onClick={() => command('forward')}><ArrowRight size={17}/></IconButton><IconButton title="刷新" onClick={() => command('reload')}><RefreshCw size={16}/></IconButton><form className="address" onSubmit={event => { event.preventDefault(); void openEntry(address); event.currentTarget.querySelector('input')?.blur(); }}><Search size={15}/><input value={address} placeholder="搜索或输入网址" onFocus={() => setFocused(true)} onBlur={() => setFocused(false)} onChange={event => setAddress(event.target.value)}/></form><IconButton title={starred ? '取消收藏' : '收藏网页'} disabled={!active?.url} onClick={() => libraryAction('toggleBookmark', { url: active.url, title: active.title })}><Star size={17} fill={starred ? 'currentColor' : 'none'}/></IconButton><IconButton title="浏览记录" onClick={() => showPanel('history')}><Clock3 size={17}/></IconButton><IconButton title="收藏夹" onClick={() => showPanel('bookmarks')}><Bookmark size={17}/></IconButton><IconButton title="主页" onClick={() => openEntry('')}><Globe2 size={17}/></IconButton></div>
    {activity && <div className={`browser-activity ${activity.phase}`} role="status"><span className={`automation-indicator ${activity.phase}`}/><strong>{automationStepName(activity.step)}</strong><span>{activity.message || automationLabels[activity.phase]}</span></div>}
    {error && <div className="browser-error" role="alert">{error}<IconButton title="关闭" onClick={() => setError('')}><X size={14}/></IconButton></div>}
    <div ref={viewport} className="browser-viewport">{panel && <div className="library"><header className="library-heading"><div><h2>{panel === 'history' ? '浏览记录' : '收藏夹'}</h2><span>{panel === 'history' ? '最近浏览的网页' : '收藏的网页'}</span></div><div>{panel === 'history' && visits.length > 0 && <button className="text-button" onClick={() => { if (window.confirm('确定清除本机浏览记录吗？')) void libraryAction('clearVisits'); }}>清除记录</button>}<IconButton title="关闭" onClick={() => showPanel(panel)}><X size={17}/></IconButton></div></header><div className="library-list">{(panel === 'history' ? visits : bookmarks).length === 0 ? <div className="empty">{panel === 'history' ? '暂无浏览记录' : '暂无收藏'}</div> : (panel === 'history' ? visits : bookmarks).map(item => <div className="library-row" key={item.id}><span className="library-icon"><Globe2 size={16}/></span><button className="library-link" onClick={() => openEntry(item.url)}><strong>{item.title || item.url}</strong><span>{item.url}</span></button><IconButton title={panel === 'history' ? '删除记录' : '移除收藏'} onClick={() => libraryAction(panel === 'history' ? 'deleteVisit' : 'deleteBookmark', item.id)}><Trash2 size={15}/></IconButton></div>)}</div></div>}</div>
  </section>;
}
function App() {
  const [mode, setMode] = useState('split');
  const [width, setWidth] = useState(() => {
    try {
      const saved = Number(localStorage.getItem('workspace-width'));
      return Number.isFinite(saved) && saved >= 330 && saved <= 10000 ? saved : 480;
    } catch { return 480; }
  });
  const [openRequest, setOpenRequest] = useState(null);
  const [automationEvents, setAutomationEvents] = useState([]);
  const eventSequence = useRef(0);
  useEffect(() => {
    if (typeof api.onAutomationEvent !== 'function') return undefined;
    return api.onAutomationEvent(event => {
      if (!event || !['running', 'success', 'error', 'idle', 'pending'].includes(event.phase)) return;
      const item = { id: ++eventSequence.current, time: new Date().toISOString(), phase: event.phase,
        step: typeof event.step === 'string' ? event.step.slice(0, 120) : '',
        message: typeof event.message === 'string' ? event.message.slice(0, 300) : '',
        tabId: typeof event.tabId === 'string' ? event.tabId : '' };
      setAutomationEvents(current => [...current.slice(-99), item]);
    });
  }, []);
  const openHandled = useCallback(id => setOpenRequest(current => current?.id === id ? null : current), []);
  const shell = useRef(null);
  const drag = useRef(null);
  useEffect(() => {
    const timer = setTimeout(() => { try { localStorage.setItem('workspace-width', String(width)); } catch {} }, 250);
    return () => clearTimeout(timer);
  }, [width]);
  function adjustWidth(value) { return Math.max(330, Math.min(Math.max(330, shell.current.clientWidth - 427), value)); }
  function startDrag(event) { event.currentTarget.setPointerCapture(event.pointerId); drag.current = event.pointerId; }
  function moveDrag(event) { if (drag.current !== event.pointerId || !shell.current) return; const r = shell.current.getBoundingClientRect(); setWidth(adjustWidth(event.clientX - r.left)); }
  function endDrag() { drag.current = null; }
  return <div className="app" ref={shell}>
    <div className="workspace-wrap" style={{ display: mode === 'browser' ? 'none' : undefined, width: mode === 'workspace' ? '100%' : `min(${width}px, calc(100% - 427px))` }}><Workspace onFull={() => setMode('workspace')} onCollapse={() => setMode('browser')} onOpenPublisher={() => { setMode('split'); setOpenRequest({ id: Date.now(), url: 'https://baijiahao.baidu.com/builder/rc/edit?type=news&is_from_cms=1' }); }} onOpenHistory={() => { setMode('split'); setOpenRequest({ id: Date.now(), url: 'https://baijiahao.baidu.com/builder/rc/content' }); }} showSplit={mode === 'split'} automationEvents={automationEvents} clearAutomationEvents={() => setAutomationEvents([])}/>{mode === 'workspace' && <button className="restore-workspace" title="恢复双栏" aria-label="恢复双栏" onClick={() => setMode('split')}><LayoutPanelLeft size={17}/></button>}</div>
    {mode === 'split' && <div className="splitter" role="separator" aria-label="调整区域宽度" aria-orientation="vertical" tabIndex={0} onPointerDown={startDrag} onPointerMove={moveDrag} onPointerUp={endDrag} onPointerCancel={endDrag} onKeyDown={event => { if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return; event.preventDefault(); setWidth(w => adjustWidth(Math.min(w, shell.current.clientWidth - 427) + (event.key === 'ArrowLeft' ? -20 : 20))); }}><span/></div>}
    {mode !== 'workspace' && <Browser mode={mode} openRequest={openRequest} onOpenHandled={openHandled} onWorkspaceOnly={() => setMode('workspace')} onBrowserOnly={() => setMode('browser')} onSplit={() => setMode('split')} automationEvents={automationEvents}/>}
  </div>;
}

createRoot(document.getElementById('root')).render(<App/>);
