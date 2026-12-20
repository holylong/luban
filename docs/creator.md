# Creator（造物主）—— 常驻后台任务

`Creator`（包内名 `Creator.app`，中文语境仍叫「造物主」）是一个**独立于桌面工作台**的常驻程序：菜单栏上一个入口，点开是一个只做一件事的窗口——派任务、看进度、看结果。它不打开项目、不带编辑器，也不依赖 `apps/desktop`。

```
造物主（Electron 窗口 + 菜单栏）
        │  读写队列（唯一数据源）
        ▼
~/.luban/bot/tasks/<uuid>/{request.json,state.json}
        │
        ▼
luban bot run（串行 worker，独立进程）
```

- **窗口可以随时关掉**：关窗口只是隐藏，队列和执行都在 worker 进程里；`--smoke` 之外，进程退出也不影响正在跑的任务。
- **worker 是普通 Node 进程**：既可由造物主拉起来（`detached` 子进程），也可交给系统托管（`luban bot service` 生成的 LaunchAgent，`KeepAlive`）。造物主检测到 LaunchAgent 时不再自己拉一份，避免抢锁。
- **同一份队列**：终端里 `luban bot add …` 和窗口里派发的任务是同一种任务，`luban bot list` 一样能看到。
- **提醒不花模型调用**：`luban bot add "提醒我下班" --in 5m --remind`（或 `schedule` 工具带 `notify:true`）只写一条 `kind:"notify"` 任务，到点 `notify-send` / `osascript` / PowerShell toast 按平台自己选，见 `src/core/notify.ts`。

## 使用

```bash
npm run build        # 造物主窗口在 dist/web-ui/creator.html
npm run creator      # 启动 Creator（菜单栏出现「Creator · 待命 / 忙 / 未启动」）
```

窗口里：

- 输入框 **Enter 派发 · Shift+Enter 换行**；派发后自动确保 worker 在跑。
- 工作区：默认最近任务的目录，点 chip 换成任意目录（任务只在这个目录里干活）。
- **只说一句话，没有表单**：输入框交给后台的就是原句，由模型自己判断这是什么活、要不要定时。想「5 分钟后提醒我下班」就直接这么说——模型读到后调 `schedule {in:"5m", notify:true}`，一条 `kind:"notify"` 任务落进同一个队列；想「每 6 小时扫一次 buglist」也这么说，模型自己换算成 `every:"6h"`。窗口不再用正则猜时间，猜错的一律是模型看得见、改得动的那一层。
- `进行中` / `结果` / `授权` 三个页签；任务行点开看完整结果（Markdown 渲染）。任务行元信息固定给出状态 · 排期 · 下次触发 · 已执行次数。
- 左栏 `计划（n）`（badge 就是任务总数）打开「全部计划」抽屉：按 `循环任务` / `一次任务` 分组列出每一条后台任务，二行摘要分别是排期和「下次 …· n 次执行」；展开一条能看到工作区、超时、间隔、取消按钮，以及**每次执行的历史**（`runs.jsonl` 逐条：时间区间、状态、调用次数/tokens、结果摘要，点开看完整结果）。这就是「6 点那次扫描到底跑没跑、扫到了什么」的回答处。
- 页脚显示队列目录与「收起」；右上 `⌂` 打开数据目录。

## 灵魂模式

Creator 在同一个对话里听指令、看实物、调用工具和回答。名字、性格及对你的称呼来自全局身份档案，项目记忆仍按工作区分开。昵称改变后，唤醒词仍是「你好鲁班」。

### 从语音开始

源码版首次运行 `npm install` 和 `npm run build`，随后用 `npm run soul` 打开。Windows 源码版和便携版也可以直接运行 `luban-soul.cmd`。普通启动 Creator 时默认不开麦克风。在对话页点「开启语音」即可试用，右侧的语音设置可勾选每次打开 Creator 时启动麦克风。首次使用可能需要系统授权。

| 你说的话 | Creator 的动作 |
| --- | --- |
| 你好鲁班 | 本机唤醒并发出提示音，等待一句指令。也可以连着说出指令 |
| 用摄像头看看我手里的东西 | 用默认摄像头拍一帧，连同问题交给当前对话模型。模型不支持视觉时会提示，摄像头保持关闭 |
| 帮我看看我手里拿的是什么 | 按同样的方式拍摄新的一帧。仅说「看看文件」不会触发拍摄 |
| 开启连续对话 | 每次播报后听到提示音就能接着说。安静约 6 秒或说「结束对话」即回到本机待命 |
| 你好鲁班，停止 | 打断朗读并中止当前语音任务。已执行的操作不会被撤销 |
| 你好鲁班，关闭语音 | 关闭本次麦克风、录音和播报。若同时要中止任务，请先说「停止」 |

收起到托盘时仍能唤醒。托盘菜单可关闭语音。离开对话页、退出应用或麦克风断开会结束本次监听。单句最长约 20 秒，过长的语句不执行。普通对话每轮需重新唤醒。长回复只朗读前段，完整结果仍在对话中。

### 权限与数据

- 语音改变文件、运行命令等操作需要单独确认。听完操作提示和两位数字，等提示音后说「确认」和这两位数字，或说「拒绝」。答错、静默、超时都不授权。只对当前请求生效，文字对话原有的长期授权不会带入语音回合。唤醒词和数字均不识别说话人，请在可信环境使用。
- 麦克风以 16 kHz 单声道采样。[sherpa-onnx](https://k2-fsa.github.io/sherpa/onnx/kws/index.html) 和中文模型随 Creator 分发，待机音频在本机处理。唤醒后检测到说话才发送这一句到 [豆包 ASR](https://docs.volcengine.com/docs/doubao-voice/unidirectional-streaming-automatic-speech-recognition-websocket?lang=zh)，包含最多约 0.56 秒的唤醒词尾音以保留紧跟的指令。连续对话和等待确认时，提示音后直接收听下一句。
- 转写的指令交给 Creator 原有的对话模型，文字照常保存。待播报的回复、操作确认提示交给 [豆包 TTS](https://docs.volcengine.com/docs/doubao-voice/http-chunked-sse-unidirectional-streaming-v3?lang=zh)。工具原始返回、推理过程和历史消息不自动播报。使用云端服务可能计费，请勿口述密钥或让模型朗读敏感信息。
- 摄像头在有明确拍摄口令时打开，取一帧后释放。JPEG 仅在本轮向当前模型提供，不存入会话、项目记忆或工作区附件库。模型可能把观察结果写进文字回复。使用 Codex CLI 时，原有图片传输会用临时文件。云端数据处理遵循各自服务的约定。
- 电脑操控仍受开关和平台限制。现有屏幕输入后端支持 macOS 与 Linux X11，Windows 上可通过语音对话、看图、处理文件和调用命令。

### 豆包设置

在语音设置中输入火山引擎豆包语音控制台的 API Key，ASR 和 TTS 共用。使用 Electron safeStorage 加密保存在 Creator 用户数据目录。没有可用系统密钥库时可以用环境变量 `LUBAN_DOUBAO_API_KEY`，它优先于已保存的密钥。请勿将密钥写进仓库或对话。

默认识别资源为 `volc.seedasr.sauc.duration`，合成资源为 `seed-tts-2.0`，音色为 `zh_female_vv_uranus_bigtts`。可以用 `LUBAN_ASR_RESOURCE`、`LUBAN_TTS_RESOURCE` 和 `LUBAN_TTS_SPEAKER` 覆盖。鉴权失败时检查语音控制台对应的服务和音色权限。语音不可用时仍可文字对话。

## 操控电脑（和派给后台任务不同）

窗口最上面那个页签是**当下这一刻**的操控会话：一句自然语言，它先判断该用哪种手，再动手。它不排队，是一个 `luban drive` 子进程：

```
造物主窗口（输入框 / 动作时间线 / 截图缩略图 / 允许卡）
        │  IPC：say · approve · stop
        ▼
apps/creator/drive.cjs（派生子进程、逐行解析 JSON 事件）
        │
        ▼
luban drive（一套工具交给模型：文件、命令、MCP、computer）
        │
        ▼
luban-computer 助手（CGEvent 点击、截屏）
```

- **不做句子分流**。每个回合都拿全套工具（`toolset: "all"`），该用文件、该用命令、该动屏幕，由模型读句子后自己决定；会话里没有 `screenIntent()` 那种关键词闸门，也没有「这一轮只给眼睛和手」的收窄——按关键词预先收窄工具，只会把「帮我整理这份文档」变成一次截屏分析。
  - 问一句「你叫什么名字」→ 一个工具都不调。
  - 「把 meeting.md 整理成三条要点」→ 只用 `read_file` / `write_file`，0 张截图。
  - 「5 分钟后提醒我下班」→ 模型调 `schedule`（`notify:true`），排进 luban 自己的队列，到点由 worker 发系统通知，那时不再调模型。**不写系统日历、不用 `osascript`/`crontab`/`at`**——那些只存在于某一台机器上，换到 Windows 或 Ubuntu 就白排，用户在 `luban bot list` 里也查不到、取消不了。到点真要干活的去掉 `notify` 即可。
  - 现成的工具不够用时，提示词让模型自己扩展：写个脚本放进工作区用 `bash` 跑，或把反复要用的做法写成 skill（`.luban/skills/<名字>/SKILL.md`），下次 `list_skills` / `read_skill` 读回来。**能力靠模型长出来，不靠往 agent 里塞功能。**
- 界面操作的顺序：`windows` 拿前台应用和每个窗口的 x/y/宽/高（屏幕「点」）→ `screenshot`（结果带 `origin`，屏幕坐标 = origin + 图内偏移）→ `app` / `click` / `type` / `key`。
- 截图**自动**作为图片送进模型，不用再 `attach_image`；面板里每次 `screenshot` 都以缩略图贴在动作行下面。
- 第一次动手前弹一张「允许」卡（覆盖本会话），之后不再逐次问；「停止」或 `⌘.` 立刻杀掉子进程。
- 关窗口时子进程一起停；窗口重开时会把子进程已产生的事件重新读回来。

## 无人值守的边界

造物主跑的任务一律按**无人值守**处理，这是刻意设计，不是配置遗漏：

- worker 里 `permissionMode = "ask"`，且清空 `allow` 列表、不继承 `LUBAN_ALLOW_TOOLS` 与项目级审批覆盖；沙箱不允许越出工作区。
- 任何工具调用都要在 `~/.luban/bot/permissions.json` 里有**精确匹配**的授权（`workspace` + `tool` + `args` + 过期时间，没有通配、没有「总是允许」）。
- 没授权时不会被静默执行：调用被拒绝，并在 `bot/permission-requests/` 留一条请求，窗口「授权」页签里能看到它的 `args`。
- 因此「定期扫禅道、扫 GitLab、打 tag 发 release」这类任务，要先给对应工具的精确授权；`bash` 的参数每次都不同，不能靠一条授权覆盖，正确做法是新增窄工具（例如 `gitlab_release`）让参数可枚举。

定时任务的重试语义：任务失败不会自动重放（可能已有副作用），状态记为 `failed` 或 `interrupted`，需要重新派发。

## 定时任务的生命周期

- `every` 表示「成功完成后」再排下一次，不会重叠执行；`--at` 指定第一次执行时间。
- 取消只写一个 `cancel` 标记文件，worker 在当前步骤结束后停止。
- 会话记录照常写入 `~/.luban`，`luban history` 可以回看某次执行。

## 验证

```bash
node --test apps/creator/bot.test.mjs     # 队列读取/取消标记/worker 状态/经 CLI 落盘
node --test apps/creator/voice.test.mjs   # 本地模型、静音、豆包协议、密钥与图像隔离
npm test -- src/web/client/creator-soul.test.ts src/core/drive.test.ts  # 连续对话、审批及相机帧生命周期
npm run build && npm run smoke:creator    # 真 Electron 渲染 + 截图 + 窗口文本断言（含计划抽屉与执行历史）
npm run smoke:creator:drive                # 真跑一轮操控：窗口里一个提示词 → 点屏幕 → 面板断言（动作/截图缩略图/审批）
npx vitest run src/web/client/creator-schedule.test.ts   # 排期文案：每天/每周/每隔/一次 + 下次触发
```
