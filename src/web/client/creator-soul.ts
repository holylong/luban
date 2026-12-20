import type { DriveFrame } from "./creator";
import type { DriveInput } from "../../core/drive-events";
import type { LiveProgress } from "../../core/drive-progress";
import { captureFrame, VoiceAudio } from "./creator-audio";

type VoiceEvent =
  | { type: "start" | "stop" | "ready" | "wake" | "silence" | "recognizing" }
  | { type: "heard"; text: string }
  | { type: "audio"; id: number; audio: Uint8Array }
  | { type: "spoken"; id: number }
  | { type: "error" | "failed"; message: string };

export interface VoiceBridge {
  show(): void;
  voiceConfig(key?: string, startup?: boolean): Promise<{ configured: boolean; startup: boolean; autoStart: boolean }>;
  voiceStart(): Promise<void>;
  voiceControl(command: { type: "arm"; listen: boolean } | { type: "speak"; id: number; text: string } | { type: "stop" }): void;
  voiceFrame(pcm: Uint8Array): void;
  onVoice(handler: (event: VoiceEvent) => void): () => void;
  onDrive(handler: (event: DriveFrame) => void): () => void;
  driveApprove(id: string, allow: boolean): Promise<boolean>;
}
export type VoiceState = { phase: "off" | "starting" | "idle" | "listening" | "recognizing" | "camera" | "thinking" | "speaking" | "confirm"; note?: string };
export interface VoiceActions {
  busy: boolean;
  vision: boolean;
  autoApprove: boolean;
  setAutoApprove(enabled: boolean): Promise<boolean>;
  send(text: string, input: DriveInput, signal: AbortSignal): Promise<boolean>;
  stop(): Promise<void>;
}

const compact = (text: string): string => text.replace(/[\p{P}\s]/gu, "");
export function spokenCommand(raw: string): string {
  // Depending on decoder lookahead the ASR may hear the last one or two
  // syllables. Don't strip the first character of an ordinary word like 班级.
  return raw.trim().replace(/^(?:(?:你好[，,、\s]*)?鲁[班斑]|[班斑](?=[，,、。\s]|$))[，,、。！!\s]*/u, "").trim();
}

export function needsCamera(text: string): boolean {
  return /^(?:请|麻烦)?(?:你)?(?:帮我|给我)?(?:用(?:一下)?摄像头(?:帮我)?(?:看|拍|读|扫|识别)|打开摄像头|看(?:一)?看(?:镜头|我手[上里]|我拿|我面前|我这边)|拍一张照片)/u.test(compact(text));
}

export function spokenReply(text: string): string {
  // Avoid reading code, URLs or secrets aloud, and never let a reply speak
  // the wake word into the room.
  const safe = text.replace(/```[\s\S]*?(?:```|$)/gu, " 代码见对话。")
    .replace(/!?\[([^\]]*)\]\([^)]+\)/gu, "$1")
    .replace(/https?:\/\/\S+|(?:sk-|Bearer\s+)[\w.-]+|[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}|[\w-]{32,}/giu, "已省略")
    .replace(/[`#*_>~]/gu, "").replace(/你[\p{P}\s]*好[\p{P}\s]*鲁[\p{P}\s]*班/gu, "唤醒词")
    .replace(/\s+/gu, " ").trim();
  if (safe.length <= 280) return safe;
  const first = safe.slice(0, 268);
  const end = Math.max(first.lastIndexOf("。"), first.lastIndexOf("！"), first.lastIndexOf("？"));
  return (end > 40 ? first.slice(0, end + 1) : first + "。") + "其余内容请看对话。";
}

export function confirms(text: string, code: string): boolean {
  const value = compact(text).replace(/[零一二三四五六七八九]/gu, digit => String("零一二三四五六七八九".indexOf(digit)));
  return value === "确认" + code;
}

type AudioDevice = Pick<VoiceAudio, "open" | "tone" | "play" | "interrupt" | "afterPlayback" | "close">;

function progressLine(p: LiveProgress): string {
  if (p.state === "preparing") return p.desktop ? "收到，我先准备整理桌面。" : "收到，我来处理。";
  if (p.state === "failed") return p.phase + "这一步没能完成。";
  if (p.state === "waiting") return "正在等你确认。";
  if (p.state === "working") return (p.passed ? "接下来" : "我正在") + p.phase + "。";
  if (p.desktopItems) {
    const { initial, current } = p.desktopItems;
    if (p.phase === "核对文件") return "已重新查看桌面，最外层现在有" + current + "项。";
    if (current !== initial) return "桌面最外层从" + initial + "项变成了" + current + "项。";
    if (p.phase === "查看桌面") return "桌面最外层有" + current + "项，我在看怎么分类。";
  }
  return p.phase + "这一步有结果了。";
}

/** One open microphone, one pending command, at most one matching approval.
 * Never replay the UI's restored timeline or read out another source's turns. */
export class SoulSession {
  private audio?: AudioDevice;
  private operation?: AbortController;
  private starting?: ReturnType<typeof setTimeout>;
  private generation = 0;
  private thinking = false;
  private approval?: { id: string | null; code: string; listening: boolean };
  private hearing = false;
  private followUp = false;
  private reply?: string;
  private progress?: LiveProgress;
  private progressTimer?: ReturnType<typeof setTimeout>;
  private announced = "";
  private nextReport = 0;
  private speaking = false;
  private playingProgress = false;
  private finalTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private bridge: VoiceBridge,
    private actions: () => VoiceActions,
    private render: (state: VoiceState) => void,
    private newAudio: () => AudioDevice = () => new VoiceAudio(),
    private snapshot = captureFrame,
  ) {}

  async start(): Promise<void> {
    if (this.audio) return;
    const audio = this.audio = this.newAudio();
    this.render({ phase: "starting", note: "加载本地唤醒模型" });
    try {
      await this.bridge.voiceStart();
      if (audio === this.audio && !this.starting) {
        this.starting = setTimeout(() => this.close("本地唤醒模型启动超时，请重试"), 60000);
      }
    } catch (error) { if (this.audio === audio) this.close(String((error as Error).message)); }
  }

  private interrupt(): void {
    this.generation++;
    this.speaking = false;
    this.playingProgress = false;
    clearTimeout(this.finalTimer);
    this.audio?.interrupt();
    this.operation?.abort();
    this.operation = undefined;
  }

  close(note?: string): void {
    this.clearProgress();
    clearTimeout(this.starting);
    this.starting = undefined;
    this.interrupt();
    if (this.approval) void this.answer(false);
    if (this.audio) this.bridge.voiceControl({ type: "stop" });
    this.audio?.close();
    this.audio = undefined;
    this.hearing = this.thinking = this.followUp = false;
    this.reply = undefined;
    this.render({ phase: "off", note });
  }

  private standby(note?: string): void {
    this.hearing = false;
    this.render({ phase: this.thinking ? "thinking" : "idle", note });
  }

  private speak(text: string): void {
    if (!this.audio) return;
    this.interrupt();
    this.speaking = true;
    this.hearing = false;
    this.render({ phase: "speaking", note: this.approval ? "等待你确认本次操作" : undefined });
    this.bridge.voiceControl({ type: "speak", id: this.generation, text: spokenReply(text) || "请查看对话。" });
  }

  private challenge(id: string | null, prompt: string): void {
    this.clearProgress();
    const digits = crypto.getRandomValues(new Uint8Array(2));
    const code = Array.from(digits, digit => 1 + digit % 9).join("");
    this.approval = { id, code, listening: false };
    this.speak(prompt + "听到提示音后，说确认" + code[0] + "，" + code[1] + "，或说拒绝。");
  }

  private clearProgress(): void {
    clearTimeout(this.progressTimer);
    this.progressTimer = undefined;
    this.progress = undefined;
  }

  private speakPendingReply(): void {
    if (!this.reply || this.hearing || this.approval) return;
    const text = this.reply;
    this.reply = undefined;
    this.speak(text);
  }

  // Only the latest phase is useful. Never read a command, a tool preview,
  // streaming text or a private reasoning delta as a status announcement.
  private scheduleProgress(): void {
    if (!this.progress || this.progressTimer || !this.thinking || this.hearing || this.approval || this.speaking) return;
    const { phase, state } = this.progress;
    if (state === "waiting" || state === "ended" || state === "interrupted") return;
    const key = state === "failed" ? "failed" : phase;
    if (key === this.announced) return;
    this.progressTimer = setTimeout(() => {
      this.progressTimer = undefined;
      const p = this.progress;
      if (!p || !this.thinking || this.hearing || this.approval || this.speaking) return;
      if (p.phase !== phase || p.state !== state) return this.scheduleProgress();
      this.announced = key;
      this.nextReport = Date.now() + 4500;
      this.speak(progressLine(p));
      this.playingProgress = true;
    }, Math.max(240, this.nextReport - Date.now()));
  }

  onDrive(event: DriveFrame): void {
    if (!this.audio) return;
    if (event.type === "turn-start" && event.voice) {
      this.clearProgress();
      this.operation = undefined;
      this.announced = "";
      this.nextReport = Date.now() + 900;
      this.thinking = true;
      this.standby();
    } else if (event.type === "progress" && this.thinking) {
      this.progress = event;
      this.scheduleProgress();
    } else if (event.type === "exit" || (event.type === "approval-settled" && this.approval?.id === event.id)) {
      this.clearProgress();
      this.approval = undefined;
      if (event.type === "exit") {
        this.thinking = this.followUp = false;
        this.reply = undefined;
      }
      this.interrupt();
      this.bridge.voiceControl({ type: "arm", listen: false });
      this.standby();
    } else if (event.type === "approval" && event.voice && this.thinking) {
      this.challenge(event.id, "申请" + event.label.slice(0, 80) + "。" + event.reason.slice(0, 60) + "。");
    } else if (event.type === "turn-end" && this.thinking) {
      this.clearProgress();
      this.thinking = false;
      this.approval = undefined;
      const result = event.ok ? event.text || "这一轮没有返回文字。" : "这次没有完成，请查看对话中的错误。";
      this.reply = result;
      // Allow a short announcement to finish naturally. A delayed TTS stream
      // must not keep the conclusion waiting indefinitely.
      if (this.playingProgress) this.finalTimer = setTimeout(() => this.speakPendingReply(), 2500);
      else this.speakPendingReply();
    }
  }

  async onVoice(event: VoiceEvent): Promise<void> {
    if (event.type === "start") return this.start();
    const audio = this.audio;
    if (!audio) return;
    switch (event.type) {
      case "stop": return this.close();
      case "failed": return this.close(event.message);
      case "ready":
        clearTimeout(this.starting);
        this.starting = setTimeout(() => this.close("麦克风启动超时，请检查系统录音权限"), 60000);
        this.render({ phase: "starting", note: "正在连接麦克风" });
        try {
          await audio.open(bytes => this.bridge.voiceFrame(bytes), () => {
            if (this.audio === audio) this.close("麦克风连接已断开");
          });
          if (this.audio !== audio) return;
          clearTimeout(this.starting);
          this.standby();
          audio.tone();
        } catch { if (this.audio === audio) this.close("无法使用麦克风，请检查设备和系统录音权限"); }
        break;
      case "wake":
        clearTimeout(this.progressTimer);
        this.progressTimer = undefined;
        this.interrupt();
        this.hearing = true;
        this.render({ phase: "listening" });
        audio.tone();
        break;
      case "silence":
        this.followUp = false;
        if (this.approval) return this.answer(false);
        if (this.reply) this.speakPendingReply();
        else { this.standby(); this.scheduleProgress(); }
        break;
      case "recognizing": this.render({ phase: "recognizing" }); break;
      case "heard":
        if (this.hearing) await this.heard(spokenCommand(event.text));
        break;
      case "audio":
        if (this.generation === event.id) audio.play(event.audio);
        break;
      case "spoken":
        if (this.generation !== event.id) return;
        audio.afterPlayback(() => {
          if (this.generation !== event.id) return;
          this.speaking = false;
          this.playingProgress = false;
          if (this.reply) return this.speakPendingReply();
          this.scheduleProgress();
          if (!this.approval && (!this.followUp || this.thinking)) return this.standby();
          // Keep our own spoken challenge out of the answer recording.
          setTimeout(() => {
            if (this.generation !== event.id || (!this.approval && !this.followUp)) return;
            if (this.approval) this.approval.listening = true;
            this.hearing = true;
            this.render(this.approval
              ? { phase: "confirm", note: "说「确认 " + this.approval.code + "」或「拒绝」" }
              : { phase: "listening", note: "连续对话 · 可以直接接着说，安静 6 秒后回到待命" });
            this.bridge.voiceControl({ type: "arm", listen: true });
            audio.tone();
          }, 350);
        });
        break;
      case "error":
        this.followUp = false;
        this.interrupt();
        if (this.reply && !this.hearing) return this.speakPendingReply();
        if (this.approval) void this.answer(false);
        this.standby(event.message);
    }
  }

  private async answer(allow: boolean): Promise<void> {
    const approval = this.approval;
    this.approval = undefined;
    if (!approval) return;
    if (approval.id === null) {
      if (!allow || this.thinking || this.actions().busy) return this.standby("未开启自动执行");
      return this.changeAutoApprove(true);
    }
    this.standby(allow ? "已确认本次操作" : "未确认，已拒绝");
    const sent = await this.bridge.driveApprove(approval.id, allow).catch(() => false);
    if (!sent && this.audio) this.standby("确认未送达，操作不会自动获准");
  }

  private async changeAutoApprove(enabled: boolean): Promise<void> {
    const generation = this.generation;
    const changed = await this.actions().setAutoApprove(enabled).catch(() => false);
    if (generation !== this.generation) return;
    if (!changed) return this.speak("切换失败，请查看自动执行开关。");
    this.speak(enabled ? "自动执行已开启。说关闭自动执行就能恢复。" : "已关闭自动执行。");
  }

  private async heard(text: string): Promise<void> {
    this.hearing = false;
    const pending = this.reply;
    this.reply = undefined;
    const action = compact(text);
    if (/^(关闭语音|关闭语音唤醒|关闭麦克风|停止监听)$/u.test(action)) return this.close();
    if (/^(停止|停下|取消|停止任务|停止执行|别说了)$/u.test(action)) {
      this.clearProgress();
      this.followUp = false;
      this.approval = undefined;
      const running = this.thinking;
      this.thinking = false;
      if (running) await this.actions().stop();
      this.standby("已停止");
      return;
    }
    const show = /^(?:显示进度|打开进度|查看进度|切到前台|移到前台|显示操作过程|打开对话)$/u.test(action);
    if (show) this.bridge.show();
    if (this.approval) return this.answer(this.approval.listening && confirms(text, this.approval.code));
    if (!action) { this.followUp = false; return this.standby("没有听清，请再唤醒一次"); }
    if (show || ((this.thinking || pending) && /^(?:进度怎么样了?|到哪一步了|进展如何|现在到哪一步了)$/u.test(action))) {
      if (pending) return this.speak(pending);
      if (!this.progress) return this.speak("请看对话窗口。");
      this.announced = this.progress.phase;
      this.nextReport = Date.now() + 4500;
      return this.speak(progressLine(this.progress));
    }
    if (/^(关闭|退出)自动执行(?:模式)?$/u.test(action)) return this.changeAutoApprove(false);
    if (/^(退出连续对话|结束对话|回到待命|休息一下)$/u.test(action)) {
      this.followUp = false;
      return this.speak("好，需要时再叫我。");
    }
    if (this.thinking || this.actions().busy) return this.speak("还有任务正在处理。可以唤醒我说停止。");
    if (/^(开启|打开)自动执行(?:模式)?$/u.test(action)) {
      if (this.actions().autoApprove) return this.speak("自动执行已经开启。");
      return this.challenge(null, "开启后，语音和文字可以直接改文件和运行命令，重启应用后仍然生效。请只在可信环境中使用。");
    }
    if (/^(开启|进入|开始|打开)连续对话(?:模式)?$/u.test(action)) {
      this.followUp = true;
      return this.speak("好，听到提示音后可以直接接着说。安静六秒，我会回到待命。");
    }
    const request = this.operation = new AbortController();
    try {
      let camera: string | undefined;
      if (needsCamera(text)) {
        if (!this.actions().vision) return this.speak("当前模型不支持图片，请先选用视觉模型。");
        this.render({ phase: "camera" });
        try { camera = await this.snapshot(request.signal); }
        catch { if (!request.signal.aborted) this.speak("没有拍到画面，请检查摄像头权限。"); return; }
      }
      if (request.signal.aborted) return;
      this.render({ phase: "thinking" });
      const sent = await this.actions().send(text, { voice: true, camera }, request.signal);
      if (!sent && !request.signal.aborted) this.speak("没能送出这句话，请稍后重试。");
    } catch { if (!request.signal.aborted) this.speak("没有连上当前对话，请检查模型设置。"); }
  }
}
