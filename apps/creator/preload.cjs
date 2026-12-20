// Sandboxed preload for the 造物主 window: the queue lives in the main process,
// so the renderer never touches the filesystem or spawns a process itself.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("creator", Object.freeze({
  snapshot: () => ipcRenderer.invoke("creator:snapshot"),
  add: input => ipcRenderer.invoke("creator:add", input),
  cancel: id => ipcRenderer.invoke("creator:cancel", id),
  runs: (id, limit) => ipcRenderer.invoke("creator:runs", id, limit),
  // 改任务内容与继续对话：编辑走 CLI，会话只读它上一次写下的记录。
  edit: (id, patch) => ipcRenderer.invoke("creator:edit", id, patch),
  session: id => ipcRenderer.invoke("creator:session", id),
  startWorker: () => ipcRenderer.invoke("creator:startWorker"),
  pickWorkspace: () => ipcRenderer.invoke("creator:pickWorkspace"),
  openPolicy: () => ipcRenderer.invoke("creator:openPolicy"),
  savePolicy: (original, text) => ipcRenderer.invoke("creator:savePolicy", original, text),
  onShowPolicy: handler => {
    const listener = () => handler();
    ipcRenderer.on("creator:showPolicy", listener);
    return () => ipcRenderer.removeListener("creator:showPolicy", listener);
  },
  openData: () => ipcRenderer.invoke("creator:openData"),
  hide: () => ipcRenderer.invoke("creator:hide"),
  show: () => ipcRenderer.send("creator:show"),
  // Control session: the window talks to a `luban drive` child through these.
  models: workspace => ipcRenderer.invoke("creator:models", workspace),
  setModel: input => ipcRenderer.invoke("creator:setModel", input),
  conversations: () => ipcRenderer.invoke("creator:conversations"),
  conversation: id => ipcRenderer.invoke("creator:conversation", id),
  settings: () => ipcRenderer.invoke("creator:settings"),
  drive: () => ipcRenderer.invoke("creator:drive"),
  driveStart: input => ipcRenderer.invoke("creator:drive-start", input),
  driveStop: () => ipcRenderer.invoke("creator:drive-stop"),
  driveSay: (text, input) => ipcRenderer.invoke("creator:drive-say", text, input),
  voiceConfig: (key, startup) => ipcRenderer.invoke("creator:voice-config", key, startup),
  voiceStart: () => ipcRenderer.invoke("creator:voice-start"),
  voiceControl: command => ipcRenderer.send("creator:voice-control", command),
  voiceFrame: pcm => ipcRenderer.send("creator:voice-frame", pcm),
  onVoice: handler => {
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on("creator:voice-event", listener);
    return () => ipcRenderer.removeListener("creator:voice-event", listener);
  },
  driveApprove: (id, allow) => ipcRenderer.invoke("creator:drive-approve", id, allow),
  setComputer: on => ipcRenderer.invoke("creator:computer", on),
  setAutoApprove: enabled => ipcRenderer.invoke("creator:auto-approve", enabled),
  forgetApprovals: () => ipcRenderer.invoke("creator:forget"),
  // Project memory: the child CLI owns the format, so the window only displays.
  memory: () => ipcRenderer.invoke("creator:memory"),
  clearMemory: workspace => ipcRenderer.invoke("creator:memory-clear", workspace),
  onSettings: handler => { const listener = (_event, payload) => handler(payload); ipcRenderer.on("creator:settings", listener); return () => ipcRenderer.removeListener("creator:settings", listener); },
  onDrive: handler => { const listener = (_event, payload) => handler(payload); ipcRenderer.on("creator:drive-event", listener); return () => ipcRenderer.removeListener("creator:drive-event", listener); },
  onDriveLog: handler => { const listener = (_event, payload) => handler(payload); ipcRenderer.on("creator:drive-log", listener); return () => ipcRenderer.removeListener("creator:drive-log", listener); },
}));
