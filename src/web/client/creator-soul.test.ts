import { afterEach, describe, expect, it, vi } from "vitest";
import { confirms, needsCamera, SoulSession, spokenCommand, spokenReply, type VoiceActions, type VoiceBridge, type VoiceState } from "./creator-soul";

function harness() {
  const audio = { open: vi.fn(), close: vi.fn(), play: vi.fn(), interrupt: vi.fn(), tone: vi.fn(),
    afterPlayback: (done: () => void) => done() };
  const states: VoiceState[] = [];
  const voiceControl = vi.fn<VoiceBridge["voiceControl"]>();
  const bridge = {
    voiceControl, voiceStart: vi.fn(), voiceConfig: vi.fn(), onVoice: vi.fn(), onDrive: vi.fn(),
    voiceFrame: vi.fn(), driveApprove: vi.fn().mockResolvedValue(true),
  };
  const snapshot = vi.fn().mockResolvedValue("/9j/AA==");
  const actions = { busy: false, vision: true, send: vi.fn<VoiceActions["send"]>().mockResolvedValue(true), stop: vi.fn() };
  const session = new SoulSession(bridge, () => actions, state => states.push(state), () => audio, snapshot);
  async function open() {
    await session.start();
    await session.onVoice({ type: "ready" });
  }
  async function command(text: string) {
    await session.onVoice({ type: "wake" });
    await session.onVoice({ type: "heard", text });
  }
  return { session, states, snapshot, bridge, audio, actions, open, command };
}

afterEach(() => vi.useRealTimers());

describe("spoken input", () => {
  it("cleans wake tail without turning a negation into an order", () => {
    expect(spokenCommand("你好，鲁班，请打开文件")).toBe("请打开文件");
    expect(spokenCommand("班，请告诉我现在几点？")).toBe("请告诉我现在几点？");
    expect(spokenCommand("班级作业")).toBe("班级作业");
    expect(needsCamera("看看我手里的东西")).toBe(true);
    expect(needsCamera("用摄像头看看这是什么")).toBe(true);
    for (const text of ["看看待办", "不要打开摄像头", "如何用摄像头看文件", "看一下桌面"]) {
      expect(needsCamera(text)).toBe(false);
    }
    expect(confirms("确认七，六。", "76")).toBe(true);
    expect(confirms("不确认76", "76")).toBe(false);
    expect(confirms("确认", "76")).toBe(false);
    expect(spokenReply("**你好，鲁班** [示例](https://example.com) sk-examplekey")).toBe("唤醒词 示例 已省略");
  });

  it("requires a wake, sends a single command and only speaks its final reply", async () => {
    const { session, actions, snapshot, bridge, audio, open, command } = harness();
    await open();
    await session.onVoice({ type: "heard", text: "无需唤醒？" });
    expect(actions.send).not.toHaveBeenCalled();
    const end = { type: "turn-end" as const, id: "1", ok: true, text: "答复", steps: 1, usage: { calls: 1, input: 0, output: 0 } };
    session.onDrive(end);
    await command("你好鲁班，读文件");
    expect(actions.send).toHaveBeenCalledWith("读文件", { voice: true }, expect.any(AbortSignal));
    expect(snapshot).not.toHaveBeenCalled();
    session.onDrive({ type: "turn-start", id: "1", voice: true, text: "读文件" });
    session.onDrive({ type: "thinking", text: "思考" });
    session.onDrive({ type: "text", text: "半句话" });
    expect(bridge.voiceControl).not.toHaveBeenCalled();
    session.onDrive(end);
    const speech = bridge.voiceControl.mock.calls[0][0];
    expect(speech).toMatchObject({ type: "speak", text: "答复" });
    if (speech.type !== "speak") throw new Error("missing speech");
    await command("关闭语音");
    await session.onVoice({ type: "audio", id: speech.id, audio: new Uint8Array(2) });
    expect(audio.play).not.toHaveBeenCalled();
    expect(audio.close).toHaveBeenCalled();
    expect(actions.send).toHaveBeenCalledTimes(1);
  });

  it("attaches a fresh JPEG only for a camera request and cancels a late capture", async () => {
    const { session, actions, snapshot, open, command } = harness();
    await open();
    actions.vision = false;
    await command("打开摄像头");
    expect(snapshot).not.toHaveBeenCalled();
    actions.vision = true;
    await command("看看镜头前面");
    expect(actions.send).toHaveBeenCalledWith("看看镜头前面", { voice: true, camera: "/9j/AA==" }, expect.any(AbortSignal));
    let finish!: (value: string) => void;
    snapshot.mockReturnValueOnce(new Promise<string>(resolve => { finish = resolve; }));
    const second = command("打开摄像头");
    await Promise.resolve();
    session.close();
    finish("/9j/AA==");
    await second;
    expect(actions.send).toHaveBeenCalledTimes(1);
  });

  it("stops a running voice task without feeding the stop command back to the model", async () => {
    const { session, actions, open, command } = harness();
    await open();
    session.onDrive({ type: "turn-start", id: "1", voice: true, text: "工作" });
    await command("停止。");
    expect(actions.stop).toHaveBeenCalledOnce();
    expect(actions.send).not.toHaveBeenCalled();
    session.close();
  });

  it("enables follow-up only on request and returns to local wake after silence", async () => {
    vi.useFakeTimers();
    const { session, bridge, actions, states, open, command } = harness();
    await open();
    await command("开启连续对话。");
    const speech = bridge.voiceControl.mock.calls[0][0];
    if (speech.type !== "speak") throw new Error("expected speech");
    await session.onVoice({ type: "spoken", id: speech.id });
    vi.advanceTimersByTime(360);
    expect(bridge.voiceControl).toHaveBeenLastCalledWith({ type: "arm", listen: true });
    await session.onVoice({ type: "heard", text: "这是什么" });
    expect(actions.send).toHaveBeenCalledTimes(1);
    session.onDrive({ type: "turn-start", text: "这是什么", voice: true, id: "t" });
    session.onDrive({ type: "turn-end", id: "t", ok: true, text: "一个问题", steps: 1, usage: { calls: 1, input: 1, output: 1 } });
    const reply = bridge.voiceControl.mock.calls.at(-1)![0];
    if (reply.type !== "speak") throw new Error("expected speech");
    await session.onVoice({ type: "spoken", id: reply.id });
    vi.advanceTimersByTime(360);
    expect(states.at(-1)?.phase).toBe("listening");
    await session.onVoice({ type: "silence" });
    await session.onVoice({ type: "heard", text: "不能直接执行" });
    expect(actions.send).toHaveBeenCalledTimes(1);
    expect(states.at(-1)?.phase).toBe("idle");
    session.close();
  });

  it("listens for one matching challenge only after playback and denies silence", async () => {
    vi.useFakeTimers();
    const { session, bridge, states, open } = harness();
    await open();
    session.onDrive({ type: "turn-start", id: "1", voice: true, text: "工作" });
    const request = { type: "approval" as const, id: "a", voice: true, label: "测试", reason: "修改文件", tool: "write_file", args: {} };
    session.onDrive(request);
    const speech = bridge.voiceControl.mock.calls[0][0];
    if (speech.type !== "speak") throw new Error("missing challenge");
    await session.onVoice({ type: "spoken", id: speech.id });
    expect(bridge.voiceControl).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(360);
    const code = states.at(-1)?.note?.match(/\d{2}/u)?.[0];
    expect(code).toBeTruthy();
    await session.onVoice({ type: "heard", text: "确认" + code });
    expect(bridge.driveApprove).toHaveBeenCalledWith("a", true);
    session.onDrive({ ...request, id: "b" });
    await session.onVoice({ type: "silence" });
    expect(bridge.driveApprove).toHaveBeenCalledWith("b", false);
    session.close();
  });
});
