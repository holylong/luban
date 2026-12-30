import React, { useEffect, useRef, useState } from "react";
import { SoulSession, type VoiceActions, type VoiceBridge, type VoiceState } from "./creator-soul";

const title = {
  off: "语音唤醒", starting: "正在准备麦克风", idle: "本机待命", listening: "正在听",
  recognizing: "豆包识别中", camera: "正在拍一帧", thinking: "正在处理", speaking: "正在说话", confirm: "等待确认",
};
const hints = {
  off: "开启后说「你好鲁班」，也可以让它用摄像头看实物",
  starting: "加载本地唤醒模型", idle: "说「你好鲁班」，听到提示音后说指令",
  listening: "说完稍停，即可发送", recognizing: "正在转写这句话",
  camera: "只将画面附在本轮对话", thinking: "说「你好鲁班，停止」可中止任务",
  speaking: "再次说「你好鲁班」可打断", confirm: "没有确认会自动拒绝",
};

export function VoiceBar({ bridge, actions }: { bridge: VoiceBridge; actions: VoiceActions }): React.ReactElement {
  const [state, setState] = useState<VoiceState>({ phase: "off" });
  const [configured, setConfigured] = useState(false);
  const [startup, setStartup] = useState(false);
  const [error, setError] = useState("");
  const key = useRef<HTMLInputElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const latest = useRef(actions);
  latest.current = actions;
  const session = useRef<SoulSession | null>(null);
  const active = state.phase !== "off";
  useEffect(() => {
    const soul = session.current = new SoulSession(bridge, () => latest.current, setState);
    const off = bridge.onVoice(event => { void soul.onVoice(event); });
    const drive = bridge.onDrive(event => soul.onDrive(event));
    void bridge.voiceConfig().then(config => {
      if (session.current !== soul) return;
      setConfigured(config.configured);
      setStartup(config.startup);
      if (config.autoStart) {
        if (config.configured) void soul.start();
        else dialog.current?.showModal();
      }
    }).catch(cause => setError(String(cause)));
    return () => { session.current = null; off(); drive(); soul.close(); };
  }, [bridge]);

  const toggle = (): void => {
    if (active) session.current?.close();
    else if (configured) void session.current?.start();
    else dialog.current?.showModal();
  };
  return <>
    <section className="voice-bar" data-phase={state.phase} aria-label="灵魂模式">
      <span className="voice-wave" aria-hidden="true"><i /><i /><i /><i /><i /></span>
      <div role="status"><strong>{title[state.phase]}</strong><span>{state.note || hints[state.phase]}</span></div>
      <button className="voice-switch" aria-pressed={active} onClick={toggle}>{active ? "关闭语音" : "开启语音"}</button>
      <button className="voice-settings" aria-label="语音设置" title="语音设置" onClick={() => dialog.current?.showModal()}>
        <svg viewBox="0 0 18 18" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
          <path d="M2 5h3m4 0h7M2 13h7m4 0h3"/><circle cx="7" cy="5" r="2"/><circle cx="11" cy="13" r="2"/>
        </svg>
      </button>
    </section>
    <dialog className="voice-dialog" ref={dialog} aria-label="语音设置" onClose={() => {
      dialog.current?.querySelector("form")?.reset();
      if (key.current) key.current.value = "";
      setError("");
    }}>
      <h2>语音与摄像头</h2>
      <p>说「你好鲁班」，听到提示音后直接说话。再次唤醒可以打断播报，说「停止」中止任务，或说「关闭语音」释放麦克风。</p>
      <p>说「开启连续对话」后，每次播完可以直接追问，安静约 6 秒回到待命。收起到托盘仍可唤醒，离开对话页会关闭语音。</p>
      <p>语音任务会分阶段播报。唤醒后说「进度怎么样了」可以听取进展，说「显示进度」可将对话调到前台。</p>
      <p>说「开启自动执行」并按提示确认一次，之后可直接改文件、运行命令。退出应用后会重置，开启期间任何人的声音都可能触发操作。说「关闭自动执行」恢复原有审批。</p>
      <p>待机由本机 sherpa-onnx 检测唤醒词。语音指令（含唤醒词尾音）、确认答复和待朗读的文本发给豆包。</p>
      <p>说「用摄像头看看我手里的东西」会拍摄一帧发给当前模型。请留意画面中的隐私。语音确认无法核实说话人，请在可信环境中使用。</p>
      <form onSubmit={async event => {
        event.preventDefault();
        try {
          const value = key.current?.value.trim();
          if (!value && !configured) { setError("请输入豆包语音 API Key"); return; }
          const enabled = new FormData(event.currentTarget).has("startup");
          await bridge.voiceConfig(value || undefined, enabled);
          setStartup(enabled);
          setConfigured(true);
          dialog.current?.close();
          if (active) session.current?.close();
          void session.current?.start();
        } catch (cause) { setError(String((cause as Error).message)); }
      }}>
        <label>豆包语音 API Key<input type="password" ref={key} autoComplete="off" spellCheck={false}
          placeholder={configured ? "已配置，留空沿用" : "ASR 与 TTS 共用，使用系统密钥库保存"} /></label>
        <label className="voice-startup"><input type="checkbox" name="startup" key={String(startup)} defaultChecked={startup} />每次打开 Creator 时启动麦克风，等待唤醒</label>
        {error && <p role="alert">{error}</p>}
        <div><button type="button" onClick={() => dialog.current?.close()}>取消</button>
          <button type="submit">{active ? "重新开启" : "保存并开启"}</button></div>
      </form>
    </dialog>
  </>;
}
