import React, { useEffect, useRef, useState } from "react";
import { Box, Text } from "ink";
import { useDialogInput, type DialogInput } from "./dialog-input.js";
import { loginRelayAccount, type RelayEnrollment } from "../web/relay-login.js";
import { relayOrigin, RELAY_AUTOCONNECT, RELAY_PERMISSIONS } from "../web/relay-access.js";
import { ui } from "./terminal-label.js";
import { theme } from "./theme.js";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;

function parseRelay(value: string): { url: string; error?: string } {
  if (!value) return { url: "", error: "请输入中继地址" };
  try {
    return { url: relayOrigin(value) };
  } catch (error) {
    return { url: "", error: error instanceof Error ? error.message : String(error) };
  }
}

/** Account login for `/relay login`; the password never enters the composer. */
export function RelayLoginDialog({ home, relayUrl, onClose, onSaved, inputRef }: {
  inputRef?: React.RefObject<DialogInput | null>;
  home: string;
  relayUrl?: string;
  onClose(): void;
  onSaved(result: RelayEnrollment): void;
}): React.ReactElement {
  const [initial] = useState(() => parseRelay(relayUrl?.trim() ?? ""));
  const [relay, setRelay] = useState(initial.url);
  const [step, setStep] = useState<"relay" | "email" | "consent" | "password" | "busy" | "done">(initial.url ? "email" : "relay");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [message, setMessage] = useState(initial.error ?? "请输入账户邮箱");
  const [saved, setSaved] = useState<RelayEnrollment | null>(null);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

  const submit = async (): Promise<void> => {
    if (step !== "password") return;
    if (!password) { setMessage("密码不能为空"); return; }
    setStep("busy");
    setMessage(ui`正在登录并生成本机设备令牌…`);
    try {
      const result = await loginRelayAccount({ home, relayUrl: relay, email, password, writeConfig: true });
      if (!alive.current) return;
      setPassword("");
      setSaved(result);
      setStep("done");
      setMessage("");
      onSaved(result);
    } catch (error) {
      if (!alive.current) return;
      setPassword("");
      setStep("password");
      setMessage(`登录失败：${error instanceof Error ? error.message : String(error)}`);
    }
  };

  useDialogInput(inputRef, (input, key) => {
    if (key.escape || (key.ctrl && input === "c")) {
      if (step === "busy") return;
      onClose();
      return;
    }
    if (step === "busy") return;
    if (step === "done") { if (key.return) onClose(); return; }
    if (step === "consent") {
      if (key.return || input.toLowerCase() === "n") onClose();
      else if (input.toLowerCase() === "y" && !key.ctrl && !key.meta) {
        setStep("password");
        setMessage("请输入密码");
      }
      return;
    }
    if (key.return) {
      if (step === "relay") {
        const parsed = parseRelay(relay.trim());
        if (parsed.error) { setMessage(parsed.error); return; }
        setRelay(parsed.url);
        setStep("email");
        setMessage("中继已记录；请输入账户邮箱");
        return;
      }
      if (step === "email") {
        const value = email.trim();
        if (!EMAIL.test(value)) { setMessage("邮箱格式不正确，请检查后重试"); return; }
        setEmail(value);
        setStep("consent");
        setMessage(ui`允许该账号远程控制本机？按 Y 授权 · Enter / N / Esc 取消`);
        return;
      }
      void submit();
      return;
    }
    if (key.backspace || key.delete) {
      if (step === "relay") setRelay(current => current.slice(0, -1));
      else if (step === "email") setEmail(current => current.slice(0, -1));
      else if (step === "password") setPassword(current => current.slice(0, -1));
      return;
    }
    if (key.ctrl && input === "u") {
      if (step === "relay") setRelay("");
      else if (step === "email") setEmail("");
      else if (step === "password") setPassword("");
      return;
    }
    if (key.ctrl || key.meta || key.escape) return;
    const clean = input.replaceAll(/[\u0000-\u001f\u007f]/gu, "");
    if (!clean) return;
    if (step === "relay") setRelay(current => (current + clean.replaceAll(/\s/gu, "")).slice(0, 500));
    else if (step === "email") setEmail(current => (current + clean.replaceAll(/\s/gu, "")).slice(0, 320));
    else if (step === "password") setPassword(current => (current + clean).slice(0, 8192));
  });

  return <Box flexDirection="column" marginTop={1}>
    <Text bold color={theme.muted}>中继账户登录</Text>
    {step === "password" && <Text color={theme.dim}>密码只用于本次请求，不写入项目、会话、输入历史或配置。</Text>}
    <Text>中继：{relay || "（未填写）"}{step === "relay" ? ui`▏` : ""}</Text>
    {step !== "relay" ? <Text>邮箱：{email || "（未填写）"}{step === "email" ? ui`▏` : ""}</Text> : null}
    {step === "consent" && <Box flexDirection="column">
      {RELAY_PERMISSIONS.map(line => <Text key={line}>{line}</Text>)}
      <Text>{RELAY_AUTOCONNECT}</Text>
    </Box>}
    {step === "password" || step === "busy" || step === "done"
      ? <Text>密码：{ui`•`.repeat(Math.min(password.length, 32))}{step === "password" ? ui`▏` : ""}</Text> : null}
    {step === "relay" ? <Text color={theme.dim}>{ui`输入中继地址 · Enter 下一步 · Esc 取消`}</Text> : null}
    {step === "email" ? <Text color={theme.dim}>{ui`输入邮箱 · Enter 确认 · Ctrl+U 清空 · Esc 取消`}</Text> : null}
    {step === "password" ? <Text color={theme.dim}>{ui`输入密码（不回显）· Enter 登录 · Ctrl+U 清空 · Esc 取消`}</Text> : null}
    {step === "busy" ? <Text color={theme.yellow}>{ui`正在登录，请稍候…`}</Text> : null}
    {step === "done" && saved ? <Box flexDirection="column">
      <Text color={theme.green}>{ui`✓ 已登录 ${saved.email}`}</Text>
      <Text color={theme.dim}>设备令牌已保存到 {saved.envPath}（权限 600）</Text>
      <Text color={theme.dim}>已更新 {saved.configPath}；重启 luban 后，在电脑终端执行 luban pair 配对。</Text>
      <Text color={theme.dim}>{ui`每台电脑请单独登录；可在手机「设备 → 撤销授权」解绑。`}</Text>
      <Text color={theme.dim}>Enter 或 Esc 关闭</Text>
    </Box> : null}
    {message ? <Text color={theme.yellow}>{message}</Text> : null}
  </Box>;
}
