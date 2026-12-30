import type { LubanConfig } from "./types.js";

/** Defense in depth, not a general detector for confidential information. */
export function redactSecrets(text: string, secrets: readonly string[] = []): string {
  let result = text;
  for (const value of new Set(secrets)) {
    if (value && result.includes(value)) result = result.replaceAll(value, "[REDACTED]");
  }
  return result
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gu, "[REDACTED PRIVATE KEY]")
    .replace(/\b(?:sk-[\w-]{12,}|gh[pousr]_[\w-]{12,}|github_pat_[\w-]{12,}|AKIA[A-Z0-9]{16})\b/gu, "[REDACTED]")
    .replace(/\b(Bearer|Basic)[ \t]+[\w.+/=-]+/giu, "$1 [REDACTED]")
    .replace(/(\b(?:[\w-]*[_-])?(?:api[_-]?key|secret|password|passwd|token|accessToken|refreshToken|authorization|cookie)["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;}&]+)/giu, "$1[REDACTED]")
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/giu, "$1[REDACTED]@");
}

export function configuredSecrets(config: LubanConfig): string[] {
  const models = [config.model, ...(config.models ?? [])];
  return [...new Set([
    ...models.map(model => model.apiKey), config.kev?.apiKey, config.mesh?.token,
    ...models.flatMap(model => Object.entries(model.headers ?? {}).filter(([key]) => /key|authorization|token|cookie|secret/i.test(key)).map(([, value]) => value)),
  ].filter((secret): secret is string => Boolean(secret)))].sort((a, b) => b.length - a.length);
}
