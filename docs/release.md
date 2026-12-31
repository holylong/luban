# 发布版本打包

默认构建 CLI、Desktop、Desktop DSH、Creator 和 Soul。Windows 每款各生成便携 ZIP 和 Inno Setup 安装器，无需 SEA 或 7-Zip。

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

从干净的源码目录构建，不要复制个人配置、导出或缓存。安装依赖后先运行 `npm run build`、`npm run check:package`、`npm run test:release` 和 `npm test`。`prepack` 按 npm 实际选中的文件检查清单；Linux、Windows、macOS 打包脚本也会检查暂存树。遇到私有文件名或越界链接应清理构建输入，不能跳过检查。路径检查不代替最终产物的内容和签名核验。

先运行 `npm ci --include=dev --include=optional`。即使设置了 `NODE_ENV=production`，也要安装构建工具和语音依赖。`sherpa-onnx-node` 将各平台的原生包声明为可选依赖，打包 Creator 和 Soul 时需要当前平台的版本。

- `npm run release` 在当前系统打包全部五款，并生成 SHA256SUMS。
- `npm run release -- --kind cli`：仅打包 CLI，不下载 Electron。
- `npm run release -- --kind desktop`：仅打包原版 Desktop，默认进入工作台。
- `npm run release -- --kind desktop-dsh`：仅打包 Desktop DSH，默认进入对话页。
- `npm run release -- --kind creator`：仅打包造物主。
- `npm run release -- --kind soul` 仅打包灵魂模式。
- `npm run release -- --dry-run`：查看计划，不执行构建。

| 版本 | 图标 | Windows 便携包 | Linux 命令 | macOS |
| --- | --- | --- | --- | --- |
| CLI | 橙色终端 | `luban.cmd` | `luban` 或 `luban-cli` | `./luban` 或双击 `luban.command` |
| Desktop | 深蓝底 L | `luban-desktop.cmd` | `luban-desktop` 或 `luband` | `luban.app` |
| Desktop DSH | 蓝底对话气泡 | `luban-desktop-dsh.cmd` | `luban-desktop-dsh` | `luban Desktop DSH.app` |
| Creator | 青绿底 L | `luban-creator.cmd` | `luban-creator` | `Creator.app` |
| Soul | 紫色声波 | `luban-soul.cmd` | `luban-soul` | `Soul.app` |

所有包都自带 Node.js，图形版另带 Electron。Linux 安装后可从应用菜单启动。Soul 包含 Creator 的语音运行组件，首次启动需[配置语音并授权麦克风](creator.md#灵魂模式)。普通 Creator 包仍支持手动开启语音。

两款 Desktop 共用 `apps/desktop`，打包时分别写入 `luban-desktop` 和 `luban-desktop-dsh`，源码版保留 `luban-desktop-dev`。三者的 Electron 单实例锁和最近工作区相互独立，配置与会话仍共用 `~/.luban`。DSH 和源码版可加 `--workbench` 启动工作台，也可从对话页的「更多 → 打开工作台」切换。检查更新只匹配当前产品，缺少对应安装包时不回退到另一款。

修改 `assets/cli-app.svg`、`assets/desktop-dsh-app.svg`、`assets/soul-app.svg` 或 Creator 原图后，在已安装 Electron 运行时的开发机上运行 `npx --no-install electron scripts/generate-app-icons.cjs`，再将生成的 PNG 和 ICO 一起提交。正常打包直接读取这些资源。macOS 的 CLI 启动文件使用 Finder 自定义图标，解压时需保留资源分叉。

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

## Windows 安装器

`npm run release` 为每款生成便携 ZIP 和对应的 `luban-<变体>-<版本>-win-x64-setup.exe`。五个安装器共用 `packaging/windows/installer.iss`，由 `/DKind` 区分 AppId、安装目录、启动器与安装包名。编译器可用 `node scripts/ensure-inno.mjs` 安装到 `release/.tools/inno`，或安装 Inno Setup 6 / 设置 `LUBAN_ISCC`。该脚本下载固定的 Inno Setup 6.7.4 GitHub Release 资产。`npm run test:release` 会校验下载地址仍指向该版本。GitHub Windows job 会自动准备编译器并上传五个安装器。缺少编译器会明确失败。

五款程序分别安装在 `%LOCALAPPDATA%\Programs` 下的 `luban-cli`、`luban`、`luban-desktop-dsh`、`luban-creator` 和 `luban-soul` 目录，无需管理员权限。各自有独立的 AppId、开始菜单、可选桌面快捷方式和卸载项，可同时安装，同一变体的新版沿用原目录覆盖升级。只有 CLI 安装器把安装目录写入当前用户 PATH，卸载时会移除。安装前请从托盘退出对应程序。配置和会话在 `~/.luban`，卸载不会删除。已有便携版可运行安装器迁移到固定目录，原解压目录保留。

当前升级方式是下载新版 setup 后双击覆盖安装；Windows 应用内自动安装仍未实现，便携 ZIP 保持兼容。

## 实验性 CLI EXE（不属于默认发布）

`npm run release -- --kind exe` 显式尝试 Node SEA 单文件 CLI；`--kind setup` 显式尝试 7-Zip SFX。
这两个选项要求 Windows x64、Node >=25；setup 还需要 7-Zip。仍属实验功能，不保证目标机器可用。
单文件 CLI 的完整皮肤与 Web UI 还依赖 exe 同级的 assets/ 与 web-ui/。
默认 ZIP 发布没有上述 SEA/7-Zip 要求，也不会因实验 EXE 构建失败而中断。

## 其他平台与校验

Linux 输出五个 `.deb`。Windows 输出五个便携 `.zip` 及五个对应的 `-setup.exe` 安装包。macOS 输出 CLI `.zip` 及 Desktop、Desktop DSH、Creator、Soul 的 `.dmg`，任一应用生成 DMG 失败时各自回退到 `.zip`。
不支持跨平台/架构构建。每次构建检查 package.json 与 package-lock.json 版本一致，自动构建服务端与 Web UI。
`release/SHA256SUMS-<版本>-<平台>-<架构>-<kind>.txt` 只记录本次新生成的产物。
本地打包不会提交、打标签或上传。GitHub 标签发布工作流在 Linux x64、Windows x64、macOS x64 和 macOS arm64 上分别上传 5、10、5、5 份产物，共 25 份（不含 Android），并按文件名核对各平台发布结果。

GitHub Release 的正文由 `scripts/release-notes.mjs` 生成：`## 更新内容` 取 CHANGELOG.md 中该版本一节，`## 安装包` 按平台列文件名与用法。打包 job 发布时带上本平台的正文，最后一个 `notes` job 用 `--platform all` 重写成完整正文；Android 构建成功时改用 `--platform all-with-android` 列出两款 APK。该版本没有 CHANGELOG 一节时脚本直接失败，与 `publish:release` 一致。本地预览：`npm run notes:release -- --version 2.9.6`。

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
- 桌面版：视图 → 检查更新，或使用底栏「更新」面板。Windows Desktop 和 Desktop DSH 只下载对应版本和架构的 `-setup.exe`，校验通过后打开安装向导并退出应用。安装器尚未上传或缺少校验信息时，不回退到便携 ZIP。macOS 替换 `.app` 并自动重启，Linux 交给系统安装。
- 关掉检测：`luban update off`、桌面面板里的勾选框，或整机 `LUBAN_NO_UPDATE_CHECK=1`。

所以发版只需要：`npm run release` 打包 → 打 tag 推上去，等 `release.yml` 把各平台包传到 GitHub Release。没有任何清单步骤，也没有令牌要配。
