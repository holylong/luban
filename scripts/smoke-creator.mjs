#!/usr/bin/env node
/**
 * 造物主 window smoke test.
 *
 * Electron cannot run headless, but it can render offscreen and hand back a
 * PNG. This seeds a throwaway LUBAN_HOME with the three states the window has to
 * draw (queued with a repeat interval, running, finished with a result), asks the
 * real app to screenshot itself with `--smoke`, and checks the pixels are not blank.
 *
 * Usage: npm run build && npm run smoke:creator
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const home = mkdtempSync(join(tmpdir(), "luban-creator-"));
const tasks = join(home, "bot", "tasks");
const shot = join(home, "creator.png");
const now = Date.now();

const seed = [
  {
    id: "11111111-1111-4111-8111-111111111111",
    prompt: "检查禅道上本周新增的 bug，把能复现的整理成一份清单发给我",
    status: "running",
    every: 6 * 3600_000,
    startedAt: now - 90_000,
  },
  {
    id: "22222222-2222-4222-8222-222222222222",
    prompt: "扫描 GitLab 上 luban 仓库的新提交，有变更就打 tag 并写 release notes",
    status: "completed",
    every: 3600_000,
    finishedAt: now - 600_000,
    result: "## 结论\n\n**本次发布**：`v2.4.4` 已打上并附带说明。\n\n**改了什么**：\n\n- 回复排版改为按小节渲染\n- 修复手机端无法接答终端提问\n",
  },
  {
    id: "33333333-3333-4333-8333-333333333333",
    prompt: "每晚 23:00 汇总今天的工作区改动，写成日报",
    status: "queued",
    every: 86_400_000,
    // Tonight at 23:00, so the schedule label reads 每天 23:00 like the prompt says.
    at: (() => { const tonight = new Date(now); tonight.setHours(23, 0, 0, 0); return tonight.getTime() > now ? tonight.getTime() : tonight.getTime() + 86_400_000; })(),
  },
  {
    id: "44444444-4444-4444-8444-444444444444",
    prompt: "5 分钟后提醒我下班",
    status: "queued",
    at: now + 5 * 60_000,
  },
];

for (const task of seed) {
  const directory = join(tasks, task.id);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(join(directory, "request.json"), JSON.stringify({
    id: task.id, prompt: task.prompt, workspace: join(home, "workspace"), at: task.at ?? now - 900_000,
    every: task.every, timeout: 900_000,
  }, null, 2));
  writeFileSync(join(directory, "state.json"), JSON.stringify({
    status: task.status, nextAt: task.at ?? now, startedAt: task.startedAt,
    finishedAt: task.finishedAt, result: task.result,
  }, null, 2));
}
mkdirSync(join(home, "workspace"), { recursive: true });

// Cross-run memory for the 记忆 drawer: written through the real writer in
// dist/core/memory.js, so the smoke proves the same Markdown a task would leave.
// A hand-written fixture would agree with the window and disagree with the code.
const { rememberFact, noteRun } = await import(pathToFileURL(join(repo, "dist", "core", "memory.js")).href);
const workspace = join(home, "workspace");
const startedAt = now - 3600_000;
await rememberFact(home, workspace, "禅道 bug 项目的 id 是 42", startedAt);
await rememberFact(home, workspace, "用户偏好 pnpm，不要用 npm", startedAt + 60_000);
await noteRun(home, workspace, "扫了本周新增 bug，找到 3 个。", startedAt + 120_000);
await noteRun(home, workspace, "整理了文档里的过期截图。", startedAt + 180_000);

// Legacy settings may contain all three live grants. None may survive a relaunch.
writeFileSync(join(home, "creator.json"), JSON.stringify({ computer: true, autoApprove: true, allowed: ["computer", "bash"] }, null, 2));

// The finished task's detail page lists each run, not only the last one.
// The transcript that finished job left behind, written by the real SessionStore:
// 任务详情 re-opens it for 继续对话, so a hand-written fixture would prove only that
// this script and the window agree with each other.
const { SessionStore } = await import(pathToFileURL(join(repo, "dist", "core", "session-store.js")).href);
const store = new SessionStore(home);
const transcript = store.create("", workspace, "agent", "test/model", [
  { role: "system", content: "base" },
  { role: "user", content: "扫描 GitLab 上 luban 仓库的新提交，有变更就打 tag 并写 release notes" },
  { role: "assistant", content: "扫到 4 个新提交，已打 tag v2.4.3 并写了说明。" },
  { role: "user", content: "第 3 个提交的说明写清楚点" },
  { role: "assistant", content: "改好了：v2.4.3 的说明里补上了登录超时修复的来龙去脉。" },
]);
await store.save(transcript);

const runs = [
  { from: now - 3 * 3600_000, to: now - 3 * 3600_000 + 240_000, status: "completed", nextAt: now - 2 * 3600_000,
    usage: { input: 41_000, output: 3_200, calls: 7 },
    result: "## 结论\n\n扫到 4 个新提交，其中一个修复了登录超时。已打 tag `v2.4.3`。" },
  { from: now - 2 * 3600_000 - 60_000, to: now - 2 * 3600_000 + 180_000, status: "failed", nextAt: now - 3600_000,
    usage: { input: 12_000, output: 400, calls: 2 },
    session: transcript.id,
    result: "推送失败：远端返回 403，需要检查 token 权限。" },
];
writeFileSync(join(tasks, "22222222-2222-4222-8222-222222222222", "runs.jsonl"),
  runs.map(row => JSON.stringify(row)).join("\n") + "\n");

const electron = join(repo, "node_modules", "electron", "cli.js");
const child = spawn(process.execPath, [electron, join(repo, "apps", "creator"), "--smoke", shot], {
  env: {
    ...process.env, LUBAN_HOME: home, LUBAN_NO_UPDATE_CHECK: "1", CREATOR_SMOKE_QUEUE: "1", CREATOR_SMOKE_APPROVALS: "1",
    CREATOR_SMOKE_DRIVE: "", CREATOR_SMOKE_UI: "",
    CREATOR_SMOKE_MEMORY: "1", CREATOR_SMOKE_TASK: "扫描 GitLab 上 luban 仓库的新提交",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
child.stdout.on("data", chunk => { log += chunk; });
child.stderr.on("data", chunk => { log += chunk; });

const code = await new Promise(resolve => child.on("exit", resolve));
if (code !== 0) {
  console.error(log.trim().split("\n").slice(-12).join("\n"));
  console.error(`造物主退出码 ${code}`);
  rmSync(home, { recursive: true, force: true });
  process.exit(1);
}
if (!statSync(shot).size) {
  console.error("截图是空的");
  process.exit(1);
}
const png = readFileSync(shot);
// A blank window compresses to almost nothing; a drawn one does not.
if (png.length < 12_000) {
  console.error(`截图疑似空白：${png.length} 字节`);
  process.exit(1);
}
// Startup opens 对话; the queue only appears after navigating to 任务记录.
const text = readFileSync(shot.replace(/\.png$/u, ".txt"), "utf8");
for (const needle of ["Creator", "任务记录", "电脑操控已关闭", "发送后启动会话"]) {
  if (!text.includes(needle)) throw new Error(`初始对话页没有「${needle}」`);
}
const initial = JSON.parse(readFileSync(shot.replace(/\.png$/u, ".rects.json"), "utf8"));
if (!initial.composer || !initial.send || initial.queue || initial.timeControls) {
  throw new Error(`启动时应显示对话输入框，而不是任务列表或排期表单：${JSON.stringify(initial)}`);
}
/** @type {{active: boolean, title: string, width: number, rows: Array<{prompt: string, status: string, meta: string}>}} */
const queue = JSON.parse(readFileSync(shot.replace(/\.png$/u, "-queue.json"), "utf8"));
if (!queue.active || queue.title !== "任务记录" || !(queue.width >= 320) || queue.rows.length !== 3) {
  throw new Error(`进行中的任务列表不完整：${JSON.stringify(queue)}`);
}
for (const { task, schedule } of [
  { task: seed[0], schedule: "每 6 小时" },
  { task: seed[2], schedule: "每天 23:00" },
  { task: seed[3], schedule: "一次 · " },
]) {
  const row = queue.rows.find(item => item.prompt === task.prompt);
  if (!row?.status.split(" ").includes(task.status) || !row.meta.includes(schedule)) {
    throw new Error(`任务或排期有误：${task.prompt}，期望 ${schedule}，实际 ${JSON.stringify(row)}`);
  }
}
console.log(`  queue: ${queue.rows.length} scheduled/running tasks verified`);
// Neither the UI nor the main process may restore old control privileges.
const approvalsJson = shot.replace(/\.png$/u, "-approvals.json");
if (existsSync(approvalsJson)) {
  const approvals = JSON.parse(readFileSync(approvalsJson, "utf8"));
  if (!approvals.selected || text.includes("电脑操控已开启") || text.includes("自动执行中") ||
      approvals.computer !== false || approvals.autoApprove !== false ||
      approvals.grants !== 0 || approvals.remembered || approvals.forget) {
    console.error(`重启后沿用了旧授权：${JSON.stringify(approvals)}`);
    process.exit(1);
  }
  console.log("  approvals: ignored old computer, auto-execution and tool grants");
} else {
  console.error("授权 页没有渲染出截图");
  process.exit(1);
}
// 记忆 has to show the facts the model kept and a journal line per run, with a
// clear button that reaches the file rather than only the React tree.
const memoryJson = shot.replace(/\.png$/u, "-memory.json");
if (existsSync(memoryJson)) {
  const memory = JSON.parse(readFileSync(memoryJson, "utf8"));
  if (memory.title !== "项目记忆") {
    console.error(`记忆 抽屉标题不对：${JSON.stringify(memory.title)}`);
    process.exit(1);
  }
  const shown = `${memory.projects.join(" ")} ${memory.rows.join(" ")}`;
  for (const needle of ["禅道 bug 项目的 id 是 42", "用户偏好 pnpm", "扫了本周新增 bug", "整理了文档"]) {
    if (!shown.includes(needle)) {
      console.error(`记忆 抽屉里没有「${needle}」：\n${JSON.stringify(memory, null, 2).slice(0, 700)}`);
      process.exit(1);
    }
  }
  if (!memory.clear.join(" ").includes("清除")) {
    console.error(`记忆 抽屉没有清除入口：${JSON.stringify(memory.clear)}`);
    process.exit(1);
  }
  if (!memory.drawer || memory.drawer.w < 320) {
    console.error(`记忆 抽屉没有展开：${JSON.stringify(memory.drawer)}`);
    process.exit(1);
  }
  console.log(`  memory: ${memory.rows.length} rows in ${memory.projects.length} project(s), w=${memory.drawer.w}`);
} else {
  console.error("记忆 抽屉没有渲染出截图");
  process.exit(1);
}

// 任务详情: opening a finished row has to land on the conversation it left behind
// and on a form that can reword it. A pane that renders but resumes nothing is
// exactly the dead end this replaced.
const taskJson = shot.replace(/\.png$/u, "-task.json");
if (!existsSync(taskJson)) {
  console.error("任务详情 没有渲染出截图");
  process.exit(1);
}
const task = JSON.parse(readFileSync(taskJson, "utf8"));
const wanted = "扫描 GitLab 上 luban 仓库的新提交";
if (task.opened?.error) {
  console.error(`打不开任务详情：${task.opened.error}`);
  process.exit(1);
}
if (!task.detail.title.includes(wanted) || !task.detail.prompt.includes(wanted)) {
  console.error(`任务详情没有载入任务内容：${JSON.stringify(task.detail)}`);
  process.exit(1);
}
if (!task.opened.meta.includes("2 次执行") || task.detail.runs.length !== runs.length ||
    !task.detail.runs[0].includes("远端返回 403") || !task.detail.runs[1].includes("v2.4.3")) {
  throw new Error(`任务的执行记录应按最新在前显示：${JSON.stringify(task.detail.runs)}`);
}
// History is loaded locally and only passed to the drive child when the
// person actually sends a message. Mere inspection must not launch it.
if (task.running !== false || task.session !== transcript.id) {
  console.error(`载入历史时意外启动了会话或载入了错误记录：running=${task.running} session=${task.session} 期望 ${transcript.id}`);
  process.exit(1);
}
const said = task.detail.rows.join(" ");
for (const needle of ["扫到 4 个新提交", "登录超时修复的来龙去脉"]) {
  if (!said.includes(needle)) {
    console.error(`任务详情没有画出历史对话「${needle}」：${said.slice(0, 300)}`);
    process.exit(1);
  }
}
if (!task.detail.note.includes("已载入上次对话")) {
  console.error(`任务详情没有说明这是接着哪段对话：${JSON.stringify(task.detail.note)}`);
  process.exit(1);
}
// 改任务内容 goes through the CLI that owns the format, and the row underneath
// changes without a relaunch.
if (task.edited?.error || !task.stored.includes("只列能复现的")) {
  console.error(`保存修改没有落到队列：${JSON.stringify({ edited: task.edited, stored: task.stored })}`);
  process.exit(1);
}
if (!task.detail.edit || task.detail.edit.h < 120 || !task.detail.chat || task.detail.chat.h < 160) {
  console.error(`任务详情两栏没有铺开：${JSON.stringify({ edit: task.detail.edit, chat: task.detail.chat })}`);
  process.exit(1);
}
if (task.detail.sendDisabled !== true) {
  console.error("空输入框的发送键是可点的：这会让「继续对话」发出一句空话");
  process.exit(1);
}
console.log(`task detail ok: ${task.detail.runs.length} 次执行, 历史 ${task.detail.rows.length} 条, 保存后「${task.stored}」`);
console.log(`creator window ok: ${shot} (${png.length} bytes, ${seed.length} tasks verified)`);
console.log(`  window text: ${text.split("\n").filter(Boolean).join(" | ").slice(0, 220)}`);
