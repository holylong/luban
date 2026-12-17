/** Classify model transport failures so retries never duplicate tool side effects. */
export function isContextOverflowError(error: unknown): boolean {
  const text = error instanceof Error ? `${error.message} ${String((error as { stack?: unknown }).stack ?? "")}` : String(error);
  return /context[_ -]?length|context[_ -]?window|maximum context|too many tokens|input.*too (long|large)|prompt.*too (long|large)|context[_ -]?budget exceeded|invalid_request_error.*context/i.test(text)
    || /model HTTP 400[\s\S]{0,2000}(context|maximum|too many|too large)/i.test(text)
    || /model HTTP 413/.test(text);
}

export function isTruncationError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /truncated by output token limit|response truncated/i.test(text);
}

/**
 * The account's free-model allowance is exhausted. The gateway returns HTTP 429
 * with `FreeUsageLimitError`; unlike an ordinary rate limit, retrying cannot
 * clear it, and OpenCode itself receives the same rejection for the same
 * account. Treat it as a quota decision, not a transient transport failure.
 */
export function isFreeQuotaError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /FreeUsageLimitError|free usage limit reached|subscribe to OpenCode Go/i.test(text);
}

/**
 * Zen rejects an incompatible client/session/tool payload with FreeTierError,
 * and rejects an exhausted free allowance with FreeUsageLimitError. Neither is
 * evidence that the API key needs replacing or OAuth is required.
 */
export function isFreeTierError(error: unknown): boolean {
  if (isFreeQuotaError(error)) return true;
  const text = error instanceof Error ? error.message : String(error);
  return /FreeTierError|free tier can only be used from within OpenCode/i.test(text);
}

/** A stalled model request can be retried without repeating any tool effect. */
export function isModelTimeoutError(error: unknown): boolean {
  return /timed out|timeout|ETIMEDOUT|超时|没有任何输出/i.test(describeModelError(error));
}

export function isUpstreamUnavailableError(error: unknown): boolean {
  return /(?:upstream request failed:\s*)?endpoint is unavailable/i.test(describeModelError(error));
}

/** Tool effects already happened once; only model-transport calls may retry, never tool.execute. */
export function retryableModelError(error: unknown): boolean {
  if (isContextOverflowError(error)) return false;
  // The free-tier gate is a policy decision, not a transient failure: retrying
  // only burns the retry budget and hides the real cause.
  if (isFreeTierError(error)) return false;
  if (isUpstreamUnavailableError(error)) return true;
  const text = error instanceof Error ? error.message : String(error);
  return /model HTTP (408|409|425|429|529|5\d\d)|timed out|idle timeout|ECONN|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed|overloaded|rate[ -]?limit|temporarily unavailable|try again|service unavailable|bad gateway|gateway timeout/i.test(text);
}

/** Recover transport outages only; configuration, authentication and quota need intervention. */
export function recoverableModelConnectionError(error: unknown): boolean {
  const text = describeModelError(error);
  // `fetch failed` also wraps invalid TLS configuration. Do not keep an
  // unattended job waiting forever for a certificate or URL to fix itself.
  if (/\b(?:ERR_TLS_CERT_ALTNAME_INVALID|CERT_HAS_EXPIRED|CERT_NOT_YET_VALID|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT_LOCALLY|ERR_INVALID_URL)\b/.test(text)) return false;
  if (isContextOverflowError(error) || isFreeTierError(error)
    || /(?:HTTP|status(?:_code)?[\" :]*|status code)\s*(?:400|401|402|403|404|405|422)\b|authentication required|unauthorized|invalid[_ -]?(?:api[_ -]?)?key|token (?:has )?expired|refresh[_ -]?token|insufficient[_ -]quota|quota[_ -]exceeded|usage limit|billing|credit balance|permission denied/i.test(text)) return false;
  return retryableModelError(new Error(text))
    || /stream (?:disconnected|ended|closed)|connection (?:closed|reset|refused)|network (?:error|unreachable)|error sending request|failed to (?:connect|send request)|unexpected eof|UND_ERR_(?:SOCKET|CONNECT_TIMEOUT)|other side closed|server_error|(?:HTTP|status|status code)[\" :]*(?:408|429|5\d\d)\b|stream error.*(?:429|5\d\d)/i.test(text)
    || (error instanceof Error && (error as Error & { code?: string }).code === "CODEX_OUTPUT_MISSING");
}

/**
 * A short, user-facing description of a transport failure.
 *
 * Node's `fetch` collapses every network problem into `TypeError: fetch failed`;
 * the actionable part — `ECONNRESET`, `UND_ERR_CONNECT_TIMEOUT`, a TLS error —
 * lives in `error.cause`. The retry notice should name it, so a provider that is
 * down (connection refused) is not confused with one that is merely slow.
 */
export function describeModelError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = (error as { cause?: unknown }).cause;
  if (!(cause instanceof Error)) return error.message;
  const message = cause.message === error.message ? "" : cause.message;
  // Node can wrap failed IPv4/IPv6 attempts in an AggregateError with an
  // empty message. Keep their distinct codes, not the addresses or stacks.
  const errors = cause instanceof AggregateError ? [cause, ...cause.errors] : [cause];
  const codes = new Set<string>();
  for (const item of errors) {
    const code = item?.code;
    if (typeof code === "string" && code && !message.includes(code) && !error.message.includes(code)) codes.add(code);
  }
  const names = [...codes].join(", ");
  const detail = message && names ? `${message} (${names})` : message || names;
  return detail ? `${error.message}: ${detail}` : error.message;
}
