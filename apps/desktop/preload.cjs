// Sandboxed preload: Electron is the only available require dependency.
const { contextBridge, ipcRenderer } = require("electron");

let dirty = false;
window.addEventListener("beforeunload", event => {
  if (!dirty) return;
  event.preventDefault();
  event.returnValue = "Unsaved workspace changes";
});
contextBridge.exposeInMainWorld("lubanDesktop", Object.freeze({
  windowPlatform: process.platform,
  isDsh: process.argv.includes("--luban-desktop-dsh"),
  windowAction: action => ipcRenderer.invoke("luban:windowAction", action),
  windowMenu: () => ipcRenderer.invoke("luban:windowMenu"),
  selectWindowMenu: (index, path) => ipcRenderer.invoke("luban:windowMenuSelect", index, path),
  onPetJob: listener => {
    const handler = (_event, id) => listener(id);
    ipcRenderer.on('luban:petJob', handler);
    return () => ipcRenderer.removeListener('luban:petJob', handler);
  },
  // A renderer exception is the only explanation for a window that went blank;
  // the main process owns desktop.log, so the report has to cross this bridge.
  reportRendererError: record => ipcRenderer.invoke("luban:rendererError", record),
  searchFiles: input => ipcRenderer.invoke("luban:searchFiles", input),
  gitChanges: () => ipcRenderer.invoke("luban:gitChanges"),
  gitInfo: () => ipcRenderer.invoke("luban:gitInfo"),
  gitCommit: input => ipcRenderer.invoke("luban:gitCommit", input),
  gitPush: () => ipcRenderer.invoke("luban:gitPush"),
  gitStage: input => ipcRenderer.invoke("luban:gitStage", input),
  gitDiff: input => ipcRenderer.invoke("luban:gitDiff", input),
  readFile: path => ipcRenderer.invoke("luban:readFile", path),
  onOpenRecentFile: listener => {
    const handler = (_event, path) => listener(path);
    ipcRenderer.on("luban:openRecentFile", handler);
    return () => ipcRenderer.removeListener("luban:openRecentFile", handler);
  },
  rememberRecentFile: path => ipcRenderer.invoke("luban:rememberRecentFile", path),
  saveFile: input => ipcRenderer.invoke("luban:saveFile", input),
  listFiles: () => ipcRenderer.invoke("luban:listFiles"),
  // Parsed slide decks and draw.io diagrams render inside the workbench.
  readPreview: path => ipcRenderer.invoke("luban:readPreview", path),
  exportMarkdown: input => ipcRenderer.invoke("luban:exportMarkdown", input),
  // Hand a file the preview cannot paint to the system application.
  openPath: path => ipcRenderer.invoke("luban:openPath", path),
  openExternal: url => ipcRenderer.invoke("luban:openExternal", url),
  // File-tree menu: reveal in Finder, copy the absolute path, and the three
  // mutations the tree can perform without an editor round-trip.
  revealPath: path => ipcRenderer.invoke("luban:revealPath", path),
  copyPath: path => ipcRenderer.invoke("luban:copyPath", path),
  createEntry: input => ipcRenderer.invoke("luban:createEntry", input),
  renameEntry: input => ipcRenderer.invoke("luban:renameEntry", input),
  // Duplicate and move complete the copy / cut / paste trio in the file tree.
  copyEntry: input => ipcRenderer.invoke("luban:copyEntry", input),
  moveEntry: input => ipcRenderer.invoke("luban:moveEntry", input),
  copyText: text => ipcRenderer.invoke("luban:copyText", text),
  trashEntry: path => ipcRenderer.invoke("luban:trashEntry", path),
  // Opens the folder picker in the main process, which owns workspace switching.
  openWorkspace: () => ipcRenderer.invoke("luban:openWorkspace"),
  createWorkspace: () => ipcRenderer.invoke("luban:createWorkspace"),
  // The composer's workspace dropdown: move this window onto a folder the
  // server already knows, without a folder dialog in between.
  openWorkspacePath: path => ipcRenderer.invoke("luban:openWorkspacePath", path),
  // The Creator window floats on top, so the workbench owns a switch for it.
  petVisible: () => ipcRenderer.invoke("luban:petVisible"),
  togglePet: () => ipcRenderer.invoke("luban:petToggle"),
  onPetVisibility: listener => {
    const handler = (_event, visible) => listener(visible === true);
    ipcRenderer.on("luban:petVisibility", handler);
    return () => ipcRenderer.removeListener("luban:petVisibility", handler);
  },
  // The workbench banner checks and installs here: only the main process can
  // swap the .app bundle and reopen it after the window exits.
  checkUpdate: () => ipcRenderer.invoke("luban:updateCheck"),
  installUpdate: () => ipcRenderer.invoke("luban:updateInstall"),
  // Download/install progress, so the panel that started the upgrade can say
  // what the background is doing instead of freezing on "升级中…".
  onUpdateProgress: listener => {
    if (typeof listener !== "function") throw new TypeError("Listener must be a function");
    const handler = (_event, state) => listener(state);
    ipcRenderer.on("luban:updateProgress", handler);
    return () => ipcRenderer.removeListener("luban:updateProgress", handler);
  },
  runCommand: command => ipcRenderer.invoke("luban:runCommand", command),
  stopCommand: id => ipcRenderer.invoke("luban:stopCommand", id),
  startTerminal: input => ipcRenderer.invoke("luban:startTerminal", input),
  resumeTerminalOutput: id => ipcRenderer.invoke("luban:resumeTerminalOutput", id),
  writeTerminal: input => ipcRenderer.invoke("luban:writeTerminal", input),
  resizeTerminal: input => ipcRenderer.invoke("luban:resizeTerminal", input),
  stopTerminal: id => ipcRenderer.invoke("luban:stopTerminal", id),
  setDirty: value => {
    if (typeof value !== "boolean") throw new TypeError("Dirty state must be boolean");
    dirty = value;
    // Synchronous acknowledgment prevents a menu switch racing the dirty update.
    ipcRenderer.sendSync("luban:setDirty", value);
  },
  onCommandEvent: listener => {
    if (typeof listener !== "function") throw new TypeError("Listener must be a function");
    const handler = (_event, value) => listener(value);
    ipcRenderer.on("luban:commandEvent", handler);
    return () => ipcRenderer.removeListener("luban:commandEvent", handler);
  },
}));
