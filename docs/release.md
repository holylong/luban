# 发布版本打包

Windows 三个变体各自生成便携 ZIP 和 Inno Setup 安装器；不依赖实验性 SEA 或 7-Zip。

## 版本号规则

版本号固定为 `MAJOR.MINOR.PATCH`，每个交付递增一次 PATCH，不跳号、不用 0：

- PATCH 从 1 数到 20：`2.2.1`、`2.2.2` …… `2.2.20`。
- 下一个交付如果会超过 20，就把 MINOR 加 1、PATCH 回到 1：`2.2.20` 的下一版是 `2.3.1`，不是 `2.2.21`，也不是 `2.3.0`。
- MAJOR 只在用户明确要求时变化，新 MAJOR 的第一个版本是 `3.0.1`；MINOR 同理不单独跳号。
- 版本按「一次可发布的变化」计，不按每个小改动计：一轮工作里连续的小修、重构、文档整理、探针脚本都并进同一次交付、共用同一个版本号；只有对外部使用者有意义的东西才值得占一个版本。一天里连开 26 个版本（`2.7.x` 那天的实际情况）就是在制造空日志。
- 发版前先攒：先把这一批改动做完、跑完验证，再 `npm version patch --no-git-tag-version`（或手工同步 package.json 与 package-lock.json），并在 CHANGELOG.md 顶部加一节，写清用户能感知到的变化。
- 没有用户可见变化的整理（纯文档、纯测试、内部重命名）不单独升版本、不单独发版，跟着下一次真正的交付一起走。
- 版本号必须带一节有内容的 CHANGELOG：`npm run publish:release` 默认把该版本的 CHANGELOG 一节当作更新日志上传，找不到这一节会直接拒绝发布（`--notes` 可显式覆盖），这样 `luban update` 和升级弹窗里不会再出现空日志。
- `npm run release` 启动时用 `versionProblem()` 校验，`2.2.0`、`2.2.21`、`v2.2.3` 这类版本会直接报错退出；`npm run test:release` 覆盖了这些用例。
- 规则从 `2.2.3` 开始生效；CHANGELOG 里更早的 `2.2.0` 等版本是历史记录，不回改。

## 快速开始

先运行 `npm ci --include=dev --include=optional`。即使设置了 `NODE_ENV=production`，也要安装构建工具和 Creator 的语音依赖。`sherpa-onnx-node` 将各平台的原生包声明为可选依赖，打包 Creator 时必须安装当前平台的版本。然后运行：

- `npm run release`：在当前系统打包 CLI、Desktop 和 Creator（造物主），并生成 SHA256SUMS。
- `npm run release -- --kind cli`：仅打包 CLI，不下载 Electron。
- `npm run release -- --kind desktop`：仅打包 Desktop。
- `npm run release -- --kind creator`：仅打包造物主。
- `npm run release -- --dry-run`：查看计划，不执行构建。

Windows 解压后运行对应的 `luban.cmd`、`luban-desktop.cmd` 或 `luban-creator.cmd`。Linux 安装造物主 `.deb` 后可从应用菜单打开 **luban Creator**，也可运行 `luban-creator`。包内自带 Node.js，Desktop 和 Creator 另带 Electron，不需要安装 npm。

## 网络受限环境

项目 `.npmrc` 默认使用 `https://registry.npmmirror.com/`，优先使用缓存，限制下载超时与重试。
Windows 打包生产依赖先尝试 npm 离线缓存，缺失时才访问镜像；CLI 和 Desktop 的同一批依赖可复用 npm 缓存。
Electron 安装器优先复用已安装的同版本运行时/下载缓存；下载默认使用 `https://npmmirror.com/mirrors/electron/`。
镜像下载失败时不再直接失败：`scripts/lib/release-network.mjs` 会在整个 Electron 缓存目录里找同版本、sha256 与 `node_modules/electron/checksums.json` 一致的归档，自己解包成 `node_modules/electron/dist`（镜像不同、缓存键不同也能复用），再退回官方地址下载。
不会关闭 TLS 或跳过 Electron 校验。镜像也可能不可达，首次安装不可能保证完全离线。

可用环境变量 `ELECTRON_MIRROR` 覆盖 Electron 镜像，`LUBAN_NPM_REGISTRY` 覆盖 Windows 打包生产依赖源。
初次安装依赖时可使用 `npm ci --include=dev --include=optional --registry=https://registry.npmmirror.com/`。
如果只有 Electron 无法下载，运行 `npm run release -- --kind cli`，先获得独立可运行的 CLI ZIP。
缓存不完整且没有可访问的镜像时，需要先联网安装依赖，不能凭空生成运行时。

## Windows 安装器（CLI / Desktop / Creator）

`npm run release` 为 cli、desktop、creator 各生成便携 ZIP 和对应的 `luban-<变体>-<版本>-win-x64-setup.exe`。三个安装器共用 `packaging/windows/installer.iss`，由 `/DKind` 区分 AppId、安装目录、启动器与安装包名。编译器可用 `node scripts/ensure-inno.mjs` 安装到 `release/.tools/inno`，或安装 Inno Setup 6 / 设置 `LUBAN_ISCC`。该脚本下载固定的 Inno Setup 6.7.4 GitHub Release 资产（官方已不再从 `files.jrsoftware.org` 提供带版本号的安装包），版本号失效时会直接 404，`npm run test:release` 会校验下载地址仍指向该版本。GitHub Windows job 会自动准备编译器并上传三个安装器；缺少编译器会明确失败，不会悄悄只发 ZIP。

安装目录分别是 `%LOCALAPPDATA%\Programs\luban-cli`、`%LOCALAPPDATA%\Programs\luban`、`%LOCALAPPDATA%\Programs\luban-creator`，无需管理员权限，创建开始菜单及可选桌面快捷方式，并注册各自的系统卸载项。三者 AppId 不同，可以同时装在一台机器上，互不覆盖；同一变体的新版会沿用原目录覆盖升级。CLI 安装器还会把安装目录写入当前用户 PATH（卸载时移除），装完直接 `luban` 即可；桌面版与造物主不修改 PATH。安装前请退出对应程序（桌面版与造物主含托盘）。配置和会话在 `~/.luban`，卸载不会删除。已有便携版可首次运行安装器迁移到固定目录，不会自动删除原解压目录。

当前升级方式是下载新版 setup 后双击覆盖安装；Windows 应用内自动安装仍未实现，便携 ZIP 保持兼容。

## 实验性 CLI EXE（不属于默认发布）

`npm run release -- --kind exe` 显式尝试 Node SEA 单文件 CLI；`--kind setup` 显式尝试 7-Zip SFX。
这两个选项要求 Windows x64、Node >=25；setup 还需要 7-Zip。仍属实验功能，不保证目标机器可用。
单文件 CLI 的完整皮肤与 Web UI 还依赖 exe 同级的 assets/ 与 web-ui/。
默认 ZIP 发布没有上述 SEA/7-Zip 要求，也不会因实验 EXE 构建失败而中断。

## 其他平台与校验

Linux 输出三个 `.deb`，Windows 输出三个便携 `.zip` 及三个对应的 `-setup.exe` 安装包；macOS 输出 CLI `.zip`、Desktop `.dmg`、造物主 `.dmg`（两个 app 生成 DMG 失败时各自回退到 `.zip`）。
不支持跨平台/架构构建。每次构建检查 package.json 与 package-lock.json 版本一致，自动构建服务端与 Web UI。
`release/SHA256SUMS-<版本>-<平台>-<架构>-<kind>.txt` 只记录本次新生成的产物。
本地打包不会提交、打标签或上传。GitHub 标签发布工作流在目标系统构建并上传三个版本：Linux x64、Windows x64，以及 macOS x64 和 arm64 各一组。

GitHub Release 的正文由 `scripts/release-notes.mjs` 生成：`## 更新内容` 取 CHANGELOG.md 中该版本一节，`## 安装包` 按平台列文件名与用法。打包 job 发布时带上本平台的正文，最后一个 `notes` job 用 `--platform all` 重写成完整正文，两处读的是同一份 CHANGELOG，所以发布页永远不会只剩一坨安装说明。该版本没有 CHANGELOG 一节时脚本直接失败，与 `publish:release` 一致。本地预览：`npm run notes:release -- --version 2.9.6`。

已经发布的 release 正文可以事后补：`npm run notes:release -- --version 2.9.6 --base body.md` 会把该版本 CHANGELOG 一节放到原正文前面，原有安装说明逐字保留（老版本的文件名不会被新规则改写），已经有 `## 更新内容` 的正文不会被再动。`.github/workflows/release-notes-refresh.yml` 用这条命令修所有历史 release，也被 CHANGELOG 的 push 触发，可手动 `workflow_dispatch` 指定版本或 all。

验证命令：`npm run test:release`。打包完成不代表已人工验证 GUI 和安装器。

## Android 发布

同一个 `v*` 标签还会构建两个 Android 8.0+ 安装包：`luban-android-web-<版本>.apk`（WebView，源码在 `apps/android-app`）和 `luban-android-native-<版本>.apk`（原生，源码在 `apps/android-native`）。两款可同时安装。Android job 在两款 APK 均签名并通过验证后才上传；缺少签名配置时该 job 失败，桌面包仍可发布。

发布前在 GitHub Actions 配置仓库 Secrets：`ANDROID_KEYSTORE_BASE64`（keystore 的 Base64）、`ANDROID_STORE_PASSWORD`、`ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD`。保持正式密钥不变并离线备份；如已有需要覆盖升级的安装包，需沿用对应签名证书。当前流程使用同一签名给两款应用；若旧包签名不同，不能直接覆盖安装。APK 版本名跟随标签，版本代码为 `major × 1000000 + minor × 1000 + patch`，重跑同一标签不变。

## 升级分发（GitHub Releases）

安装包只从 GitHub Releases 分发，不再有单独的升级服务器。

旧的升级服务器（`luban-server` 的 `/api/update` 与 `/downloads/`）已停用：它需要一份由 `publish:release` 手工维护的清单，而清单落后于 GitHub 时，客户端会一边看到发布页有新版、一边被告知「已是最新」。现在客户端唯一的依据是发布页本身。

客户端行为：

- 一次检查 = 问一次 `https://api.github.com/repos/holylong/luban/releases/latest`（fork 用 `LUBAN_GITHUB_REPO` 改仓库），按 `tag_name` 判定版本，按 `luban-<kind>-<version>-<platform>-<arch>.<ext>` 找本平台资产，用资产自带的 `sha256` 摘要校验下载。没有对应资产时报「没有当前平台的安装包」，网络失败时报「无法检查更新」。
- `luban update` / `install` / `on` / `off` / `status`；TUI 启动时检查一次（`updates.check` 为真才发请求），有新版才提示，选「稍后」本次不动、「不再提醒」写 `updates.skipped_version`。
- 桌面版：视图 → 检查更新（主进程下载、替换 `.app` 并自动重启），底栏「更新」按钮会自己打开面板并提供升级 / 稍后 / 不再提醒与「启动时检查更新」开关。
- 关掉检测：`luban update off`、桌面面板里的勾选框，或整机 `LUBAN_NO_UPDATE_CHECK=1`。

所以发版只需要：`npm run release` 打包 → 打 tag 推上去，等 `release.yml` 把各平台包传到 GitHub Release。没有任何清单步骤，也没有令牌要配。
