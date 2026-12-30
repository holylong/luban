/* Add a provider from the desktop sidebar.
 *
 * Model names are optional: `POST /api/providers` saves the block and asks the
 * endpoint for its `/models` listing at once, so the picker is refreshed from
 * what the provider actually serves instead of what someone typed. The pure
 * form is separated from the store wiring so its copy and disabled states are
 * testable without a server.
 */
import React, { useState } from "react";
import type { AddProviderReply } from "./api";
import type { WorkbenchStore } from "./store";

export type ProviderProtocol = "openai" | "anthropic" | "responses";

export interface ProviderFormProps {
  busy: boolean;
  error?: string;
  notice?: string;
  /** Models the last successful add returned, for a one-line receipt. */
  added?: AddProviderReply;
  onSubmit(input: { name: string; baseURL: string; apiKey: string; api: ProviderProtocol; models: string[] }): void;
  onClose(): void;
}

/** Split a comma/newline list into trimmed ids, dropping blanks and duplicates. */
export function parseModelList(value: string): string[] {
  const seen = new Set<string>();
  for (const part of value.split(/[\n,]/u)) {
    const id = part.trim();
    if (id) seen.add(id);
  }
  return [...seen];
}

export function ProviderForm(props: ProviderFormProps): React.ReactElement {
  const [name, setName] = useState("");
  const [baseURL, setBaseURL] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [api, setApi] = useState<ProviderProtocol>("openai");
  const [models, setModels] = useState("");
  const { busy, error, notice, added } = props;

  const submit = (event: React.FormEvent): void => {
    event.preventDefault();
    props.onSubmit({ name: name.trim(), baseURL: baseURL.trim(), apiKey: apiKey.trim(), api, models: parseModelList(models) });
  };

  return (
    <form className="desktop-provider-form" aria-label="添加服务商" onSubmit={submit}>
      <div className="desktop-provider-head">
        <strong>添加服务商</strong>
        <button type="button" className="desktop-provider-close" aria-label="收起添加服务商" onClick={props.onClose}>×</button>
      </div>
      <label>
        <span>名称</span>
        <input aria-label="服务商名称" placeholder="例如 my-gateway" value={name} disabled={busy}
          onChange={event => setName(event.target.value)} />
      </label>
      <label>
        <span>接口地址</span>
        <input aria-label="接口地址" placeholder="https://api.example.com/v1" value={baseURL} disabled={busy}
          onChange={event => setBaseURL(event.target.value)} />
      </label>
      <label>
        <span>API Key</span>
        <input aria-label="API Key" type="password" placeholder="可选，默认存入系统凭据库" value={apiKey} disabled={busy}
          onChange={event => setApiKey(event.target.value)} />
      </label>
      <label>
        <span>协议</span>
        <select aria-label="接口协议" value={api} disabled={busy} onChange={event => setApi(event.target.value as ProviderProtocol)}>
          <option value="openai">OpenAI 兼容</option>
          <option value="anthropic">Anthropic</option>
          <option value="responses">Responses</option>
        </select>
      </label>
      <label>
        <span>模型名（可留空）</span>
        <textarea aria-label="模型名" rows={2} placeholder="留空则自动读取服务商的 /models 列表；填写了也会以最新列表为准"
          value={models} disabled={busy} onChange={event => setModels(event.target.value)} />
      </label>
      {apiKey.trim() && <div className="desktop-provider-warning">保存会将 Key 发往上方接口地址查询模型，请先核对地址。</div>}
      {error && <div className="desktop-provider-error" role="alert">{error}</div>}
      {notice && <div className="desktop-provider-notice" role="status">{notice}</div>}
      {added && added.models.length > 0 && <div className="desktop-provider-models">
        {added.discovered ? "已读取最新模型：" : "已保存模型："}{added.models.slice(0, 8).join("、")}{added.models.length > 8 ? ` 等 ${added.models.length} 个` : ""}
      </div>}
      {added?.warning && <div className="desktop-provider-warning">{added.warning}</div>}
      <button type="submit" className="primary" disabled={busy || !name.trim() || !baseURL.trim()}>
        {busy ? "正在读取模型列表…" : "保存并刷新模型列表"}
      </button>
    </form>
  );
}

export function DesktopProviderForm({ store }: { store: Pick<WorkbenchStore, "addProvider"> }): React.ReactElement {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [added, setAdded] = useState<AddProviderReply>();

  if (!open) {
    return <div className="desktop-provider-dock">
      <button type="button" className="desktop-new" onClick={() => { setOpen(true); setError(undefined); setNotice(undefined); setAdded(undefined); }}>
        ＋ 添加服务商
      </button>
    </div>;
  }

  const submit = (input: { name: string; baseURL: string; apiKey: string; api: ProviderProtocol; models: string[] }): void => {
    setBusy(true);
    setError(undefined);
    setNotice(undefined);
    setAdded(undefined);
    void store.addProvider({ name: input.name, base_url: input.baseURL, api: input.api, api_key: input.apiKey, models: input.models })
      .then(reply => {
        setAdded(reply);
        setNotice(reply.warning ? `服务商已保存，但${reply.warning}` : `服务商 ${reply.provider} 已保存，模型列表已刷新`);
      })
      .catch((cause: unknown) => { setError(cause instanceof Error ? cause.message : String(cause)); })
      .finally(() => { setBusy(false); });
  };

  return <div className="desktop-provider-dock">
    <ProviderForm busy={busy} error={error} notice={notice} added={added} onSubmit={submit} onClose={() => setOpen(false)} />
  </div>;
}
