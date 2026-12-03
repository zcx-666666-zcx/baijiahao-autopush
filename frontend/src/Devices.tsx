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
  const [showManual, setShowManual] = useState(false)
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
        setError('连接失败，请确认本机客户端已打开后重试。')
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
    setOpen(false); setSecret(''); setCopied(false); setPaired(false); setShowManual(false); setError('')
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
    if (!window.confirm(`断开电脑“${device.name}”前，请先停止该电脑上的客户端并核查任务状态。已经进行的提交仍可能完成，结果未知的任务不会重新派发。确认断开？`)) return
    setBusy(true); setError('')
    try { await request(`/devices/${device.id}/revoke`, token, { method: 'POST' }); await refresh() }
    catch (e) { setError(e instanceof Error ? e.message : '撤销失败') } finally { setBusy(false) }
  }
  return <>
    <div className="page-heading"><div><h1>我的电脑</h1><p>管理与账号连接的电脑。</p></div><button className="button primary" onClick={() => setOpen(true)}><Plus size={17} />添加电脑</button></div>
    {error && !open && <div className="alert"><span>{error}</span><button className="icon-button" onClick={() => setError('')} aria-label="关闭"><X size={15} /></button></div>}
    <div className="device-note"><Monitor size={19} /><div><strong>自动发布暂未开放</strong><p>现在可以连接电脑和核对百家号。发布功能完成验证后才能使用。</p></div></div>
    <div className="list-caption"><strong>已添加的电脑</strong><span>{devices.length} 台</span></div>
    {devices.length ? <div className="account-list">{devices.map(device => <div className="account-row" key={device.id}><div className="device-icon"><Monitor size={19} /></div><div className="account-detail"><strong>{device.name}</strong><span>{device.last_seen_at ? `最近连接 ${new Date(device.last_seen_at).toLocaleString('zh-CN')}` : '尚未连接'}</span></div><span className={`badge ${device.revoked ? 'warn' : 'neutral'}`}>{device.revoked ? '已断开' : '已添加'}</span>{!device.revoked && <button className="text-button danger" disabled={busy} onClick={() => void revoke(device)}>断开</button>}</div>)}</div> : <div className="empty"><span className="empty-icon"><Monitor size={24} /></span><strong>还没有添加电脑</strong><p>添加这台电脑，再连接百家号。</p><button className="button primary" onClick={() => setOpen(true)}><Plus size={16} />添加电脑</button></div>}
    {open && <div className="modal-backdrop"><section className="modal" role="dialog" aria-modal="true" aria-label="添加设备">
      <div className="modal-head"><div><h2>{paired ? '电脑已连接' : secret ? '连接这台电脑' : '添加电脑'}</h2><p>{paired ? '接下来可以连接百家号。' : secret ? (bridge ? '点击下方按钮完成连接。' : '请使用电脑客户端完成连接。') : '给这台电脑起个容易记住的名字。'}</p></div><button className="icon-button" onClick={close} disabled={pairing} aria-label="关闭"><X size={19} /></button></div>
      {paired ? <div className="modal-form"><div className="notice"><Check size={16} />这台电脑已连接</div><div className="modal-actions"><button className="button primary" onClick={close}>完成</button></div></div> : secret ? <div className="modal-form">
        {bridge && <button className="button primary" onClick={pair} disabled={pairing}>{pairing ? '正在连接…' : '连接这台电脑'}</button>}
        {bridge && <button type="button" className="text-button" onClick={() => setShowManual(!showManual)}>{showManual ? '收起手动连接' : '手动连接'}</button>}
        {(!bridge || showManual) && <><p className="device-instructions">连接码只显示一次，请勿发送给他人。</p><label>连接码<textarea readOnly value={secret} rows={3} /></label>
        <button className="button secondary" disabled={pairing} onClick={() => void navigator.clipboard.writeText(secret).then(() => setCopied(true)).catch(() => setError('无法复制，请手动选择连接码。'))}>{copied ? <Check size={16} /> : <Copy size={16} />}{copied ? '已复制' : '复制连接码'}</button></>}
        {error && <div className="alert">{error}</div>}
        {!bridge && <p className="device-instructions">请在电脑客户端的连接设置中粘贴连接码。</p>}
        <div className="modal-actions"><button className="button secondary" disabled={pairing} onClick={close}>关闭</button></div>
      </div> : <form className="modal-form" onSubmit={create}>{error && <div className="alert">{error}</div>}<label>电脑名称<input value={name} onChange={event => setName(event.target.value)} required maxLength={100} placeholder="例如：办公室电脑" /></label><div className="modal-actions"><button type="button" className="button secondary" onClick={close}>取消</button><button className="button primary" disabled={busy}>继续</button></div></form>}
    </section></div>}
  </>
}
