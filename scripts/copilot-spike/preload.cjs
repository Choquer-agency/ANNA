const {contextBridge, ipcRenderer} = require('electron')
contextBridge.exposeInMainWorld('spike', {
 start: scope => ipcRenderer.invoke('spike:start', scope),
 pcm: (bytes, capturedEndUnixMs) => ipcRenderer.send('spike:pcm', bytes, capturedEndUnixMs),
 stop: () => ipcRenderer.invoke('spike:stop'),
 on: callback => ipcRenderer.on('spike:event', (_, event) => callback(event))
})
