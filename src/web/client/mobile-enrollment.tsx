import React, { useState } from "react";
import { RELAY_AUTOCONNECT, RELAY_PERMISSIONS } from "../relay-access.js";
import type { AccountView } from "./mobile-auth.js";
import { relayAccountPath } from "./api.js";

/** Unmounted on leaving Settings: never put the secret in a bookmark, a
 * shell command, browser storage or another account's console. */
export function MobileEnrollment({ account, onExpired }: {
  account: AccountView; onExpired(): void;
}): React.ReactElement {
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const issue = async () => {
    if (busy || !window.confirm(`为 ${account.email} 生成设备令牌？\n中继：${location.origin}\n${RELAY_PERMISSIONS.join("\n")}\n${RELAY_AUTOCONNECT}`)) return;
    setBusy(true);
    setError("");
    try {
      const response = await fetch(relayAccountPath("/api/account/device-token", account.id), {
        method: "POST", redirect: "error", cache: "no-store",
      });
      if (response.status === 401) { onExpired(); return; }
      const payload = await response.json() as { ok?: boolean; error?: string; token?: string };
      if (!response.ok || !payload.ok || !payload.token) throw new Error(payload.error || "未收到设备令牌");
      setToken(payload.token);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally { setBusy(false); }
  };
  return <div className="m-device-token">
    <p className="m-note">在自己的电脑上运行以下命令，确认权限并登录同一账号。重新启动 luban 后，在电脑终端执行 luban pair，再到「设备」配对。</p>
    <pre>luban login relay {location.origin}</pre>
    <p className="m-note">{RELAY_PERMISSIONS[0]}{RELAY_PERMISSIONS[1]}</p>
    {token ? <>
      <p className="m-note">不用账号密码时，改用下面的命令。核对地址并确认授权后，在隐藏提示中单独粘贴令牌。</p>
      <pre>luban login relay {location.origin} --device-token-stdin</pre>
      <p className="m-note">设备令牌只显示这一次。请勿分享或将它写进命令。</p>
      <pre aria-label="设备令牌">{token}</pre>
      <button type="button" className="m-btn" onClick={() => setToken("")}>完成并隐藏令牌</button>
    </> : <button type="button" className="m-btn primary" disabled={busy} onClick={() => void issue()}>
      {busy ? "正在生成…" : "添加电脑 · 生成设备令牌"}
    </button>}
    {error && <p className="m-auth-error" role="alert">{error}</p>}
  </div>;
}
