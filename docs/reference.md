# 详细参考与历史实现说明

本文保留原 README 的详细配置、开发验证和历史实现说明。新用户请先阅读 [README](../README.md)。

想用现成的提示词逐条验证链路，见 [提示词自测集](prompts.md)。

Node.js/TypeScript 版 luban。它使用 Ink 渲染风格的终端工作台，原生实现了
Python luban 的局域网发现、节点通信、远程任务和工作区同步。

需要 **Node.js 20 或更高版本**。模型侧支持 OpenAI 兼容的 Chat Completions、
Anthropic Messages、Responses API，以及通过 Codex 的 ChatGPT 登录（默认直连 Codex 后端，
可回退官方 CLI）使用订阅账号；交互侧提供交互式 TUI、非交互 `--prompt`
和浏览器工作台三种入口，共用同一套会话与 Mesh job 存储。

### ChatGPT Plus 登录 Codex

先安装官方 Codex CLI，使 `codex` 在 PATH 中可用。运行 `luban login codex`，在浏览器中用 ChatGPT Plus 账号完成登录。新配置可参考 [config.codex.example.json](../config.codex.example.json)；如果已有 `~/.luban/config.json`，只需将其中的 `model` 字段改为：

```json
{
  "model": {
    "active": "codex/gpt-6-sol",
    "codex_mode": "native",
    "reasoning_effort": "xhigh"
  }
}
```

`active` 选择模型，`reasoning_effort` 是该模型的二级推理强度，可写 `low`、`medium`、`high`、`xhigh`、`max`，支持的模型还可选 `ultra`；省略时使用 Codex CLI 的默认设置。运行 `luban` 即按配置启动，也可用 `luban --model codex/gpt-6-sol` 临时指定模型。在 TUI 中输入 `/models`，先选择 `codex` provider，再选择 Codex 模型和推理强度；选择结果会保存到 `~/.luban/node-preferences.json`，供下次启动使用。内置模型有 `codex/default` 以及 Codex CLI 当前账号可用并标记为可见的模型（luban 读取 `~/.codex/models_cache.json` 自动同步，未获取到缓存时回退到内置清单），实际可用性以账号和 Codex CLI 为准；也可用 `codex/<模型名>` 指定 CLI 支持的其他模型。

`codex/default` 使用 `~/.codex/config.toml` 中的默认模型；未在 luban 中设置 `reasoning_effort` 时，也使用其中的默认推理强度，例如 `model_reasoning_effort = "high"`。`LUBAN_CODEX_EFFORT=xhigh luban` 可覆盖本次进程的推理强度。这个后端复用 Codex CLI 的登录状态（`~/.codex/auth.json` 中的 ChatGPT token），无需 OpenAI API key；登录失效时重新运行 `luban login codex`。

#### 直连 Codex 后端（默认）

默认不再每次调用都启动 `codex exec`，而是拿同一份 ChatGPT 登录直接请求 Codex CLI 自己的后端
`https://chatgpt.com/backend-api/codex/responses`：把 luban 自己的系统提示和工具 schema 作为
一次 Responses 请求发出，结果以 SSE 流式返回。这样省掉了 Codex CLI 的固定提示和内置工具定义
（实测每次调用约 1.5 万输入 token）以及子进程开销：同一句「Reply with exactly: OK」的实测单次
调用从约 8 秒降到约 2–3 秒，带一次工具调用的两轮任务从约 17 秒降到约 5 秒。

- 在 `~/.luban/config.json` 的 `model.codex_mode` 中选择 `native`（默认，直连）或 `cli`（通过 `codex exec`）。修改后重启 Luban 生效。
- 启动时设置 `LUBAN_CODEX_MODE=native` 或 `LUBAN_CODEX_MODE=cli` 可以临时覆盖配置文件。`auto` 沿用直连行为。
- access token 过期时用 `auth.json` 中的 refresh token 刷新，并把新 token 原子写回
  `~/.codex/auth.json`，Codex CLI 与 luban 的登录因此保持一致。
- 直连时图片附件按 Responses 规范发送；请求失败不会改用 CLI 重发上下文。

<a id="codex-proxy"></a>

**原生 Codex 的网络代理**。如果浏览器可以打开 ChatGPT，但 Luban 显示 `chatgpt.com:443` 连接超时或 `ECONNRESET`，请检查下列设置。

- 模型请求和默认登录刷新优先使用 `HTTPS_PROXY`，其次使用 `HTTP_PROXY`。支持 HTTP 或 HTTPS 代理。可用 `NO_PROXY` 排除指定域名，如 `chatgpt.com,auth.openai.com`。小写变量同样有效。更改环境变量后请重新启动相应的 Luban 进程。
- 未指定代理环境变量时，Windows 版会读取当前用户已启用的手动代理和例外列表。系统代理设置最多缓存 30 秒。仅配置了自动脚本（PAC）时，请通过环境变量指定代理地址。
- 这项设置只适用于原生 Codex 的对话接口和默认登录刷新接口。其他模型、`web_fetch`、局域网服务和外部 Codex CLI 沿用各自的网络设置。

以下说明仅针对 CLI 模式。

同一运行器内，Codex 会复用已完成的 CLI 线程并只发送新增消息；TUI 复制会话数组、
更新计划或记录验证不会再触发全量重发。计划和验证状态发生变化时，增量请求会明确
替换线程中的旧状态。更改工具清单、模型、历史或项目规则，实际压缩历史，以及失败或
取消的调用仍会使线程失效；重新启动 luban 或更换运行器后也需要重新建立线程。
Codex 自行管理输出长度，luban 的 `max_tokens` 不会传给 CLI，也不会被当作额外上下文
预留；本地上下文预算仍使用 `context_window` 和 `context_reserve`。
Codex 不执行额外的会话标题请求。`model.timeout` 对 Codex CLI 是连续无事件输出的等待上限，活动中的长调用会延长等待。停滞或取消时先终止 CLI，5 秒内未退出则强制清理；确认子进程关闭后才可能重连，不并发重放同一调用。AGENT/AUTO 的临时网络失败按下文持续恢复策略处理；重试可能产生额外模型用量。
CLI 返回的线程累计 token 用量会先与上次成功调用的累计值作差，再计入当前请求，
避免续接时把之前的输入、缓存和输出用量重复相加。
JSON 工具转接和 luban 指令仍有额外上下文开销，因此不能保证订阅消耗与直接使用
Codex CLI 完全相同；token 统计也不直接等于订阅额度扣减比例。

在 TUI 中，`/status` 显示当前模型、会话上下文估计和 ChatGPT Codex 额度剩余比例、重置时间、可用重置卡数量；`/status <peer>` 查询 mesh 节点。`/usage` 显示额度和每日 token 活动，`/usage weekly` 和 `/usage cumulative` 可切换统计周期。在 `/usage` 页面按 `r`，或输入 `/usage reset`，会先显示确认界面；按 Enter 才尝试使用一张可用重置卡，Esc 取消。用量统计读取失败不影响额度与重置入口；兑换成功后即使额度刷新失败也保留兑换结果，避免误用第二张卡。请求完成后会重新读取额度。额度、用量和重置卡通过官方 Codex App Server 获取，不读取或复制本地登录令牌。

## 目录

- [特性总览](#特性总览)
  - [终端工作台（TUI）](#终端工作台tui)
  - [Agent 运行时](#agent-运行时)
  - [工具、权限与安全](#工具权限与安全)
  - [代码智能与项目规则](#代码智能与项目规则)
  - [同账号跨网协作（Mesh × Relay）](relay.md#fleet)
  - [局域网协作（Mesh）](#局域网协作mesh)
  - [Web 工作台](#web-工作台)
  - [集成（MCP / 编辑器 / 兼容）](#集成mcp--编辑器--兼容)
- [桌面工作台](#桌面工作台)
- [安装](#安装)
- [配置](#配置)
- [日常交互](#日常交互)
- [工作日报、周报、月报与年报](#工作日报周报月报与年报)
- [运行时的实时反馈](#运行时的实时反馈)
- [模型交互日志（排查用）](#模型交互日志排查用)
- [速度与规划](#速度与规划)
- [局域网协作](#局域网协作)
  - [远程任务和本地任务一样可见](#远程任务和本地任务一样可见)
  - [排障](#排障)
- [原生 Web 后台](#原生-web-后台)
- [常驻后台：一台机器一个入口](#常驻后台一台机器一个入口)
- [手机远控：服务器、节点与 Android 客户端](#手机远控服务器节点与-android-客户端)
- [脚本模式](#脚本模式)
- [运行中补充指令](#运行中补充指令)
- [代码导航与项目规则](#代码导航与项目规则)
- [长任务与恢复](#长任务与恢复)
- [插件与编辑器接入](#插件与编辑器接入)
- [安全边界](#安全边界)
- [开发验证](#开发验证)
- [项目结构](#项目结构)

## 特性总览

### 终端工作台（TUI）

- `AUTO` / `AGENT` / `ASK` 三种工作模式，`Shift+Tab` 直接切换。
- **单一记录流**：对话、工具调用、文件编辑与状态提示按真实发生顺序排成一条时间线，共用一个滚动位置；不再是"对话窗口 + 执行详情窗口"两块拼接，结论也不再重复置顶，`/details` 只控制工具输出的完整程度。
- 输入框支持多行：粘贴整段文本会原样进入（`\r\n`/`\r` 统一为换行、制表符展开为空格），`Ctrl+J` 或 `Shift+Enter` 换行，`Enter` 提交。输入框高度受屏幕约束（最多约屏幕的 1/3），并随光标滚动，长文本粘贴后再也不会把光标和尾部顶出屏幕；多行时光标可用 ↑↓ 移动，单行时 ↑↓ 仍是历史召回。工作中可继续输入补充指令，`/queue` 排队下一任务，待处理消息随会话保存。
- **右键菜单**（默认 `/mouse app`）：在输入框里可以粘贴、复制或清空草稿，清空后再右键可恢复。在输出区可复制选区、当前行、链接地址、上次回答或当前可见的输出，也可粘贴到输入框。左键点击菜单项，或按 `↑`/`↓` 后按 `Enter`；`Esc` 或点击菜单外关闭。只有选「粘贴」才会读取运行 CLI 那台机器的剪贴板，在光标处插入文本，不会自动发送。SSH 下要粘贴本机内容，请用终端的粘贴快捷键。若终端不转发右键，或希望使用终端自己的菜单，可输入 `/mouse native`。
- 鼠标滚轮、**拖动右侧滚动条**或 `PageUp`/`PageDown` 翻阅整条历史。滚动条常驻在主面板右缘（`│` 轨道、`█` 滑块）：按住拖动即按比例滚动，点击轨道上下翻页，滑块位置与百分比读数始终反映当前视口。复制默认由 **luban 接管**（`/mouse app`，装完即为默认）：输出区拖选用按配色现算的高对比底色 `selectionFill()`（强调色去饱和后与画布拉开一整档亮度），它只填拖过的那几个字符、不铺满整行，并按 markdown span / 代码 token 切片后再上色，所以语法颜色还在，松开即复制；滚轮滚动转录、可拖右侧滚动条、点击链接；按住 `Shift` 拖选仍走终端原生选区。`Ctrl+Y` 复制上次回答（运行中也可用），`/copy` 复制回答与最近工具记录。`/mouse native` 把鼠标交回终端，拖选就是终端自己的选区，选中即复制 / `Ctrl+Shift+C` / 右键直接写进系统剪贴板，滚轮滚的是终端回滚区（`PageUp`/`PageDown` 翻页）。系统剪贴板用 Windows PowerShell、macOS 的 pbcopy/pbpaste 或 Linux 的 wl-clipboard、xclip、xsel（也可用系统 Python 的 GTK 3 绑定）；复制还会发送 OSC52。输出区里的 `http/https` 链接**点击即用默认浏览器打开**（`/token` 等对话框里的链接同样可点）：开启鼠标上报后终端自己不再处理点击，所以由 luban 命中该列地址再交给系统打开。按住 `Shift` 拖选则走终端原生选区。滚动位置经过钳制，不会出现“滚过头后要往回滚很多格才动”的空转。
- `/plan` 显示任务计划面板，`/verify` 打开验证记录面板（逐条列出测试命令、通过/失败、输出摘要，并显示计划验证门禁状态），`/pending` 查看待处理指令，`/diff` 查看工作区 Git 变更；退出/切换会话会清理受管理的后台进程。
- `/` 命令发现、Tab 补全、`Ctrl+P` 模型选择、`Ctrl+O` 会话选择；`/models` 里 `Ctrl+A` 配 provider 鉴权、`Ctrl+N` 新增服务商（模型名可留空，保存时自动读取 `/models` 并刷新列表）。
- `!command` 直接 shell，不经过模型。
- JSON 会话持久化、最近会话选择器与 `--resume` 恢复。

### Agent 运行时

- OpenAI-compatible Chat Completions + SSE 流式响应，以及原生 Anthropic Messages；支持多 provider/多模型。
- 工具循环：文件读写、精确编辑、glob、grep、目录、shell。
- 严格检查 SSE 完成标记、错误事件、输出截断和工具参数，断流不会误报成功；连接在输出中途断开时保留已收到内容并让模型接着写，不再丢掉整段回答。
- 通用 Agent runtime：任务内上下文压缩（含工具定义预算）、瞬时错误退避重试、并行只读工具调用；网关漏传的 DeepSeek XML 风格工具调用会被还原成真正的调用而不是当作正文。
- 压缩通知只在一次任务首次丢弃历史时写入记录（`Compacted N older messages`），之后每一步的再次压缩只更新工作行里的累计条数；否则长任务会把「Compacted 2 older messages」按步数刷满整条历史。
- **并行只读工具**：同一条消息里连续的只读调用（读文件、搜索、列目录等）真正并发执行，写与 shell 保持严格串行；结果仍按调用顺序写入记录。
- `update_plan` / `read_plan` 维护任务计划，`record_verification` / `read_verification` 记录测试命令与通过状态；计划与验证随会话保存、压缩保留，未验证成功会明确标注。`@截图.png` 以原生视觉部件发给视觉模型（OpenAI/Anthropic/Responses 三客户端全支持，8MB 上限，会话只存路径）。
- **提示词缓存**：缓存只认逐字节相同的前缀，所以每次请求的开头必须不动。系统提示、命中的 AGENTS.md、压缩摘要合成固定开头，`update_plan` / `record_verification` 写入的 `[luban …]` 记录改到请求尾部以用户消息追加（`src/core/wire.ts` 的 `splitPrompt`），不再折进开头——一次计划更新或一次验证记录不会再让整段对话掉出缓存（修复前一条验证记录就把下一条请求的前缀从 100% 砍到 47%）。Anthropic 客户端在固定开头和对话末尾各打一个 `cache_control: ephemeral` 断点（此前完全没有显式断点，Claude 系模型命中率只能是 0）。命中率只按 provider 上报的缓存 token 计算，未上报就不显示，不会用 0% 冒充命中失败。
- 大工具结果自动归档（`tool_output.retention_days`/`max_bytes` 自动清理，默认 7 天/500MB），`read_tool_output` 按页回读，避免为找回日志重复执行命令。
- 可选会话历史镜像（`history.enabled`）：把每条消息追加进 SQLite，用 `luban history` 或 `GET /api/history` 检索历史，会话 JSON 始终是权威记录。
- CLI/TUI 在工具调用前后保存进度；中断后恢复会补齐消息协议并标注执行状态未知。

### 工具、权限与安全

- 显式 ASK 在运行时限制为只读，即使 `--yes` 也不放行写入、shell、网络和委派。
- **非零退出码按数据返回**：`bash` 结果以 `[exit code: N]` 标记，不再把 `grep` 未命中、`git diff --quiet`、`test -f` 这类正常非零退出报成 TOOL ERROR；只有命令真的跑不起来（超时、被杀、沙箱拦截、spawn 失败）才算工具失败。
- 交互审批带超时（默认 600 秒，可配置），无人应答会明确拒绝而不是无限挂起；默认权限为 `ask`（修改文件、运行命令、联网前确认）。普通审批可按 `a` 在本次会话内不再询问，模型地址确认、工作区外访问及电脑操控等除外。
- 模型请求重试和失败提示写入可滚动的执行时间线；底部状态行只显示当前进度，避免旧错误一直贴在输入框旁。
- 全局配置的 `deny` 规则优先于会话信任。使用旧 `allow` 列表前请逐条核对并显式设置 `permission.allow_reviewed: true`。
- 写入、shell 和网络工具支持会话信任；`--yes` 可关闭常规询问。`bash` 带软沙箱：拦截毁灭性命令、工作区外写入/重定向和自定义 deny，可选禁用网络与 `bwrap` 后端（非 OS 容器，见[安全边界](#安全边界)）。soft 模式下，包含 `reboot` / `shutdown` 的命令（包括 Python、SSH、ADB 远程操作）会显示完整命令并要求“允许一次”；会话信任和 `--yes` 不能代替本次确认。strict 模式仍拒绝这些操作。确认只豁免本条命令的重启/关机匹配，其他拦截仍有效；无交互审批通道的 headless / ACP 自动放行也不能授权该操作。简单的字面量查询（例如 `grep reboot history.log`）不再因关键字误拦截，脚本和复杂 shell 表达式仍保守检查。
- 安全统一 diff、免授权 Git 上下文、后台命令查询/终止和独立上下文子 Agent。
- 不创建 commit 的 Git 工作树 checkpoint/revert（含未跟踪文件，50 MiB 安全上限）。
- `bash pty:true` 经 `script(1)` 分配真 PTY（`[ -t 1 ]` 为真，curses/进度条可用；前台限定，与 OS 沙箱后端互斥）。`delegate_task` 支持 `use_worktree` 把写任务隔离到临时 git worktree，`auto_merge` 自动合入（冲突文件存 `.luban/conflicts/` 双副本），`delegate_tasks` 可并行运行 2～4 个只读研究/审查子 Agent；子任务步数计入父任务总预算，父取消会回收。
- 原生 `web_fetch`（HTML 文本化、超时和 2 MiB 响应上限）。
- 原生 `render_html`：一次调用用无头 Chrome 渲染本地 HTML 或 URL，返回截图路径、console 错误、未捕获异常、失败请求、canvas/WebGL 状态（含渲染器）。实测同一页面 3.4 秒出结果，而模型自己用 `bash` 拼 Chrome + DevTools 脚本要 244 秒——体素花园那次 893s 里 244s 是这么烧掉的。不需要 playwright 依赖，直接走 CDP；浏览器按 `LUBAN_CHROME` → Chrome/Chromium/Edge/Brave 常见安装路径顺序查找，缺浏览器时报错而不是静默失败。截图落在 `<workspace>/.luban/render/`；结果里还带一份 `pixels` 文字摘要（平均亮度、distinct 颜色数、最大色块占比、是否空白、48×16 的 ASCII 明暗图），因为无视觉的模型拿到 PNG 只能干猜——实测它为此去试 `chafa`/`img2txt`/`ollama`，还把 base64 贴给视觉接口，白烧 82 秒；现在直接读摘要就能判断「空白 / 一片死白 / 中间有深色物体」。摘要里还有调色板（最多 5 个十六进制色 + 占比）、平均饱和度、纯白/纯黑像素占比、边缘密度 `edgeDensity`（屏幕原生分辨率下的邻域对比度，直接反映“画面里到底有多少结构”）、3×3 区域亮度与主色，以及把数字翻译成人话的 `warnings`（`blank` / `washed-out` / `clipped` / `desaturated` / `flat` / `sparse`）——例如「整体 182/255、饱和度 0.2，顶部三分之一 231/255 且主要是 #dfeaf3，说明天空接近纯白、剪影全糊了」。这条告警来自实测：codex 的天空是 `#171022`（亮度 20）、luban 是 `#dfeaf3`（亮度 231）配 `#e4eef5` 的雾，画面对比度差了一倍，而旧版摘要只报「不空白」，模型看不出问题。另有可选 `probe`：在页面里求值一段 JS 并返回 JSON（例如 `window.scene.children.length`、`mesh.count`），让模型核对「真的建了 4800 个方块」而不是相信自己写的注释。

同一个 `deepseek-flash` 直连 API 的实测可以排除「luban 偷偷限了长度」：单次请求 `max_tokens` 写 128000 会被接受，模型自己写到 8866 token（29.7KB）就 `finish=stop`；`--thinking off` 反而更小（14.5KB / 423 行）也更快（67s），因为思考关掉后模型直接交最少量的活。所以自检工具真正的风险不是限长，而是**把「通过检查」变成停止条件**：所以规则 2b 明确写了「检查通过是下限，不是终点」，`sparse` 的阈值也卡在参考画面前面，让「无警告」等于「和好画面一样丰富」。另有一层 `thin`（0.020–0.024）：能看懂但不够细腻，和参考画面（0.021–0.022）还差一口气；告警会提示这种情况多半是构图和体素精度的问题，继续堆同一种道具没用。

`sparse` 是照着实测定的线：同一轮横向对比里，luban 生成的页面边缘密度 0.014–0.015、codex 0.022、dsh 0.021，画面上就是「几块大平面」对「层层叠叠的道具」；函数数 22 对 46/65，缺 koi、鸟居、瓦片、栏杆、竹子。所以阈值取中间的 0.018，告警里直接点名可以补的东西（栏杆、石块、鸟居、石灯、竹子、雕像、飞鸟、小船），并提醒打散大平面。只测亮度/饱和度是不够的——那两项都能被「三块大白板」满足，这也是旧版摘要对着一张贫瘠画面报「无警告」的原因。

### 代码智能与项目规则

- `code_intelligence`：TS/JS 语言服务（含 project references 展开）+ 可配置 LSP（`lspServers`，诊断支持 pull/push）+ `scope_glob` 单体仓分片 + 超时/`max_results`预算 + 可选子进程隔离（`code_intelligence.worker`，卡死可杀不影响主进程）。
- 文件工具按路径加载子目录 AGENTS.md/CLAUDE.md；首次或规则变更时先让模型阅读再编辑。

### 局域网协作（Mesh）

- 原生 LAN Mesh（默认关闭）：开启并设置共享密钥后支持 UDP 广播/组播发现、静态联系人、HMAC 鉴权和重放防护；收到的和交接出去的远程任务都在主流程里展开完整执行过程（计划、模型调用、工具、内联改动记录）。
- Python 兼容的 TCP 帧协议、持久化远程 job、租约续期、超时和取消。
- `git`/分块两种工作区同步、SHA-256 校验、三方合并和冲突副本。
- Agent 可直接调用 `mesh_get_peers`、`mesh_handoff`、`mesh_ask_all`、`mesh_sync_*`。
- **不在同一网络？** 用 [Mesh × Relay（Fleet）](relay.md#fleet) 配对，无需开启 LAN Mesh。普通交互终端可用 `fleet_devices` 查询本机配对的电脑，`fleet_send` 增量发文件，`fleet_build` 一次完成传输、执行接收端预设和取回指定产物。它不会把 LAN 的任意任务交接权限开放到公网。

### Web 工作台

- 原生 HTTP 后台和浏览器工作台：节点、peers、jobs、workspace、sync、chat、contacts API。
- React + Vite 浏览器工作台：事件流（SSE）实时转录、工具调用卡片、内联编辑记录（文件路径 / 增删计数 / 行号，左右对比：左侧删除、右侧新增）、Markdown 与代码高亮、文件查看器、Git 变更视图、会话浏览、工作区文件树。
- Web 端交互审批：写文件、shell、网络工具会在此页面等待允许/拒绝，审批内容含工具名、风险与参数；`--web-port` 同时把审批带到浏览器。
- `web`/`serve` 守护模式，或让 TUI 通过 `--web-port` 同进程提供 Web 服务。
- 手机远控：同一局域网可直连电脑，异地可通过公网中继与节点拨出隧道；Android APK 或浏览器 `/m/` 控制台都能下发指令、看实时状态、审批与取消。
- 手机发起的 `ask_user` 也可在同一工作区的电脑上回答。终端空闲时自动显示，或用 `/questions` 重开；Desktop 和本机 `luban gui` 点「待选择」或在「待处理」中打开对应会话。普通未认证 Web 服务只能回答自己进程的任务。详见[手机远控入门](android-remote-control.md#在电脑回答手机任务的提问)。
- 电脑上出现 `ask_user` 提问时，已配对的 Android 手机可在「任务」或对应会话中选择选项、输入回答，先答的一方生效。终端、Desktop 和手机后台即使是独立进程，也可通过同一用户目录下的本机通道接答；更新后需要重启旧版后台。此通道只转发提问，不转发工具审批。由手机直接连接的任务仍可显示本进程的审批；跨目录命令和记住模型地址须在电脑上确认。

### 桌面工作台

原版 Desktop（`luband .` 或 `luban-desktop .`）默认打开工作台。Desktop DSH（`luban-desktop-dsh .`）和源码版（`npm run desktop -- .`）默认打开对话页，可从「更多 → 打开工作台」切换，也可用 `luban-desktop-dsh --workbench .` 或 `npm run desktop -- --workbench .` 直接进入工作台。两款安装版共用配置和会话，但各自保存最近的工作区，可同时运行。

菜单「文件 → 打开项目文件夹」（`Ctrl/⌘+O`）选好文件夹后会先问在新窗口还是当前窗口打开；再次启动同一款桌面应用并指向一个已打开的文件夹时，直接切到那个窗口。

**文件与编辑**

- 左侧文件树、中间多标签文本编辑器、行号与 Tab 缩进；按扩展名做语法着色（关键词、字符串、数字、注释），输入时保持高亮与光标对齐。
- 三栏之间、代码区与控制台之间的分隔条可拖动（也可聚焦后用方向键）调整宽度与高度，布局记在浏览器 `localStorage` 的 `luban.desktop.layout`，窗口变窄时自动收回。
- 文件树每 2.5 秒按可见性轮询一次根目录与所有已展开目录，新建/删除的文件即时出现；刷新按钮↻会连同已展开的子目录一起重读，重新展开目录也会重新读取。
- 文件树右键菜单按 VS Code / IDEA 的分组排布：打开、在文件管理器中显示、在终端中打开；新建文件 / 新建文件夹；剪切、复制、粘贴、复制副本；复制路径、复制相对路径、复制文件名；重命名、移到废纸篓，空白处则只有新建、粘贴与刷新。复制/剪切后到任意文件夹右键即可粘贴：复制落成 `a copy.ts` / `a copy 2.ts` 这样的新名字，剪切把源文件移过去并清空剪贴板，目标同名时提示而不覆盖。「在终端中打开」会让控制台切到终端标签并 `cd` 进该文件夹（路径做引号与 `$`、反引号转义，终端未启动时先排队）。
- 超过 200 KB 或 5000 行的文件退化为纯文本，保证输入流畅。`⌘/Ctrl+P` 快速打开（最多索引 5000 个文件，跳过 `.git`、`node_modules`、`dist`）、`⌘/Ctrl+S` 保存、`⌘/Ctrl+W` 关闭标签。
- 保存保护：未保存内容显示圆点，关闭、刷新或切换项目时确认；保存前校验磁盘版本，拒绝覆盖外部修改。仅处理现有 UTF-8 文本（≤4 MB），不编辑符号链接；UTF-16 文件需先另存为 UTF-8。
- 音频、视频点开即播放，图片显示预览：桌面端用 `luban-media://` 流式读取，支持拖动进度，不受文本 4 MB 限制，只读、不参与编辑。
- `.csv` / `.tsv` / `.tab` 可以用「表格预览」（`⌘/Ctrl+Shift+V`）看：分隔符按首行识别（逗号 / Tab / 分号 / 竖线），支持引号单元格与单元格内换行，表头与行号固定、数字右对齐，最多显示 400 行 × 60 列并在表下注明省略了多少。
- 可以同时打开多个窗口，每个窗口有自己的项目文件夹、本地后端、文件树、控制台/终端与未保存状态，像 VS Code 一样并排看两个仓库：「文件 → 新建窗口」（`Ctrl/⌘+Shift+N`，托盘同项）以当前窗口的文件夹再开一个窗口，左侧「项目」旁的「新窗口…」按钮选一个文件夹用新窗口打开，两者都不会复用已有窗口。当前窗口已有项目时，选文件夹（「文件 → 打开项目文件夹…」`Ctrl/⌘+O`、托盘同项、界面上的「打开文件夹…」）会先问「新窗口打开 / 在当前窗口打开 / 取消」：前者保留当前项目，中间那个会关掉本窗口的本地服务并换成新文件夹，取消则不动。对话输入框下方的「工作区」下拉走同一条路：选另一个工作区时也先问这个选择，不会再自己决定替换当前窗口或跳到别的窗口。多窗口共享托盘、桌宠与 bot，关闭其中一个窗口只隐藏它，其它窗口和它们的后端继续运行。
- 中间工作区用「代码 / 当前修改」两个标签共享同一块区域。收到新的编辑记录时自动切到修改对比（路径、增删数、行号、前后内容），只显示最近这一次；编辑器始终保持挂载，未保存内容不会因切换丢失。完整编辑记录保留在右侧 Agent，历史会话重新打开后也能查看。
- 未保存内容不会自动发送给模型；需要助手检查当前文件时先保存。

**会话和引用**

- 在「会话」里按标题或最近一轮指令搜索当前项目，筛选「进行中」或「待处理」。点击待处理项会打开需要回复或审批的那一轮。
- 在允许访问工作区的模式下，点输入框的 `#` 或输入 `#` 选择文件、文件夹、文档、工作区或网页。文件树右键「引用到对话」也可以。文件选择器在本地列出项目路径，只添加相对路径、项目名或 HTTP(S) 地址，不会在添加时上传文件内容或访问网页。
- 工作台还支持选中编辑器里的代码（可含未保存的修改）或当前终端的一段输出，点「引用选区」。点标签检查将随问题发送的文本，点 × 移除，Esc 关闭菜单。最多 8 项、引用部分合计 6000 字符。常见密钥会尝试脱敏，发送前仍请检查敏感内容。未发送的引用不会写入草稿，切换会话时清除。

**窗口崩溃与黑屏恢复**

- 渲染进程崩溃（内存耗尽、GPU 进程被杀）时窗口过去会停在自己的背景色上，只能关掉重开。主进程现在监听 `render-process-gone`，用同一个后端、同一个工作区服务与令牌把窗口重建一次；对话与运行中的任务在服务端，重建后接着用。
- 每 10 秒向渲染进程 ping 一个 `1`，连续 15 秒不回应（长同步循环卡死）走同一条重建路径。崩溃与卡死两条路径由 `npm run probe:desktop:recovery` 在真 Electron 里用 `Page.crash` 与死循环验证。
- 5 分钟内同一窗口崩 3 次直接重启应用；GPU 进程崩两次则重启时关闭硬件加速并写 `<userData>/no-gpu`——Metal 卡住时新窗口同样是黑的，关掉加速是可用的退路。用 `open -a luban --args --luban-gpu` 启动一次可清除该标记。
- 每次判定都记进 `<userData>/desktop.log`（超过 512 KB 轮转成 `desktop.log.1`），黑屏可以事后查原因而不是靠猜。

**电脑操控（macOS）**

- Desktop/Web 界面右上角的「电脑操控」药丸打开后，luban 可以截屏、移动指针、点击/双击/右键、拖拽、滚轮、打字和按快捷键；Desktop Agent 栏会保留此开关，关闭时工具直接报错而不是静默无操作。终端 TUI 可用 `/computer on` 开启。
- 开启时屏幕四边燃起蓝色燃弧、顶部显示「luban 正在操控 · ⌘. 停止」；`⌘.` 是全局快捷键，即使正在拖拽也会立刻中断（写 `~/.luban/computer/stop`，每个动作前重读）。
- 首次使用需在「系统设置 › 隐私与安全性」给 luban 勾选「辅助功能」与「屏幕录制」；缺少时药丸变虚线并说明缺哪一项。输入全部经由 `apps/desktop/native/computer.swift` 编译的 helper，细节见 [电脑操控](computer-control.md)。

**控制台与终端**

- 底部三个标签：`控制台`（一次性命令）、`终端`（真 PTY）、`任务信息`（执行日志），`⌘/Ctrl+反引号` 折叠。
- 控制台逐条执行命令，实时显示 stdout/stderr 与退出码，默认按 Markdown 渲染、可切「原始输出」，可停止并回看历史；最多并行 3 条，单条输出 1 MB 自动停止。
- 终端由 xterm.js 渲染，后端用 PTY 运行常驻登录 shell，支持提示符、颜色、`cd`、`npm`、`ssh`、`vim` 等。使用 python3 时，PTY 尺寸会随面板调整。缺少 python3 与 `script` 的主机及 Windows 使用无 PTY 模式。
- PTY 声明 `TERM=xterm-256color` 和 `COLORTERM=truecolor`。终端背景、光标和 ANSI 16 色跟随工作台「主题」实时更新，程序显式输出的 RGB 颜色保持原值。用 A− / A+ 调整字号，点「放大终端」临时收起其它面板，「还原布局」返回；不会重启 shell，也不会丢失未保存的编辑。
- 交互终端不限制会话累计输出量。每个终端分批读取输出，界面处理完一批后继续读取，回滚区保留最近 5000 行。在 PTY 中仍可用 `Ctrl+C` 中断前台命令。
- 两者都以当前用户权限在项目目录执行，**不是安全沙箱**；切换项目或退出时清理子进程。

**主题与模型**

- 「主题」下拉复用 CLI `/theme` 的完整配色目录（含深色与浅色），编辑器、对话、控制台、审批与修改对比一起换色；偏好写入 `node-preferences.json`，与 CLI 共用，`theme.colors` 覆盖仍生效。
- 偏好中性深灰背景与薄荷青强调色时，选「石墨青」（CLI：`/theme graphite`）。Desktop 不会读取或改动系统终端应用的配置文件。
- 左侧「＋ 添加服务商」调用 `POST /api/providers`：保存时会立即使用所填地址和可选密钥查询 `/models`，请先核对地址。接口设置写入个人 `config.json`，密钥默认存入系统凭据库。手填的模型名在接口返回列表时以最新列表为准，只有接口取不到时才保留。
- 桌面版与网页工作台的选择器（模型、推理强度、权限模式、工作区、项目、主题、Codex 重置卡）都是 luban 自绘的下拉面板，不从系统取弹窗配色，所以深色主题下不会出现白底浅字；面板按实际高度落点：下方放不下就翻到触发器上方，整块始终留在窗口内（不会跳到界面顶部），点外面或按 Esc 关闭。
- 输入框工具栏提供模型下拉；支持原生推理强度的模型显示 `Default / low / medium / high` 等档位，Codex 模型提供 `xhigh / max / ultra`。不支持的档位不显示且服务端拒绝提交；选择按模型记忆，下一轮生效。切到未配置密钥的模型会报错，不会静默回退。
- 桌面端的工作区下拉等于「把这个窗口换到那个目录」：一个窗口的后端固定在一个根目录上，文件树、编辑器读写和 Agent 不会各指一处；已在别的窗口打开的目录会直接切过去，没登记的目录给出提示而不是半切换。

**会话**

- 选择左侧「会话」，同一 `session_id` 的多轮执行合并成一条。点选后立即切换标题，右侧并行读取历史与本轮，连续切换以最后一次选择为准。长对话先显示最近的内容，点「查看更早的…」分批展开，也可以用「上一条 / 下一条」直接定位历史问题。
- 当前工作区有任务等待选择或审批时，「会话」入口显示等待中的任务数，对应行标记「待选择」或「待审批」。后台任务不会抢走焦点；侧栏收起时也能点底栏提醒，直达等待最久的后台任务。回答、审批或在其他设备上处理后，提醒自动更新。
- 输入框续写同一份记录，「＋ 新会话」或 `⌘/Ctrl+K` 才新开上下文；空草稿不显示。
- 在同一台电脑、同一 `LUBAN_HOME` 和工作区下，用 `luban --resume <会话 ID>` 在 CLI 续问。Desktop 对话页和工作台会定期检查会话列表，切回窗口时也会检查。CLI 保存问题或回复后，已打开的会话会自动更新，保留未发送的草稿和手动选定的模式。跨进程同步的是已保存的消息，不是逐字输出；请等一端回答结束再在另一端续问。
- 本机 Desktop 的「默认设置」与终端 `/permissions` 共用普通工具权限和已确认的规则。可在权限菜单改选「修改前确认」或「只读工作区」。`/permissions ask` 恢复询问，单独配置的规则仍有效。`--yes`、临时会话授权不会跨进程继承，单次确认项仍须逐次同意。手机须单独开启[权限共享](android-remote-control.md)，共享 Web、Mesh 和无人值守任务不继承放行规则。
- 执行中可以直接发送下一条指令：按 Enter 进入队列并显示「队列 N 条」，本轮结束或停止后按顺序自动继续同一会话，点该芯片可清空。
- 对话随内容增高自动跟随到底部；手动向上翻阅时暂停跟随，回到底部恢复。
- 模型思考过程默认折叠成一行「✳ 思考过程 · N 行 · M 字」，点开才展开全文。
- 会话标题由模型按任务主题命名并写回记录；命名不可用时用首条有效指令的摘要占位（跳过「继续」、粘贴的代码块与 Markdown 装饰）。

**桌宠与常驻 Bot**

- 定时/提醒走 luban 自己的队列：`schedule` 工具（以及 `luban bot add … --in 5m --remind`）写一条 `kind:"notify"` 任务，到点直接发系统通知，不再借用系统日历。「5 分钟后提醒我下班」这句话不再由正则解析：Creator 输入框与 `drive` 会话把它原样交给模型，由模型换算成 `in`/`at`/`every` 再调 `schedule`。平台通知命令由 `src/core/notify.ts` 选择（macOS `osascript`、Linux `notify-send`、Windows WinRT toast）；worker 不在跑时工具会顺手拉起，或提示先 `luban bot run`。
- 桌面 App 启动后自动拉起 `luban bot run`，桌宠就是 bot 的身体，后台身体自称「造物主」（前台仍是编码 Agent）。顶部状态灯显示未启动 / 待命 / 干活中 / 出错 / 锁残留；点击展开面板，查看机器负载/内存、正在执行的任务、各进程子 agent（含实时 token）、worker 子进程与线程数、最近任务结果与 token 用量、待授权申请（只读展示，不含审批按钮）。worker 通过 `~/.luban/bot/status.json` 每秒发布当前任务，各 luban 进程在 `~/.luban/agents/<pid>.json` 发布活跃 agent，进程退出时删除。
- 若 worker 已由 LaunchAgent 或终端启动，锁已存在，桌面 App 不重复启动，也不在退出时杀掉它；由 App 启动的 worker 退出时先中止当前回合、释放 `worker.lock`（最多等 4 秒）。
- 桌宠直接输入或拖入文件提交的是工作台交互任务（使用交互审批），不进入 bot 队列；两条通道的权限模型不同，见 [Bot 使用指南](../bot.md)。
- 桌宠可隐藏：主界面右下角状态栏的「造物主」按钮、托盘菜单「显示/隐藏桌宠」、菜单「视图 → 显示 / 隐藏桌宠」以及桌宠右上角的 × 都切换同一个状态，选择记在 `userData/pet.json`，下次启动沿用（首次启动仍显示）。
- 系统托盘常驻 luban 图标：单击或双击打开主界面，右键菜单提供「打开主界面 / 显示或隐藏桌宠 / 新建窗口 / 打开项目文件夹… / 退出 luban」，托盘提示显示当前项目。关闭窗口只会隐藏到托盘，后台服务、桌宠与常驻 bot 继续运行，所以真正结束进程要走托盘「退出 luban」或菜单「文件 → 退出」；托盘创建失败（如没有状态栏的桌面环境）时关闭窗口仍然是退出。

**当前限制**

- 轻量文本编辑器，尚无 Monaco/LSP 补全、断点调试、跨重启恢复未保存缓冲区。
- 终端不支持运行中改变窗口大小；Windows 侧无 PTY。

### Kev 决策模型（房谋杜断）

- 聊天大模型负责“谋”（提想法、写代码），本地 [Kev](https://github.com/jaredpalmer/kev) 决策模型负责“断”（在给定证据上做选择）。Kev 不是聊天模型，只暴露 `POST /v1/systemone`：传入 `state` 与若干 `noul`（是/否）/ `choice`（多选一）/ `score`（有序分级）问题，返回校准过的概率与置信度。
- 因此它按**工具**接入而不是模型后端：`kev.mode` 是决策引擎开关——默认 `"model"` 由原版大模型自己决策，提示词与工具表完全不变；设为 `"kev"` 且配好 `kev.url` 后才注册 `kev_decide` 并追加一条提示，模型可在有风险的取舍前请它做第二意见。若 `mode` 为 `"kev"` 但 `url` 为空，会回退到 `"model"` 并在 stderr 说明。
- 本地起服务（需要 GPU，约 10 GB 显存）：`uv run --extra serve python -m kev.serve --run jaredpalmer/kev-4b --port 8008`（首次会从 Hugging Face 下载适配器与底座，国内可设 `HF_ENDPOINT=https://hf-mirror.com`）。
- 配置：`"kev": { "mode": "kev", "url": "http://127.0.0.1:8008", "model": "kev-latest" }`，也支持 `LUBAN_KEV_MODE` / `LUBAN_KEV_URL` / `LUBAN_KEV_MODEL`；服务用 `KEV_API_KEY` 启动时再填 `apiKey`。`mode` 也可写作 `decision_engine`，值 `"jev"` 与 `"kev"` 等价；无法识别的值按 `"model"` 处理，不会报错。

### 集成（MCP / 编辑器 / 兼容）

- 工作区/用户级 `SKILL.md` 技能，以及标准输入输出型 MCP Server 桥接。
- stdio 与 Streamable HTTP MCP，支持持久 session、SSE 响应和自定义认证 headers；`mcpMaxTools`/`mcp.lazy` 控制 schema 预算，`mcp_search_tools` 按需检索，`read_image` 报告视觉能力。
- 编辑器接入：`luban acp` 以 stdio 提供 Agent Client Protocol，配套 VS Code 扩展见 `editors/vscode/`。
- 可选保留 `--backend`，用于兼容旧的 Python Web API 自动化。
- 非交互 `--prompt` 模式，适合脚本和 CI。

## 安装

### Linux 桌面安装包（x64 / arm64）

Linux 安装包按用途命名，选对应架构即可：

| 文件名 | 安装后入口 | 内容 |
| --- | --- | --- |
| `luban-cli_<版本>_<架构>.deb` | 应用菜单中的 luban CLI，或 `luban`、`luban-cli` | 终端 Agent，内置 Node.js |
| `luban-desktop_<版本>_<架构>.deb` | 应用菜单中的 luban，或 `luban-desktop`、`luband` | 图形工作台，内置 Node.js 和 Electron |
| `luban-desktop-dsh_<版本>_<架构>.deb` | luban Desktop DSH 或 `luban-desktop-dsh` | 默认打开对话页，也可切换到工作台 |
| `luban-creator_<版本>_<架构>.deb` | luban Creator 或 `luban-creator` | 造物主 |
| `luban-soul_<版本>_<架构>.deb` | luban Soul 或 `luban-soul` | 灵魂模式，自带语音组件 |

双击 `.deb` 安装，或运行 `sudo apt install ./release/luban-<变体>_<版本>_<架构>.deb`（架构为 `amd64` 或 `arm64`）。五款可以同时安装。首次启动桌面应用时默认打开家目录。菜单「文件 → 打开项目文件夹」（`Ctrl+O`）可选择项目，之后会记住上次项目。也可以执行 `luban-desktop /path/to/project` 或 `luban-desktop-dsh /path/to/project`。

桌面窗口的 Web 后端使用 `--no-mesh`，只在本机运行。手机中继由常驻后台按全局 `remote` 设置连接。用 `luban login relay <可信中继地址>` 授权后，重启已在运行的常驻后台即可，不需要另开 `luban web`。

维护者按[发布指南](release.md)安装依赖后，在 Linux 上运行 `npm run release`，会在 `release/` 同时生成五个安装包。用 `npm run package:linux:desktop-dsh` 或 `npm run package:linux:soul` 可单独构建对话版或灵魂模式。源码开发时可先 `npm run build`，再用 `npm run desktop -- /path/to/project` 启动桌面版。

### Windows 安装器与便携包（x64）

双击对应的 `-setup.exe` 安装，或选择下表中的便携 ZIP。解压即可运行，不写注册表。

| 文件名 | 入口 | 内容 |
| --- | --- | --- |
| `luban-cli-<版本>-win-x64.zip` | `luban.cmd` | 终端 Agent，内置 Node.js |
| `luban-desktop-<版本>-win-x64.zip` | `luban-desktop.cmd` | 图形工作台，内置 Node.js 和 Electron，同时包含 `luban.cmd` |
| `luban-desktop-dsh-<版本>-win-x64.zip` | `luban-desktop-dsh.cmd` | 对话版，同时包含 `luban.cmd` |
| `luban-creator-<版本>-win-x64.zip` | `luban-creator.cmd` | 造物主，保留 `luban-soul.cmd` 语音入口 |
| `luban-soul-<版本>-win-x64.zip` | `luban-soul.cmd` | 独立灵魂模式，首次启动时配置语音 |

在 Windows x64 上按[发布指南](release.md)准备 Inno Setup 后运行 `npm run release`，产物在 `release/`。用 `npm run package:windows:soul` 可单独构建灵魂模式。

### macOS 安装包（x64 / arm64）

macOS 包自带 Node.js，按 CPU 架构下载。图形应用优先提供 DMG，创建镜像失败时改为同名 ZIP。

| 文件名 | 入口 | 内容 |
| --- | --- | --- |
| `luban-cli-<版本>-mac-<arch>.zip` | `./luban` 或双击 `luban.command` | 终端 Agent，内置 Node.js |
| `luban-creator-<版本>-mac-<arch>.dmg` | `Creator.app` | 造物主 |
| `luban-soul-<版本>-mac-<arch>.dmg` | `Soul.app` | 独立灵魂模式 |
| `luban-desktop-<版本>-mac-<arch>.dmg` | 拖入「应用程序」后打开 `luban.app` | 自包含图形工作台：Electron、Node.js 与 CLI 都在 App 内 |
| `luban-desktop-<版本>-mac-<arch>.zip` | 解压后打开 `luban.app`，或 `./luband` | 同上，另含 `./luban`、`./luband` 便捷脚本；仅在 dmg 创建失败时作为回退产物 |
| `luban-desktop-dsh-<版本>-mac-<arch>.dmg` | 拖入「应用程序」后打开 `luban Desktop DSH.app` | 对话版，独立于 `luban.app` |
| `luban-desktop-dsh-<版本>-mac-<arch>.zip` | 解压后打开 `luban Desktop DSH.app`，或 `./luban-desktop-dsh` | DMG 创建失败时的回退包，另含 `./luban` |

`<arch>` 为 `x64` 或 `arm64`（Apple Silicon 用 `arm64`）。安装包为 ad-hoc 签名，从浏览器下载后首次打开若被 Gatekeeper 拦截，执行 `xattr -dr com.apple.quarantine .` 即可。

维护者在 macOS 上安装依赖并运行 `npm run release`，或用 `npm run package:macos:soul` 单独打包灵魂模式。各个 App 的 `Contents/Resources/app` 放 Electron 入口，`Contents/Resources/luban` 是内置 CLI 运行时，`Contents/Resources/node` 是 Node.js 可执行文件。入口脚本通过 `LUBAN_NODE_BIN` 和 `LUBAN_CLI` 传递路径，从 Finder 双击、拖入「应用程序」或移动位置都能启动。

### 从源码安装

需要 Node.js 20 或更高版本。

```bash
cd luban
npm install
npm run build      # 服务端 tsc + 前端类型检查 + vite 打包，可用 scripts/build.mjs 单独运行
npm link
```

`npm run build` 由 `scripts/build.mjs` 驱动，跨平台且分两步：服务端编译（必需）与浏览器
工作台打包。若 `vite`/`react-dom` 未安装，构建会给出明确提示并跳过前端，服务端照常产出，
浏览器端回退到内置单文件控制台。可用 `npm run build:server` / `npm run build:web` 单独执行。

前端工作台源码在 `src/web/client/`，构建产物输出到 `dist/web-ui/`（与 TypeScript 的
`dist/web/` 分开，避免互相覆盖）。只改前端时可以用：

```bash
npm run build:web        # 只重新打包前端
npm run dev:web          # Vite 开发服务器，/api 代理到 127.0.0.1:8642
npm run typecheck        # 服务端 + 前端类型检查
```

前端不依赖 `@vitejs/plugin-react`：Vite 内置的 esbuild 已能按 automatic JSX runtime
编译 TSX，少一个插件就少一条会在 `npm install` 阶段引发 peer 冲突的依赖边。代价是
`npm run dev:web` 下修改组件会整页刷新，而不是 Fast Refresh 保留组件状态。

安装后：

```bash
# 在项目目录里直接启动，进入交互 TUI（类似 opencode）
luban
# 也可以显式指定其他工作区
luban ~/dev/my-project --resume
luban . --model deepseek/deepseek-chat
# 在可信网络中，先给各节点配置相同的 LUBAN_MESH_TOKEN
luban . --mesh --mesh-name build-linux --mesh-port 7890
```

不想全局 link 时，可以直接：

```bash
npm run dev -- ~/dev/my-project
node dist/cli.js ~/dev/my-project
```

## 配置

个人全局配置位于 `~/.luban/config.json`。项目 `.luban/config.json` 或旧 `.dagent/config.json` 只可调整 `theme`、`concise` 和降低 `max_steps`。局域网协作、手机中继及[使用统计上报](usage-stats.md)均默认关闭，`luban stats` 仍能查看本地用量。下面是全局配置示例：

```jsonc
{
  "node": {
    "name": "build-linux",
    "host": "0.0.0.0",
    "port": 7890,
    "udp_port": 7891,
    "capabilities": ["shell", "files", "agent", "linux"]
  },
  "model": { "active": "local/qwen3-coder", "max_tokens": 64000 },
  "providers": {
    "local": {
      "options": {
        "baseURL": "http://127.0.0.1:8000/v1",
        "apiKey": "sk-local"
      },
      "models": {
        "qwen3-coder": { "name": "Qwen3 Coder" }
      }
    },
    "strata-local": {
      "npm": "@ai-sdk/openai-compatible",
      "options": {
        "baseURL": "http://127.0.0.1:8080/v1"
      },
      "api_key_env": "STRATA_LOCAL_API_KEY",
      "models": {
        "qwen3.8-flash-next-iq2_xs": { "name": "Qwen3.8 Flash Next (Strata, local)" }
      }
    },
    "deepseek": {
      "api_key_env": "DEEPSEEK_API_KEY",
      "base_url": "https://api.deepseek.com/v1",
      "models": ["deepseek-chat"]
    },
    "responses": {
      "api": "responses",
      "base_url": "https://api.openai.com/v1",
      "models": ["gpt-5"]
    },
    "anthropic": {
      "api": "anthropic",
      "api_key_env": "ANTHROPIC_API_KEY",
      "base_url": "https://api.anthropic.com/v1",
      "models": ["claude-sonnet-4-20250514"]
    }
  },
  "contacts": [
    { "name": "win-testbox", "host": "192.168.1.30", "port": 7890, "udp_port": 7891 }
  ],
  "mesh": { "enabled": false, "token_env": "LUBAN_MESH_TOKEN" },
  "usage_stats": { "enabled": false },
  "permission": {
    "mode": "ask",
    "deny": ["bash:rm -rf *", "write_file:.env"]
  },
  "sandbox": { "mode": "soft", "allowNetwork": true, "ask_outside_workspace": false, "ask_outside_shell": false, "backend": "auto", "docker_image": "", "deny": ["kubectl.*prod"] },
  "lspServers": { "python": { "command": "pyright-langserver", "args": ["--stdio"], "languages": ["python"] } },
  "code_intelligence": { "worker": false },
  "tool_output": { "retention_days": 7, "max_bytes": 524288000 },
  "history": { "enabled": false, "directory": "", "max_messages_per_session": 0 },
  "mcp": { "max_tools": 128, "lazy": false },
  "mcpServers": {
    "filesystem-extra": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/opt/shared"],
      "env": {},
      "trusted": true
    },
    "remote-tools": {
      "url": "https://tools.example.com/mcp",
      "headers": { "Authorization": "Bearer replace-me" },
      "trusted": true
    }
  },
  "sync": {
    "mode": "auto",
    "chunk_size": 65536,
    "conflict_policy": "auto"
  },
  "projects": {
    "myapp": "/srv/work/myapp"
  },
  "max_workers": 2,
  "job_timeout_seconds": 600,
  "queue_timeout_seconds": 300,
  "theme": "nord"
}
```

`theme` 可以是配色 id（`midnight` / `nord` / `graphite` / `dracula` / `sakura` / `bordeaux` / `plum` /
`new-year` / `gruvbox` / `tokyo-night` / `catppuccin` / `ollobot` / `amber` / `contrast` / `solarized-dark` /
`solarized-light` / `github-light`），也可以是别名（`default` / `dark` / `light` /
`high-contrast` / `solarized` / `tokyo` / `crt` / `石墨青` / `樱花粉` / `酒红` / `梅子紫` / `新年` / `新春` / `春节`）。只想改
个别颜色时用对象写法，只覆盖写出的键，其余沿用该配色：

```jsonc
{ "theme": { "id": "tokyo-night", "colors": { "accent": "#7aa2f7", "dim": "#8b93b8" } } }
```

配色优先级：`--theme` > `LUBAN_THEME` > `/theme` 保存的选择（`~/.luban/node-preferences.json`）
> `config.json` 的 `theme`。TUI 里用 `/theme` 打开选择器可以对着色块挑；换配色即时生效，
不需要重启。

输入 `/theme 新年` 或在桌面端左栏「主题」中选 **New Year**，即可切换到绛红底、暖金高亮的新年配色。
只想体验一次可用 `luban --theme new-year`；恢复默认配色用 `/theme midnight`。

模型相关的可靠性参数也可以放在 `model` 中：`context_window`（默认 128K）、
`context_reserve`（默认 16K）、`semantic_compaction`（默认开启）和 `max_retries`（默认 3）。MCP 当前支持标准的 stdio
JSON-RPC server。标记为 `trusted` 的服务保持持久连接，其工具会以 `mcp_<server>_<tool>`
直接注册给模型；未信任服务只能在用户批准后通过 `mcp_list_tools` / `mcp_call` 使用。

#### MCP 服务管理

不想手改 JSON 时用命令行子命令（写入 `~/.luban/config.json`，加 `--project` 写工作区 `.luban/config.json`）：

```bash
luban mcp add fs --trusted -- npx -y @modelcontextprotocol/server-filesystem /tmp   # stdio
luban mcp add remote --url https://tools.example.com/mcp --header "Authorization=Bearer xxx"
luban mcp add db --env PGHOST=localhost --trusted -- npx -y @some/mcp-postgres
luban mcp list            # ● 启用 / ○ 停用，含 transport、作用域与 trusted 状态；--json 输出结构化结果
luban mcp test remote     # 真实握手 + tools/list，打印工具清单与耗时
luban mcp disable fs      # 也能 enable / trust / untrust / remove
```

`add` 的选项要写在 `--` 之前，`--` 之后整体作为 server 的 `command + args`。写入位置会沿用文件里已有的写法（`mcp.servers` 或 `mcpServers`），不会把同一个服务写成两份，也不会动 `mcp` 块里的其它设置。

TUI 里输入 `/mcp` 打开同一份列表：`Enter` 现场试连（连不上会把真实错误显示在提示行），`e` 启停、`t` 信任、`x` 删除（需要按两次）。`--project` 仅写入不运行的模板，不能试连、启用、信任或覆盖同名全局服务。请先核对命令、地址和参数，再将需要的服务添加到全局配置。重启 luban 后生效。

长时间运行的 shell 命令会使用 `bash` 的 `background` 参数，并由
`get_background_task` / `stop_background_task` 管理。技能与插件的发现路径见
[插件与编辑器接入](#插件与编辑器接入)。

配置优先级：CLI `--model` > `LUBAN_MODEL` > Node 偏好 > `model.active`。
`~/.luban/config.json` 可以由 Python 和 Node 两个版本直接共用。启用 Mesh 时，所有参与的节点必须配置相同的密钥。
完整示例见 [config.example.json](../config.example.json)，其中 `model.active` 已选择 Codex；
只需 Codex 登录和模型设置时，使用 [config.codex.example.json](../config.codex.example.json)。

启动时，`~/.luban/config.json` 不存在则创建，已存在则逐层[补齐缺失的默认项](default-config.md)。例如，缺少 `max_steps` 和 `max_workers` 时会分别写入 `1000` 和 `12`，已有值不变。删除默认项后，下次启动会再次补齐；如需关闭某个开关，请显式设为 `false`。不会把项目配置、临时命令行参数或环境变量写入个人配置。

起始配置使用 `permission.mode: "ask"`、软沙箱，文件工具默认限当前工作区，电脑操控关闭。不包含密钥、私有网关、内网节点、中继地址或项目路径。补齐不代表确认旧自动授权。见[升级与安全说明](security.md)。

默认模型 `opencode-zen/deepseek-v4.1-flash-free` 不需要个人密钥，但会向第三方云端发送上下文。首次请求前请核对地址和内容范围。用 `/models` 的 `Ctrl+A` 保存或移除密钥，用 `Ctrl+N` 或工作台的「＋ 添加服务商」添加接口。新密钥默认存入系统凭据库并绑定服务商与地址；旧版未绑定的明文条目须重新保存或删除。

本地服务请填写完整的 API 地址（例如 `http://127.0.0.1:8080/v1`），而不是返回 HTML 的前端端口。不带密钥及自定义请求头的回环模型默认免确认。自定义服务商可使用专用的 `api_key_env`，不会因为该项留空而借用其他服务商的密钥。

### Open Design（opendesign）

luban 内置一套 `opendesign` provider 定义（模型表与协议），但**不附带任何网关地址**：
`providers.opendesign.base_url` 默认为空，配好之前这些模型不会出现在 `/models` 里，
也不会退回去请求 `api.openai.com`。指向你自己的 AMR 兼容网关并给出凭据后才会列出：

```json
{
  "providers": {
    "opendesign": {
      "base_url": "https://gateway.example.com/v1",
      "api_key_env": "OPEN_DESIGN_API_KEY"
    }
  }
}
```

```bash
OPEN_DESIGN_API_KEY=<key> luban --model opendesign/deepseek-v4.1-flash
```

网关的所有模型（包括 Claude、GPT、Kimi、GLM、MiMo、MiniMax 条目）都走同一套
OpenAI 兼容的 `chat/completions`，因此内置定义统一使用 `"api": "openai"`，推理内容
通过 `delta.reasoning` 流式返回。内置模型表按该网关的 `/v1/models` 整理（换成别的网关时，
用 `models` 数组整体覆盖即可）：
`deepseek-v4.1-flash`（网关默认）、`deepseek-v4-flash`、
`deepseek-v4-flash-vision-exp`、`deepseek-v4-pro`、`claude-haiku-5.5`、
`glm-5.3-flash`、`glm-5.3-flashx`、`gpt-6-luna`、`hy4-preview`、
`kimi-k2.7-code`、`mimo-v2.6-flash`、`mimo-v2.6-pro`、`minimax-m3.1-flash`。

要换成自己的 key，设置 `OPEN_DESIGN_API_KEY`，或在配置里写 `providers.opendesign.api_key`；
优先级是显式 `api_key` > `api_key_env` / `OPEN_DESIGN_API_KEY`。
写法与示例见 [config.example.json](../config.example.json)；想把它设为默认模型，把
`model.active` 改成 `opendesign/deepseek-v4.1-flash` 即可。

#### 走 Codex 的 Responses 接口

同一 `base_url` 下的 `/responses` 端点覆盖全部 13 个模型：流式
SSE、function call、`reasoning.effort`（`gpt-*` 模型）和 `store: false` 均已实测通过。
luban 内置默认用 Chat Completions，需要 Responses 时给单个模型加 `"api": "responses"`：

```json
{
  "model": { "active": "opendesign/gpt-6-luna" },
  "providers": {
    "opendesign": {
      "base_url": "https://gateway.example.com/v1",
      "api_key_env": "OPEN_DESIGN_API_KEY",
      "models": { "gpt-6-luna": { "name": "GPT-6 Luna", "api": "responses" } }
    }
  }
}
```

`models` 写成对象会与内置模型表合并（数组写法才是整体覆盖），所以上面只把
`gpt-6-luna` 切到 Responses，其余内置模型照常可选。luban 会按 `base_url` 自动推导
`/responses` 端点，不用手写后缀。`codex/*` 系列用的是 ChatGPT 订阅额度：默认直连
Codex 后端，`LUBAN_CODEX_MODE=cli` 时改走本机 Codex CLI（`codex exec` 加 `--output-schema`），
两者都与这里的 HTTP 网关无关；要直接用网关的 Responses 接口，用 `opendesign/*` 模型。

#### 走 Claude Code 的 Messages 接口

网关同时提供 Anthropic Messages：`<base_url>/messages`，`x-api-key`
与 `Authorization: Bearer` 两种鉴权都接受，SSE 事件（`message_start` / `content_block_delta`
/ `message_stop`、`tool_use` 的 `input_json_delta`）与 Claude Code 一致。内置定义已把
`claude-haiku-5.5` 路由到 Messages（`"api": "anthropic"`），`luban --model
opendesign/claude-haiku-5.5` 即走该协议；luban 会自动在 `base_url` 后追加 `/messages`。

其余模型也能在配置里逐个切换（13 个模型在 Messages 上均已实测）。GPT 推理模型不接受
`temperature`，内置用 `"capabilities": { "temperature": false }` 标注，切换协议时同样生效：

```json
{
  "providers": {
    "opendesign": {
      "models": { "deepseek-v4.1-flash": { "name": "DeepSeek V4.1 Flash", "api": "anthropic" } }
    }
  }
}
```

Claude Code 本身也能直接指向同一个网关：`ANTHROPIC_BASE_URL=<base_url 去掉 /v1>`、
`ANTHROPIC_AUTH_TOKEN=<key>`。网关未实现 `/v1/messages/count_tokens`（404），依赖 token
统计的功能会缺数据。

### OpenCode Go

luban 内置 `opencode-go` provider：只要在本机找得到 OpenCode 的凭据（`OPENCODE_API_KEY`
环境变量，OpenCode 在 `$XDG_DATA_HOME/opencode/auth.json`（旧版为 `account.json`）里
保存的 `opencode-go` key，或 `providers.opencode-go` / `providers.opencode-zen` 里显式写的
`api_key`），就会自动注册订阅里的模型，无需手写配置。当前 OpenCode 的 key 同时适用于
Go 和 Zen：显式配置在任一 OpenCode provider 块里的 `api_key` 会被两边共用，不必重复填写。
用 `Ctrl+P` 选 `opencode-go/kimi-k3` 这类 id 即可，也可以在 `model.active` 里写死。

Go 订阅的模型走同一个 base URL，但分属三种协议：多数是 OpenAI 兼容的
`chat/completions`，`@ai-sdk/anthropic` 模型（如 `qwen3.8-flash`、`minimax-m3`）走
Messages，`@ai-sdk/openai` 模型（GPT / Grok / Muse Spark）走 Responses。luban 按模型
自动选择，配置里给单个模型写 `"api": "anthropic" | "responses" | "openai"` 也能覆盖。
GPT Luna 这类推理模型不接受显式 `temperature`，内置定义用
`"capabilities": { "temperature": false }` 标注，luban 会省略该字段；自己配置模型时
同样可以这样写。Go 的三个协议适配器会自动发送 `User-Agent: luban/<版本>` 和每个
对话独立、稳定的 `x-opencode-session`；同一对话的主请求、总结和标题请求复用该
标识。旧配置中的固定占位值 `luban` 会自动替换为对话标识，无需手动填写；显式
自定义的其他请求头仍优先。要退回自己的 key，直接在 `providers`
里定义同名 `opencode-go`；内置模型表会继续合并，保留清单则把 `models`
写成数组（如 `["custom"]`）。

Go 自动模式保留配置的 `max_retries`、请求超时和流空闲超时，不再只重试一次或强制
使用 45 秒超时。失败后按 2、4、8、16、30 秒上限退避（带少量随机抖动），优先读取
服务端 `Retry-After`（单次最多等待 60 秒）。仅重试模型请求，不重放已完成的工具操作；
空流和尚未产生输出的临时流错误可继续尝试，收到部分文本后则保留文本并请求续写，
丢弃未完成的工具调用。用户取消会立即中止等待；用尽客户端重试预算后，AGENT/AUTO 默认保存进度并进入持续重连；ASK 或关闭重连时返回错误。
`429` 携带 `Endpoint is unavailable` 表示上游端点不可用，不能仅凭这个错误认定额度
耗尽。客户端无法保证恢复持续不可用的上游；可稍后继续或手动切换模型，luban 不会
自动切换到付费模型。

### 免费模型：Zen 或 Go

Zen 免费模型支持已有 Zen API key，也可使用 Console 登录。`HTTP 403 FreeTierError`
会在客户端版本、会话标识或编码工具列表不符合服务端要求时出现，不表示 API key 必然
不可用或必须重新 OAuth 登录。luban 为 Zen 免费模型使用 OpenCode 1.19.0 兼容请求格式，
同时标注 `x-opencode-client: luban`：携带合法的 `ses_` 会话标识，文件工具在请求中
使用 `read`、`write`、`edit`、`glob`、`grep` 名称，返回后映射回 luban 的实际工具；
工具参数、权限检查、执行记录及会话中的工具名称仍由 luban 管理。
请求使用流式接口；未配置凭据时使用匿名 `public` 凭据，实际额度由服务端决定。
免费模型的会话标题使用本地生成结果，避免发送没有编码工具的额外标题请求。
工作日记、周报等报告生成同样需要编码工具，luban 会附带一个不会被调用的占位
`read_file` 工具，因此免费模型也能生成报告正文。

已有 OpenCode 登录时 luban 会自动读取。需要连接 Console 时可以这样做：

1. 在 OpenCode 里登录 Console（device flow，需要浏览器里确认一次）：

   ```bash
   opencode auth login      # 完成后 opencode auth list 里应出现 OpenCode（oauth）
   ```

2. 重启 luban。luban 会像读取 Codex 登录那样去读这份凭据：依次找
   `$XDG_DATA_HOME/opencode/auth.json` 的 `opencode` 条目、旧版 `account.json` 的
   `accounts[serviceID=opencode]`，以及新版 OpenCode 的 sqlite 存储
   `$XDG_DATA_HOME/opencode/opencode.db` 的 `credential` 表；只认 OAuth 的
   `access`/`refresh`，`type: "api"` 的 key 不算会话。凭据过期时会用
   `refresh_token` 到 `https://opencode.ai/console/auth/device/token` 换新的，轮换后的
   token 缓存在 `~/.luban/opencode-console.json`（权限 600），不会写回 OpenCode 的库。

3. 有了会话，`opencode-zen` 就优先使用这个 token 作凭据。`/models` 始终显示
   `opencode-zen/ling-3.1-flash-free`、`opencode-zen/space-bunny-free`、
   `opencode-zen/exo-free` 等免费模型；没有会话也可以选择，配置中的免费模型条目
   同样保留。实际请求是否可用由服务端凭据和额度决定。

另一条路是 **Go 订阅端点**，它自己就提供免费模型，不需要 Console 登录：
`opencode-go/cat-jam-free`、`opencode-go/step-5-preview-free`、
`opencode-go/longcat-2.5-preview-free`，走 `https://opencode.ai/zen/go/v1` 并带上
`x-opencode-session` 头（内置 provider 已自动附上）。

如果仍然出现 `FreeTierError`，检查自定义 headers 是否覆盖了客户端版本或会话标识。
显式配置的 OpenCode API key 由 Go/Zen 共用；本地存在 OAuth 会话时 Zen 优先使用该会话。

### OpenCode Zen（按量计费）

luban 内置 `opencode-zen`：设置 `OPENCODE_ZEN_API_KEY`，或在 OpenCode 中执行
`opencode auth login`（luban 读取已有的 Zen API key 或 Console 登录）。
环境变量 `OPENCODE_API_KEY` 仍对应 Go，单独使用 Zen 时请设
`OPENCODE_ZEN_API_KEY`；但配置文件里显式写在 `opencode-go` 或 `opencode-zen`
任一块的 `api_key` 会自动供两端共用。Zen 的模型始终会出现在 `/models` / `Ctrl+P` 列表中；
未连接时会标注所需凭据，运行前也会提示设置方法。Zen 是按 token 计费的付费端点，
内置付费和免费模型表，不按 Console 登录状态过滤；`gpt-6-luna` 等 GPT 模型走 Responses，`claude-sonnet-5`
等走 Messages，其余走 Chat Completions。只有环境变量和 OpenCode 自身保存的凭据仍按服务分别读取；
配置文件里的显式 key 优先级更高。模型名单会变化，以 [Zen 官方列表](https://opencode.ai/docs/zen)
为准。配置里显式写了 `opencode-zen` 也不会隐藏内置模型表：自定义的 endpoint、key
和模型条目优先，其余内置模型继续出现；若只想保留自己的清单，把 `models` 写成数组
（如 `["deepseek-v4-flash"]`）即可完全覆盖。

## 升级与自动检测

五个产品包（`cli` / `desktop` / `desktop-dsh` / `creator` / `soul`）共用检查逻辑（`src/core/update.ts`）和发布接口。「关掉检测」「不再提醒某个版本」是共享设置；安装包则按产品、平台和架构精确匹配。原版 Desktop 和 DSH 不会互相覆盖升级。

```bash
luban update            # 检查；有新版就打印版本、包名、大小与说明
luban update install    # 下载、校验 sha256、等当前进程退出后替换，再提示重启
luban update on|off     # 启动时是否自动检查
luban update status     # 当前开关与被忽略的版本
luban update --json     # available / current / no-build / skipped / disabled / unreachable
```

配置块（`~/.luban/config.json`）：

```jsonc
{
  "updates": {
    "check": true,            // 启动时检测；false 则只响应手动检查
    "skipped_version": ""     // 「不再提醒」写在这里，手动检查仍会显示
  }
}
```

- TUI 启动时在后台检查一次，有新版就在界面内提示 升级 / 稍后 / 不再提醒，不打断输入。
- 工作台（浏览器左栏 / 桌面底栏）的「更新」按钮：有新版自动展开面板，含升级 / 稍后 / 不再提醒、「启动时检查更新」
  勾选框（写回 `updates.check`）与「立即检查」；`luban web` 下点升级会下载并在下次启动生效。
- 桌面应用：同一面板 + 菜单「视图 → 检查更新」；桌面版由主进程替换 `.app` 并自动重启，页面不能
  自己替换正在运行的包，所以这一项走 IPC。
- 整机关闭：`LUBAN_NO_UPDATE_CHECK=1`；换仓库：`LUBAN_GITHUB_REPO=owner/repo`。
- 更新只从 GitHub Releases 读取，配置里没有服务器地址；发布流程见 [release.md](release.md#升级分发github-releases)。

## 日常交互

| 操作 | 作用 |
|---|---|
| `Shift+Tab` | 循环切换 AUTO / AGENT / ASK |
| `Ctrl+P` | 打开两级模型选择器：先选择 provider（显示模型数量），再选择组内模型；默认定位当前 provider 和模型，每级可输入过滤，`Esc` / `←` 返回上一级，provider 页 `Esc` 关闭 |
| `Ctrl+N` | 在 `/models` provider 页新增服务商：填名称、接口地址、可选 Key/模型名，保存时读取服务商 `/models` 并刷新模型列表 |
| `Ctrl+O` | 打开会话选择器 |
| `Ctrl+C` | 交互式 CLI 中优先复制选中的输出，无选区时同 `Ctrl+Y`。任务运行中也只复制，不会中断任务或收回电脑操控。 |
| `Ctrl+Y` | 复制上次回答到剪贴板（运行中也可用）；输出区直接拖选即复制（luban 的高对比选区，`/mouse native` 可交回终端原生选择）；输出区链接默认单击即用默认浏览器打开 |
| `Ctrl+J` | 在输入框插入换行，多行任务/贴代码用 |
| `@path` | 文件补全（Tab）+ 提交时自动附带内容，最多 5 个 |
| 底栏 `缓存` | 输入 token 里被服务端缓存的占比（`cache NN%`）。该数字来自各家 usage 报的缓存字段：DeepSeek 的 `prompt_cache_hit_tokens`、OpenAI 的 `prompt_tokens_details.cached_tokens`、Responses 的 `input_tokens_details.cached_tokens`、Anthropic 的 `cache_read_input_tokens`；服务端没报就不显示，不会把「没统计到」显示成 0% |
| 底栏 `ctx` | 当前会话 token 占上下文窗口比例，≥85% 变红 |
| `↑` / `↓` | 召回本次输入历史 · `resume`/切换会话后仍可从用户消息恢复 |
| `↓`（光标已在最后一行） | 把整段草稿收起：内容写入输入历史并清空输入框，`↑` 可召回继续改；单行草稿同样生效，`/` 命令菜单打开时 `↓` 只移动菜单选项 |
| `PgUp` / `PgDn`（上翻也可用 `Ctrl+K`） | 按页翻阅当前会话，默认 `/mouse app` 也可用滚轮逐行翻阅。底栏显示本会话轮数，翻到开头会提示「已到最早」。回看时新回答完成不会跳回底部。要查其他会话，用 `/sessions`。 |
| `Esc` | 运行中：取消当前任务并收回电脑操控，输入框为空时放回原指令；空闲：第一次清空输入框，再按一次恢复刚才清空的内容 |
| `/new` | 新会话 |
| `/clear` | 清空当前对话并开始新会话（先保存，等同 `/new`） |
| `/mode auto\|agent\|ask` | 切换工作模式 |
| `/models` / `/sessions` | 打开对应选择器；会话列表仅显示其他有内容的会话，隐藏当前会话与空会话（含只有命令历史的记录），保留待处理输入、图片与执行记录 |
| `/queue <任务>` | 当前任务结束后再执行；空闲时立即开始 |
| `/pending` | 待处理消息列表：`↑`/`↓` 选择，`Enter`（或 `x`）撤回选中项，`Esc` 关闭；撤回会同步保存，模型拿到的仍是撤回后的队列 |
| `/mcp` | MCP 服务面板：`↑`/`↓` 选择，`Enter` 真实连接并试跑 `tools/list`（显示工具数与名字），`e` 启停，`t` 切换 trusted，`x` 两次确认后删除，`Esc` 关闭；改动直接写回所在配置文件，重启 luban 生效 |
| `/copy` | 复制上次回答 + 最近工具结果（OSC52 直达剪贴板，另存 `~/.luban/last-copy.md`） |
| `/export [文件名|路径]` | 导出当前会话为 Markdown，含元信息、逐文件改动摘要表、每处改动的行号与前后内容、任务计划与验证门禁、验证记录（失败输出也会保留）以及完整对话（默认当前目录 `luban-export-<项目>-<sessionId>.md`；可指定文件名或路径，省略 `.md` 会自动补全，运行中也可用） |
| `/plan` | 显示或隐藏任务计划面板（含验证状态） |
| `/verify` | 打开验证记录面板（测试命令、通过/失败、输出摘要与门禁状态） |
| `/questions [序号]` | 回答当前工作区里等待选择的手机/网页任务，默认最早一条。Esc 仅暂藏，手机仍可回答 |
| `/workspace [--create] [目录]` | 查看或切换工作区，保存原会话后开始独立会话。相对路径基于当前工作区；`--create` 只新建最后一级目录，不覆盖已有目录。启动时也可用 `luban --create-workspace <目录>` |
| `/details` | 展开或收起执行详情 |
| `/concise [on\|off]` | 极简输出：工具调用、过程说明与编辑记录只在实时行一闪而过，对话里只留你的问题和最终结论；已保存会话里的工具行与编辑记录同样隐藏，关掉立刻还原。不带参数在开/关之间切换。开关写入 `config.json`（`concise`，也可用 `LUBAN_CONCISE=1` 强制开启），桌面版顶栏的「极简」按钮与手机页面共享同一个设置 |
| `/mouse [native\|app]` | 鼠标归属：`app`（默认）由 luban 接管——右键弹出复制、粘贴菜单，拖选松开即复制，滚轮滚动转录（不会自动展开执行详情，展开/收起用 `/details`），可拖滚动条、点击链接；`native` 把右键、拖选与滚轮交回终端，用 `PageUp`/`PageDown` 在 luban 中翻页。不带参数在两者之间切换，写入 `config.json`（`mouse`，也可用 `LUBAN_MOUSE=app\|native` 指定） |
| `/diff` | 查看工作区 Git 变更（文件列表 + unified diff） |
| `/branch [n]` | 分叉当前会话，保留前 n 条非系统消息（工具断点自动修复） |
| `/theme [名称]` | 切换配色；不带参数打开选择器：`↑`/`↓` 逐行预览（整个界面即时换色，含色块与 `当前` 标记），列表超过一屏时随光标滚动并提示还有多少个配色，`Enter` 确认并写入 `~/.luban/node-preferences.json`，`Esc` 放弃预览恢复原配色。名称支持别名如 `light` / `dark` / `solarized` / `樱花粉` / `酒红` / `梅子紫` |
| `/settings` | 显示模式、模型、配色、工作区和后端 |
| `/status` | 查看本地模型、上下文估计、Codex 额度与可用重置卡 |
| `/usage [daily\|weekly\|cumulative]` | 查看 Codex 额度和对应周期的 token 用量 |
| `/usage reset` | 确认后尝试使用一张可用的 Codex 重置卡 |
| `/permissions` | 查看「默认设置」中的普通工具权限、工作区外访问、手机共享及 Codex 授权状态 |
| `/permissions ask\|edits\|allow` | 切换普通工具确认策略并保存到个人配置 |
| `/permissions terminal-on\|terminal-off` | 在 `allow` 下单独确认允许所有交互终端的 Shell 命令，或撤销；不改变 Desktop 和手机的授权 |
| `/permissions outside-off\|outside-files\|outside-shell\|outside-both` | 工作区外逐次确认：关闭、仅文件、仅命令或两者；每次选择替换两项设置 |
| `/permissions codex-on\|codex-off` | 开启或撤销所有工作区的原生 Codex 地址授权；开启前在本机核对发送范围 |
| `/permissions phone-on\|phone-off` | 仅共享普通工具权限（须先确认）或关闭共享。两者都会撤销手机的「允许所有命令」授权 |
| `/permissions forget-model` | 撤销当前工作区记住的模型服务地址，不影响全局 Codex 授权或显式环境变量 |
| `/peers [lan\|relay]` | 查看局域网节点与已配对的跨网电脑。`lan` 只看本地发现和静态联系人；`relay` 只看已配对电脑及接收、执行和回传能力 |
| `/ping <peer>` / `/status <peer>` | 检查节点与远端 worker/job 状态 |
| `/message <peer> <内容>` | 向节点发送消息并取得送达回执；收发两端的 TUI 都会显示消息正文 |
| `/inbox` | 查看最近收到的 Mesh 消息（TUI 中也会常驻显示） |
| `/sync push <peer> [auto\|git\|chunk]` | 将当前项目同步到对端 |
| `/sync pull <peer> [auto\|git\|chunk]` | 从对端同步当前项目 |
| `/handoff <peer> <任务>` | 让对端 Agent 执行任务并等待结果 |
| `/ask-all <任务>` | 并发询问全部已知节点 |
| `/jobs` / `/jobs <id>` / `/cancel-job <id>` | 列出最近 Mesh 任务、展开某个任务的完整执行过程，或取消本机接收的任务 |
| `/add-contact <name> <host> <tcp> [udp]` | 保存跨网段联系人 |
| `/mesh` | 在本机会话与 Mesh 活动视图之间切换 |
| `/help` | 显示快捷键与命令帮助 |
| `/exit` | 保存并退出 |
| `!git status --short` | 直接执行 shell；仍受只读模式、拒绝规则和沙箱约束。启用跨目录命令审批后，`!cd ../other && npm test` 也需单次确认 |

普通工具权限对话中：`y` 仅允许本次，`a` 在本次会话内放行普通操作，`n` 拒绝。`--yes` 仅对本次启动生效，`/permissions allow` 会保存到个人配置；用 `/permissions ask` 恢复询问。
上述放行都不替代模型服务地址、电脑操控、外部路径和重启等单独确认，详见[升级与安全说明](security.md)。

会话标题由模型总结：新建会话时标题是首条用户消息的第一行，第一轮运行结束后 Agent 会用一次
不携带工具的轻量请求把这段对话概括成一个短标题，顶栏与 `/sessions` 选择器随即显示新名字。
以“继续”、单个词或大段日志开头的会话因此不会再被叫成“继续”。标题会写入会话记录并标记来源，
之后的每次逐步保存都不会再用首行把它覆盖掉；模型不可用或回答不像标题时保留原有首行标题，
同一会话也不会为此反复重试。这次调用只产生一次很小的 token 开销，照常计入底栏计数。

### 皮肤与加载宠物

在 TUI 输入 `/skin`（也可用 `/theme`）打开皮肤选择器，↑/↓ 即时预览，Enter 保存，Esc 还原。`/skin ollobot` 切换为紫色 Ollo 宠物皮肤，`/skin midnight` 恢复默认；Nord、Dracula、樱花粉、浅色等配色也通过同一入口切换。选择会保存到 `~/.luban/node-preferences.json`，下次启动继续使用；也可用 `luban --theme ollobot` 或配置文件的 `theme` 设置。

Ollobot 复用 lasini 的透明四帧跳跃素材，在本地或 Mesh 任务执行时于进度文字上方播放。终端使用 4 列 × 2 行的细点阵轮廓绘制，避免半格色块并减少占用；这是字符画，无法还原原图五官细节。保留阶段、耗时和停滞提示；窗口小于 80 列或 28 行时只显示原有进度文字。设置 `LUBAN_ANIMATION=0` 可显示静态宠物，屏幕阅读器模式只显示名称。此功能目前用于终端工作台。

### Windows 终端里的配色与符号

Windows Terminal 和 VS Code 集成终端默认使用真彩色和 Unicode 符号。传统 Windows 控制台没有设置 `TERM` 和 `COLORTERM` 时，luban 根据终端报告的色深选择配色。部分字体会把分隔点、方向箭头和省略号显示成两格，因此传统控制台默认给这些界面符号换用 `|`、`>`、`...` 等写法。不改输入、代码或路径原文，也不需要修改系统代码页。

如果界面符号仍显示为方块或错位，在 PowerShell 执行 `$env:LUBAN_GLYPHS='ascii'` 后再启动 `luban`；想保留原样用 `unicode`，`Remove-Item Env:LUBAN_GLYPHS` 恢复自动判断。用 `$env:LUBAN_TERM_INFO='1'; luban --version` 可查看检测到的 `color` 和 `glyphs`。如果汉字本身显示为方块，请确认终端字体或其回退字体包含中文字符。

### 远程终端（ssh）里的配色与刷新

`ssh` 默认只转发 `TERM`，不转发 `COLORTERM`/`TERM_PROGRAM`。终端库因此常把远端会话判成 16 色甚至无色，于是本机看着有皮肤的工作台，`ssh ubuntu` 之后变成一片素色。luban 现在按自己的规则判定：`NO_COLOR`、`FORCE_COLOR`、`TERM=dumb` 仍然优先，命中 `truecolor`/`24bit` 用 24 位色，`*256color` 用 256 色，其余远端 TTY 一律按 256 色绘制（2020 年之后的虚拟终端都支持），本机终端保持保守推断。

配色按色号而非 `FORCE_COLOR` 设置：给 `FORCE_COLOR` 传值时 color 库会直接跳到 24 位色，而只支持 256 色的终端会把 `38;2;r;g;b` 当成无色——正是「样式没传过来」的样子。排查时运行 `LUBAN_TERM_INFO=1 luban`，会先打印一行 `terminal: TERM=… COLORTERM=… ssh=… color=…`，说明当前判断依据。仍想强制：`FORCE_COLOR=3`（终端真支持 24 位色时）或 `NO_COLOR=1` 关闭颜色，`LUBAN_MASCOT=0` 单独关掉背景图。

手机远控的中继日志不再打印到终端：它以前走 `console.error`，Ink 为了写出这一行会擦掉整帧再重画，链路抖动时每两三秒闪一次。现在这类消息显示在状态区（`手机远控 …`）最多 8 秒，没有 TUI 时仍写 stderr。

如果仍然闪，用 `LUBAN_TUI_TRACE=/tmp/tui.log luban` 启动，每次写入会记一行：`absolute rows=…/… painted=…` 表示按行重画、实际画了几行，`ink bytes=… erase2k=…` 表示这次写入走了 Ink 原始的「擦除整帧再重画」路径（`erase2k` 就是闪的来源）。

控制台闪烁来自每帧重画整个视口：一次按键原本要把 20 多行（每行含皮肤底色）重新写一遍，走 ssh 时肉眼可见。现在只重画内容真正变化的行，并每 120 帧自动全量重画一次兜底（窗口尺寸变化、外部日志写入会立即触发全量重画）。实测 41 行界面按一个键的输出从约 3.9 KB 降到 23 字节。

## 工作日报、周报、月报与年报

在 TUI 输入 `/report daily`、`/report weekly`、`/report monthly` 或 `/report yearly`。可指定日期和输出文件，例如 `/report weekly 2026-10-20 reports/week.md`。默认汇总本机所有项目的 luban、Codex、Claude Code、OpenCode 会话，不限当前 session。

```bash
luban report daily
luban report weekly --date 2026-10-20 -o reports/week.md
luban report monthly --sources luban,codex --format json -o reports/month.json
luban report yearly --date 2026-01-01
```

按本机时区划分自然日、周一至周日、自然月和自然年；日期用于选中所在周期。默认 Markdown 输出适合发给领导的工作日记或阶段汇报，按项目合并重复事项，整理工作内容、实际进展、问题及明确的后续安排，省略无资料的栏目，不附会话编号、工具来源和本地路径。周报、月报和年报按 P0 紧急且重要、P1 重要、P2 常规跟进三档组织，并在末尾列出本期硬节点（含日期与交付物，素材无明确日期时不编造）。长材料分批提炼后合并。正文通过当前配置的模型服务生成，会将所选时段的用户与助手文本发送给该服务；生成失败时不写入文件。Zen 免费模型要求请求携带编码工具，luban 会附带一个不会被调用的占位工具，因此免费模型同样可以生成工作日记。JSON 保留本机收集的原始素材、来源和读取说明，不调用模型。已存在的目标文件不会被覆盖，请使用新文件名。

默认读取 `$LUBAN_HOME/sessions-node`（未设置时为 `~/.luban/sessions-node`）、`$CODEX_HOME`（默认 `~/.codex`）下的 sessions/archived_sessions、`$CLAUDE_CONFIG_DIR/projects`（默认 `~/.claude/projects`）、`$XDG_DATA_HOME/opencode`（默认 `~/.local/share/opencode`）中的旧 JSON 与 SQLite。CLI 支持 `--codex-home`、`--claude-home`、`--opencode-home` 指定其他数据目录。OpenCode SQLite 需要支持 `node:sqlite` 的 Node 22.5+；不可读或缺失来源会在 CLI 或 TUI 提示，并保留于 JSON 素材中。

旧 luban 会话没有逐条消息时间时，按最后更新时间归档，生成时将其标为时间归属待核实，避免直接写成当期已完成成果；外部会话按消息时间过滤。模型根据会话素材整理，发送前请核对实际完成情况。未保存、已删除或保存在其他目录的会话无法自动恢复。

## 运行时的实时反馈

推理模型思考时可能长时间没有可见输出，只有一个转圈很容易被当成卡死。现在这一行会说明**当前处于哪一步、是第几次模型调用、已经等了多久**，并把模型的思考内容以**单行**实时刷新出来。OpenAI 兼容接口返回的推理另存为会话消息的 `reasoning_content`，用于后续工具请求和恢复会话，不作为最终回答展示：

```
⠓ 等待模型响应 #3 模型返回 HTTP 429，0.4s 后重试（第 2/4 次）        本步 0s · 总 128s
⠙ 推理中 Looking at the repository. I should check README.md first    本步 12s · 总 140s · 1.4k 字
⠹ 生成回复 现在修改 config.ts 的默认值                                本步 3s · 总 143s
⠸ 执行工具 #4 Shell · npm run build                                  已运行 22s · 总 165s
```

四种阶段分别是 `等待模型响应` / `推理中` / `生成回复` / `执行工具`。**模型调用一旦超过 25s 没有任何输出，这一行会转成黄色并显示"已 Xs 无输出"**——等待不是思考，必须看得出来。

配套的还有两条：每一次重试和每一次流挂起，客户端都会把原因写成一条状态记录（"模型返回 HTTP 429，0.4s 后重试（第 2/4 次）"、"模型已 600s 没有任何输出，已中断本次请求（服务端可能卡住或网络中断）"）。这些记录会**按发生顺序插入转录流**并可滚动回看，而不是只闪一下——否则运行结束时你只看得到"任务失败"，看不到为什么。

回答流同样按 80ms 合并刷新，不再每个 token 重绘整屏。TUI 以增量渲染（Ink `incrementalRendering`）只重写发生变化的行，流式输出时不再整屏擦除重绘，慢终端上也不闪。浏览器工作台底部同样显示 `等待模型响应 · 第 N 次模型调用` 与"已 Xs 无输出"。

### 输出被截断不再等于任务失败

提供商在输出上限处截断回复（`finish_reason: length`）时，以前整轮直接失败，已经生成的内容
全部丢弃。现在会**保留已生成的部分**，写入会话后让模型接着写，并把两段拼成一个完整答案：

```
· 模型输出被输出上限截断（推理 8120 字 / 正文 1240 字），已保留并继续
✓ 任务已完成 · 3 步 · 4 次模型调用 · 41.2s
```

- 被截断的回复里若含工具调用，一律**不执行**（参数可能写了一半），而是重新请求。
- 连续多次仍被截断时会暂停。计数只累计连续失败，正常完成一轮后清零。
- **推理耗尽预算、正文为空**时，luban 会尝试一次有实际参数变化的恢复：把快速模式临时
  限制的 8192 token 恢复到配置预算（最高 32000），对支持原生控制的模型临时关闭或降低
  推理；配置文件和全局模型偏好不变，已完成的工具操作保留。本次运行后续请求沿用恢复参数。
  如果服务端仍截断，或预算/原生参数都已无调整空间，就暂停，避免重复消耗相同请求：

  ```
  模型推理耗尽输出预算（推理 9032 字 / 正文 0 字），尚未生成正文；调整预算/推理参数后仍被截断。
  请检查该模型原生 reasoning_effort/thinking 控制和服务端输出上限；max_tokens 在 luban 中最高为该模型的可达预算。
  ```

  推理 token 也可能计入 `max_tokens`。增大预算只在当前预算偏低时有用；网关仍可能实施更低上限。
  每个模型自己能给多少输出各不相同（有的 8K，有的 32K，有的 128K），luban 默认按 128K 硬顶发送：
  服务端拒绝时会按请求里的 `max_tokens` 报错，luban 把预算减半重试（64K→32K→…→4K，最多 6 次），
  不必因为配置了一个给自己用的大 `max_tokens` 就让所有 provider 一起失败。已知上限可以直接写在模型上，
  这样连那次拒绝都不必发生：

  ```json
  { "providers": { "gateway": { "models": { "small-model": { "capabilities": { "max_output_tokens": 8192 } } } } } }
  ```

  `model.max_tokens` 的默认值就是客户端上限 128000（老版本是 64000，推理型模型常常在这个预算里烧完推理、正文 0 字而失败）。减半重试后拿到的预算会在本进程内记住（按 `provider/model`），后续轮次直接按它发送，不会每一轮都重新被拒。
  已识别模型会使用各自原生的 `thinking`、`reasoning_effort` 或 `reasoning.effort`；兼容服务可
  配置 `thinking_control` 明确指定协议。未知模型不会仅因恢复逻辑而收到未识别的推理字段。

最后，流式回复无输出的等待上限是 `thinking_timeout`（默认 600s，单位秒），首字节等待上限是 `timeout`（默认 300s，与 opencode 一致），可在模型配置里调整：

```json
{ "model": { "timeout": 300, "thinking_timeout": 600, "max_retries": 5 } }
```

单次输出上限 `max_tokens` 默认就是客户端硬顶 128000，并按「配置值、模型声明的 `capabilities.max_output_tokens`、128000」三者取小。早先的 64000/32000 默认值是推理模型「推理烧完预算、正文 0 字」的根源，所以现在装好即是上限；服务端拒绝时按 64K → 32K → 16K → 8K → 4K 逐级减半重试，成功后记住该 `provider/model` 的实际上限，下一轮直接用它发送。

### 连接中断不再丢掉已生成的内容

模型服务在输出中途断开（SSE 还没收到 `finish_reason`/`[DONE]` 就结束），或长时间无输出被空闲超时中断时，
以前整轮报错、已经收到的文字全部丢弃——自建或局域网模型服务在高负载下掉流时最常见。现在只要已经收到
正文、推理或工具调用片段，就**保留已收到的内容**并让模型接着写，和输出上限截断走同一条继续路径：

```
· 模型连接在输出中途中断，已保留 1240 字并继续
✓ 任务已完成 · 3 步 · 4 次模型调用 · 41.2s
```

- 中断时若只有半截工具调用，一律**不执行**，而是重新请求。
- 连续 3 次仍然中断会暂停，并提示检查网络与模型服务稳定性、或换用更稳定的 provider。
- 只有“一个 token 都没收到就断开”才按错误处理，避免把服务不可用当成正常完成。
- 收到响应头**之前**的连接失败仍按原有退避重试（`max_retries`，默认 3），并在转录流里写明原因。

对自建、经网关或排队较久的模型，可以适当调大首字节等待与重试次数：

```json
{ "model": { "timeout": 300, "thinking_timeout": 600, "max_retries": 5 } }
```

### 网关漏传的工具调用会被还原

部分 OpenAI 兼容网关（多见于 DeepSeek 系列）不会把模型 XML 风格的工具调用翻译成
`tool_calls`，而是把它当作普通正文返回，形如：

```
<｜｜DSML｜｜ calls>
<｜｜DSML｜｜ invoke name="bash">
<｜｜DSML｜ parameter name="command" string="true">ls -la</｜｜DSML｜｜ parameter>
</｜｜DSML｜｜ invoke>
</｜｜DSML｜｜ calls>
```

以前 luban 会把这段标记当回答打印出来，工具根本不执行，模型却以为已经做过——用户只能事后发现
“上次那个 edit 没落盘”。现在客户端会识别这种块，把它还原成真正的工具调用并从正文里去掉，
`bash` / `edit_file` / `apply_patch` 等照常执行；普通回答不含这种标记时完全不受影响。

## 模型交互日志（排查用）

默认关闭。需要排查传输或重试问题时可在个人配置中开启：

```json
{ "interaction_log": { "enabled": true } }
```

日志位于 `<luban home>/logs/interactions/YYYY-MM-DD.jsonl`，按 UTC 日期分文件。新记录只含时间、请求 ID、重试序号、传输方式、事件类型及可用的 HTTP 状态或用量计数，不包含请求和回复正文、地址、请求头或错误原文。Unix 目录和文件权限分别为 `0700` 和 `0600`。日志写入失败不影响请求。

旧日志不会自动清理，可能含完整提示词、文件、工具结果和图片。Base64 不是加密。会话和导出也可能含有敏感信息，请勿直接公开。

## 速度与规划

默认不再强制 Agent 先调用 `update_plan`：那是一次完整的模型往返，长任务值得、单步任务纯粹是开销。三种模式：

```json
{ "planning": "auto" }
```

| 模式 | 行为 |
|---|---|
| `auto`（默认） | 只有确实跨多步时才规划，明确允许单步任务跳过 |
| `always` | 每个非平凡任务都先 `update_plan`（旧行为，多一次往返） |
| `off` | 完全不规划 |

命令行 `--planning off|auto|always`，环境变量 `LUBAN_PLANNING`。思考开关同样可以一次性覆盖：`--thinking on|off|auto`（`model.thinking` 的临时版本，不写回配置）。

`model.thinking` 可设为 `true` 或 `false`，覆盖自动思考选择；模型原生协议决定参数是否生效。未设置或设为 `"auto"` 时，luban 在本地按最新用户请求选择，不额外调用模型；明确简单的请求关闭思考，不确定或涉及修复、分析、测试等工作的请求开启思考。连续工具轮次保持这一策略，不因上一条命令执行成功就自动关闭思考；工具失败时也会开启思考。DeepSeek 主任务携带工具时，自动模式始终开启思考。自动选择为非思考时，单次输出上限最多 8192 token；非 Go 网络客户端的超时和无输出等待最多 45 秒，Go 保留配置的超时和重试预算。显式指定 `true` 或 `false` 时使用配置的 token、超时和重试设置；推理耗尽输出预算时仍可能执行一次临时恢复，见上文。Qwen 使用 `chat_template_kwargs.enable_thinking`，DeepSeek 使用 `thinking.type`，Anthropic 与 Responses 使用各自原生控制。

OpenAI 兼容接口返回的 `reasoning_content` 会随完整助手消息保存并回传，包括没有工具调用的完整回复。DeepSeek 历史助手消息缺少该字段时发送空字符串；旧会话已经丢失的推理无法补回。工具结果仍通过原调用 ID 配对进入下一次模型请求。循环警告后允许调用新的诊断工具；持续请求窗口内已反复返回相同结果的调用时停止，避免空转。

明确要求把当前 Git 仓库提交并推送到已配置的上游时，Agent 可以直接使用 `git_publish`：一次工具调用完成暂存、必要时提交和推送，只需一次执行审批。它要求工作区就是仓库根目录，且当前分支已有上游；不执行强制推送。

每轮结束会报告往返次数与耗时，把"感觉慢"变成数字：

```
[4 steps · 4 model calls · 0.5s · 0.1s/call]      # --prompt 模式 stderr
✓ 任务已完成 · 4 步 · 4 次模型调用 · 12.3s          # TUI 结论行
```

同一个任务在两个工具里各跑一次，比较 `model calls` 和 `s/call` 就能分清是**往返太多**还是**单次太慢**。

实测的例子（同一台机器、`deepseek/deepseek-flash`、同一句体素花园需求）：44 次调用 454s，模型 392s、工具累计只有 60s，而其中**最早一次调用就花了 145s、输出 24,649 token 里 24,591 是推理**——慢在单次思考，不在工具，也不在截图（整轮 `computer` 只调用 2 次：一次 `status`、一次 `screenshot`）。

单次太慢时优先收思考预算，而不是收工具：`--thinking off` 或配置 `model.thinking: false` 会按模型原生协议关掉推理（DeepSeek 发 `thinking.type=disabled`，实测同一请求 5.9s → 1.1s、推理 token 664 → 0），`--thinking auto`（默认）则按请求复杂度逐轮决定。注意关掉思考会换来更多试错往返：一次体素任务在 `--thinking off` 下把 44 步变成了 70+ 次 bash，总耗时未必更短，所以适合机械改写、批量检查和简单问答，不适合从零生成大文件。

<a id="mesh"></a>

## 局域网协作

下面用 **A（发起端 `pc-a`）把一个文件发给 B（接收端 `pc-b`）**。两台电脑接入同一个可信子网，分别在系统终端运行 `luban --version` 确认已安装 [CLI](../README.zh-CN.md#安装)。发现、发消息、同步文件都不需要模型、互联网或 Relay 账号。

> **共享密钥相当于入组凭证。** Mesh 默认关闭，连上同一 Wi-Fi 不等于获得授权。但拿到密钥的节点可以同步文件、提交任务，不需要对端逐次确认接收。签名用于鉴权，**广播中的节点信息和传输内容不加密**。不要在公共网络上开启或把端口映射到公网。需要加密传输和逐次确认时，用 [Fleet](relay.md#fleet)。

### 1. 两台电脑设置同一把密钥

用密码管理器**只生成一次**随机密钥（例如 64 个十六进制字符），通过安全渠道交给另一台电脑。也可在装有 Node.js 的私人终端运行 `node -p "require('node:crypto').randomBytes(32).toString('hex')"`，结果会显示在屏幕上。不要把密钥发到聊天框或写进项目。

两端各选下面一条，在**系统终端**执行，提示时粘贴同一把密钥，按回车。接着就在各自的**同一个终端窗口**启动 luban。新开窗口要重新设置。

**macOS / Linux（Bash、Zsh）**：

```bash
printf 'Mesh 密钥: '; IFS= read -rs LUBAN_MESH_TOKEN && export LUBAN_MESH_TOKEN; printf '\n'
```

**Windows（PowerShell 5.1 或更高版本）**：

```powershell
$env:LUBAN_MESH_TOKEN = [System.Net.NetworkCredential]::new('', (Read-Host 'Mesh 密钥' -AsSecureString)).Password
```

### 2. 启动 B，再启动 A

两端都从一个**还没有 `mesh-demo` 子目录**的位置开始。以下命令适用于上述两种终端。

**B 的系统终端**：创建空目录并启动接收服务。看到 `pc-b serving mesh TCP …` 后保持窗口打开。

```text
mkdir mesh-demo
luban serve ./mesh-demo --mesh --mesh-name pc-b
```

**A 的系统终端**：准备一个测试文件，进入 luban 交互界面。

```text
mkdir mesh-demo
echo hello-mesh > ./mesh-demo/README.md
luban ./mesh-demo --mesh --mesh-name pc-a
```

**节点名要不同，示例中的项目目录名要相同**，父路径可以不同。luban 用 A 的目录名作为项目名。B 优先使用同名的当前工作区，再查 `projects` 映射；都没匹配时默认写入 B 的 `~/.luban/workspaces/mesh-demo/`。如果 B 也要输入交互命令，可以改用 `luban ./mesh-demo --mesh --mesh-name pc-b`，不要同时启动两个 B。

### 3. 在 A 验证连接并发送文件

等约 5 秒，在 **A 的 luban 输入框**逐条输入，每条等返回后再继续。以下 `/` 开头的命令不是系统终端命令。

```text
/peers
/ping pc-b
/message pc-b hello
/sync push pc-b auto
```

1. `/peers` 中 `●` 表示最近在线，`○` 表示未确认在线。如果实际节点名带后缀，后面的命令都用列表里的完整名字。没有 B 时见[排障](#排障)。
2. `/ping` 返回 `peer=pc-b reachable`，说明 B 能响应。`/message` 后 B 的服务窗口应显示来自 A 的 `hello`。
3. 首次推送应看到 `changed=1 conflicts=0`。在 B 的 `mesh-demo` 目录打开 `README.md`，看到 `hello-mesh` 就完成了。再次推送没有改动时，`changed=0` 正常。

**换用真实项目前先备份两端。** `/sync push pc-b auto` 是 A → B；在 A 运行 `/sync pull pc-b auto` 是 B → A。两者都是按项目同步，不是单文件复制，可能覆盖同名文件或删除此前同步过的文件。先移走 `.env`、私钥等敏感文件，不能只靠 `.gitignore`；Mesh 按 `sync.ignore` 扫描，也可能包含隐藏文件。出现 `conflicts` 时先检查列出的路径。

### 4. 可选：把任务交给 B 的 Agent

同步成功后，在 A 的 luban 输入框中输入：

```text
/handoff pc-b 只读取 README.md，告诉我第一行是什么，不修改文件
```

`/handoff` 只交接任务，不自动发送项目或拉回改动。保持两端运行，用 `/jobs` 看进度。**启动时的 `--mesh` 才开启协作，`/mesh` 只切换活动视图。**

B 需要可用的模型。若提示“未授权，未发送模型请求”，先在 B 核对[模型地址和发送范围](security.md#第一次对话会发送什么)。无人值守任务不能代你确认；可用可信的本机模型，或仅在本次启动 B 时将 `LUBAN_TRUST_MODEL_URL` 设为已核对的完整模型地址。`--yes` 不能代替授权，需要人工批准的工具也不会自动放行。

### 5. 结束协作

任务结束后，A 输入 `/exit`，B 的 `luban serve` 窗口按 Ctrl+C。关闭这两个终端，或在退出后清除环境变量：Bash/Zsh 用 `unset LUBAN_MESH_TOKEN`，PowerShell 用 `Remove-Item Env:LUBAN_MESH_TOKEN`。若要撤销某台设备的权限，需给其余可信节点换新密钥并重启。

只设置密钥不会开启服务。若在全局配置设置了 `mesh.enabled: true` 或使用 `LUBAN_MESH=on`，以后启动交互终端时可用 `luban . --no-mesh` 临时关闭。

### 远程任务和本地任务一样可见

TUI 默认显示本机会话，输入的指令、流式回复和最终回复都留在本地视区。Mesh 的消息数量和活动任务显示在一行状态栏中，远端消息不会自动切走本地对话。使用 `/mesh` 在本机会话与 Mesh 视图之间切换；输入新的本地问题会自动返回本机会话。Mesh 消息的收发记录在重开 TUI 后也会恢复。`luban serve` 同样打印执行步骤和输出；用 `/details` 可手动切换工具详情。

别人交给你的任务、以及你交接出去的任务，都可**在 Mesh 视图里展开完整的执行过程**，和本地
任务用同一套渲染：模型调用次数、推理与回复的实时单行、工具调用（`Shell` / `Edit` 等，
含参数与输出摘要）、**内联改动记录**（文件路径、增删行数、行号、修改前后内容）、以及
任务计划。

```
📥 来自 windows-b · 在 Windows 上运行测试并报告失败
› {"plan":[{"step":"检查仓库","status":"in_progress"},{"step":"运行测试","status":"pending"}]}
  ✓ Shell · 完成 · 12.4s
    $ npm test
    ↳ 3 passing
⠸ 📥 windows-b 执行工具 #4 Shell · npm test              已运行 12s · 总 45s
  Task plan · 📥 windows-b
  → 检查仓库
  ○ 运行测试
✓ 任务完成 · 4 次模型调用
```

细节：

- Mesh 视图底部会显示远程任务的阶段行（`等待模型响应` / `推理中` / `生成回复` / `执行工具`），带同伴名字，超时无输出同样会变黄并提示。
- 右侧 Task plan 面板在远程任务制定计划后显示 `Task plan · 📥 <同伴>` 及其步骤。
- `/jobs` 列出最近任务，`/jobs <job-id>` 打开 Mesh 视图并展开指定任务。远端任务更新不会切走本机会话；`/mesh` 返回本地。
- 推理内容在实时行显示。执行节点使用 OpenAI 兼容接口时，完整回复的推理还会随会话保存，供后续请求回传。
- 交接出去的任务现在也有本地记录（`source=你 → target=同伴`），因此同样会出现在 `/jobs`、Web 工作台和 Mesh 视图里；对方的结构化事件会随轮询回传，而不是只回传日志文本。

### 超时只报状态，不判失败

`mesh.job_timeout_seconds`（默认 600 秒）以前是硬闸：到点就中止运行并记成 `failed`
（`TIMEOUT after 600s`），一个只是需要更久的正常任务被当成坏了。现在它只是提示——
到点在本机任务日志里写一条 `still running after Ns (job_timeout_seconds)` 并推到执行时间线，
运行继续跑到自己的结果，`done` / `paused` / `failed` 由真实结果决定。

等待别人的一边同理：`mesh_handoff`（工具参数 `timeout`，30–3600 秒）与 `mesh_ask_all`
等不到结束就先返回当前状态（`remote job <id> on <peer>: working` 加日志尾部和
`stopped waiting after Ns` 说明），不会发 `job_cancel`，本地镜像记录保持 `working`；
发起方随后在后台继续轮询，既续着对方的租约，也在对方真正结束后把最终状态写回本地记录。
所以本地记录最终显示的是同伴的真实结果，而不是我们编出来的超时。

仍然会失败的超时只有排队（`mesh.queue_timeout_seconds`，默认 300 秒）：任务根本没开始跑，
没有任何结果可等。真正的中止依旧走两条明确路径——提交方主动取消，以及提交方心跳租约过期。

Node 与 Python 节点可双向发现、ping、消息、同步和交接任务。迁移期间可以混合运行，
但同一台机器不要同时启动两个同名节点，否则其他机器无法区分它们；请先停止旧 Python
节点，或给 Node 临时指定不同名字：

```bash
luban . --mesh --mesh-name my-laptop-node --mesh-port 0
```

`--no-mesh` 可临时关闭已启用的局域网协作，不影响本地 Web 任务或已授权的手机中继。旧 Web 桥接仍可通过
`--backend http://127.0.0.1:8080` 使用，但原生协作不需要它。

### 排障

**`/peers` 看不到 B**：先核对两边密钥是否相同、节点名是否不同，以及是否误连访客 Wi-Fi 或启用了设备隔离。新安装通常用 UDP `7891` 发现、TCP `17890` 通信，以 B 启动时打印的端口为准。防火墙只对可信局域网放行相应端口。如果只是广播不通，在 A 的 luban 输入框添加 B 的静态联系人（把示例 IP 和端口替换为 B 的实际值）：

```text
/add-contact pc-b 192.168.1.30 17890 7891
/ping pc-b
```

联系人会保存到本机全局配置，不能绕过密钥验证。若要核查地址和已保存的联系人，可在设置了密钥的系统终端运行以下诊断命令。它不会启动节点，也不会列出自动发现的设备：

```bash
luban mesh --mesh     # 打印本节点通告的地址、广播目标，并逐个探测已配置的联系人
```

它会区分两类失败——这两类原因完全不同，以前都只显示"超时"：

- `could not be reached`：连接根本没建立 —— 路由不通、被防火墙拦、或对端没在跑。
- `connected but no reply`：连接建立了但对端不回应 —— 说明那个地址/端口上**有别的程序在应答**（代理/VPN 拦截、端口被占用、或对端跑在别的端口）。

常见坑：

- **代理 / VPN 接管了局域网地址**。用 `ip route get <对端IP>` 确认走的是哪个网卡；如果显示 `dev tun0`/`dev FlClash` 之类而不是局域网网卡，把该地址或私有网段（`10.0.0.0/8`、`192.168.0.0/16`、`172.16.0.0/12`）加入代理的直连/绕过规则。
- **UDP 广播只在同一子网内有效**。跨子网必须配 `contacts` 静态联系人（`/add-contact` 或 `~/.luban/config.json`）。luban 会向每个网卡各自的子网广播地址（如 `192.168.1.255`）发送，而不只是跟着默认路由的 `255.255.255.255`。
- **两端 token 必须一致**（`mesh.token`）；不一致时对方的广播会被静默丢弃，表现为"找不到节点"。

## 原生 Web 后台

完全替代 Python `luban web`：

```bash
# 自动在浏览器打开对话页（本机空闲端口，默认关闭 Mesh）
luban gui ./demo

# 本机 Agent worker + Web API + 对话页；原工作台为 /?workbench=1
luban web ./demo --host 127.0.0.1 --port 8642

# 只运行 Node Mesh/worker 守护进程（需先设置 LUBAN_MESH_TOKEN）
luban serve ./demo --mesh
  luban acp ./demo    # Agent Client Protocol over stdio（编辑器接入，见 editors/vscode/）
  luban mcp list      # MCP 服务管理（add / test / enable / trust / remove，见「MCP 服务管理」）

# TUI 和 Web 后台共享同一个 Node 进程
luban ./demo --web-port 8642
```

打开 `http://127.0.0.1:8642/`。浏览器里的任务直接进入 Node Job Store 和 Agent worker，
不会请求 Python 服务。默认仅监听本机；只有明确需要局域网浏览器访问时才使用
`--host 0.0.0.0`。

兼容及扩展 API：

| 方法 | API | 功能 |
|---|---|---|
| GET | `/api/node`、`/api/peers` | 节点和局域网伙伴 |
| GET | `/api/jobs`、`/api/jobs/:id` | Job 列表、日志和结果 |
| POST | `/api/jobs`、`/api/jobs/:id/cancel` | 本地执行或取消任务 |
| GET | `/api/workspace?project=...` | 安全浏览项目文件树 |
| POST | `/api/sync`、`/api/chat`、`/api/contacts` | 同步、消息和联系人 |
| POST | `/api/ping`、`/api/status`、`/api/handoff` | 节点诊断和任务交接 |
| GET | `/api/events` | SSE 事件流：job、job-log、job-event、peer、chat |
| GET | `/api/jobs/:id/stream?since=N` | 结构化事件重放（每个事件带单调 `seq`） |
| GET/POST | `/api/approvals` | 查询/答复浏览器交互审批（含终端里正在等待的审批） |
| GET/POST | `/api/questions` | 查询/答复 `ask_user` 提问（含终端里正在等待的提问） |
| GET | `/api/file`、`/api/file-versions` | 读取工作区文件与 Git HEAD 版本 |
| GET | `/api/diff`、`/api/sessions`、`/api/sessions/:id` | Git 变更、会话列表与会话详情 |

## 常驻后台：一台机器一个入口

终端会随窗口关闭，桌面 App 退出后它启动的后台也随之结束，于是手机过一会儿再打开就只剩一张连不上的设备卡片。`luban daemon` 解决这件事：**每台机器一个常驻后台**，由最先启动的 luban 顺手拉起，之后终端关掉、App 退出，手机仍然连得上。

```bash
luban daemon                 # 简写：status
luban daemon start ./demo    # 后台启动（已在跑就复用），并把 ./demo 加进项目
luban daemon add ~/work/shop # 再加一个常用目录，不启动第二个服务
luban daemon url             # 只打印带令牌的手机链接
luban daemon logs -n 100     # 常驻服务的日志尾部
luban daemon stop            # 手机和 Fleet 后台接收随即断开，不撤销授权

# 监听哪张网卡、用哪个端口
luban daemon start ./demo --host 127.0.0.1             # 默认值：仅本机，手机可走已授权的中继
luban daemon start ./demo --host 0.0.0.0 --port 8642   # 显式允许局域网直连
```

- **自动拉起**：打开任意一个 `luban` 会话语义上就保证后台在跑（`LUBAN_NO_DAEMON=1` 可关掉）；桌面 App 每次打开窗口也会执行同样的 `daemon start`。失败的细节写进 `~/.luban/daemon/daemon.log`，不打断 TUI 首帧。
- **跨机接收**：已配对后在接收端执行 `luban fleet receive --from 笔记本 --background`，确认后由这个后台代收，默认不执行命令。`luban fleet status` 查看，`luban fleet stop` 仅关闭后台接收，不影响手机。详见[长期授权与撤销](relay.md#fleet-background)。
- **为什么不重复起服务**：状态写在 `~/.luban/daemon/state.json`（权限 0600，含 pid、端口、令牌、出生目录），并用 `mkdir` 做互斥锁；后来者读到健康的后台就直接复用，只把当前目录注册成项目。健康检查是带令牌请求 `/healthz`——进程活着不等于服务可用。
- **手机上的效果**：`/m/` 的工作区列表就是这个后台的项目表。选一个目录就能开新会话，或接续该目录里已有的会话（会话在磁盘上，和哪个进程开的无关）；任务、审批、`ask_user` 都走同一个后台。
- **远程**：后台用 `--remote` 按 `~/.luban/config.json` 的中继设置拨出隧道，一个设备只占一个中继槽位，所以桌面窗口自己的后台改为纯本地，中继槽位留给常驻后台。
- **状态文件只属于一个 pid**：后台退出时只在 `state.json` 仍记着自己时才删除，否则会把接替它的那个后台的地址一起删掉。
- **手机直接连电脑**：默认监听 `127.0.0.1:8642`（`--host` / `--port` 或 `LUBAN_DAEMON_HOST` / `LUBAN_DAEMON_PORT` 可改）。只有显式监听局域网地址后，手机才能使用 `daemon status` / `url` 打印的直连链接，例如 `http://<电脑局域网IP>:8642/m/?token=…`。升级会复用旧后台；请在任务结束后运行 `luban daemon stop` 再 `luban daemon start ./demo`，检查环境变量和监听地址。
- **安全边界**：`0.0.0.0` 意味着同一网络里拿到链接（含令牌）的人都能操控这台电脑。只想本机用时用 `--host 127.0.0.1`，手机改走中继（`--remote`），中继上是账号登录而不是这条裸令牌。

## 手机远控：服务器、节点与 Android 客户端

**已装好 Android 原生版？** 从[远控入门：注册、绑定、配对和第一条任务](android-remote-control.md)开始。原生版（`apps/android-native`）通过中继连接；浏览器和 WebView 版（`apps/android-app`）使用 `/m/` 网页控制台。任务在电脑上执行，手机和中继都不执行任务。

**运行中补充指令**：在 Android Web 或手机浏览器的「状态」页，任务开始执行后，直接输入遗漏的要求并点 ↑。补充会发给当前任务，不用等这一轮结束，也不会另开任务。模型在下一步读取补充，已经在执行的操作不会自动撤回。若发送结果未知，请先在原任务里核对记录，避免重复发送。

| 场景 | 连接路径 | 需要运行的进程 |
|---|---|---|
| 同一局域网直连 | WebView 版或浏览器 → 电脑 `luban web` | 电脑上的 Web 服务 |
| 通过中继（含移动网络或异地 Wi-Fi） | 原生版、WebView 版或浏览器 → HTTPS 中继 `luban relay` ← 电脑主动连接 | 公网中继、电脑上的常驻后台或已接入中继的 luban 实例 |

使用现成中继不必部署服务器；自建公网中继才需要在服务器和电脑各安装一次 luban。[模型配置](#配置)只需放在电脑上。以下为源码构建步骤（Node.js ≥20），使用安装包可跳过。构建需要开发依赖，即使机器设置了 `NODE_ENV=production` 也要包含它们。

```bash
cd /path/to/luban
npm ci --include=dev
npm run build
```

### 方案 A：同一局域网，手机直连电脑

电脑上创建一个重启后不变的访问令牌，并启动 Web 服务。示例端口 `18765` 可以换成未占用的端口；`--no-mesh` 适用于已有另一个 luban Mesh 节点占用端口的情况。

```bash
cd /path/to/luban
mkdir -p ~/.config/luban
umask 077
printf 'LUBAN_WEB_TOKEN=%s\n' "$(openssl rand -hex 24)" > ~/.config/luban/remote.env
chmod 600 ~/.config/luban/remote.env
set -a; . ~/.config/luban/remote.env; set +a
node dist/cli.js web /path/to/project --no-mesh --host 0.0.0.0 --port 18765
```

手机和电脑接入同一个局域网，在 APK 的“地址”页输入 `http://<电脑局域网IP>:18765/m/?token=<LUBAN_WEB_TOKEN>`。`0.0.0.0` 是监听地址，`127.0.0.1` 只指手机自身，都不能填进手机地址。令牌可从 `~/.config/luban/remote.env` 读取；把令牌链接只交给受信任的设备。令牌文件只需生成一次，普通服务重启不要重新生成。局域网 HTTP 会明文传输令牌和请求，离开受信任局域网应使用下面的 HTTPS 中继。

要让服务在登录后自动启动，可创建 `~/.config/systemd/user/luban-web.service`，将下面的绝对路径替换为本机路径：

```ini
[Unit]
Description=luban Web for phone
Wants=network-online.target
After=network-online.target

[Service]
WorkingDirectory=/absolute/path/to/luban
EnvironmentFile=%h/.config/luban/remote.env
ExecStart=/absolute/path/to/node /absolute/path/to/luban/dist/cli.js web /absolute/path/to/project --no-mesh --host 0.0.0.0 --port 18765
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
```

```bash
systemctl --user daemon-reload
systemctl --user enable --now luban-web.service
systemctl --user status luban-web.service
```

若需在用户尚未登录时也自动启动，管理员还需为该用户开启 systemd linger（`loginctl enable-linger <用户名>`）。

### 方案 B：公网 HTTPS 中继，手机随处访问

公网服务器需要域名、对该域名有效的 TLS 证书，以及允许手机访问中继端口的入站规则。下面直接让中继在 `8788` 端口提供 HTTPS；证书文件必须可由运行中继的用户读取，证书更新后需要重启中继以重新读取。电脑只需能主动连接该地址，不需要开放入站端口。

**公网服务器：**按[中继部署说明](relay.md)构建服务和网页，使用持久化账号库，配置注册验证码。中继不需要手机和电脑共用的令牌，也不应持有配对密钥。

```bash
cd /path/to/luban
node dist/cli.js relay --host 0.0.0.0 --port 8788 \
  --public-url https://relay.example.com:8788 \
  --https --tls-key /path/to/key.pem --tls-cert /path/to/cert.pem
```

**运行模型和工作区的电脑：**先在中继的 `/m/` 注册个人账号，再用同一账号绑定电脑。下面的 `--port 0` 为本机 Web 后台选空闲端口；TLS 证书由系统信任时无需 `--relay-ca`。

```bash
luban login relay https://relay.example.com:8788
luban web /path/to/project --no-mesh --host 127.0.0.1 --port 0 --remote
# 保持上面的服务运行，另开本机终端：
luban pair
```

要让两端长期运行，可分别在公网服务器和电脑上创建下面的 systemd 用户单元。替换示例中的 Node、luban、项目、证书路径及域名；令牌仍只放在权限为 `600` 的环境文件中。

公网服务器的 `~/.config/systemd/user/luban-relay.service`：

```ini
[Unit]
Description=luban HTTPS relay
Wants=network-online.target
After=network-online.target

[Service]
WorkingDirectory=/absolute/path/to/luban
EnvironmentFile=%h/.config/luban/relay.env
ExecStart=/absolute/path/to/node /absolute/path/to/luban/dist/cli.js relay --host 0.0.0.0 --port 8788 --public-url https://relay.example.com:8788 --https --tls-key /path/to/key.pem --tls-cert /path/to/cert.pem
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
```

电脑的 `~/.config/systemd/user/luban-node.service`：

```ini
[Unit]
Description=luban node connected to relay
Wants=network-online.target
After=network-online.target

[Service]
WorkingDirectory=/absolute/path/to/luban
ExecStart=/absolute/path/to/node /absolute/path/to/luban/dist/cli.js web /absolute/path/to/project --no-mesh --host 127.0.0.1 --port 0 --remote
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
```

在各自机器上执行 `systemctl --user daemon-reload` 和 `systemctl --user enable --now <对应服务名>`；用 `systemctl --user status <对应服务名>` 检查状态。如需无人登录时自动启动，开启该用户的 systemd linger。手机只访问中继，**不要**把电脑的 `127.0.0.1` 地址填进 APK。

**手机：**在原生 Android App 中填写中继地址，或打开 `https://relay.example.com:8788/m/`。登录同一账号，在「设备」核对电脑编号后输入 `luban pair` 显示的密钥。工作区请求、设备快照和实时响应由电脑与手机端到端加密，中继仍可见账号和连接信息。网页和 WebView 必须信任中继提供的代码，刷新后需要重新配对；原生版由 Android Keystore 保护配对密钥，退出账号时清除。丢失手机请在电脑终端执行 `luban pair --rotate` 并检查账号授权。详见[配对与安全边界](relay.md#7-电脑端接入与手机)。

#### 部署你自己的中继

中继部署（目录、systemd 单元、证书、升级回滚）见 [relay.md](relay.md)。如用 IP 直连，可配 Let's Encrypt 的 IP 证书并用定时任务自动续期。更换中继地址后，核对证书并重新绑定和配对。

启用账户注册验证码时，在服务器的 `~/.config/luban/relay.env` 中加入发信邮箱；密码使用邮箱服务商的**应用专用密码**，不是登录密码。默认按 163 的 SMTPS `smtp.163.com:465` 发信：

```bash
LUBAN_RELAY_SMTP_EMAIL=your-mailbox@163.com
LUBAN_RELAY_SMTP_PASSWORD=your-app-password
# 可选：LUBAN_RELAY_SMTP_HOST=smtp.163.com
# 可选：LUBAN_RELAY_SMTP_PORT=465
```

配置后，`/m/` 注册页会显示“发送验证码”，验证码 10 分钟内有效、最多尝试 5 次、同一邮箱 60 秒内不能重发、每小时最多 5 封。未配置邮箱的中继仍允许无验证码注册，适合本机或受信任内网；公网中继不建议这样开放注册。命令行也可用 `--smtp-email`、`--smtp-password`、`--smtp-host`、`--smtp-port` 覆盖，但密码更建议只放在权限 `600` 的环境文件里。

#### 电脑端接入账户

不想在电脑上输入账号密码时，可以登录手机网页后打开「设置 → 账户 → 添加电脑」，生成**设备令牌**。在电脑终端执行命令，确认后单独粘贴令牌：

```bash
luban login relay https://relay.example.com --device-token-stdin
```

也可以不用打开手机或浏览器，直接在电脑终端登录账户：

```bash
luban login relay https://relay.example.com --email you@example.com
```

也可以写成 `luban login relay --relay https://relay.example.com --email you@example.com`；地址不带 `https://` 时默认按 HTTPS 处理（只有本机回环地址才允许 HTTP）。密码会以隐藏输入方式询问，不写入 shell 历史；自动化环境可用 `--password-stdin` 从标准输入读取。登录成功后，命令会把设备令牌写入 `~/.config/luban/relay.env`（权限 `600`），并把 `remote.enabled`、`remote.relay_url` 写入 `~/.luban/config.json`；之后直接运行 `luban <项目路径>` 即可自动接入。已有设备令牌时，建议用 `--device-token-stdin`，避免令牌进入命令历史。`--no-config` 只写环境文件。

TUI 里也可以直接运行 `/relay login`（可带中继地址：`/relay login https://relay.example.com`）。依次输入中继地址、邮箱和密码，邮箱确认后会显示「邮箱已记录」，密码输入不回显；成功后同样保存设备令牌和配置。当前 TUI 进程不会立刻建立隧道，重新启动 `luban` 后自动接入。

每台电脑独立绑定，不要共用设备令牌。在同一台电脑的不同项目目录可各启动一个实例。按上面的配对步骤解锁电脑后，手机会在「设备」里显示各实例的工作区。关闭终端后对应节点会离线；需要长期在线时可使用常驻后台。

也可以让 TUI 启动时自动接入。编辑 `~/.luban/config.json`：

```json
{
  "remote": {
    "enabled": true,
    "relay_url": "https://relay.example.com",
    "device_token_env": "LUBAN_RELAY_DEVICE_TOKEN",
    "node_token_file": "/home/you/.config/luban/relay.env",
    "host": "127.0.0.1",
    "port": 0
  }
}
```

把设备令牌写入权限 `600` 的 `~/.config/luban/relay.env`：

```bash
LUBAN_RELAY_DEVICE_TOKEN=<设备令牌>
```

之后正常运行 `luban /path/to/project`，TUI 会同时启动本机 Web 服务并拨出到中继；在另一个终端运行 `luban pair` 配对。不要把邮箱密码或配对密钥写进电脑端配置。

### Android APK 的构建、安装与使用

桌面和移动端客户端统一放在 `apps/`，Android APK 源码位于 `apps/android-app/`。它通过 Android WebView 使用服务端的 `/m/` 控制台。Android SDK 与 JDK 17 用于构建；下面产出可直接安装的调试版 APK。多台设备连接 ADB 时，先运行 `adb devices` 找到目标序列号。

```bash
cd /path/to/luban/apps/android-app
ANDROID_HOME="$HOME/Android/Sdk" ./gradlew assembleDebug
adb devices
adb -s <设备序列号> install -r app/build/outputs/apk/debug/app-debug.apk
```

首次打开 WebView 版 App，输入方案 A 的电脑链接或方案 B 的中继 `/m/` 地址，点“连接”。中继模式需在页面中登录并配对。连接成功后，点顶部“连接记录”即可查看最近连接；点一条记录即可重连，也能删除过期记录。列表只显示不含令牌的地址，重连链接使用 Android Keystore 加密保存在本机，最多保留 12 条。页面上的项目选择器决定任务的工作区；输入指令后可看实时输出、工具调用、任务列表和审批，也可取消或继续任务。直连令牌失效时需重新输入完整链接。Android WebView 只信任系统证书和用户明确安装的 CA，证书错误不会被忽略。

调试 APK 适合自用和测试；正式分发需自行配置 Android release 签名。任务和界面由 luban 服务提供，APK 不包含模型；只更新 Web 界面时重新构建并重启服务即可，APK 无需重装。

### 原生控制台（apps/android-native）

`apps/android-native/` 是同一套中继 REST API 的原生 Android 实现，不加载 WebView 页面，适合想要更快的冷启动和更省电的常驻场景。它的结构是「电脑 → 工作区 → 会话」：中继把一个 `luban daemon` 的每个工作区注册成独立节点，App 按机器 id 合并成一张电脑卡片，卡片里列出这台电脑的全部工作区与最近会话。

- **工作区属于电脑，而不是某个注册实例。** 同一台电脑的实例共用 `~/.luban`，项目表相同，所以 `Machine.servingNode(project)` 优先用拥有该路径的在线实例，其次用同机任一在线实例，最后才回落到离线的 owner。结果是：只要电脑上还有一个 daemon 在监听，任意工作区都能点开继续。
- **工作区里的 Agent**：在 Android 原生版和 `/m/` 展开电脑的工作区列表，卡片上会显示「N 个 Agent 正在工作」，数量多的排在前面，相同数量按工作区名排列。按工作区内正在运行的会话去重计数，不将排队、暂停或离线缓存计入。列表打开期间自动刷新。电脑端 2.15.17 起支持 `GET /api/sessions?view=running` 批量查询，旧版电脑回退到会话和任务列表。原生版 2.15.18 起，旧版电脑的任务摘要一到就会置顶，不必等全部会话历史加载；聊天标题和侧栏打开的「切换工作区」也按运行数排序。
- **离线可读可重试。** 设备列表与会话列表各有一份上次同步的缓存；电脑离线时仍能浏览、能看到上次在跑什么，点开会话会提示「这台电脑现在没有连上中继」并给出重试，连接恢复后重试即进入真正的会话。离线时输入框不会发出必失败的请求。
- **对话**：在工作区点「新对话」直接开始，示例问题只填入草稿，不会自动发送。点左上角菜单，在当前工作区按标题搜索最近对话，或打开设备、任务、设置。点顶部标题切换工作区，右上角的写字图标新开对话，不会停止正在执行的任务。
- **切页与同步**：在同一次打开 App 期间，返回最近看过的对话或任务时先显示内存中的内容，再向电脑核对。停在底部时跟随新消息，上翻阅读时保留位置；网络暂时不可用时仍可读。任务按事件序号续读；电脑端 2.15.17 起支持会话增量，历史被改写、变化超过一页或旧版电脑不支持时重新读取最近一页。缓存不会确认授权、自动重发消息或代替电脑对当前状态的确认。
- **消息与输入**：自己的消息和补充指令靠右，圆形头像取当前账号首字符；鲁班回复靠左，使用鲁班图标。回复支持标题、粗体、列表和代码排版，点下方的复制图标可复制含 Markdown 的原文。输入框左侧「＋」可选择下一轮权限，输入框内回车换行、↑ 发送。
- **实时进度**：鲁班头像下显示当前阶段，并用最近三行滚动预览电脑传回的思考片段、步骤说明和操作摘要。一次收到多段文字时分小段显示，正文到达后立即替换预览。模型没发来思考文字时只显示实际进展，不循环播放旧内容。计时每秒更新，只有收到新进展才刷新进度时间。电脑仍可连接但 15 秒没有新进展时会单独提示；响应变慢、重连、等你授权或回答时也会说明。终端发起的会话也会自动刷新。工具和文件改动仍可在顶部「操作记录」查看，预览不写入历史或复制正文。
- **任务按整台电脑聚合**：任务页合并各实例的 `/api/jobs` 去重排序，打开任务时路由到提交它的节点。运行中点输入框旁的方形停止图标，确认后才会取消任务。
- **运行中补充指令**：从「任务」或运行中的会话进入「实时执行」，在底部输入遗漏的要求并点 ↑。补充直接送到原任务，模型在下一步读取，不会取消当前操作，也不会创建新任务。排队时可以先写草稿。任务结束时没发出的文字会保留，再点 ↑ 会询问是否作为下一轮发送。若发送结果未知，先核对任务和对话记录再解锁。
- **审批与提问**：可以「允许本次 / 本会话都允许 / 这个工具都允许 / 拒绝」；提问的选项直接点选，也可自由输入。
- **模型**：设置页显示当前模型与推理强度，可切换模型（`POST /api/model`），对已运行的任务不生效、下一个任务生效。

构建与测试（Android SDK 35 + JDK 21，AGP 需要 JDK 17 以上）：

```bash
cd /path/to/luban/apps/android-native
export JAVA_HOME=/path/to/jdk-21
./gradlew assembleDebug        # app/build/outputs/apk/debug/app-debug.apk
./gradlew testDebugUnitTest    # MachineTest：分组、路由、离线回退
```

`Machine`/`RelayNode` 是纯 Java + org.json，所以分组与路由逻辑有 JVM 单测；UI 部分没有自动化测试，改动界面后建议装到真机点一遍。

### 浏览器安装 PWA 与自签证书

不用 APK 时，手机浏览器也能打开同一链接。浏览器要把 `/m/` 作为 PWA 安装到主屏幕，需要受信任的 HTTPS 安全上下文；局域网 HTTP 可在 APK 中使用，但不能作为可靠的 PWA 安装方式。推荐使用对访问域名有效、手机系统已信任的证书。

局域网测试可运行 `luban relay --host 0.0.0.0 --port 5399 --https --tls-dir /path/to/tls-dir` 生成覆盖本机局域网 IP 的证书。把其中的 `ca.pem` 安装为手机受信 CA 后，浏览器和 APK 才能验证它；电脑节点连接该中继时再加 `--relay-ca /path/to/tls-dir/ca.pem`。`--tls-dir` 保留证书供重启复用。仅在浏览器里点“继续访问”不会使证书变成受信任证书。

鉴权细节：

- 令牌可从 `Authorization: Bearer`、`x-luban-token` 头、`?token=` 查询参数或 Cookie 任一入口提供；带令牌的链接访问一次后即换成 HttpOnly Cookie 并重定向，之后地址栏不再暴露令牌。
- 令牌比较使用常量时间算法；同一来源地址连续失败会触发限流（429），成功后计数清零。
- 中继到节点的本机请求会剥掉手机侧 Cookie/Authorization 与中继凭据头，节点的本机令牌不会出现在手机可见的任何响应里。
- 本机 `luban web` 绑定非 loopback 时若未显式给 `--token` 会自动生成并打印；纯本机使用（127.0.0.1）默认不设令牌。
- 本机 Web 直连可固定 `LUBAN_WEB_TOKEN`。公网中继使用账号登录，电脑用独立的设备令牌接入，手机与电脑再通过 `luban pair` 配对；中继不接受明文工作区请求。令牌文件权限设为 `600`。

排障：

| 现象 | 检查 |
|---|---|
| APK 打不开/连接失败 | 确认 `luban web` 或中继仍在运行；手机可访问其 IP/域名和端口；局域网电脑 IP 改变时更新 App 地址；手机链接不要使用 `127.0.0.1` 或 `0.0.0.0`。systemd 部署时查看 `systemctl --user status <服务名>` 和 `journalctl --user -u <服务名> -n 50` |
| 手机显示 401 | 本机直连重新输入带 `LUBAN_WEB_TOKEN` 的完整链接；公网中继重新登录账号 |
| 提示升级或配对失败 | 升级中继、电脑和手机，重启所有节点；核对电脑编号、配对密钥和两端时间 |
| 公网中继显示节点离线 | 检查电脑到中继的出站连接、`--relay` URL 和设备令牌；中继重启后节点会自动重连 |
| 指令提交后无响应 | 查看电脑端 `luban web` 日志中的任务状态和 `relay:` 错误；确认模型服务在电脑上可用 |
| HTTPS 证书不受信任 | 使用有效的域名证书；自签场景需在手机安装 `ca.pem`，电脑节点加 `--relay-ca <ca.pem>` |
| 浏览器没有 PWA 安装入口 | 确认通过受信任的 HTTPS 打开；如果只需 Android 安装版，直接安装 APK |

## 脚本模式

以下示例假设已选用不带密钥或自定义请求头的可信回环模型。若使用云端服务，请先审查发送范围，并仅为该命令设置 `LUBAN_TRUST_MODEL_URL` 为完整服务地址，见[升级与安全说明](security.md)。

```bash
# 默认拒绝写入/shell，适合只读分析
luban . --prompt "解释这个项目的入口"

# 在当前工作区的指定会话中续问；省略 ID 使用最近的会话
luban . --resume "$SESSION_ID" -p "刚才提到的入口调用了哪些模块？"

# 明确允许工具修改
luban . --yes --prompt "运行测试并修复失败"
```

`--resume` 对 `--prompt` 和管道输入都生效。找不到要恢复的会话时，脚本会报错退出，不另开会话；不传 `--resume` 仍然新建会话。

## 运行中补充指令

TUI 工作时直接输入消息，会在下一工具/模型边界送给 Agent；尚未执行的旧工具调用会被跳过，
让模型根据新指令重新判断。正在执行的工具不会被自动撤回，需要立即停止时使用 Esc。
`/queue <任务>` 会保留当前任务，等它正常给出最终回答后再逐个执行队列任务。
新任务沿用当前运行的模式与权限，每次接收新输入重新分配模型调用步数。

补充指令和排队任务会即时显示在正文区的“补充指令”面板（含类型、时间和内容），不再只是一条 notice；
`handleEvent(input)` 送达后也会同步更新该面板。待处理输入保存在会话的 `pendingInputs` 中。取消、错误或达到步数上限后仍保留未处理输入；
恢复会话后发送“继续”即可继续处理，`/pending` 可查看队列。会话选择器仅列出当前工作区的记录。
等待权限确认时仍需先允许、拒绝或取消该确认，再输入新指令。

输入框支持 `↑` / `↓` 召回历史（含 `/` 命令和运行中补充指令），`resume`/切换会话后从用户消息自动恢复。
复制默认由 **luban 接管**：输出区拖选高亮后松开即复制（保留语法颜色，和 opencode 一样）；`Ctrl+Y`（运行中也可用）或 `/copy` 复制上次回答和最近工具结果，都优先写入系统剪贴板（Windows PowerShell/clip、macOS pbcopy、Linux wl-copy/xclip/xsel）再补发 OSC52；
`/mouse app`（默认，装完就是它）：滚轮滚动转录（不会自动展开 `/details`，展开/收起由 `/details` 控制）、拖动右侧滚动条、`http/https` 链接单击即用默认浏览器打开（终端不再自己处理点击，由 luban 命中列位置后交给系统），要拖终端自己的选区按住 `Shift`；
`/mouse native` 交回终端原生选择与回滚区，用 `PageUp`/`PageDown` 翻页，设置写入 `config.json` 的 `mouse`。原生模式下**选中高亮由终端自己画**，luban 不参与：VS Code 终端默认选区色很淡，可把 `"terminal.selectionBackground"` 设成不透明色（如 `#4b6a9b`）。

`/plan` 切换计划面板；底栏显示待处理输入数量。后台任务可跨普通对话轮次继续运行，`send_background_input` 可向运行中任务写 stdin（交互式 CLI/REPL）；
取消所属运行、退出、切换模型/权限或新建会话时会终止受管理的进程。
Unix 使用进程组终止，Windows 使用 `taskkill /T /F`；Windows 分支尚未在本次 Linux 环境实测。
主动脱离进程组的守护进程不受这套清理机制保证，它也不构成系统级沙箱。

## 代码导航与项目规则

Agent 可调用 `code_intelligence`，例如：

```json
{"operation":"definitions","path":"src/main.ts","line":10,"column":8}
```

`references` 查询引用；`symbols` 列出文件符号；`diagnostics` 检查指定文件的语法和类型错误。
行号和 UTF-16 列号从 1 开始。当前支持 TS/JS，每次查询读取最新文件，不执行项目脚本。
最近的工作区内 tsconfig/jsconfig 决定项目范围；单文件上限 2 MB，项目最多 2,000 个根源文件。
其他语言及大型 monorepo 的完整项目引用分析仍需扩展。

文件读写、精确编辑和 diff 会检查适用的子目录规则。若规则尚未送给模型或已经变化，
这次编辑会返回“未执行”，加载规则后由模型调整或重试；不需要额外用户审批。
shell/MCP 内部操作不经过这个逐路径入口。

## 长任务与恢复

多步骤任务可让 Agent 使用 `update_plan` 记录实施和验证步骤，使用 `read_plan` 查看未完成工作。
计划属于当前会话，正常保存、取消及 `--resume` 恢复后继续可见，压缩不会丢弃计划。
计划中的“完成”是任务记录，实际测试输出才是验证依据。

工具返回值超过 24,000 字符时保存到 `~/.luban/tool-output-node/`，预览包含归档 UUID。
Agent 可用 `read_tool_output` 回读（`offset` / `next_offset` 为 UTF-8 字节位置），无需重新运行原命令。
工具自身已有的输出采集上限仍生效；归档按 `tool_output.retention_days`（默认 7 天）与
`max_bytes`（默认 500 MB）自动清理，超限时从最旧的开始删除。

会话 JSON 仍是唯一权威记录，resume、branch、导出和 Web 接口都读它。把 `history.enabled`
设为 `true` 后会额外把每条消息追加写入 `<history.directory 或 ~/.luban>/history.sqlite`，
让长会话的历史在增长过程中可被查询，而不是每步重写整个 JSON。该镜像按会话记录逐条追加：
条目被压缩、`/branch` 裁掉或工具结果被替换导致列表变短时，会先删除该会话的旧行再从当前位置重建，
不保留 JSON 里已经不存在的记录。`max_messages_per_session`（`0` 表示不裁剪）可给单会话设上限，
超出的最旧行会随写入删除。数据库写入失败时镜像自行停用并在 stderr 说明原因，会话 JSON 不受影响。

```sh
luban history [path]              # 最近的镜像会话（时间、ID、条数、项目、标题）
luban history -q "关键词"          # 检索消息正文，默认每行首行、200 字符
luban history -q "关键词" --full   # 打印完整消息
luban history -p myapp -n 50      # 按项目过滤并调整条数
```

`luban history` 只读打开数据库，关闭写入时也能查询已存在的镜像。Web 控制台通过
`GET /api/history?q=<关键词>&project=<项目名>&limit=<条数>` 使用同一份数据。

CLI/TUI 逐步保存到原有会话目录。如果进程在工具执行后、结果保存前退出，恢复记录会明确
提示“执行状态未知”，Agent 应检查现状后决定下一步。Mesh job 仍使用原有 job/log 保存机制。

ASK 只允许标记为只读的内置工具；AUTO 不会因为任务描述未命中关键词而变成只读。
可信 MCP 仍按配置初始化。文件路径检查和工具权限规则不构成系统级 shell 沙箱，
细节见[安全边界](#安全边界)。

### 长任务与多实例运行

- 达到步骤上限后会保存总结并显示 `paused`；TUI 中发送“继续”可恢复。总结请求失败时也会保存明确的暂停提示，不把中间分析当作最终结果。
- Node Mesh 任务、远程轮询和 Web 工作台使用相同的 `paused` 状态。新任务逐步保存执行历史，暂停后可在 Web 点击“继续任务”，或调用 `mesh_resume_job`（远程任务提供 `peer`）恢复同一任务 ID；用 `mesh_poll_job` 查看状态和结果。服务重启后仍可从保存的历史续跑，重复续跑请求只接受一次。缺少历史的旧任务不能续跑，旧版 Python 节点不支持新增续跑协议。
- 普通 CLI/TUI 使用默认 Mesh 端口时，端口被占用会自动分配空闲 TCP 端口、独立节点名和 `jobs/instances/<实例 UUID>` 任务目录。已有实例及任务保持运行，UDP 发现仍使用配置的发现端口。显式传入 `--mesh-port` 或使用 daemon 时仍要求绑定指定端口。
- Unix 上的 `bash` 工具统一使用 `/bin/bash` 并启用 `pipefail`，前台和后台命令行为一致，不受登录 Shell 为 sh/fish 的影响；系统需安装 Bash。Windows 仍使用 cmd。未指定 `timeout` 的前台命令运行超过 15 秒会自动转后台；为预计较久但会结束的构建或测试显式设置 `timeout`，可直接等到结果，省去一次后台轮询。
- Web 控制台提供 `/diff?project=<项目名>` 代码变更页，按当前 Git HEAD 显示修改文件列表和带颜色的 unified diff；任务完成后可直接打开该地址审阅修改。

从 v0.4.3 开始，TUI 每次执行 `write_file`、`edit_file`、`apply_patch` 后会直接展开 `Edited 文件 (+新增 -删除)` 和带行号的红绿差异。内容来自执行前后的文件，适用于未提交文件和非 Git 目录。终端宽度足够时（可用宽度 ≥ 72 列）差异以左右对比显示：左侧是删除/未变的旧行，右侧是新增/未变的新行，中间用 `│` 分隔，一眼即可看出某一行被替换成了什么；窄终端自动回退为单栏 unified 列表，保证代码不被挤成碎片。执行详情默认折叠，`/details` 可展开或收起完整输出。PageUp/PageDown 和鼠标滚轮只翻阅转录，不改变详情状态。新记录随会话保存，压缩上下文后仍可恢复。任务结束后会固定显示“已完成 / 已失败 / 已暂停 / 已取消”状态，成功时展示最终回答，失败或暂停时直接展示原因。大改动的预览最多保留每文件 160 行，每行最多 300 字符，并注明省略。升级前未保存原文的历史编辑无法还原当时的完整差异。Shell/MCP 内部的文件修改尚不生成这种逐次编辑记录。

AGENT/AUTO 默认启用 `model.reconnect`：模型连接断开、空闲超时、临时限流或上游暂不可用时，保存会话与工具结果并持续等待重连，不直接返回任务失败。间隔从 2 秒按倍数增加，默认上限 60 秒，由 `model.reconnect_max_delay` 设置（秒，2–300）。连接恢复后继续当前请求；只有模型请求会重试，已完成的工具不会由运行时重放，工具错误照常交给模型决定下一步。断流保留正文，丢弃不完整工具调用；网络恢复不占用任务步骤或输出截断次数。等待原因、次数和恢复状态会显示在执行时间线，可随时取消。

`model.reconnect: false` 恢复有限重试行为；`model.max_retries: 0` 禁用重试与持续重连。ASK、标题、压缩等辅助请求保持有限重试，防止辅助功能阻塞主任务。登录失效、明确额度耗尽、权限或配置错误不进入持续重连；无法连接模型时也无法让模型判断，所以由运行时负责等待，连接恢复后再交还模型。

起始配置默认最多执行 1000 个 Agent/AUTO 工具轮次；可在 `~/.luban/config.json` 设置 `max_steps`，范围为 1–2000。预算用尽、重复工具死循环和不可恢复的上下文超限仍会停止或暂停，不自动突破预算或权限。持续重连仅在当前进程存活期间运行，关闭或重启后需用已保存会话恢复；Mesh job 的超时只作提示，不会中止任务，也不会把有结果的任务记成失败。

`chat_template_kwargs.enable_thinking` 是 Qwen 的开关；DeepSeek 使用原生 `thinking.type`，不会因显式配置 `model.thinking` 而收到 Qwen 参数。兼容网关可用 `thinking_control` 覆盖协议识别。长会话达到 token 压力后会压缩，起始配置保留尾部最多 60 条消息，可通过 `max_history_messages` 调整；保留下来的工具交换保持调用、推理和结果配对。Qwen 的默认 `context_window` 为 262144，也可按服务端实际容量显式覆盖。`max_tokens` 是单次输出上限，应小于总上下文窗口并为输入历史保留空间。

## 插件与编辑器接入

luban 的“插件”由两部分组合：`SKILL.md` 约束流程，MCP Server 提供工具。

- **技能**：从项目的 `.luban/skills/*/SKILL.md`、`.agents/skills/*/SKILL.md` 和 `~/.luban/skills/*/SKILL.md` 发现，用于把特定场景的分析流程固定下来。
- **编辑器**：`luban acp <workspace>` 通过 stdio 提供 Agent Client Protocol；仓库自带 VS Code 扩展（`editors/vscode/`），可用 `npm run package:vscode` 打包。

## 安全边界

luban 的沙箱与权限是**协作防护**，不是系统级隔离容器：不要用它执行不受信任的代码。

- **权限模式**：`ask`（默认）/ `edits` / `allow` 决定写入、shell、网络工具是否需要确认。`--yes` 仅跳过常规询问，不授权模型地址、电脑操控、工作区外文件或重启等单独确认项。`deny` 规则优先。显式 ASK 模式强制只读，即使 `--yes` 也不放行写入、shell、网络和委派。
- **软沙箱**：`bash` 会拦截部分危险命令和自定义 `deny` 规则，可选禁用网络，`sandbox.backend` 可选 `bwrap`。这些约束运行在当前用户权限之内，拦截的是命令模式，不是内核能力。
- **路径检查**：文件工具默认限制在工作区并检查真实路径，阻止常见敏感文件及硬链接访问。全局 `sandbox.ask_outside_workspace: true` 仅允许 `read_file` / `list_dir` / `write_file` / `edit_file` / `read_image` 对具体外部路径逐次申请。旧 `allowOutsideWorkspace` 和 `allow_outside_workspace` 不再授权。`apply_patch`、`attach_image` 和代码智能仍限工作区；shell/MCP 内部的文件操作不经过这个入口。
- **跨目录命令**：本机交互终端和 Desktop 可单独启用个人配置 `sandbox.ask_outside_shell: true`（仅 soft、无系统隔离后端）。如果原先为 `off`，开启命令确认会恢复 `soft`，不会将 `strict` 降级。检测到外部路径时，前台和后台默认均需按完整命令逐次确认。本机 Desktop 使用「默认设置」中的「普通工具自动放行」时，可在符合条件的提示中额外选择仅为本任务授权目录。读、写、命令独立授权；命令只匹配切换到同一目录的简单 `cd 目录 && 命令`，不会放行任意包含该目录名的命令。目录授权不覆盖敏感路径、危险命令、网络限制和拒绝规则。不会把此授权授予远程或无人值守任务。参见[升级与安全说明](security.md)。
- **允许所有命令**：在本机 Desktop「默认设置」中确认「普通工具自动放行」后，可另选「允许所有命令」（`permission.allow_all_commands`，默认 `false`）。这是上述命令检查的例外：本机 Desktop 使用默认设置的交互任务会直接执行所有 Shell 命令，不经命令过滤、`deny` 规则或单次确认。无需设置目录或命令规则。选择「恢复命令检查」即可撤销。范围及风险见[安全说明](security.md)。
- **允许交互终端执行所有命令**：在终端 `/permissions allow` 后用 `/permissions terminal-on` 确认，或 `/permissions terminal-off` 恢复命令检查。适用于所有工作区的交互任务和 `!命令`，不继承 Desktop 的开关。
- **允许手机执行所有命令**：上述开关不会自动授权手机。仍需在本机 Desktop「默认设置 → 手机 · 跟随电脑」单独确认「允许手机执行所有命令」（`permission.phone_allow_all_commands`，默认 `false`）。所有配对手机通过内置通道新提交的「跟随电脑」交互任务都能执行任意 Shell 命令。改选「共享普通工具权限」或「不共享」撤销；已经启动的进程需另行停止。
- **进程清理**：退出或切换会话会终止受管理的后台进程组（Unix 使用进程组，Windows 使用 `taskkill /T /F`；Windows 分支未在 Linux 环境实测）；主动脱离进程组的守护进程不受保证。
- **Web 后台**：默认只监听 `127.0.0.1`，且没有任何内置认证；只有需要局域网浏览器访问时才使用 `--host 0.0.0.0`。
- **Mesh**：使用 HMAC 鉴权与重放防护，各节点的 `LUBAN_MESH_TOKEN` 必须一致；不要在不信任的网络上开启协作。

## 开发验证

```bash
npm test          # 72 文件 / 390 用例（另有 1 个按平台跳过）
npm run eval      # 脚本化评测集（单文件/跨文件/失败恢复/只读拒绝，无需付费 API）
npm run bench     # 真实模型评测台：正确性/验证纪律/安全/诚实性/恢复，见 docs/agent-eval.md
npm run test:android  # Android 原生控制台的结构断言（路由、离线、任务聚合、审批选项）
npm run typecheck
npm run build
```

界面行为用真实 PTY 跑（Ink 需要 TTY），都在 `scripts/` 下，失败即非零退出：

```bash
python3 scripts/tui-smoke.py         # 启动横幅与各面板
python3 scripts/tui-wheel-smoke.py   # 滚轮 / 拖动滚动条 / PageUp 翻页
python3 scripts/tui-input-smoke.py   # 多行输入与光标
python3 scripts/tui-export-smoke.py  # /export 内容完整性
python3 scripts/tui-mouse-smoke.py   # 鼠标点击/编码不应插入字符
python3 scripts/tui-stall-smoke.py   # 四个阶段、重试提示、流挂起提示、输出截断后继续（见"运行时的实时反馈"）
python3 scripts/tui-mesh-smoke.py    # 两个真实节点：远端任务的计划/工具/阶段/结果是否照常展示
python3 scripts/tui-fleet-smoke.py   # 独立登录、配对、自然语言构建、后台接收、重启、增量回传与撤销（POSIX，需 pexpect 和 cc）
```

会话保存在 `~/.luban/sessions-node/`，不会与 Python 版的 JSONL 会话相互覆盖。

同一台电脑、同一用户下，本地终端和 SSH 终端共用这些记录。闲置 TUI 提交下一条输入前会读取当前会话的新进度，包括对话、计划、执行记录和待处理输入；不会在任务执行中替换上下文。旧终端退出、保存命令历史或迟到的标题时，不会覆盖其他终端的新进度，也不会仅因此把旧会话排到最近列表首位。保存使用进程间锁与版本检查；若两个终端从同一旧进度分别产生新对话，后保存者会收到冲突提示，需重新打开最新会话后继续，不会自动合并两条执行分支。

回到公司后可运行 `luban --resume` 恢复当前工作区最近有进展的会话，或用 `luban --resume <session-id>` 指定会话；普通 `luban` 仍新建会话，也可用 `/sessions` 选择其他会话。不同电脑或不同系统用户的会话目录不会自动同步。

## 项目结构

```
src/
  cli.tsx            命令行入口（TUI / web / serve / mesh / acp）
  core/              Agent 运行时、工具、配置、会话、沙箱、LSP、MCP
    mesh/            UDP 发现、TCP 帧协议、远程 job 与工作区同步
  ui/                Ink TUI（转录、执行时间线、滚动条、输入框、计划/验证面板）
  web/               HTTP 后台与 API；client/ 为 React + Vite 浏览器工作台
  evals/             脚本化评测集（suite.ts）与真实模型评测台（bench.ts，npm run bench）
scripts/             构建脚本与真实 PTY 冒烟测试
editors/             编辑器集成（VS Code 扩展，走 `luban acp`）
```
