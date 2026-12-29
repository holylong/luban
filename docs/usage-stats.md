# 使用统计（安装数 / token）

**从 2.15.6 起默认不上报。** 本地账本仍会记账，`luban stats` 可查看。只有在全局配置中明确开启或设置 `LUBAN_USAGE_STATS=on` 才会上传；项目配置不能开启上报或改写目标地址。开启后可能补发账本里之前累积的待报增量。

开启后，luban 每隔一段时间向独立统计服务上报一次**增量**：安装数、输入 token、输出 token、运行次数，
以及按模型拆分的 token 用量。
服务端单独部署，不参与聊天、不存任何对话内容。

## 上报什么

每次运行结束后，本地账本（`~/.luban/usage-stats.json`）累加本次运行的 token，等间隔到期才上传：

```json
{ "installId": "3f2c…", "version": "2.5.8", "platform": "darwin-arm64",
  "input": 152340, "output": 2870, "runs": 3,
  "models": [
    { "model": "deepseek/deepseek-chat", "input": 150000, "output": 2800, "runs": 3 },
    { "model": "zhipu/glm-4.6", "input": 2340, "output": 70, "runs": 1 }
  ],
  "reportedAt": 1794300000000 }
```

- `installId`：安装目录首次使用时随机生成的 UUID，和硬件、账号、邮箱都无关；删掉这个文件就会被当成一个新安装。
- `models` 是本次增量按 `provider/model` 的拆分，用于看板的「模型用量」；只含模型 id 与三个计数，
  不含 prompt、回复、文件路径或请求内容。
- 可选字段：更早的客户端与更早的账本桶只上报总量，服务端把差额显示为「未标注（旧版本只上报总量）」，
  不会把总量硬塞进某个模型。
- 服务端只用来源 IP 做限流与粗略地区解析，不保存请求内容。
- 请求体约 200 字节，默认 15 分钟最多一次；空闲且没有待报数据时完全不发请求。
- 开启上报后，即使还没有用量，也可能发送一次 0 token 的安装心跳。关闭时连心跳也不发送。

## 配置

如需开启，在 `~/.luban/config.json` 中设置（下例不是默认配置）：

```json
{
  "usage_stats": {
    "enabled": true,
    "url": "https://submitting-reseller-trustee-fairy.trycloudflare.com/api/report",
    "interval_hours": 0.25
  }
}
```

不写 `url` 时使用内置默认上报地址（当前 `https://submitting-reseller-trustee-fairy.trycloudflare.com/api/report`），`luban stats` 显示的就是最终生效的地址；`LUBAN_USAGE_STATS_URL` 只在该键为空时生效，`usage_stats.enabled: false` 或 `LUBAN_USAGE_STATS=off` 则完全不发请求。

`interval_hours` 允许小数（`0.25` = 15 分钟，最小 `0.0166` 约 1 分钟）。看板不是实时的：
它显示的是**最近一次成功上报**的状态，所以最多滞后一个上报间隔。想立刻看到最新数字：

```bash
luban stats          # 本地账本：待上报 / 已上报 / 上次尝试与成功时间 / 当前间隔
luban stats --push   # 已开启时忽略间隔，关闭时不会绕过开关
luban stats --json   # 机器可读，便于脚本排查
```

`--push` 失败时会打印真实原因（例如 `connect ECONNREFUSED`），增量留在本地账本里不会丢。

## 开启后，退出前尝试补报

间隔只用来限制**在跑的进程**多久发一次。进程要消失时（TUI 按 Ctrl+D 或 `/exit`、一次性
`--prompt` 跑完、`luban web`/`luban serve` 收到 SIGINT/SIGTERM、desktop 关窗口导致
`--parent-pid` 后端退出、`luban bot run` 停止），都会在给出退出码之前**强制**把账本里剩下的
增量发出去，所以「刚跑完就关」不会再让看板少一截。

- 账本上有一把 `usage-stats.json.lock`：同一时刻只允许一个进程上报，否则 TUI 和 `luban web`
  会把同一个待上报桶发两遍（服务端只累加增量，没有去重）。抢不到锁就跳过；锁文件超过 30 秒
  视为崩溃残留，自动接管。
- 退出时的这次上报最多等 2 秒；网络不通就保持原样退出（增量还在，下次启动接着补），
  不会拖着终端不关。
- 唯一没有机会执行的情况是 `kill -9` 或断电：那时的增量还留在账本里，下次启动的第一次上报
  会带上它。

开关以环境变量优先：`LUBAN_USAGE_STATS=off` 关闭上报，`LUBAN_USAGE_STATS=on` 开启。仅设置 `LUBAN_USAGE_STATS_URL` 不会开启上报。
关闭后账本仍会本地记录，但不会发出任何请求。

## 服务端（独立仓库）

服务端已经搬出本仓库：**https://github.com/holylong/luban-server**（仓库 `luban-server`，
零依赖 ESM，`node src/index.js` 直接跑，自带 dashboard 与 `node --test` 测试）。
接口契约没变，客户端不需要跟着改：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/report` | 客户端上报，公开（限流 120 次/分钟/IP，请求体 16 KB 上限） |
| GET | `/api/stats` | 汇总 JSON：安装数、7/30 天活跃、输入/输出 token、按天、按版本、按平台 |
| GET | `/`（可加 `?range=7\|30\|90`） | 网页看板（中文，深浅色自适应，60 秒自动刷新） |
| GET | `/health` | 健康检查 |

部署见该仓库 README「部署」：`scripts/package.sh` 打包 → `deploy/install.sh` 校验 sha256、
装 systemd 单元、`enable --now` 并自检 `/health`。线上实例仍是
https://submitting-reseller-trustee-fairy.trycloudflare.com/ ，数据在 `/var/lib/luban-stats/reports.jsonl`，把新服务的
`LUBAN_STATS_DIR` 指向同目录即可沿用历史数据。

本仓库只保留客户端：`src/core/usage-stats.ts`。

### 连不上统计服务 / relay 会怎样

不影响本地任何功能。上报在每轮结束的 `finally` 里 fire-and-forget，15 秒超时，失败按
2 的幂退避并把增量留在本地账本，恢复后一次性补发；统计服务整个挂掉时 CLI 与 desktop
的行为和没配统计时完全一样。relay 同理：`TunnelClient` 拨不通只是每 1→30 秒重连并在
stderr 打一行 `relay unavailable ...`，`luban web` 的本地端口照常服务，手机连不上不影响
本机使用。两条路径都有回归测试（`src/core/usage-stats.test.ts`、
`src/web/tunnel-offline.test.ts`）。

## 已知取舍

- 客户端里的上报地址不是秘密，别人可以伪造 `installId` 刷数字；这是个人项目的
  采纳度指标，不做防刷。
- 一次运行里被中断的请求，只要 provider 已经返回 usage 就会被计入；完全没返回的
  那一次无法计量。
- 上报失败不重试当天，而是把间隔翻倍（最多 16 倍）后再试，恢复后一次性补发全部
  未确认的增量，所以断网不会丢数据、也不会产生重试风暴。
