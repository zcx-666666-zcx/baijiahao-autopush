const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('desktop', Object.freeze({
  openBaijiahao: () => ipcRenderer.invoke('workspace:open-account'),
  migrateCloud: () => ipcRenderer.invoke('workspace:migrate-cloud'),
  session: Object.freeze({
    restore: () => ipcRenderer.invoke('workspace:session-restore'),
    save: token => ipcRenderer.invoke('workspace:session-save', token),
    clear: expected => ipcRenderer.invoke('workspace:session-clear', expected),
  }),
}))

contextBridge.exposeInMainWorld('webkit', Object.freeze({
  messageHandlers: Object.freeze({
    localAgent: Object.freeze({
      postMessage: message => {
        if (!message || message.type !== 'device_pair' || typeof message.token !== 'string') return
        ipcRenderer.invoke('workspace:pair', message.token).then(result => {
          window.dispatchEvent(new CustomEvent('localAgentPairResult', { detail: result }))
        }).catch(() => {
          window.dispatchEvent(new CustomEvent('localAgentPairResult', { detail: { ok: false } }))
        })
      },
    }),
  }),
}))
