const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('arkBridge', {
  getBootstrap: () => ipcRenderer.invoke('ark:bootstrap'),
  saveExportFile: (filename, content) => ipcRenderer.invoke('ark:save', filename, content)
})
