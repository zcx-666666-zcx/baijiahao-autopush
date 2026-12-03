const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('desktop', Object.freeze({
  openBaijiahao: () => ipcRenderer.invoke('workspace:open-account'),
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
