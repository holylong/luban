import { useRef, useState } from "react";
import type { WorkbenchStore } from "./store";
import type { OutsidePolicy } from "../../core/types";
import { CODEX_DESTINATION } from "../../core/service-defaults";

const modes = { ask: "修改前确认", edits: "自动编辑", allow: "普通工具自动放行" } as const;
const outsideLabels: Record<OutsidePolicy, string> = { off: "关闭", files: "仅文件", shell: "仅命令", both: "文件和命令" };

/** Both Desktop views use the private backend's settings, never browser state. */
export function PersonalPermissions({ store }: { store: WorkbenchStore }) {
  const [saving, setSaving] = useState(false);
  const settings = store.node?.desktop_permissions;
  if (!settings) return null;
  const save = async (input: Parameters<WorkbenchStore["setPermissions"]>[0]) => {
    setSaving(true);
    try { await store.setPermissions(input); } finally { setSaving(false); }
  };
  const model = store.node?.model_id;
  return <section className="personal-permissions" aria-label="默认设置">
    <h3>默认设置</h3>
    <fieldset disabled={saving}>
      <legend>普通工具 · 所有工作区</legend>
      <p>自动编辑仅放行工作区内的修改。普通工具自动放行也包括执行命令和网络访问。</p>
      {settings.unreviewed && <p className="permission-warning">旧设置 {settings.unreviewed} 尚未确认，当前使用修改前确认。</p>}
      <div>{(Object.keys(modes) as (keyof typeof modes)[]).map(mode =>
        <button key={mode} aria-pressed={settings.mode === mode} onClick={() => void save({ mode })}>{modes[mode]}</button>)}</div>
    </fieldset>
    {settings.mode === "allow" && <fieldset disabled={saving}>
      <legend>Shell 命令 · 仅本机 Desktop</legend>
      <p className="permission-warning">开启后，所有工作区中使用默认设置的任务都会直接执行 Shell 命令，包括读取敏感文件、删除数据和重启。不再检查命令拒绝规则。</p>
      <div>
        <button aria-pressed={!settings.allow_all_commands} onClick={() => void save({ allow_all_commands: false })}>恢复命令检查</button>
        <button aria-pressed={settings.allow_all_commands} onClick={() => void save({ allow_all_commands: true })}>允许所有命令</button>
      </div>
    </fieldset>}
    <fieldset disabled={saving}>
      <legend>工作区外访问 · 逐次确认</legend>
      {settings.allow_all_commands
        ? <p>使用默认设置的任务已允许所有命令。下方设置仍适用于文件工具和其他模式的命令。</p>
        : <p>访问外部文件或执行跨目录命令时，先核对路径或完整命令。结果可能发送给模型。</p>}
      {settings.mode === "allow" && !settings.allow_all_commands && settings.outside !== "off" && <p>本机 Desktop 使用默认设置时，可在符合条件的提示中仅为当前任务授权目录。读取、写入、执行命令分别授权，任务结束即失效。</p>}
      {settings.legacy_outside && <p className="permission-warning">旧 allow_outside_workspace / allowOutsideWorkspace 不再授权，请重新选择。</p>}
      {settings.sandbox_off && settings.shell_review && <p className="permission-warning">当前 off 跳过命令路径检查，不解除文件限制。选择「仅命令」或「文件和命令」将恢复 soft 沙箱。</p>}
      {!settings.shell_review && <p className="permission-warning">当前沙箱不支持命令审批，仅适用于 soft 且未使用系统隔离后端。</p>}
      <div>{(Object.keys(outsideLabels) as OutsidePolicy[]).map(outside =>
        <button key={outside} aria-pressed={settings.outside === outside}
          disabled={!settings.shell_review && (outside === "shell" || outside === "both")}
          onClick={() => void save({ outside })}>{outsideLabels[outside]}</button>)}</div>
    </fieldset>
    {settings.share_with_phone !== undefined && <fieldset disabled={saving}>
      <legend>手机 · 跟随电脑</legend>
      <p>共享后，已连接的手机可在各工作区沿用上方的普通工具权限和规则，包括已放行的命令。手机仍需通过命令检查，不能沿用任务目录授权。</p>
      {!settings.mode_reviewed && <p>请先在上方选择一次普通工具权限。</p>}
      <div>
        <button aria-pressed={!settings.share_with_phone} onClick={() => void save({ share_with_phone: false })}>不共享</button>
        <button aria-pressed={settings.share_with_phone} disabled={!settings.mode_reviewed}
          onClick={() => void save({ share_with_phone: true })}>共享普通工具权限</button>
      </div>
    </fieldset>}
    {settings.trust_codex !== undefined && <fieldset disabled={saving}>
      <legend>原生 Codex · 所有工作区</legend>
      <p>授权后，本机终端、Desktop 和已连接手机的交互任务可向 {CODEX_DESTINATION} 发送消息、工作区信息、文件、图片、工具结果和凭据，可能产生费用。与工具权限和单个工作区授权分开。</p>
      <div>
        <button aria-pressed={!settings.trust_codex} onClick={() => void save({ trust_codex: false })}>不全局授权</button>
        <button aria-pressed={settings.trust_codex} onClick={() => void save({ trust_codex: true })}>全局授权原生 Codex</button>
      </div>
    </fieldset>}
    <p>工具权限从下一次提交生效，模型授权从下一次请求生效。只读和聊天模式不变。</p>
    {settings.remembered_model && model && <button disabled={saving} onClick={() => void save({ forget_model: model })}>撤销此工作区的模型地址授权</button>}
  </section>;
}

export function PermissionButton({ store }: { store: WorkbenchStore }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const settings = store.node?.desktop_permissions;
  if (!settings) return null;
  return <div className="desktop-provider-dock">
    <button className="desktop-new" onClick={() => dialog.current?.showModal()}>默认设置 · {settings.allow_all_commands ? "允许所有命令" : modes[settings.mode]}</button>
    <dialog className="desktop-question-dialog" ref={dialog} aria-label="默认设置">
      <PersonalPermissions store={store} />
      <button className="action" onClick={() => dialog.current?.close()}>关闭</button>
    </dialog>
  </div>;
}
