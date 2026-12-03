import { useEffect, useState, type FormEvent } from 'react'
import { CheckCircle2, KeyRound, Trash2 } from 'lucide-react'
import { body, request } from './api'
import './ModelSettings.css'

type Provider = { base_url: string; label: string }
type ProviderList = { providers: Provider[]; configured: boolean }
type Config = { base_url: string; model: string; has_api_key: boolean; configured: boolean }

export default function ModelSettings({ token }: { token: string }) {
  const [providers, setProviders] = useState<Provider[]>([])
  const [providerReady, setProviderReady] = useState(false)
  const [config, setConfig] = useState<Config | null>(null)
  const [baseUrl, setBaseUrl] = useState('')
  const [model, setModel] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let active = true
    setConfig(null)
    setApiKey('')
    void Promise.all([
      request<ProviderList>('/generation/providers', token),
      request<Config>('/generation/model-config', token),
    ]).then(([list, current]) => {
      if (!active) return
      setProviders(list.providers)
      setProviderReady(list.configured)
      setConfig(current)
      setBaseUrl(current.base_url || list.providers[0]?.base_url || '')
      setModel(current.model || '')
      setError('')
    }).catch((e: unknown) => { if (active) setError(e instanceof Error ? e.message : '无法读取模型设置') })
    return () => { active = false }
  }, [token])

  const save = async (event: FormEvent) => {
    event.preventDefault()
    setError(''); setNotice('')
    if (!baseUrl || !model.trim() || ((!config?.has_api_key || baseUrl !== config.base_url) && !apiKey.trim())) {
      setError('请选择模型服务，并填写模型名称和密钥。')
      return
    }
    setBusy(true)
    try {
      const value = await request<Config>('/generation/model-config', token, {
        method: 'PUT', body: body({ base_url: baseUrl, model: model.trim(), ...(apiKey ? { api_key: apiKey } : {}) }),
      })
      setConfig(value); setBaseUrl(value.base_url); setModel(value.model); setApiKey(''); setNotice('模型设置已保存。')
    } catch (e) { setError(e instanceof Error ? e.message : '保存失败') }
    finally { setBusy(false) }
  }

  const remove = async () => {
    if (!window.confirm('确认删除模型设置？删除后需要重新填写才能生成文章。')) return
    setBusy(true); setError(''); setNotice('')
    try {
      await request('/generation/model-config', token, { method: 'DELETE' })
      setConfig({ base_url: '', model: '', has_api_key: false, configured: false })
      setBaseUrl(providers[0]?.base_url || ''); setModel(''); setApiKey(''); setNotice('模型设置已删除。')
    } catch (e) { setError(e instanceof Error ? e.message : '删除失败') }
    finally { setBusy(false) }
  }

  return <>
    <div className="page-heading"><div><h1>模型设置</h1><p>设置用于生成文章的模型。</p></div></div>
    {error && <div className="alert" role="alert">{error}</div>}
    {notice && <div className="notice" role="status"><CheckCircle2 size={16} />{notice}</div>}
    {config && <form className="model-config-form" onSubmit={save}>
      <div className="model-config-title"><KeyRound size={19} /><div><h2>文章生成模型</h2><p>{config.configured ? '已配置' : '尚未配置'}</p></div></div>
      {!providerReady && <div className="hint">模型服务暂不可配置，请联系管理员。</div>}
      <label>模型服务<select required value={baseUrl} onChange={event => { setBaseUrl(event.target.value); setApiKey('') }} disabled={busy || !providers.length}>
        {!providers.length && <option value="">暂无可用服务</option>}
        {providers.map(provider => <option key={provider.base_url} value={provider.base_url}>{provider.label}</option>)}
      </select></label>
      <label>模型名称<input required maxLength={200} value={model} onChange={event => setModel(event.target.value)} placeholder="输入模型名称" disabled={busy} /></label>
      <label>API 密钥<input type="password" autoComplete="new-password" maxLength={4096} value={apiKey} onChange={event => setApiKey(event.target.value)} placeholder={config.has_api_key && baseUrl === config.base_url ? '已设置，留空保持不变' : '输入 API 密钥'} disabled={busy} /></label>
      <div className="model-config-actions"><button className="button primary" disabled={busy || !providerReady}>保存设置</button>{config.has_api_key && <button className="button secondary" type="button" onClick={() => void remove()} disabled={busy}><Trash2 size={15} />删除设置</button>}</div>
    </form>}
  </>
}
