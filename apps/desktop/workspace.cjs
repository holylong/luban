const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { execFile, spawn } = require("node:child_process");
const { TextDecoder } = require("node:util");
const { shellEncoding, cmdInput, outputDecoder } = require("./terminal-encoding.cjs");
const { openZip } = require("./zip.cjs");
const { readPptx, readXlsx, readDocx } = require("./office.cjs");
const { readDoc, readXls } = require("./office-legacy.cjs");
const { readDrawio, readDrawioPng } = require("./drawio.cjs");

// The editor holds the whole file in the renderer, so it stays bounded — but
// at 4 MB, past the lockfiles, logs and bundles people actually click in the
// tree. Media and terminal output have their own limits.
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_FILE_MB = MAX_FILE_BYTES / (1024 * 1024);
// A one-shot command keeps the 1 MB console cap.
const MAX_COMMAND_BYTES = 1024 * 1024;
// Bound each batch until xterm has parsed it. Small writes also cost an IPC
// message each, so a flood of short lines must yield before the byte limit.
const TERMINAL_BATCH_BYTES = 128 * 1024;
const TERMINAL_BATCH_EVENTS = 64;
const tooLarge = (limit = MAX_FILE_MB) => new Error(`File exceeds ${limit} MB limit`);
// Extensions the desktop preview can stream to <video>, <audio> and <img>.
const MEDIA_TYPES = new Map([
  [".mp4", "video/mp4"], [".m4v", "video/mp4"], [".webm", "video/webm"], [".ogv", "video/ogg"],
  [".mov", "video/quicktime"], [".mkv", "video/x-matroska"], [".avi", "video/x-msvideo"],
  [".mp3", "audio/mpeg"], [".m4a", "audio/mp4"], [".aac", "audio/aac"], [".wav", "audio/wav"],
  [".flac", "audio/flac"], [".ogg", "audio/ogg"], [".oga", "audio/ogg"], [".opus", "audio/opus"],
  [".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"], [".gif", "image/gif"],
  [".webp", "image/webp"], [".avif", "image/avif"], [".bmp", "image/bmp"], [".ico", "image/x-icon"],
  [".pdf", "application/pdf"],
]);
// Images a slide deck embeds; the preview streams them straight out of the zip.
const ARCHIVE_TYPES = new Map([
  [".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"], [".gif", "image/gif"],
  [".svg", "image/svg+xml"], [".webp", "image/webp"], [".bmp", "image/bmp"],
]);
// Office and diagram previews are parsed in the main process, so they keep a
// larger budget than text while still bounded.
const MAX_PREVIEW_BYTES = 96 * 1024 * 1024;
const MAX_PREVIEW_MB = MAX_PREVIEW_BYTES / (1024 * 1024);
const MAX_ARCHIVE_ENTRY_BYTES = 32 * 1024 * 1024;
const EXCLUDED = new Set([".git", "node_modules", "dist"]);
const revision = content => createHash("sha256").update(content).digest("hex");

function createWorkspace(root, emit = () => {}, options = {}) {
  root = fs.realpathSync(root);
  if (!fs.statSync(root).isDirectory()) throw new Error("Workspace must be a directory");
  const commands = new Map();
  const terminals = new Map();
  let disposed = false;
  const assertActive = () => { if (disposed) throw new Error("Workspace closed"); };
  function pathParts(value) {
    assertActive();
    if (typeof value !== "string" || !value || value.includes("\0") || value.includes("\\") || path.isAbsolute(value) || /^[a-z]:/i.test(value)) throw new Error("Invalid workspace path");
    const parts = value.split("/");
    if (parts.some(part => !part || part === "." || part === ".." || EXCLUDED.has(part))) throw new Error("Invalid workspace path");
    return parts;
  }
  function checkedPath(value) {
    const parts = pathParts(value);
    let target = root;
    for (const part of parts) {
      target = path.join(target, part);
      if (fs.lstatSync(target).isSymbolicLink()) throw new Error("Symlinks are not allowed");
    }
    const real = fs.realpathSync(target);
    const relative = path.relative(root, real);
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error("Path escapes workspace");
    return target;
  }
  function decode(buffer) {
    if (buffer.length > MAX_FILE_BYTES) throw tooLarge();
    // Saving rewrites bytes as UTF-8, so a UTF-16 file is refused with the reason
    // instead of being reported as binary.
    if (buffer.length >= 2 && ((buffer[0] === 0xff && buffer[1] === 0xfe) || (buffer[0] === 0xfe && buffer[1] === 0xff))) throw new Error("File is UTF-16 encoded, save it as UTF-8 first");
    if (buffer.includes(0)) throw new Error("Binary files are not supported");
    let text;
    try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer); }
    catch { throw new Error("File is not valid UTF-8"); }
    if (/[\x01-\x08\x0b\x0c\x0e-\x1f]/.test(text)) throw new Error("Binary files are not supported");
    return text;
  }
  function open(value, flags) {
    const target = checkedPath(value);
    const fd = fs.openSync(target, flags | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd);
      const current = fs.statSync(checkedPath(value));
      if (!stat.isFile() || stat.ino !== current.ino || stat.dev !== current.dev) throw new Error("File changed while opening");
      if (stat.size > MAX_FILE_BYTES) throw tooLarge();
      return fd;
    } catch (error) { fs.closeSync(fd); throw error; }
  }
  function readBuffer(fd) {
    const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = fs.readSync(fd, buffer, length, buffer.length - length, length);
      if (!count) break;
      length += count;
    }
    return buffer.subarray(0, length);
  }
  function readFile(value) {
    const fd = open(value, fs.constants.O_RDONLY);
    try {
      const buffer = readBuffer(fd);
      return { path: value, content: decode(buffer), revision: revision(buffer) };
    } finally { fs.closeSync(fd); }
  }
  function saveFile(input) {
    if (!input || typeof input.content !== "string" || typeof input.revision !== "string") throw new Error("Invalid save request");
    const buffer = Buffer.from(input.content, "utf8");
    if (decode(buffer) !== input.content) throw new Error("Invalid UTF-8 content");
    const target = checkedPath(input.path);
    // Verify through the same no-follow handle readFile uses, then replace the
    // file atomically. Overwriting in place left a torn file behind when the
    // process died mid-write; a temp file beside the target keeps rename() on
    // one filesystem and inherits the original mode.
    const fd = open(input.path, fs.constants.O_RDONLY);
    let mode;
    try {
      const before = readBuffer(fd);
      decode(before);
      if (revision(before) !== input.revision) throw new Error("Revision conflict: file changed on disk");
      mode = fs.fstatSync(fd).mode & 0o777;
    } finally { fs.closeSync(fd); }
    const temp = path.join(path.dirname(target), `.${path.basename(target)}.${randomUUID()}.tmp`);
    try {
      const out = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, mode);
      try {
        let written = 0;
        while (written < buffer.length) written += fs.writeSync(out, buffer, written, buffer.length - written, written);
        fs.fsyncSync(out);
      } finally { fs.closeSync(out); }
      fs.renameSync(temp, target);
    } catch (error) {
      try { fs.unlinkSync(temp); } catch { /* the temp file may never have been created */ }
      throw error;
    }
    return { path: input.path, content: input.content, revision: revision(buffer) };
  }
  function listFiles() {
    assertActive();
    const files = [];
    let visited = 0;
    function walk(directory, depth) {
      if (depth > 32 || visited >= 20000 || files.length >= 5000) return;
      const handle = fs.opendirSync(directory);
      try {
        let entry;
        while (visited < 20000 && files.length < 5000 && (entry = handle.readSync())) {
          visited++;
          if (EXCLUDED.has(entry.name) || entry.isSymbolicLink()) continue;
          const absolute = path.join(directory, entry.name);
          const relative = path.relative(root, absolute).split(path.sep).join("/");
          try {
            checkedPath(relative);
            if (entry.isDirectory()) walk(absolute, depth + 1);
            else if (entry.isFile()) files.push(relative);
          } catch { /* Entries may disappear or become inaccessible during a scan. */ }
        }
      } finally { handle.closeSync(); }
    }
    walk(root, 0);
    return files.sort();
  }
  function tool(binary, args, allowNoMatches = false, options = {}) {
    assertActive();
    return new Promise((resolve, reject) => execFile(binary, args, {
      cwd: root, maxBuffer: 4 * 1024 * 1024, timeout: options.timeout || 10000, windowsHide: true,
      ...(options.env ? { env: { ...process.env, ...options.env } } : {}),
    }, (error, output, stderr) => {
      if (!error || (allowNoMatches && error.code === 1 && !stderr.trim())) return resolve(output);
      if (error.code === "ENOENT") {
        const missing = new Error(`找不到 ${binary}，请安装并加入 PATH`);
        // Callers that have a fallback (search) look for this instead of parsing text.
        missing.enoent = true;
        reject(missing);
        return;
      }
      reject(new Error(stderr.trim() || error.message));
    }));
  }

  /** `*.ts`, `src/**`, `?` — the subset of ripgrep globs the filter box uses. */
  function globMatcher(glob) {
    if (!glob) return undefined;
    const escaped = glob.replace(/[.+^${}()|[\]\\]/gu, "\\$&")
      .replace(/\*\*/gu, "\u0000").replace(/\*/gu, "[^/]*").replace(/\u0000/gu, ".*").replace(/\?/gu, "[^/]");
    const pattern = new RegExp(`^${escaped}$`, "u");
    // ripgrep applies a glob without "/" to the file name at any depth, so
    // "*.ts" has to match src/a.ts as well as a.ts.
    return glob.includes("/")
      ? file => pattern.test(file)
      : file => pattern.test(file.slice(file.lastIndexOf("/") + 1));
  }

  /** The same query ripgrep would run, as a JS pattern. */
  function searchPattern(query, regex, caseSensitive) {
    const source = regex ? query : query.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    try { return new RegExp(source, caseSensitive ? "u" : "iu"); }
    catch { throw new Error("正则表达式无效"); }
  }

  /**
   * ripgrep is a separate program: a packaged app cannot assume it is installed
   * (a stock Windows has no rg at all), and telling the user to install one just
   * to search their own project is not an answer. Walk the tree with Node
   * instead — the same file set the explorer lists — under the same budgets rg
   * runs with, so a huge workspace still answers in about a second.
   */
  function nodeSearch(input) {
    const { query, glob, regex, caseSensitive } = input;
    const pattern = searchPattern(query, regex, caseSensitive);
    const filter = globMatcher(glob);
    const results = [];
    let budget = 64 * 1024 * 1024;
    let scanned = 0;
    for (const file of listFiles()) {
      if (results.length > 200 || budget <= 0 || scanned >= 5000) break;
      if (filter && !filter(file)) continue;
      scanned++;
      let content;
      try { content = fs.readFileSync(checkedPath(file)); } catch { continue; }
      if (content.length > 1024 * 1024 || content.includes(0)) continue;
      budget -= content.length;
      const lines = content.toString("utf8").split("\n");
      let perFile = 0;
      for (let index = 0; index < lines.length && perFile < 50; index++) {
        const line = lines[index].replace(/\r$/u, "");
        if (!pattern.test(line)) continue;
        results.push({ path: file, line: index + 1, text: line.trimEnd().slice(0, 500) });
        perFile++;
        if (results.length > 200) break;
      }
    }
    return { results: results.slice(0, 200), truncated: results.length > 200 };
  }

  async function searchFiles(input = {}) {
    const { query, glob, regex, caseSensitive } = input;
    if (typeof query !== "string" || !query.trim() || query.length > 500 ||
        (glob != null && (typeof glob !== "string" || glob.length > 300))) throw new Error("搜索条件无效");
    // A caller may name the binary explicitly: the app ships without ripgrep and
    // must fall back, so the fallback has to be reachable without uninstalling it.
    const binary = options.searchBinary || "rg";
    let output;
    try {
      output = await tool(binary, [
        "--no-config", "--json", "--max-count", "50", "--max-filesize", "1M", "--max-columns", "500",
        ...(glob ? ["-g", glob] : []),
        "-g", "!.git", "-g", "!node_modules", "-g", "!dist", "-g", "!.luban", ...(regex ? [] : ["-F"]), ...(caseSensitive ? ["-s"] : ["-i"]),
        "-e", query, "--", ".",
      ], true);
    } catch (error) {
      // No ripgrep on this machine: answer from Node rather than the error box.
      if (error && error.enoent) return nodeSearch({ query, glob, regex, caseSensitive });
      throw error;
    }
    const results = [];
    for (const line of output.trim().split("\n")) {
      if (!line) continue;
      const entry = JSON.parse(line);
      if (entry.type !== "match") continue;
      const relative = entry.data.path.text?.replace(/^\.[/\\]/u, "").split(path.sep).join("/");
      const text = entry.data.lines.text?.trimEnd();
      if (!relative || !text) continue;
      try { checkedPath(relative); } catch { continue; }
      results.push({ path: relative, line: entry.data.line_number, text: text.slice(0, 500) });
      if (results.length > 200) break;
    }
    return { results: results.slice(0, 200), truncated: results.length > 200 };
  }

  /** This window's folder inside the repository, "" at its root. */
  async function gitPrefix() {
    return (await tool("git", ["rev-parse", "--show-prefix"])).replace(/\r?\n$/u, "");
  }

  async function gitChanges() {
    const prefix = await gitPrefix();
    const output = await tool("git", ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--", "."]);
    return output.split("\0").filter(row => row && row.slice(3).startsWith(prefix))
      .map(row => ({ index: row[0], worktree: row[1], path: row.slice(3 + prefix.length) }));
  }

  /**
   * Branch, upstream and drift. The panel needs this to say where a push would
   * go and whether there is anything to send.
   */
  async function gitInfo() {
    await gitPrefix();
    const output = await tool("git", ["status", "--porcelain=v1", "--branch", "--untracked-files=no", "--", "."]);
    const head = (output.split("\n")[0] || "").replace(/^##\s*/u, "").trim();
    if (!head) return { branch: "", upstream: "", ahead: 0, behind: 0, detached: true };
    if (head.startsWith("No commits yet on")) {
      return { branch: head.slice("No commits yet on".length).trim(), upstream: "", ahead: 0, behind: 0, detached: false };
    }
    if (head.startsWith("HEAD (no branch)")) return { branch: "", upstream: "", ahead: 0, behind: 0, detached: true };
    const [names = "", counts = ""] = head.split(" ");
    const [branch = "", upstream = ""] = names.split("...");
    return {
      branch, upstream, detached: false,
      ahead: Number(/ahead (\d+)/u.exec(counts)?.[1] ?? 0),
      behind: Number(/behind (\d+)/u.exec(counts)?.[1] ?? 0),
    };
  }

  /**
   * `git commit` commits the whole index, so this refuses when the repository is
   * larger than this window's folder and has staged another project's files: one
   * panel must not silently ship someone else's work.
   */
  async function gitCommit(input = {}) {
    const message = typeof input.message === "string" ? input.message.trim() : "";
    if (!message) throw new Error("请填写提交信息");
    if (message.length > 4096) throw new Error("提交信息过长");
    const prefix = await gitPrefix();
    const staged = (await tool("git", ["diff", "--cached", "--name-only", "-z"]))
      .split("\0").filter(Boolean);
    if (!staged.length) throw new Error("没有已暂存的改动，请先暂存要提交的文件");
    const outside = staged.find(file => prefix && !file.startsWith(prefix));
    if (outside) throw new Error(`暂存区里还有本工作区之外的改动（${outside}），请先在命令行处理`);
    const output = await tool("git", ["commit", "-m", message]);
    // The first line is git's "[main abc1234] subject"; the rest is the file summary.
    return { output: output.trim().split("\n")[0]?.trim() || "已提交", info: await gitInfo() };
  }

  /**
   * Credentials are the one thing this cannot drive: a private remote needs a
   * key or a stored token, so the prompt is disabled and git fails fast with a
   * message instead of hanging on an invisible password question.
   */
  async function gitPush() {
    const info = await gitInfo();
    if (info.detached) throw new Error("当前不在任何分支上，无法推送");
    const options = { timeout: 120000, env: { GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "true" } };
    const output = info.upstream
      ? await tool("git", ["push"], false, options)
      : await tool("git", ["push", "-u", "origin", info.branch], false, options);
    const remote = info.upstream || `origin/${info.branch}`;
    return { output: output.trim() || `已推送 ${info.branch} 到 ${remote}`, info: await gitInfo() };
  }

  function gitStage(input = {}) {
    pathParts(input.path);
    return tool("git", ["--literal-pathspecs", ...(input.staged ? ["add"] : ["reset", "-q"]), "--", input.path]);
  }

  function gitDiff(input = {}) {
    pathParts(input.path);
    return tool("git", ["--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv",
      ...(input.staged ? ["--cached"] : []), "--", input.path]);
  }

  // A media preview streams the file through luban-media://, so the text size
  // limit does not apply; only known media extensions are exposed.
  function mediaFile(value) {
    const target = checkedPath(value);
    const stat = fs.statSync(target);
    if (!stat.isFile()) throw new Error("Not a file");
    const type = MEDIA_TYPES.get(path.extname(value).toLowerCase());
    if (!type) throw new Error("Not a media file");
    return { path: value, file: target, size: stat.size, type };
  }
  /** Which parsed preview a path needs: office documents and draw.io diagrams
   *  are binary or XML, so the text editor cannot show them. */
  function previewKind(value) {
    const lower = String(value).toLowerCase();
    if (lower.endsWith(".drawio.png")) return "diagram-png";
    if (lower.endsWith(".drawio.svg") || lower.endsWith(".drawio.xml")) return "diagram";
    const extension = path.extname(lower);
    if (extension === ".drawio" || extension === ".dio") return "diagram";
    if (extension === ".pptx" || extension === ".pptm" || extension === ".ppsx") return "slides";
    if (extension === ".docx" || extension === ".docm" || extension === ".doc") return "word";
    if (extension === ".xlsx" || extension === ".xlsm" || extension === ".xltx" || extension === ".xls") return "sheet";
    return undefined;
  }
  function readPreview(value) {
    const kind = previewKind(value);
    if (!kind) throw new Error("这个文件没有预览");
    const target = checkedPath(value);
    const stat = fs.statSync(target);
    if (!stat.isFile()) throw new Error("Not a file");
    if (stat.size > MAX_PREVIEW_BYTES) throw new Error(`File exceeds ${MAX_PREVIEW_MB} MB preview limit`);
    const buffer = fs.readFileSync(target);
    const extension = path.extname(String(value).toLowerCase());
    if (kind === "slides") return { ...readPptx(buffer), path: value };
    if (kind === "word") return { ...(extension === ".doc" ? readDoc(buffer) : readDocx(buffer)), path: value };
    if (kind === "sheet") return { ...(extension === ".xls" ? readXls(buffer) : readXlsx(buffer)), path: value };
    if (kind === "diagram-png") return { ...readDrawioPng(buffer), path: value };
    return { ...readDrawio(buffer.toString("utf8")), path: value };
  }
  /** One image entry inside a workspace archive (a pptx), streamed to the
   *  preview without unpacking anything onto disk. */
  function archiveEntry(value, entryName) {
    if (typeof entryName !== "string" || !entryName || entryName.length > 512 || entryName.includes("\0")) throw new Error("Invalid archive entry");
    const type = ARCHIVE_TYPES.get(path.extname(entryName).toLowerCase());
    if (!type) throw new Error("Not an image entry");
    const target = checkedPath(value);
    const stat = fs.statSync(target);
    if (!stat.isFile()) throw new Error("Not a file");
    if (stat.size > MAX_PREVIEW_BYTES) throw tooLarge(MAX_PREVIEW_MB);
    const bytes = openZip(fs.readFileSync(target)).read(entryName);
    if (!bytes) throw new Error("Archive entry not found");
    if (bytes.length > MAX_ARCHIVE_ENTRY_BYTES) throw tooLarge(MAX_ARCHIVE_ENTRY_BYTES / (1024 * 1024));
    return { path: `${value}!${entryName}`, bytes, size: bytes.length, type };
  }
  /** Resolve a workspace path for the OS opener, keeping the same containment
   *  checks as the editor. */
  function absolutePath(value) {
    return checkedPath(value);
  }
  /** A path that may not exist yet: the parent must be inside the workspace and
   *  the new name must survive the same checks as an existing entry. */
  function resolveNew(value) {
    assertActive();
    if (typeof value !== "string" || !value || value.includes("\0") || value.includes("\\") || path.isAbsolute(value) || /^[a-z]:/i.test(value)) throw new Error("Invalid workspace path");
    const parts = value.split("/");
    const name = parts.pop();
    if (!name || name === "." || name === ".." || EXCLUDED.has(name)) throw new Error("Invalid workspace path");
    const parent = parts.length ? checkedPath(parts.join("/")) : root;
    if (!fs.lstatSync(parent).isDirectory()) throw new Error("Parent is not a directory");
    return path.join(parent, name);
  }
  /** Create one empty file or folder; the tree refreshes from its poll. */
  function createEntry(input = {}) {
    const target = resolveNew(input.path);
    const kind = input.kind === "dir" ? "dir" : "file";
    if (fs.existsSync(target)) throw new Error("A file or folder with that name already exists");
    if (kind === "dir") fs.mkdirSync(target);
    else fs.writeFileSync(target, "", { flag: "wx" });
    return { path: input.path, kind };
  }
  /** Rename in place. Moving between folders would leave the editor pointing at
   *  a path that no longer exists, so a cross-folder request is refused. */
  function renameEntry(input = {}) {
    const source = checkedPath(input.from);
    const target = resolveNew(input.to);
    if (path.dirname(target) !== path.dirname(source)) throw new Error("Rename must stay in the same folder");
    if (fs.existsSync(target)) throw new Error("A file or folder with that name already exists");
    fs.renameSync(source, target);
    return { from: input.from, to: input.to };
  }
  /** Duplicate a file or folder: the 「复制副本」 action and the copy half of
   *  paste. The destination is a fresh path, so an existing entry there is a
   *  conflict instead of a silent overwrite. */
  function copyEntry(input = {}) {
    const source = checkedPath(input.from);
    const target = resolveNew(input.to);
    if (!fs.existsSync(source)) throw new Error("No such file or folder");
    if (fs.existsSync(target)) throw new Error("A file or folder with that name already exists");
    return fs.promises.cp(source, target, { recursive: true, errorOnExist: true, force: false })
      .then(() => ({ from: input.from, to: input.to }));
  }
  /** Move an entry into a folder (paste after cut). A folder moved into its own
   *  descendant would make the tree recurse, so that is refused. */
  function moveEntry(input = {}) {
    assertActive();
    const source = checkedPath(input.from);
    const into = input.into === "" || input.into === undefined ? root : checkedPath(input.into);
    if (!fs.lstatSync(into).isDirectory()) throw new Error("Target is not a directory");
    if (path.dirname(source) === into) return { from: input.from, to: input.from };
    const target = path.join(into, path.basename(source));
    if (target.startsWith(source + path.sep)) throw new Error("Cannot move a folder into itself");
    if (fs.existsSync(target)) throw new Error("A file or folder with that name already exists");
    fs.renameSync(source, target);
    return { from: input.from, to: path.relative(root, target).split(path.sep).join("/") };
  }
  function kill(child, signal) {
    if (!child.pid) return;
    try {
      if (process.platform === "win32") {
        spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => {});
      } else process.kill(-child.pid, signal);
    } catch (error) { if (error.code !== "ESRCH") throw error; }
  }
  function stopCommand(id) {
    assertActive();
    if (typeof id !== "string") throw new Error("Invalid command id");
    const record = commands.get(id);
    if (!record || record.stopping) return;
    record.stopping = true;
    kill(record.child, "SIGTERM");
    record.timer = setTimeout(() => kill(record.child, "SIGKILL"), 500);
    record.timer.unref();
  }
  function runCommand(command) {
    assertActive();
    if (typeof command !== "string" || !command.trim() || command.length > 8192 || command.includes("\0")) throw new Error("Invalid command");
    if (commands.size >= (options.maxCommands || 3)) throw new Error("Too many concurrent commands");
    const id = randomUUID();
    const child = spawn(command, { shell: true, cwd: root, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const record = { child, bytes: 0, stopping: false, timer: undefined };
    commands.set(id, record);
    const limit = options.maxOutputBytes || MAX_COMMAND_BYTES;
    const encoding = shellEncoding();
    const output = text => {
      if (!disposed && text) emit({ id, kind: "output", text });
    };
    for (const pipe of [child.stdout, child.stderr]) {
      const decoder = outputDecoder(encoding);
      pipe.on("data", chunk => {
        if (disposed || record.bytes >= limit) return;
        const data = chunk.subarray(0, limit - record.bytes);
        record.bytes += data.length;
        output(decoder.write(data));
        if (record.bytes >= limit) stopCommand(id);
      });
      pipe.on("end", () => {
        if (record.bytes < limit) output(decoder.end());
      });
    }
    child.on("error", error => { if (!disposed) emit({ id, kind: "output", text: error.message }); });
    child.on("close", (code, signal) => {
      // The shell may exit before its descendants; always clean up the group.
      kill(child, "SIGKILL");
      clearTimeout(record.timer);
      commands.delete(id);
      if (!disposed) emit({ id, kind: "exit", text: signal ? `Signal ${signal}` : `Exit ${code}` });
    });
    return { id };
  }
  // A terminal needs a pty for prompts, colours and `cd`, which Node cannot
  // allocate. A small Python bridge owns the pty and zero-copy-filters bytes;
  // `script` is the fallback, and a plain pipe is the last resort.
  const PTY_BRIDGE = String.raw`
import os, pty, sys, select, signal
import fcntl, termios, struct
cols, rows, shell = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3]
pid, fd = pty.fork()
if pid == 0:
    try:
        os.execvp(shell, [shell, "-il"])
    except OSError:
        os._exit(127)
def setsize(c, r):
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
    except OSError:
        pass
setsize(cols, rows)
# fd 3 carries "resize COLS ROWS" lines, so the shell follows the panel without
# a restart. It is optional: older launchers only hand us the three stdio pipes.
try:
    control = os.fdopen(3, "r")
except OSError:
    control = None
try:
    while True:
        ready, _, _ = select.select([0, fd] + ([3] if control else []), [], [])
        if control is not None and 3 in ready:
            line = control.readline()
            if not line:
                control = None
            else:
                parts = line.split()
                if len(parts) == 3 and parts[0] == "resize":
                    try:
                        setsize(int(parts[1]), int(parts[2]))
                    except ValueError:
                        pass
        if 0 in ready:
            data = os.read(0, 65536)
            if not data:
                break
            os.write(fd, data)
        if fd in ready:
            try:
                data = os.read(fd, 65536)
            except OSError:
                break
            if not data:
                break
            os.write(1, data)
except (KeyboardInterrupt, OSError):
    pass
finally:
    try:
        os.kill(pid, signal.SIGHUP)
    except OSError:
        pass
`;
  function resolvePython() {
    return ["/usr/bin/python3", "/usr/local/bin/python3", "/opt/homebrew/bin/python3", "/usr/bin/python"].find(candidate => fs.existsSync(candidate));
  }
  function terminalSize(value, fallback, min, max) {
    const size = Number(value);
    if (!Number.isFinite(size)) return fallback;
    return Math.min(max, Math.max(min, Math.round(size)));
  }
  function resolveShell() {
    if (process.platform === "win32") return process.env.ComSpec || "cmd.exe";
    const candidate = process.env.SHELL;
    if (candidate && path.isAbsolute(candidate) && fs.existsSync(candidate)) return candidate;
    return "/bin/sh";
  }
  function terminalLaunch(cols, rows) {
    const shell = resolveShell();
    if (process.platform !== "win32") {
      const python = resolvePython();
      if (python) return { command: python, args: ["-c", PTY_BRIDGE, String(cols), String(rows), shell], pty: true, shell, control: true };
      const script = ["/usr/bin/script", "/bin/script"].find(candidate => fs.existsSync(candidate));
      if (script) {
        const boot = `stty rows ${rows} cols ${cols} 2>/dev/null; exec '${shell.replaceAll("'", "'\\''")}' -il`;
        const args = process.platform === "darwin"
          ? ["-q", "/dev/null", "/bin/sh", "-c", boot]
          : ["-q", "-f", "-e", "-c", boot, "/dev/null"];
        return { command: script, args, pty: true, shell };
      }
    }
    return { command: shell, args: [], pty: false, shell };
  }
  function startTerminal(input = {}) {
    assertActive();
    const maxTerminals = options.maxTerminals ?? 8;
    if (terminals.size >= maxTerminals) throw new Error(`最多可同时运行 ${maxTerminals} 个终端`);
    const cols = terminalSize(input.cols, 100, 20, 400);
    const rows = terminalSize(input.rows, 30, 5, 200);
    const launch = terminalLaunch(cols, rows);
    const id = randomUUID();
    const child = spawn(launch.command, launch.args, {
      cwd: root,
      // GUI launches usually inherit no COLORTERM. TERM alone makes luban
      // quantize all theme colours to 256, even though xterm.js supports RGB.
      // Advertise capabilities, not FORCE_COLOR: explicit user settings win.
      env: {
        ...process.env, TERM: "xterm-256color", COLUMNS: String(cols), LINES: String(rows),
        ...(launch.pty ? { COLORTERM: "truecolor", TERM_PROGRAM: "luban" } : {}),
      },
      detached: process.platform !== "win32",
      // fd 3 is the resize channel; only the pty bridge understands it.
      stdio: launch.control ? ["pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const control = launch.control ? child.stdio[3] : null;
    control?.on("error", () => {});
    const encoding = shellEncoding(launch.shell);
    const cmd = process.platform === "win32" && /^cmd(?:\.exe)?$/iu.test(path.basename(launch.shell));
    terminals.set(id, { child, pty: launch.pty, control, cols, rows, cmd, encoding });
    const flowControl = input.flowControl === true;
    const pauseOutput = () => {
      child.stdout.pause();
      child.stderr.pause();
    };
    // Wait for the renderer to learn the id before sending the first prompt.
    if (flowControl) pauseOutput();
    let batchBytes = 0;
    let batchEvents = 0;
    const output = text => {
      if (!text || disposed || !terminals.has(id)) return;
      if (flowControl) {
        batchBytes += Buffer.byteLength(text);
        batchEvents += 1;
      }
      const paused = batchBytes >= TERMINAL_BATCH_BYTES || batchEvents >= TERMINAL_BATCH_EVENTS;
      if (paused) {
        pauseOutput();
        batchBytes = 0;
        batchEvents = 0;
      }
      emit({ id, kind: "output", terminal: true, text, paused });
    };
    // Don't let a partial character on one pipe consume bytes from the other.
    for (const pipe of [child.stdout, child.stderr]) {
      const decoder = outputDecoder(encoding);
      pipe.on("data", chunk => output(decoder.write(chunk)));
      pipe.on("end", () => output(decoder.end()));
    }
    // A shell may exit while a write is still in flight.
    child.stdin.on("error", () => {});
    child.on("error", error => {
      terminals.delete(id);
      if (!disposed) emit({ id, kind: "output", terminal: true, text: `\r\n${error.message}\r\n` });
    });
    child.on("close", (code, signal) => {
      kill(child, "SIGKILL");
      terminals.delete(id);
      if (!disposed) emit({ id, kind: "exit", terminal: true, text: signal ? `Signal ${signal}` : `Exit ${code}` });
    });
    return { id, pty: launch.pty, cols, rows, shell: launch.shell };
  }
  function resumeTerminalOutput(id) {
    // A write callback can arrive after the tab was closed or restarted.
    const record = terminals.get(id);
    if (!record) return;
    record.child.stdout.resume();
    record.child.stderr.resume();
  }
  function writeTerminal(input) {
    assertActive();
    if (!input || typeof input.id !== "string" || typeof input.data !== "string") throw new Error("Invalid terminal input");
    if (input.data.length > 65536) throw new Error("Terminal input is too large");
    const record = terminals.get(input.id);
    if (!record) throw new Error("Terminal is not running");
    record.child.stdin.write(record.cmd ? cmdInput(input.data, record.encoding) : input.data);
    return { ok: true };
  }
  /** Match the pty to the panel after a drag or window resize. */
  function resizeTerminal(input) {
    assertActive();
    const cols = terminalSize(input?.cols, 0, 20, 400);
    const rows = terminalSize(input?.rows, 0, 5, 200);
    const record = terminals.get(input?.id);
    if (!record) throw new Error("Terminal is not running");
    if (!record.control) return { ok: true, resized: false };
    record.control.write(`resize ${cols} ${rows}\n`);
    record.cols = cols;
    record.rows = rows;
    return { ok: true, resized: true };
  }
  function stopTerminal(id) {
    if (disposed || typeof id !== "string") return { ok: true };
    const record = terminals.get(id);
    if (!record) return { ok: true };
    resumeTerminalOutput(id);
    terminals.delete(id);
    kill(record.child, "SIGHUP");
    const timer = setTimeout(() => kill(record.child, "SIGKILL"), 400);
    timer.unref?.();
    return { ok: true };
  }
  function dispose() {
    if (disposed) return;
    for (const record of commands.values()) { clearTimeout(record.timer); kill(record.child, "SIGKILL"); }
    for (const [id, record] of terminals) {
      resumeTerminalOutput(id);
      kill(record.child, "SIGKILL");
    }
    terminals.clear();
    disposed = true;
  }
  return {
    readFile, saveFile, mediaFile, listFiles, searchFiles, gitChanges, gitInfo, gitCommit, gitPush, gitDiff, gitStage, readPreview, archiveEntry, absolutePath, createEntry, renameEntry, copyEntry, moveEntry, runCommand, stopCommand,
    startTerminal, resumeTerminalOutput, writeTerminal, resizeTerminal, stopTerminal, dispose,
  };
}

module.exports = { createWorkspace, MAX_FILE_BYTES };
