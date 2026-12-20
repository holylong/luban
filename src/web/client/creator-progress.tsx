import React, { useEffect, useState } from "react";
import type { LiveProgress } from "../../core/drive-progress";

interface Panel {
  subscribe(handler: (progress: LiveProgress) => void): () => void;
  action(action: "hide" | "open" | "stop", started: number): void;
}
declare global {
  interface Window { creatorProgress?: Panel }
}

function elapsed(start: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - start) / 1000));
  return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
}

export function ProgressView({ progress: p, panel }: { progress: LiveProgress; panel?: Panel }): React.ReactElement {
  const [now, setNow] = useState(Date.now);
  const done = p.state === "ended" || p.state === "interrupted";
  useEffect(() => {
    setNow(Date.now());
    if (done) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [done, p.started]);

  const title = {
    preparing: p.desktop ? "准备整理桌面" : "已收到，正在准备",
    working: p.phase,
    waiting: "等待确认 · " + p.phase,
    returned: p.phase + " · 已返回结果",
    failed: p.phase + " · 未成功",
    ended: "本轮已结束",
    interrupted: "本轮未完成",
  }[p.state];
  const detail = p.desktopItems
    ? "桌面顶层 " + (p.desktopItems.initial === p.desktopItems.current ? "" : p.desktopItems.initial + " → ") + p.desktopItems.current + " 项"
    : p.desktop ? "桌面整理" : p.trail.length ? "本轮操作" : done ? "详情见对话" : "正在处理你的请求";
  const counts = p.passed + p.failed ? "成功 " + p.passed + " 步" + (p.failed ? " · 失败 " + p.failed + " 步" : "") : "";
  return <section className={"turn-progress" + (panel ? " floating" : "")} data-state={p.state} aria-label="执行进度">
    {panel && <header><strong>Creator</strong><span>执行进度</span>
      <button aria-label="收起本轮进度" onClick={() => panel.action("hide", p.started)}>×</button>
    </header>}
    <div className="progress-title">
      <i aria-hidden="true" /><strong role="status">{title}</strong>
      <time>{elapsed(p.started, now)}</time>
    </div>
    <div className="progress-detail">
      {p.trail.length > 1 && !p.desktopItems ? <span>{p.trail.join("  ›  ")}</span> : <span>{detail}</span>}
      {counts && <span>{counts}</span>}
    </div>
    {panel && <footer>
      <button className="progress-open" onClick={() => panel.action("open", p.started)}>{done ? "查看结果" : "查看对话"} ↗</button>
      {!done && <button className="progress-stop" onClick={() => panel.action("stop", p.started)}>停止</button>}
    </footer>}
  </section>;
}

export function ProgressPanel({ panel }: { panel: Panel }): React.ReactElement | null {
  const [progress, setProgress] = useState<LiveProgress>();
  useEffect(() => panel.subscribe(setProgress), [panel]);
  return progress ? <ProgressView progress={progress} panel={panel} /> : null;
}
