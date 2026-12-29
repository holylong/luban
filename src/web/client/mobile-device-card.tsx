import React, { useState } from "react";
import { relativeTime, STATUS_LABELS } from "./timeline";
import { deviceActivity, type RelayDeviceStatus } from "./mobile-device.js";

/** The subset of a relay node a card needs; the phone page passes far more. */
export interface DeviceCardNode {
  id: string;
  name: string;
  workspace: string;
  online: boolean;
  status?: RelayDeviceStatus;
  /** Number of per-workspace relay registrations represented by this computer. */
  instanceCount?: number;
  instanceNames?: string[];
  machineName?: string;
}

export function LockedComputer({ id, online, onPair, onRemove }: {
  id: string; online: boolean; onPair(secret: string): Promise<void>; onRemove(): void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const input = React.useRef<HTMLInputElement>(null);
  const submit = async () => {
    if (!input.current || busy) return;
    const key = input.current.value;
    input.current.value = "";
    setBusy(true);
    setError("");
    try { await onPair(key); }
    catch (caught) {
      setError(caught instanceof Error && caught.name === "Error" ? caught.message : "配对失败，请核对电脑编号与密钥");
    } finally { setBusy(false); }
  };
  return <div className="m-card m-device">
    <div className="m-device-row"><strong>电脑 {id.slice(-6)}</strong>
      <span className="m-chip">{online ? "待配对" : "离线"}</span></div>
    <p className="m-device-path">{id}</p>
    {online ? <>
      <p className="m-note">在电脑终端运行 <code>luban pair</code>，核对编号后输入密钥。仅在可信中继的网页配对；刷新页面后需重新输入。</p>
      <label className="m-field"><span>端到端配对密钥</span>
        <input ref={input} className="m-input" type="password" autoComplete="off" spellCheck={false}
          autoCapitalize="none" placeholder="43 位密钥，不是设备令牌" onKeyDown={e => { if (e.key === "Enter") void submit(); }} />
      </label>
    </> : <p className="m-note">请在电脑上启动新版 luban，联网后配对。</p>}
    {error && <p className="m-auth-error" role="alert">{error}</p>}
    <div className="m-row">
      {online && <button className="m-btn primary" disabled={busy} onClick={() => void submit()}>{busy ? "正在验证…" : "配对"}</button>}
      <button className="m-btn" onClick={onRemove}>撤销授权</button>
    </div>
  </div>;
}

/** One physical computer on the phone's device tab. */
export function MobileDeviceCard({ device, current, onOpen, onJobs, onRemove, children }: {
  device: DeviceCardNode;
  current: boolean;
  children?: React.ReactNode;
  onOpen(): void;
  onJobs(): void;
  onRemove(): void;
}): React.ReactElement {
  const activity = deviceActivity(device.status);
  // The relay keeps the last status it saw, so an offline laptop would still
  // advertise "正在工作" for a session that stopped a while ago.
  const running = device.online ? activity.running : [];
  const latest = activity.latest;
  const busy = activity.active.length + running.length;
  const wrote = running[0]?.updated_at;
  return <div className={`m-card m-device ${current ? "active" : ""}`}>
    <div className="m-device-row">
      <span className={`m-dot ${device.online ? "online" : "offline"}`} />
      <strong>{device.machineName || device.name}</strong>
      {(device.instanceCount ?? 0) > 1 && <span className="m-chip">{device.instanceCount} 个工作区</span>}
      <span className={`m-chip ${device.online ? "done" : "failed"}`}>{device.online ? "在线" : "离线"}</span>
      {busy > 1 && <span className="m-chip working">{busy} 个进行中</span>}
    </div>
    <div className="m-device-path">{device.workspace || "未报告工作区"}{device.status?.model ? ` · ${device.status.model}` : ""}</div>
    {(device.instanceNames?.length ?? 0) > 1 && <div className="m-note">运行实例：{device.instanceNames!.join("、")}</div>}
    {running.map(session => <div className="m-device-job" key={`${session.project}/${session.id}`}>
      <span className="m-chip working">正在工作</span>
      <span>{session.title || session.id}</span>
    </div>)}
    {running.length > 0 && <div className="m-note" style={{ marginTop: 5 }}>
      终端会话 · {running[0]!.project}{wrote ? ` · ${relativeTime(wrote)}前仍在写` : ""}
    </div>}
    {latest ? <>
      <div className="m-device-job">
        <span className={`m-chip ${latest.status}`}>{STATUS_LABELS[latest.status] ?? latest.status}</span>
        <span>{latest.title || latest.instruction || latest.id}</span>
      </div>
      <div className="m-note" style={{ marginTop: 5 }}>
        {activity.active.includes(latest) ? `进度 ${Math.round(latest.progress)}%` : "最近任务"}
        {latest.updated_at ? ` · ${relativeTime(latest.updated_at)}前更新` : ""}
        {activity.jobs.length > 1 ? ` · 共 ${activity.jobs.length} 条记录` : ""}
      </div>
    </> : running.length === 0 ? <div className="m-note">{device.online ? "空闲，等待派活" : "离线，状态已停止更新"}</div> : null}
    <div className="m-row" style={{ marginTop: 10, marginBottom: 0 }}>
      {!children && <button className="m-btn primary" disabled={!device.online} onClick={onOpen}>打开并派活</button>}
      <button className="m-btn" onClick={onJobs}>查看任务</button>
      <button className="m-btn" onClick={onRemove}>撤销授权</button>
    </div>
    {children}
  </div>;
}
