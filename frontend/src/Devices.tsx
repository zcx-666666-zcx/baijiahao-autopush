import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Check, Copy, Monitor, Plus, X } from 'lucide-react'
import { body, request, type Device } from './api'

type PairMessage = { type: 'device_pair'; token: string }
type NativeBridge = { postMessage: (message: PairMessage) => void }
type WindowsBridge = NativeBridge & {
  addEventListener: (type: 'message', listener: (event: MessageEvent) => void) => void
  removeEventListener: (type: 'message', listener: (event: MessageEvent) => void) => void
}
type DesktopWindow = Window & {
  webkit?: { messageHandlers?: { localAgent?: NativeBridge } }
  chrome?: { webview?: WindowsBridge }
}

function desktopBridge(): NativeBridge | undefined {
  const host = window as DesktopWindow
  return host.webkit?.messageHandlers?.localAgent || host.chrome?.webview
}

export default function Devices({ token, devices, refresh }: { token: string; devices: Device[]; refresh: () => Promise<void> }) {
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [secret, setSecret] = useState('')
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [pairing, setPairing] = useState(false)
  const [paired, setPaired] = useState(false)
  const pending = useRef(false)
  const timeout = useRef<number | undefined>(undefined)
  const refreshRef = useRef(refresh)
  refreshRef.current = refresh
  const bridge = desktopBridge()

  useEffect(() => {
    const finish = (result: unknown) => {
      if (!pending.current || !result || typeof result !== 'object') return
      const data = result as { ok?: unknown }
      if (typeof data.ok !== 'boolean') return
      pending.current = false
      window.clearTimeout(timeout.current)
      setPairing(false)
      if (data.ok) {
        setSecret(''); setPaired(true); setError(''); void refreshRef.current()
      } else {
        setError('本机连接失败，请检查客户端状态后重试，或使用凭证手动连接。')
      }
    }
    const macResult = (event: Event) => finish((event as CustomEvent).detail)
    const windowsResult = (event: MessageEvent) => {
      if (event.data?.type === 'device_pair_result') finish(event.data)
    }
    window.addEventListener('localAgentPairResult', macResult)
    const windows = (window as DesktopWindow).chrome?.webview
    windows?.addEventListener('message', windowsResult)
    return () => {
      window.removeEventListener('localAgentPairResult', macResult)
      windows?.removeEventListener('message', windowsResult)
      window.clearTimeout(timeout.current)
      pending.current = false
    }
  }, [])

  const close = () => {
    if (pairing) return
    setOpen(false); setSecret(''); setCopied(false); setPaired(false); setError('')
  }
  const create = async (event: FormEvent) => {
    event.preventDefault(); setBusy(true); setError('')
    try {
      const result = await request<{ device: Device; device_token: string }>('/devices', token, { method: 'POST', body: body({ name }) })
      setSecret(result.device_token); setName(''); await refresh()
    } catch (e) { setError(e instanceof Error ? e.message : '创建设备失败') } finally { setBusy(false) }
  }
  const pair = () => {
    if (!bridge || !secret || pairing || pending.current) return
    pending.current = true; setPairing(true); setError('')
    timeout.current = window.setTimeout(() => {
      if (!pending.current) return
      pending.current = false; setPairing(false)
      setError('本机连接未完成，请检查客户端状态后重试。')
    }, 30000)
    try { bridge.postMessage({ type: 'device_pair', token: secret }) }
    catch {
      window.clearTimeout(timeout.current); pending.current = false; setPairing(false)
      setError('无法连接本机客户端，请检查客户端状态后重试。')
    }
  }
  const revoke = async (device: Device) => {
    if (!window.confirm(`撤销设备“${device.name}”前，请先停止该电脑上的客户端并核查任务状态。已经进行的提交仍可能完成，结果未知的任务不会重新派发。确认撤销？`)) return
    setBusy(true); setError('')
    try { await request(`/devices/${device.id}/revoke`, token, { method: 'POST' }); await refresh() }
    catch (e) { setError(e instanceof Error ? e.message : '撤销失败') } finally { setBusy(false) }
  }
  return <>
    <div className="page-heading"><div><div className="section-kicker">发布管理</div><h1>我的设备</h1><p>管理用于执行百家号发布任务的电脑。</p></div><button className="button primary" onClick={() => setOpen(true)}><Plus size={17} />添加设备</button></div>
    {error && !open && <div className="alert"><span>{error}</span><button className="icon-button" onClick={() => setError('')} aria-label="关闭"><X size={15} /></button></div>}
    <div className="device-note"><Monitor size={19} /><div><strong>本机客户端</strong><p>关联设备和百家号账号后，需要在本机核对登录身份。电脑未运行客户端时，任务会等待设备连接。本机发布仍在验证，当前版本不会领取或执行发布任务。</p></div></div>
    <div className="list-caption"><strong>设备列表</strong><span>{devices.length} 台</span></div>
    {devices.length ? <div className="account-list">{devices.map(device => <div className="account-row" key={device.id}><div className="device-icon"><Monitor size={19} /></div><div className="account-detail"><strong>{device.name}</strong><span>{device.last_seen_at ? `最近连接 ${new Date(device.last_seen_at).toLocaleString('zh-CN')}` : '尚未连接'}</span></div><span className={`badge ${device.revoked ? 'warn' : 'neutral'}`}>{device.revoked ? '已撤销' : '已注册'}</span>{!device.revoked && <button className="text-button danger" disabled={busy} onClick={() => void revoke(device)}>撤销</button>}</div>)}</div> : <div className="empty"><span className="empty-icon"><Monitor size={24} /></span><strong>还没有设备</strong><p>添加一台电脑，获取连接凭证。</p><button className="button primary" onClick={() => setOpen(true)}><Plus size={16} />添加设备</button></div>}
    {open && <div className="modal-backdrop"><section className="modal" role="dialog" aria-modal="true" aria-label="添加设备">
      <div className="modal-head"><div><h2>{paired ? '设备已连接' : secret ? '连接设备' : '添加设备'}</h2><p>{paired ? '接下来可以为设备关联百家号账号。' : secret ? '凭证只显示这一次，请妥善保管。' : '设置一个便于识别的电脑名称。'}</p></div><button className="icon-button" onClick={close} disabled={pairing} aria-label="关闭"><X size={19} /></button></div>
      {paired ? <div className="modal-form"><div className="notice"><Check size={16} />已连接本机客户端</div><div className="modal-actions"><button className="button primary" onClick={close}>完成</button></div></div> : secret ? <div className="modal-form">
        {bridge && <button className="button primary" onClick={pair} disabled={pairing}>{pairing ? '正在连接本机…' : '连接到本机'}</button>}
        <label>设备凭证<textarea readOnly value={secret} rows={3} /></label>
        <button className="button secondary" disabled={pairing} onClick={() => void navigator.clipboard.writeText(secret).then(() => setCopied(true)).catch(() => setError('无法访问剪贴板，请手动选择复制。'))}>{copied ? <Check size={16} /> : <Copy size={16} />}{copied ? '已复制' : '复制凭证'}</button>
        {error && <div className="alert">{error}</div>}
        {!bridge && <><p className="device-instructions">在电脑安装并启动 ego-lite，准备 Node.js 20 或更高版本。在产品源码目录运行以下命令，并在提示时输入服务地址和设备凭证。不要将凭证放入命令行参数或发送给他人。</p><pre className="device-command">node local-agent/agent.mjs configure<br />node local-agent/agent.mjs run</pre></>}
        <div className="modal-actions"><button className="button secondary" disabled={pairing} onClick={close}>关闭</button></div>
      </div> : <form className="modal-form" onSubmit={create}>{error && <div className="alert">{error}</div>}<label>设备名称<input value={name} onChange={event => setName(event.target.value)} required maxLength={100} placeholder="例如：办公室电脑" /></label><div className="modal-actions"><button type="button" className="button secondary" onClick={close}>取消</button><button className="button primary" disabled={busy}>创建设备</button></div></form>}
    </section></div>}
  </>
}
