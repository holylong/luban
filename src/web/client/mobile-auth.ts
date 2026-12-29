export interface AccountView {
  id: string;
  email: string;
}

export type MobileAccess =
  | { state: "direct" }
  | { state: "anonymous"; emailVerification: boolean }
  | { state: "account"; account: AccountView };

/** A failed sign-in check is not permission to open the console. Only the
 * standalone Web server lacks both relay endpoints. */
export async function readMobileAccess(signal: AbortSignal): Promise<MobileAccess> {
  const init = { signal, cache: "no-store", redirect: "error" } as const;
  const response = await fetch("/api/auth/me", init);
  if (response.status === 404) {
    const nodes = await fetch("/relay/nodes", init);
    if (nodes.status === 404 && typeof document !== "undefined" && document.documentElement.hasAttribute("data-luban-direct")) {
      return { state: "direct" };
    }
    throw new Error("此中继不支持账号登录，请先升级中继。");
  }
  if (response.status === 401) {
    const payload = await response.json() as { email_verification?: boolean };
    return { state: "anonymous", emailVerification: payload.email_verification !== false };
  }
  if (!response.ok) throw new Error(`无法检查登录状态 (HTTP ${response.status})`);
  const { account, ok } = await response.json() as { account?: AccountView; ok?: boolean };
  if (ok === false || typeof account?.id !== "string" || !account.id || typeof account.email !== "string" || !account.email) {
    throw new Error("中继未返回有效的账号信息");
  }
  return { state: "account", account };
}

export const ACCOUNT_KEY = "luban.mobile.account";

/** Keep the original keys for direct Web. A relay must never adopt a draft,
 * active job or uncertain submission from a different (or unknown) owner. */
export function mobileKeys(accountId?: string) {
  const prefix = accountId ? `luban.mobile.account.${accountId}` : "luban.mobile";
  return {
    NODE_KEY: `${prefix}.node`, JOB_KEY: `${prefix}.job`,
    DRAFT_KEY: `${prefix}.draft`, PENDING_KEY: `${prefix}.submission-pending`,
  };
}

export function clearMobileKeys(accountId?: string): void {
  for (const key of Object.values(mobileKeys(accountId))) localStorage.removeItem(key);
}

/** Run only after identifying a relay. Direct Web keeps its own keys. */
export function syncMobileAccount(accountId?: string): void {
  const previous = localStorage.getItem(ACCOUNT_KEY);
  clearMobileKeys(); // Unowned data from before accounts were mandatory.
  if (previous && previous !== accountId) clearMobileKeys(previous);
  if (accountId) localStorage.setItem(ACCOUNT_KEY, accountId);
  else localStorage.removeItem(ACCOUNT_KEY);
}
