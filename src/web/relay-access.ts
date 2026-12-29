/** The origin shown at enrollment must be the one receiving the credentials. */
export function relayOrigin(value: string): string {
  const address = value.trim();
  const invalid = new Error("中继地址无效，请填写域名和端口，例如 https://relay.example.com");
  if (!/^(?:https?:\/\/)?[^\s\\/?#@\p{Cc}]+(?:\/(?:m\/?)?)?$/iu.test(address)) throw invalid;
  const scheme = /^https?:\/\//iu.test(address) ? ""
    : /^(?:localhost|127\.0\.0\.1|\[::1\])(?:[:/]|$)/iu.test(address) ? "http://" : "https://";
  let url: URL;
  try {
    url = new URL(scheme + address);
  } catch {
    throw invalid;
  }
  if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    throw new Error("中继地址需使用 HTTPS；只有本机回环地址允许 HTTP");
  }
  return url.origin;
}

export const RELAY_PERMISSIONS = [
  "配对后手机可查看工作区和会话、派发任务、审批操作，可能读写文件、执行命令。",
  "中继可见账号和连接信息，工作区内容端到端加密。网页版仍须信任中继下发的代码。",
  "请在电脑终端运行 luban pair，核对电脑编号，在手机「设备」中配对。",
  "可在手机「设备 → 撤销授权」解绑。退出账号不会解绑或停止任务。",
];
export const RELAY_AUTOCONNECT = "设备令牌保存在本机，之后终端和常驻后台会自动连接（全局设置）。";
