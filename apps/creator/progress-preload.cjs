const { contextBridge, ipcRenderer } = require("electron");

// This panel gets only a projection. It cannot start turns, grant permissions,
// read conversation history, configure voice or request filesystem paths.
let latest, receive;
ipcRenderer.on("creator:progress", (_event, progress) => {
  latest = progress;
  receive?.(progress);
});
contextBridge.exposeInMainWorld("creatorProgress", Object.freeze({
  subscribe(handler) {
    receive = handler;
    if (latest) handler(latest);
    return () => { receive = undefined; };
  },
  action: (action, started) => ipcRenderer.send("creator:progress-action", action, started),
}));
