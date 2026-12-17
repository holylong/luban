import React, { useEffect, useState } from "react";
import { api, ApiError } from "./api";
import type { CodexQuota } from "../codex-quota-types";
import { MobileLoading } from "./mobile-loading";

export function MobileCodexQuotaStatus({ quota }: { quota?: CodexQuota }): React.ReactElement {
  if (!quota) return <MobileLoading inline>正在读取 Codex 额度…</MobileLoading>;
  if (quota.error) return <p className="m-note">Codex 额度读取失败：{quota.error}{quota.hint ? ` · ${quota.hint}` : ""}</p>;
  if (!quota.windows.length) return <p className="m-note">电脑端未返回 Codex 额度。</p>;
  return <dl className="m-kv">{quota.windows.map(window => <React.Fragment key={window.id}>
    <dt>{window.label}</dt><dd>剩余 {window.remaining.toFixed(1)}%{window.resetsAt != null && <><br />{new Date(window.resetsAt * 1000).toLocaleString()} 重置</>}</dd>
  </React.Fragment>)}</dl>;
}

type ResetIntent = { creditId?: string; requestId: string; busy: boolean };
// Keep an uncertain request tied to its original card even across tab switches.
const pendingResets = new Map<string | undefined, ResetIntent>();

export function MobileCodexResetCards({ quota, busy = false, onReset }: {
  quota: CodexQuota; busy?: boolean; onReset(creditId?: string): void;
}): React.ReactElement {
  const [selected, setSelected] = useState("");
  const credits = quota.credits ?? [];
  const count = quota.availableResetCredits ?? (quota.credits ? credits.length : undefined);
  const chosen = credits.find(credit => credit.id === selected) ?? credits[0];
  const label = (credit: typeof credits[number]) => credit.title + (credit.expiresAt == null ? "" : ` · ${new Date(credit.expiresAt * 1000).toLocaleString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })} 到期`);
  return <div>
    <p className="m-note">{count == null ? "未返回重置卡数量" : `可用重置卡 ${count} 张`}</p>
    {credits.length > 1 && <select className="m-btn" aria-label="选择重置卡" disabled={busy} value={chosen?.id ?? ""} onChange={event => setSelected(event.target.value)}>
      {credits.map(credit => <option key={credit.id} value={credit.id}>{label(credit)}</option>)}
    </select>}
    {credits.length === 1 && <p className="m-note">{label(credits[0]!)}</p>}
    {!!count && <button type="button" className="m-btn" disabled={busy} onClick={() => {
      if (window.confirm(`用${chosen ? `「${label(chosen)}」` : "下一张可用重置卡"}重置 Codex 额度？重置成功会消耗 1 张卡。`)) onReset(chosen?.id);
    }}>使用重置卡</button>}
  </div>;
}

export function MobileCodexQuota({ scope }: { scope?: string }): React.ReactElement {
  const [quota, setQuota] = useState<CodexQuota>();
  const [refresh, setRefresh] = useState(0);
  const [resetting, setResetting] = useState(false);
  const [message, setMessage] = useState("");
  const [resetError, setResetError] = useState("");
  const pending = pendingResets.get(scope);
  const reset = async (creditId?: string) => {
    const previous = pendingResets.get(scope);
    if (previous?.busy) return;
    const intent = previous ?? { creditId, requestId: globalThis.crypto?.randomUUID?.() ?? `luban-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`, busy: false };
    intent.busy = true;
    pendingResets.set(scope, intent);
    setResetting(true);
    setResetError("");
    setMessage("");
    try {
      const result = await api.codexReset({ creditId: intent.creditId, requestId: intent.requestId });
      pendingResets.delete(scope);
      setQuota(result.quota);
      setMessage(result.message);
    } catch (error) {
      // Explicit rejection (other than a stale scope or in-flight request) did not consume a card.
      if (error instanceof ApiError && [400, 401, 403, 404].includes(error.status)) pendingResets.delete(scope);
      setResetError(error instanceof Error ? error.message : String(error));
    } finally {
      intent.busy = false;
      setResetting(false);
    }
  };
  useEffect(() => {
    let disposed = false;
    api.codexQuota().then(result => {
      if (!disposed) setQuota(result);
    }).catch(error => {
      if (!disposed) setQuota({ windows: [], error: error?.status === 404
        ? "当前电脑版本不支持额度查询，请更新 luban。"
        : error instanceof Error ? error.message : String(error) });
    });
    return () => { disposed = true; };
  }, [refresh]);
  return <section aria-label="Codex 额度">
    <h3>Codex 额度</h3>
    <MobileCodexQuotaStatus quota={quota} />
    {quota && !quota.error && !pending && <MobileCodexResetCards quota={quota} busy={resetting} onReset={creditId => void reset(creditId)} />}
    {pending && <p className="m-note" role="status">{pending.busy ? "正在重置额度…" : "上次重置结果未确认。请先刷新查看额度；重试只会重新提交原请求。"}
      {!pending.busy && <button type="button" className="m-btn" disabled={!quota} onClick={() => {
        if (window.confirm("确认重试上次的重置请求？")) void reset();
      }}>重试原请求</button>}
    </p>}
    {message && <p className="m-note" role="status">{message}</p>}
    {resetError && <p className="m-note" role="alert">{resetError}</p>}
    <button type="button" className="m-btn" disabled={!quota || resetting} onClick={() => { setQuota(undefined); setRefresh(value => value + 1); }}>刷新额度</button>
  </section>;
}
