import type { DriveEvent } from "./drive-events.js";

/** A projection for the local heads-up display and voice. No raw text, paths,
 * tool output or model reasoning crosses into either through this channel. */
export interface LiveProgress {
  type: "progress";
  started: number;
  desktop: boolean;
  desktopItems?: { initial: number; current: number };
  phase: string;
  trail: string[];
  state: "preparing" | "working" | "waiting" | "returned" | "failed" | "ended" | "interrupted";
  passed: number;
  failed: number;
}

export function desktopRequest(text: string): boolean {
  const value = text.replace(/[\s，、]/gu, "");
  if (/如何|怎么|教程|举例|比如|如果|提醒|定时|每天|后台|静默|壁纸|远程桌面|虚拟桌面|整理软件|整理工具|只.{0,3}(?:方案|建议)|don't|do not|how to|remind|schedule/iu.test(text)) return false;
  if (/(?:不要|不用|别|无需).{0,8}(?:整理|收拾|清理|归类|分类|归档|打开|显示)/u.test(value)) return false;
  return /^(?:请|你|现在|马上|麻烦|帮我|给我|可以|能不能|能否|来|把|将|先|一下|我的|电脑|本机|这台|在)*(?:(?:整理|收拾|清理|归类|分类|归档).{0,12}桌面|桌面.{0,36}(?:整理|收拾|清理|归类|分类|归档|移到|移入|放到|挪到))/u.test(value)
    || /^(?:please\s+)?(?:organi[sz]e|tidy(?: up)?|clean up|sort)\s+(?:the |my )?desktop\b/iu.test(text.trim());
}

// These labels describe an operation, never a permission or an execution result.
function stageOf(event: Extract<DriveEvent, { type: "tool" }>, desktop: boolean, changed: boolean): string {
  const { name, args } = event;
  const read = changed ? "核对文件" : desktop ? "查看桌面" : "查看文件";
  switch (name) {
    case "read_file": case "read_files": case "list_dir": case "glob_files": case "grep_files": case "git_context": return read;
    case "edit_file": case "apply_patch": case "write_file": return "更新文件";
    case "web_fetch": case "web_search": return "查找资料";
    case "read_image": case "attach_image": return "查看图片";
    case "render_html": return "检查页面";
    case "schedule": return "安排任务";
    case "remember": return "记录信息";
    case "get_background_task": return "查看运行结果";
    case "computer":
      return ["windows", "screenshot", "cursor", "status"].includes(String(args.action)) ? "查看屏幕" : "操作屏幕";
    case "bash": {
      const cmd = String(args.command ?? args.script ?? "").slice(0, 12000);
      if (/\b(?:move-item|move|mv|rename-item|ren|shutil\.move|renameSync|os\.rename)\b/iu.test(cmd)) return desktop ? "整理桌面文件" : "移动或重命名文件";
      if (/\b(?:mkdir|new-item|copy-item|copy|cp|writeFileSync|set-content|out-file)\b/iu.test(cmd)) return "更新文件";
      if (/\b(?:test-path|pytest|vitest|jest|tsc|test|check|lint|build)\b/iu.test(cmd)) return "检查结果";
      if (/\b(?:get-childitem|get-content|get-item|ls|dir|find|rg|cat|gci|listdir|readdirSync|scandir)\b/iu.test(cmd)) return read;
      return "执行命令";
    }
    default: return "调用工具";
  }
}

/** One instance per interactive turn. Calls can finish out of order. */
export class TurnProgress {
  private readonly active = new Map<string, string>();
  private readonly approvals = new Set<string>();
  private changed = false;
  readonly view: LiveProgress;

  constructor(text: string) {
    this.view = {
      type: "progress", started: Date.now(), desktop: desktopRequest(text),
      phase: "准备中", trail: [], state: "preparing", passed: 0, failed: 0,
    };
  }

  update(event: DriveEvent | { type: "exit" }): boolean {
    const view = this.view;
    switch (event.type) {
      case "tool": {
        const phase = stageOf(event, view.desktop, this.changed);
        this.active.set(event.id, phase);
        if (view.trail.at(-1) !== phase) view.trail = [...view.trail, phase].slice(-3);
        view.phase = phase;
        view.state = "working";
        break;
      }
      case "approval":
        this.approvals.add(event.id);
        break;
      case "approval-settled":
        if (!this.approvals.delete(event.id)) return false;
        view.state = event.allow ? "working" : "failed";
        break;
      case "tool-result": {
        const phase = this.active.get(event.id);
        if (!phase) return false;
        this.active.delete(event.id);
        if (event.ok) {
          view.passed++;
          if (["更新文件", "整理桌面文件", "移动或重命名文件"].includes(phase)) this.changed = true;
        } else view.failed++;
        view.phase = Array.from(this.active.values()).at(-1) ?? phase;
        view.state = this.active.size ? "working" : event.ok ? "returned" : "failed";
        break;
      }
      case "exit": case "turn-end":
        view.state = event.type === "turn-end" && event.ok ? "ended" : "interrupted";
        return true;
      default: return false;
    }
    if (this.approvals.size) view.state = "waiting";
    return true;
  }
}
