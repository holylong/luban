/* Add a provider from the terminal's /models flow.
 *
 * Only the name and base URL are required: `core/provider-setup.ts` asks the
 * endpoint for `/models`, persists the catalog and saves the key to
 * provider-auth.json. Model names typed here are kept only when the endpoint
 * lists them, so the picker always reflects what the provider serves now.
 */
import React, { useState } from "react";
import { Box, Text } from "ink";
import { useDialogInput, type DialogInput } from "./dialog-input.js";
import { addProvider, type NewProviderResult, type ProviderProtocol } from "../core/provider-setup.js";
import { ui } from "./terminal-label.js";
import { theme } from "./theme.js";

type Field = "name" | "baseUrl" | "apiKey" | "models" | "protocol";

const FIELDS: Field[] = ["name", "baseUrl", "apiKey", "models", "protocol"];

const PROTOCOLS: { value: ProviderProtocol; label: string }[] = [
  { value: "openai", label: "OpenAI 兼容" },
  { value: "anthropic", label: "Anthropic" },
  { value: "responses", label: "Responses" },
];

const LABELS: Record<Field, string> = {
  name: "名称",
  baseUrl: "接口地址",
  apiKey: "API Key",
  models: "模型名（可留空）",
  protocol: "协议",
};

/** Mirrors `parseModelList` in the web form: commas and newlines both split. */
export function parseModelInput(value: string): string[] {
  const seen = new Set<string>();
  for (const part of value.split(/[\n,]/u)) {
    const id = part.trim();
    if (id) seen.add(id);
  }
  return [...seen];
}

export function ProviderAddDialog({ home, workspace, inputRef, onAdded, onClose }: {
  inputRef?: React.RefObject<DialogInput | null>;
  home: string;
  workspace: string;
  onAdded(result: NewProviderResult): void;
  onClose(): void;
}): React.ReactElement {
  const [focus, setFocus] = useState(0);
  const [values, setValues] = useState<Record<"name" | "baseUrl" | "apiKey" | "models", string>>({
    name: "", baseUrl: "", apiKey: "", models: "",
  });
  const [protocol, setProtocol] = useState<ProviderProtocol>("openai");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const field = FIELDS[focus]!;

  const submit = async (): Promise<void> => {
    if (busy) return;
    if (!values.name.trim() || !values.baseUrl.trim()) {
      setMessage("请填写服务商名称和接口地址。");
      return;
    }
    setBusy(true);
    setMessage(ui`正在读取服务商 /models 并保存配置…`);
    try {
      const result = await addProvider(home, {
        name: values.name,
        baseUrl: values.baseUrl,
        api: protocol,
        apiKey: values.apiKey,
        models: parseModelInput(values.models),
      }, { workspace });
      setBusy(false);
      onAdded(result);
    } catch (error) {
      setBusy(false);
      setMessage(error instanceof Error ? error.message : String(error));
    }
  };

  useDialogInput(inputRef, (input, key) => {
    if (key.escape || (key.ctrl && input === "c")) {
      if (!busy) onClose();
      return;
    }
    if (busy) return;
    if (key.tab || key.downArrow) { setFocus(index => (index + 1) % FIELDS.length); return; }
    if (key.upArrow) { setFocus(index => (index - 1 + FIELDS.length) % FIELDS.length); return; }
    if (field === "protocol") {
      if (key.leftArrow || key.rightArrow) {
        const at = PROTOCOLS.findIndex(item => item.value === protocol);
        const step = key.rightArrow ? 1 : -1;
        setProtocol(PROTOCOLS[(at + step + PROTOCOLS.length) % PROTOCOLS.length]!.value);
      } else if (input && !key.ctrl && !key.meta) {
        const index = PROTOCOLS.findIndex(item => item.value === protocol);
        setProtocol(PROTOCOLS[input.toLowerCase() === "p" ? (index + 1) % PROTOCOLS.length : index]!.value);
      }
      if (key.return) void submit();
      return;
    }
    if (key.return) { void submit(); return; }
    if (key.backspace || key.delete) { setValues(current => ({ ...current, [field]: current[field].slice(0, -1) })); return; }
    if (key.ctrl && input === "u") { setValues(current => ({ ...current, [field]: "" })); return; }
    if (input && !key.ctrl && !key.meta) {
      const clean = input.replace(/[\x00-\x1f\x7f]/gu, "");
      if (clean) setValues(current => ({ ...current, [field]: (current[field] + clean).slice(0, field === "apiKey" ? 8192 : 512) }));
    }
  });

  const text = (fieldName: Field): string => {
    if (fieldName === "protocol") return PROTOCOLS.find(item => item.value === protocol)?.label ?? protocol;
    const raw = values[fieldName];
    if (fieldName === "apiKey") return raw ? ui`•`.repeat(Math.min(raw.length, 48)) : "（可留空）";
    if (fieldName === "models") return raw || "留空则自动读取 /models";
    return raw;
  };

  return <Box flexDirection="column" marginTop={1}>
    <Text bold color={theme.muted}>新增 Provider</Text>
    <Text color={theme.dim}>模型名可以留空：保存时会读取服务商的 /models 列表并刷新模型目录。</Text>
    <Text color={theme.dim}>保存时会向此地址发送密钥查询模型。优先使用系统凭据库；仅显式 file 模式保存明文。</Text>
    {FIELDS.map((item, index) => <Text key={item} color={index === focus ? theme.muted : undefined}>
      {index === focus ? ui`› ` : "  "}{LABELS[item]}: {text(item)}{index === focus && item !== "protocol" ? ui`▏` : ""}
    </Text>)}
    <Text color={theme.dim}>{ui`↑/↓ 或 Tab 切换字段${field === "protocol" ? ui` · ←/→ 或 P 切换协议` : ""} · Enter 保存并刷新 · Esc 返回`}</Text>
    {message ? <Text color={busy ? theme.yellow : theme.yellow}>{message}</Text> : null}
    {busy ? <Text>{ui`正在保存…`}</Text> : null}
  </Box>;
}
