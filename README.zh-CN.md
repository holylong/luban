<div align="center">

<img src="docs/assets/luban-logo.png" alt="luban" width="380" />

**AI 分布式通用助手**

终端 · 桌面 · 浏览器 · 手机 —— 同一份项目、同一套会话

[English](README.md) · **简体中文**

[安装](#安装) · [快速开始](#快速开始) · [Android 远控](docs/android-remote-control.md) · [常驻-bot](#常驻-bot) · [桌面工作台](#桌面工作台) · [配置模型](#配置模型) · [详细参考](docs/reference.md)

</div>

luban 在你的项目里读代码、改文件、跑命令、验证结果，把一个想法做到能运行、能验证；也能把任务交给局域网里的其他电脑执行。

> **默认关闭**局域网协作、手机中继和[使用统计上报](docs/usage-stats.md)。常驻服务默认只监听本机。要协作，先在可信电脑上设置相同的 `LUBAN_MESH_TOKEN`，再加 `--mesh`；要用手机远控，在电脑上运行 `luban login relay <HTTPS 中继地址>`，核对权限、重启 luban 后用同一账号登录手机。在电脑终端执行 `luban pair`，核对编号后在手机「设备」中配对。经中继传输的工作区内容端到端加密，网页版仍须信任中继下发的代码。详见[中继配对与撤销](docs/relay.md#7-电脑端接入与手机)。

> **首次使用请注意**：默认模型是第三方云服务，可能收到消息、工作区信息、文件片段、图片及工具结果。请先核对地址，敏感项目优先使用可信的本地模型。默认修改前确认，[电脑操控](docs/computer-control.md)默认关闭。旧用户请先看[权限、密钥与后台任务迁移说明](docs/security.md)。

## 亮点

| 能力 | 说明 |
| --- | --- |
| **过程可见** | 执行计划、命令输出，以及每处改动的文件路径、行号与前后对比 |
| **四端一套会话** | 终端 TUI、桌面 App、浏览器工作台、手机远控，进度与审批同步 |
| **同账号跨机协作** | [Mesh × Relay 配对](docs/relay.md#fleet)后，在终端说「把当前项目发到构建机，编译并取回产物」。按别名发现、加密增量传输，只执行接收端预设的命令。可单独开启[后台接收](docs/relay.md#fleet-background)，不用一直开着终端 |
| **局域网协作** | 按 [Mesh 双机操作指南](docs/reference.md#mesh) 设置共享密钥、验证连接、同步项目和交接任务，无需登录中继 |
| **模型自由** | 云端与本地模型、OpenAI 兼容、Anthropic、Responses，也能复用 Codex 账号 |
| **按需扩展** | 技能、MCP、编辑器插件,以及可搜索的[插件商店](docs/plugins.md) |
| **不藏权限** | 命令与文件操作都在你的机器上、以当前用户权限执行，不是沙箱 |

## 实测：同一个模型、同一个任务

同一个 `deepseek-flash`、同一份任务（单文件 HTML + Three.js 的体素宝塔花园，至少 2000 个方块）。历史对照在同一台 Mac 上串行执行，下面包含历史三方对照，以及后来在 Linux 本机复测的 Luban 2.10.19。最终画面：

<table>
<tr>
<td align="center" width="33%"><img src="docs/assets/bench/luban-2.10.19.jpg" alt="luban 2.10.19 实测产物" /><br /><b>luban 2.10.19</b><br />46 KiB · 1,214 lines</td>
<td align="center" width="33%"><img src="docs/assets/bench/codex.jpg" alt="codex 产物" /><br /><b>codex-cli 0.166.0</b><br />76 KB · 2,065 行</td>
<td align="center" width="33%"><img src="docs/assets/bench/dsh.jpg" alt="dsh 产物" /><br /><b>dsh 0.2.2-rc.5</b><br />89 KB · 2,445 行</td>
</tr>
</table>

| | luban 2.10.19 | codex-cli 0.166.0 | dsh 0.2.2-rc.5 |
| --- | --- | --- | --- |
| 端到端耗时 | **10 分 33 秒**（632.54 s） | 15.1 分钟（906 s） | 36.4 分钟（2182 s） |
| 模型调用 | 60 次（60 步） | 62 条命令 + 10 次改文件 + 1 次 MCP | 123 步 |
| 输入 token | 2,833,547 | 10,557,747 | 18,319,535 |
| 缓存命中 | 2,739,328 (96.7%) | 10,343,168（98%） | 18,245,504（99.6%） |
| 全价计费的输入 | 94,219 | 214,579 | **74,031** |
| 输出 token | 33,307（推理 0） | 126,819（推理 69,946） | 174,860 |
| 估算总费用 | **$0.085** | $0.279 | $0.342 |
| 产物结构 | 66,043 个体素 | 46 / 19 | 68 / 21 |
| 画面细节（边缘密度） | 0.0165 | **0.0220** | 0.0208 |
| 渲染复检 | 0 console error，画布 1280×800 | 0 console error，canvas 1280×800 | 0 console error，canvas 1280×800 |

耗时使用 `/usr/bin/time -p` 测量，token 由各运行时上报。Luban 2.10.19 在 Linux 上使用 `--thinking off` 复测，Codex 和 dsh 的数据来自早期 Mac 测试。各列均为单次运行。
费用按相同的 [DeepSeek 峰时单价](https://api-docs.deepseek.com/quick_start/pricing/) 估算，计入缓存输入、未命中输入和输出。Luban 对比图以 1280×800 单独复渲。

复现：

```bash
LUBAN_TRUST_MODEL_URL=https://api.deepseek.com/chat/completions \
node dist/cli.js -p "$(cat docs/demo-prompt.md)" --yes --model deepseek/deepseek-flash --thinking off
```

luban 的渲染自检来自内置 `render_html`：一次调用返回截图、console 报错、canvas/WebGL 状态和像素统计（亮度、饱和度、边缘密度、区域分布），没有视觉能力的模型也能据此判断画面是否真的出图。

[各版本 demo 的完整记录、截图与耗时排查](docs/demo-benchmarks.md#中文)

## 安装

在 [GitHub Releases](https://github.com/holylong/luban/releases) 下载安装包。想直接使用文件树、编辑器和终端，选 **Desktop 工作台版**；想先打开对话页，选 **Desktop DSH 对话版**。从 v2.15.15 起，两版可以同时安装、运行，共用配置与会话，分别记住上次的工作区，只检查各自版本的安装包。

| 平台 | CLI 终端版 | Desktop 工作台版 | Desktop DSH 对话版 |
| --- | --- | --- | --- |
| macOS x64 / arm64 | `luban-cli-<版本>-mac-<arch>.zip` → `./luban` | `luban-desktop-<版本>-mac-<arch>.dmg` → `luban.app` | `luban-desktop-dsh-<版本>-mac-<arch>.dmg` → `luban Desktop DSH.app` |
| Windows x64 | `luban-cli-<版本>-win-x64.zip` → `luban.cmd` | `luban-desktop-<版本>-win-x64.zip` → `luban-desktop.cmd` | `luban-desktop-dsh-<版本>-win-x64.zip` → `luban-desktop-dsh.cmd` |
| Linux amd64 / arm64 | `luban-cli_<版本>_<arch>.deb` → `luban` | `luban-desktop_<版本>_<arch>.deb` → `luban-desktop` | `luban-desktop-dsh_<版本>_<arch>.deb` → `luban-desktop-dsh` |

Windows 也可以下载对应的 `-setup.exe` 安装，从开始菜单启动。macOS 将 `.app` 拖入「应用程序」；若未生成镜像，下载同名 `.zip`。

安装包自带 Node.js，解压或安装后即可运行。macOS 首次打开若被 Gatekeeper 拦截，执行 `xattr -dr com.apple.quarantine .`。

从源码安装（Node.js 20 或更高版本）：

```bash
npm install && npm run build && npm link
```

## 快速开始

```bash
luban                                       # 在当前项目启动
luban /path/to/project                      # 指定项目
# 单次任务，仅在同意将项目上下文发往默认云端地址时使用：
LUBAN_TRUST_MODEL_URL=https://opencode.ai/zen/v1 luban . --prompt "解释项目入口"
luban gui .                                 # 启动本机对话页，自动打开浏览器
luban web . --port 8642                     # 只启动服务，手动打开对话页
```

要启动桌面应用？查看[桌面和浏览器启动命令](#启动命令)，选择新版对话页或原工作台。

启动后直接说目标，例如「解释这个项目的入口」。执行中可以继续补充要求，也可以用 `/queue <任务>` 排队。

常用命令：`/models` 选模型 · `/sessions` 恢复会话 · `/diff` 看改动 · `/export` 导出记录 · `/theme` 换配色 · `/skin` 换皮肤 · `/report weekly` 生成周报 · `/help` 查看全部。

**持续执行**　桌面端或 Web 点输入框下方的「目标」，写下任务和验收条件，例如「修复登录页错位，运行布局测试并确认通过」。终端可以直接输入 `/goal 修复登录页错位并通过布局测试`。目标模式沿用当前权限，允许跨过普通步数上限。遇到阻塞或连续没有进展时会暂停。在同一会话发送 `/goal` 可继续未完成的目标。

**带图提问**　选择支持视觉的模型，点「图片」、粘贴截图或将图片拖入输入框。执行过程中也能补图。每条消息最多上传 8 张 PNG、JPEG、WebP 或 GIF，合计不超过 8 MB。已发送的原图按工作区保存在 Luban 数据目录的 `attachments` 下，供恢复会话时使用。终端可以引用工作区文件，例如 `请检查 @"设计 稿.png"`，也可运行 `luban --prompt '/goal 对照 @"设计 稿.png" 调整首页并验证布局'`。

启动慢时用 `LUBAN_STARTUP_TRACE=1 luban` 打印各阶段耗时（`modules` / `config` / `mesh` / `render`，单位毫秒，含 Node 冷启动）。Windows 上 `modules` 通常最大：杀毒软件会逐个扫描启动时读取的模块文件，所以依赖按需加载，冷启动只读 ~260 个文件（早期版本 ~840 个）。

## 常驻 Bot

**用声音和摄像头操作 Creator**。构建后运行 `npm run soul`，或在 Creator 对话页选择「开启语音」。说「你好鲁班」，听到提示音后说「用摄像头看看我手里的东西」「明早九点提醒我带文件」或「开启连续对话」。本机检测唤醒词，豆包负责识别和朗读。详见 [灵魂模式及隐私说明](docs/creator.md#灵魂模式)。

Bot 是桌宠的灵魂，在后台身体里自称「造物主」：**桌面 App 启动时自动拉起 worker**，状态灯显示未启动 / 待命 / 干活中 / 出错 / 锁残留，点开可看机器负载与内存、活跃 Agent、进程信息、最近任务结果、token 用量和待授权申请；退出 App 时请求停止自己启动的 worker（外部 worker 不会被抢占或停止）。

也可以完全脱离桌面使用：

```bash
luban bot run                                        # 启动本机后台任务队列
luban bot add "检查项目并总结风险" -w /path/to/project  # 另开终端下任务
```

支持 `--at` 定时、`--every` 周期执行、`list` 查看结果、`cancel` 取消任务。需审批操作由独立权限文件授权，未授权则记录申请；用 `luban bot permissions` 初始化，`luban bot requests` 查看申请。

macOS 登录后自动启动与权限边界见 [Bot 使用指南](bot.md)。

## 桌面工作台

### 启动命令

原版 Desktop 无需参数就能进入工作台。Desktop DSH、源码版和 Web 默认打开对话页。

| 想打开的界面 | 安装版（在项目目录运行） | 源码版（在 luban 仓库根目录运行） |
| --- | --- | --- |
| 桌面工作台 | `luband .` 或 `luban-desktop .` | `npm run desktop -- --workbench .` |
| 桌面对话页 | `luban-desktop-dsh .` | `npm run desktop -- .` |
| 浏览器对话页 | `luban gui .` | `npm run gui -- .` |

`.` 表示当前目录，可换成项目路径，例如 `npm run desktop -- --workbench /path/to/project`。首次从源码运行，先用 Node.js 20 或更高版本执行 `npm install && npm run build`。Windows/macOS 便携包需将解压目录加入 `PATH`。

在 DSH 中也可用 `luban-desktop-dsh --workbench .` 直接进入工作台。桌面端省略目录时打开上次的工作区，首次为用户主目录。`luband` 使用已安装的原版 Desktop，不会加载当前仓库的代码。若 `luban gui .` 提示没有 `gui` 命令，用 `luban --version` 检查 CLI 版本，或改用上表的源码命令。

**命令很快返回？** 源码版和两款安装版可以同时运行。再次启动同一款应用时，命令会把请求交给已有进程并返回。关闭窗口通常只是隐藏到托盘；要重启，请先在对应的托盘菜单选择「退出」。

### 切换界面和工作区

桌面对话页选「更多 → 打开工作台」，工作台点「对话」返回。浏览器里的同名入口打开原 Web 工作台（`?workbench=1`），不会启动桌面应用。切换项目可用「文件 → 打开项目文件夹」（`Ctrl/⌘ O`）。

左栏可新建、搜索或切换会话。输入框按 `Enter` 发送、`Shift+Enter` 换行；切到「轨迹」查看执行过程。可在左下角设置中添加模型服务商。

- **标准**：按工作区权限处理文件、运行命令。**聊天**：保留对话历史，只提供公网链接读取工具，不开放文件、终端和插件工具。
- **PTC**：批量调用工具，再按关键词筛选、去重和统计返回的文本行。**极简**：仅使用终端和图片工具。**创造**：辅助编写工作区内的可复用技能。这三种模式仍受工作区权限限制。

### 工作台功能

| 区域 | 做什么 |
| --- | --- |
| **桌宠** | 启动桌面 App 自动出现，同时拉起 bot worker；头顶「造物主」状态灯可展开任务与运行状态面板，bot 任务完成后气泡播报结果。点机器人打开主界面；拖入文本/代码文件并确认“喂给 luban”，处理时动画、完成后气泡返回结果。关闭主窗口会隐藏并保留桌宠，文件菜单可退出 |
| **编辑器** | 文件树 + 多标签编辑、语法着色、`⌘P` 快速打开、`⌘S` 保存，保存前校验磁盘版本并拦截冲突 |
| **中间区域** | 「代码 / 当前修改」共用同一个位置，新编辑自动展示对比；编辑器不卸载，未保存内容不会丢 |
| **控制台** | 一次性命令实时输出，可停止、可回看，可切 Markdown 或原始文本 |
| **终端** | 真 PTY（xterm.js），提示符、颜色、`cd`、`ssh`、`vim` 都按普通终端工作 |
| **会话** | 多轮合并成一条时间线，执行中可直接追加指令并自动排队；思考过程默认折叠；标题由模型按任务主题命名 |
| **主题与模型** | 复用 CLI 的配色与模型列表，支持推理强度档位并记忆选择 |

细节与已知限制见 [桌面工作台参考](docs/reference.md#桌面工作台)。

## 配置模型

默认云模型 `opencode-zen/deepseek-v4.1-flash-free` 不需要个人密钥，首次使用须确认地址。换成自己的模型或账号按下面走。终端与桌面内嵌终端里的 `/models` 是同一个入口。

| 想做的事 | 操作 |
| --- | --- |
| 换模型 | `/models` 选择；支持原生推理强度的模型会多出档位 |
| 配 API Key | `/models` 里选中 provider 按 `Ctrl+A`：`K` 输入、`D` 删除、`O` 打开服务商密钥控制台 |
| 新增服务商 | 在 `/models` 按 `Ctrl+N`，或在桌面 / 网页工作台左栏点「＋ 添加服务商」：填名称、接口地址（和可选 Key）。模型名可以留空，保存时会读取服务商的 `/models` 列表并立即刷新模型目录；即使手填了模型名，也以最新列表为准 |
| 用 Codex 账号 | 先装 `@openai/codex`，在 `/models` 里按 `L` 走设备码登录，再选 `codex/default` |
| 接自己的 OpenAI 兼容接口 | 用上面的「新增服务商」，或手写 `~/.luban/config.json` 的 `base_url`、`api_key_env`、`models`，示例见 [config.example.json](config.example.json) |

**内置 provider**：`codex`、`deepseek`、`dashscope`、`opencode-go` / `opencode-zen`、`opendesign`、本地 Qwen / Strata。`opendesign` 自带模型表但仓库不附带网关地址，要先填 `providers.opendesign.base_url` 再设 `OPEN_DESIGN_API_KEY`；OpenCode 用 `OPENCODE_API_KEY` 或 `OPENCODE_ZEN_API_KEY`。

**Key 存在哪**：新保存的密钥按服务商和地址绑定，默认存入系统凭据库。无法使用时请解锁或改用专用环境变量，不自动降级为明文。请在 `/models` 核对地址后用 `Ctrl+A` 重新保存或移除旧密钥。未绑定地址的旧明文条目不再用于请求，但仍在磁盘上，直至替换或删除。怀疑失密时请检查用量并及时轮换。

**启动配置**：`~/.luban/config.json` 不存在时生成无密钥的起始配置，已有文件只[补齐缺失的默认项](docs/default-config.md)，保留自定义设置。文件工具默认限于工作区，修改前确认。旧自动授权不会直接恢复。项目配置只能调整显示偏好和降低步数上限，不能指定模型网关、授予权限或启用 MCP 服务。

**无人值守任务**：`--yes` 只影响普通工具审批，不代替模型授权。请使用不带密钥和自定义请求头的可信回环模型，或核对完整地址后仅为本次命令设置 `LUBAN_TRUST_MODEL_URL`。此变量按地址授权，适用于继承该变量的进程及其所有工作区。

协议切换、额度与重连见[详细参考](docs/reference.md#配置)。

## 打包发布

安装开发依赖后运行 `npm run release`，自动为当前系统打包 CLI、Desktop、Desktop DSH、Creator 和 Soul（灵魂模式），产物及 SHA-256 校验清单保存在 `release/`。Soul 自带语音组件，启动时进入灵魂模式，无需另装 Creator。

```bash
npm run release -- --kind desktop       # 只打包工作台版
npm run release -- --kind desktop-dsh   # 只打包对话版
npm run release -- --kind soul          # 只打包灵魂模式
npm run release -- --dry-run            # 预览而不构建
```

支持 Linux、Windows、macOS，需在对应系统上运行；完整选项及发布流程见 [发布指南](docs/release.md)。脚本不会自动提交、打标签或上传。

## 更多

局域网协作、手机远控、皮肤与加载宠物、日报周报、MCP 与编辑器接入、安全边界、开发验证，见 [详细参考](docs/reference.md)。想快速验证一条链路（模型、工具、审批、渲染、远控）是否正常，见 [提示词自测集](docs/prompts.md)。版本变化与升级说明见 [版本记录](CHANGELOG.md)。

## 许可

[MIT](LICENSE)。第三方依赖各自保留原许可证，随包分发的主要是 MIT / ISC / Apache-2.0 / BSD。两款 Desktop、Creator 和 Soul 安装包内还包含 Electron 与 Chromium，按它们各自的许可证分发。
