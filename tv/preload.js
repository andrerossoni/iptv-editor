const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('native', {
  getConfig: () => ipcRenderer.invoke('config:get'),
  setConfig: (patch) => ipcRenderer.invoke('config:set', patch),
  cacheGet: (name) => ipcRenderer.invoke('cache:get', name),
  cacheSet: (name, data) => ipcRenderer.invoke('cache:set', name, data),
  cacheClear: (prefixes) => ipcRenderer.invoke('cache:clear', prefixes),
  tmdb: (apiPath, ttl) => ipcRenderer.invoke('tmdb', apiPath, ttl),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
  toggleFullscreen: () => ipcRenderer.invoke('window:fullscreen'),
  onFullscreen: (cb) => ipcRenderer.on('fullscreen', (_e, on) => cb(on)),
  quit: () => ipcRenderer.invoke('app:quit'),
});
