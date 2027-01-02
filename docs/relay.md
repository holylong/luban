# 中继（`luban relay`）：部署、公网入口与域名

> 已装好 luban 和 Android 原生 App？先看[用手机远控电脑的入门步骤](android-remote-control.md)。有可用的 HTTPS 中继就不需要自己部署服务器。

手机远控需要一台公网可达的机器当中继：手机连中继，各电脑节点从内网拨出去连中继，
手机用账号登录，电脑用该账号签发的设备令牌接入。两端还要通过 `luban pair` 配对；中继负责登录与路由，只转发加密的工作区请求和响应（含 SSE）。账号、设备编号和连接信息仍对中继可见。安全边界见 §7。这份文档把「从零到手机能打开」的步骤、目录约定、
systemd 单元、TLS、升级回滚和排错写在一起，最后是公网入口与域名的取舍（§11）。
统计服务是另一个程序，见 [usage-stats.md](usage-stats.md)。

## 0. 它是什么

- 中继**不是一个独立二进制**，而是 `luban` CLI 的子命令：`node dist/cli.js relay …`，
  实现在 `src/web/relay.ts`（客户端拨出在 `src/web/tunnel.ts`）。一次 `npm run build`
  就把两者编译进 `dist/`，没有额外的编译步骤。
- 运行时要求 Node ≥ 20（`package.json` 的 `engines`）。现有线上机器是
  `/usr/local/bin/node` → v22.12.0。
- 一张最小的部署清单：`dist/`、`dist/web-ui/`、`package.json`、`node_modules/`，外加
  一份凭据文件与一个 systemd 单元。**`dist/web-ui/` 不能省**：中继自己托管手机页面
  `/m/`（`src/web/assets.ts` 的 `webRoot()`），缺少完整构建将无法使用手机网页，固定摘要后还会触发停用锁。

## 1. 在开发机上打包

```bash
npm run build                     # 产出 dist/（服务端）与 dist/web-ui/（手机页面）
tar -czf luban-relay-<版本>.tar.gz dist package.json package-lock.json
```

依赖没有变化时可以只传 `dist`；依赖变了就把 `node_modules` 一起打进去，或者在服务器上
`npm ci --omit=dev`（服务器要能访问 npm 源）。发布包永远按**整目录替换**处理，不要手动
挑文件，否则 `dist/web-ui/assets/` 里带哈希的文件名会和 `mobile.html` 对不上。

## 2. 服务器目录约定

线上服务器的实际布局（地址、用户名按自己的环境替换），照抄即可：

```
/home/luban/apps/luban/
  dist/                    # 程序（含 dist/web-ui/）
  dist.bak-<版本>-<时间>/   # 上一版，回滚用
  node_modules/
  package.json
  tls/key.pem              # 证书私钥（0600）
  tls/fullchain.pem        # 证书链
/home/luban/.config/luban/
  relay.env                # 注册邮件配置（0600）
  accounts.json            # 账号/设备库（0600，运行中会写）
```

替换版本：

```bash
cd /home/luban/apps/luban
# 已启用摘要校验的部署请先停服，按 §9 同步更新可信摘要。
cp -a dist "dist.bak-$(date +%Y%m%d-%H%M%S)"
tar -xzf luban-relay-<版本>.tar.gz -C .
```

> `accounts.json` 与 `relay.env` 只备份、不要随版本目录一起覆盖；账户库里是注册用户、
> 密码和令牌的哈希、登录会话和设备记录。任务在电脑端，不在账户库。

## 3. 凭据文件 `~/.config/luban/relay.env`

权限必须是 `0600`，systemd 用 `EnvironmentFile=` 读入：

```bash
install -m 600 /dev/null ~/.config/luban/relay.env
cat > ~/.config/luban/relay.env <<'EOF'
LUBAN_RELAY_SMTP_EMAIL=<发注册验证码的邮箱>
LUBAN_RELAY_SMTP_PASSWORD=<邮箱应用专用密码>
LUBAN_RELAY_SMTP_HOST=smtp.163.com
LUBAN_RELAY_SMTP_PORT=465
EOF
```

- 服务端不再使用手机或节点共享令牌。用 `--accounts` 指定持久化账号库，默认是 `<LUBAN_HOME>/relay-accounts.json`。
- `--public-url` 填手机真正访问的 HTTPS 地址。电脑端的 `LUBAN_RELAY_PUBLIC_URL` 不能代替这个服务端参数。
- 配置 SMTP 后注册需要邮箱验证码；不配置时允许无验证码注册，仅适合本机或可信内网。公网部署请配置 SMTP。

### 3.1 手机网页完整性、停用锁和告警（2.16.12 起）

中继的 `/m/` 和 `/m/index.html` 只使用启动时校验过的内存快照。构建清单 `dist/web-ui/mobile-integrity.json` 包含手机入口、依赖脚本和样式、Service Worker、PWA 清单与图标。中继不提供桌面入口、目录里额外放入的脚本或清单本身。浏览器策略禁止页面嵌套、外站连接、任意内联脚本和不需要的设备权限。不要在反代或 CDN 上另行托管、缓存或改写这些资源；`--public-url` 必须和浏览器地址的协议、域名和端口一致。

**默认**只校验本地清单，不发告警、不因文件变化停服。缺包或不一致时只显示内置提示页，原生端 API 仍可用。能在重启前同时改写清单和资源的人仍可替换网页。公网部署建议固定独立保存的可信摘要：

1. **在可信构建机**对将要部署的同一份产物运行 `npm run build`、`node dist/cli.js relay --check-mobile`。后者校验全部文件并打印一行 64 位 SHA-256。通过可信渠道将这个值独立传给管理员，不能用疑似被改写的服务器自行生成基准。
2. 在服务环境（例如另一个仅管理员可写、由 systemd 读取的 `EnvironmentFile`）设置 `LUBAN_RELAY_MOBILE_SHA256=<上述摘要>`。将程序、网页、摘要和服务配置设为中继用户只读，账号库另放在可写的持久目录中。保护其父目录，避免同一用户替换文件。反代须覆盖转发 IP 请求头，不接受外部自带的值。
3. **可选邮件**：另设 `LUBAN_RELAY_ALERT_EMAIL=ops@example.com`（换成一个管理员邮箱）。复用上述 SMTP；设置告警收件人但缺少摘要、发件邮箱或应用密码会拒绝启动。仅设摘要也能锁停。不启用时请省略变量，不要留空。服务日志和告警不附带请求内容、凭据或资源正文。
4. 在服务器核验：`LUBAN_RELAY_MOBILE_SHA256='<可信值>' node dist/cli.js relay --check-mobile`。此命令不监听端口、不发信、不操作账号库或停用锁；失败时不要启动服务。`--check-mobile` 不是对服务端代码或整台主机的证明。

**触发范围**：固定摘要后，监听前和运行中约每 30 秒复核。校验失败（包括读取失败、缺文件、资源或清单变化）会拒绝启动或关闭中继连接，在 `<账号库路径>.relay-disabled` 写入停用锁，并尝试发一次告警。SMTP 失败也不会放行。已有锁时即使取消摘要配置也不会启动或重复发信。登录失败、限流、非法请求和未被分发的其他文件不会触发锁停。只停中继，不关机，不停止电脑正在运行的任务，不撤销已有凭据。

**人工恢复**：先停止服务并保留日志、停用锁和现场，排查原因。不要直接删锁重试。若可能已泄露，请在可信设备上撤销受影响的会话和设备凭据、轮换配对密钥（§7）及相关密码，清理受影响浏览器的站点数据，并检查电脑上已执行的任务。恢复可信程序和匹配的摘要，完成上面的离线核验后，由管理员移走停用锁（示例路径 `/home/luban/.config/luban/accounts.json.relay-disabled`，不是账号库），再启动并按 §6 检查。没有远程解锁接口。

**边界**：巡检不会检测瞬时变更、账号库泄露、被控制的服务进程、代理或已缓存的恶意网页。锁依赖原账号库路径及可写、持久的文件系统。请配合独立的可用性监控、系统补丁、最小权限、可信 HTTPS 和离机日志；不能用没收到邮件来证明没有泄露。

## 4. TLS 的三种形态

| 形态 | 参数 | 适用 |
| --- | --- | --- |
| 自持证书（现状） | `--https --tls-key tls/key.pem --tls-cert tls/fullchain.pem` | 有域名或 IP 证书；线上用的是 IP 证书 |
| 局域网自签 | 只给 `--https`，可选 `--tls-dir /path` 持久化 | 内网试用；把生成的 `ca.pem` 装进手机，电脑端加 `--relay-ca` |
| 隧道兜底 | 证书照旧，Cloudflare 用 `--no-tls-verify` 连 `https://localhost:443` | 源站没有公网入站端口时 |

IP 证书只能用 ACME 的 IP 标识签发，通常 90 天过期。线上是用一个 oneshot 服务
`luban-renew-cert.service` + `luban-renew-cert.timer`（每天 03:00）续期并在续期后
`systemctl restart luban-relay`；证书文件更新了但没重启，进程还握着旧的，手机就会报证书错误。

## 5. systemd 单元

`/etc/systemd/system/luban-relay.service`（加固示例，按实际账号库、证书和程序路径调整）：

```ini
[Unit]
Description=Luban public phone relay
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
User=luban
Group=luban
WorkingDirectory=/home/luban/apps/luban
EnvironmentFile=/home/luban/.config/luban/relay.env
ExecStart=/usr/local/bin/node /home/luban/apps/luban/dist/cli.js relay \
  --host 0.0.0.0 --port 443 \
  --public-url https://<对外地址> \
  --https --tls-key /home/luban/apps/luban/tls/key.pem \
  --tls-cert /home/luban/apps/luban/tls/fullchain.pem \
  --accounts /home/luban/.config/luban/accounts.json
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
NoNewPrivileges=true
UMask=0077
PrivateTmp=true
ProtectSystem=strict
ReadWritePaths=/home/luban/.config/luban
ReadOnlyPaths=/home/luban/.config/luban/relay.env
ProtectKernelTunables=true
Restart=always
RestartPreventExitStatus=78
RestartSec=3
KillSignal=SIGINT
StandardOutput=null

[Install]
WantedBy=multi-user.target
```

要点：

- 绑定 443 需要 `CAP_NET_BIND_SERVICE`；不想给能力就换高位端口，让隧道/反代转发过来。
- `ProtectSystem=strict` 默认只读；先创建专用的可写账号目录，里面只放账号库、停用锁和挂为只读的环境文件。若改用 `--tls-dir` 写自签证书，另行放行对应的专用目录。
- `KillSignal=SIGINT` 用于正常停止。`RestartPreventExitStatus=78` 让 systemd 遇到完整性停用或已有锁时不再循环拉起，包括锁文件写入失败的情况。修改单元后执行 `daemon-reload`。停用时按 §3.1 排查，不要切换账号库绕过锁。
- `EnvironmentFile` 里的变量可以替代对应命令行参数；两边都写时命令行优先。
- 单元里**不要**把令牌写成字面量，日志和 `systemctl cat` 都会泄露。

启用：

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now luban-relay
systemctl status luban-relay --no-pager
```

## 6. 自检

```bash
curl -kfsS https://127.0.0.1/relay/health     # {"ok":true,"service":"luban-relay","version":"<版本>"}
ss -ltnp | grep ':443 '                        # 监听在 0.0.0.0:443
curl -fsS https://<对外地址>/m/ | grep -oE 'assets/mobile-[A-Za-z0-9_-]+\.js'   # 必须有入口脚本，仅 HTTP 200 也可能是提示页
```

前台测试可用 `node dist/cli.js relay --host 127.0.0.1 --port 8788`。启动时显示手机账号登录地址、账号库路径、验证码配置和电脑绑定命令，不打印共享密钥。HTTP 仅供本机回环测试。

## 7. 电脑端接入与手机

1. 手机打开 `https://relay.example.com/m/`，注册并登录自己的账号。请把示例域名换成实际的中继地址。
2. 在自己有权管理的电脑上执行下面的命令，核对地址和账号，确认授权。每台电脑分别登录，不要共用设备令牌。

```bash
luban login relay https://relay.example.com
luban /path/to/project                 # 启动新的交互终端
# 或者单独运行 Web 节点：
luban web /path/to/project --remote --host 127.0.0.1 --port 0
```

3. 在**这台电脑的另一个本机终端**用相同的用户和 `LUBAN_HOME` 运行 `luban pair`，核对中继地址和 `dev-…` 电脑编号。用手机登录同一账号，在「设备」中找到对应电脑，输入 43 位配对密钥。成功后才显示名称和工作区。同一绑定下的多个工作区只需配对一次。
4. 配对密钥不同于设备令牌和登录密码。不要把密钥放进网址、命令参数、聊天或日志，也不要在共享终端或助手会话里运行配对命令。**Android 原生版**用 Android Keystore 加密保存密钥，退出账号时清除。**手机网页和 WebView** 只在页面内存中保留密钥，页面刷新、切换账号后需重新输入。

电脑只需主动连接中继，**不需要**打开 Mesh 或在局域网暴露 Web 服务。也可在 TUI 中用 `/relay login https://relay.example.com`，成功后重启。不想在电脑上输入密码时，可用手机网页「设置 → 账户 → 添加电脑」生成设备令牌，在电脑上运行 `luban login relay https://relay.example.com --device-token-stdin`，确认后再单独粘贴令牌。两种方法都需要第 3 步。

**授权范围**：绑定会在本机全局配置开启 `remote.enabled`，后续 TUI 和使用该配置的常驻服务会自动连接。配对后手机可查看工作区、会话和任务，派发任务、审批操作，可能读写文件、执行命令。请保护登录设备和凭据，不要粘贴别人提供的令牌。

**端到端加密的边界**：

- 电脑本地生成 32 字节随机密钥，按中继地址和设备令牌分开保存在 `<LUBAN_HOME>/relay-keys/`（默认 `~/.luban/relay-keys/`，Unix 文件权限 `0600`）。账号密码和设备令牌不用于推导配对密钥。不要把此目录和 `device-routing.key` 同步到中继。
- 每次连接使用新的随机会话标识。两端以 HKDF-SHA-256 分开派生设备快照、请求、逐请求响应的密钥，用 AES-256-GCM 认证加密。名称、工作区路径、任务摘要、API 路径和参数、请求正文、响应状态和内容以及 SSE 记录均在密文中。电脑拒绝重复请求和时间偏差超过 90 秒的请求；手机逐条验证响应，缺少加密结束记录不算成功。发送结果不确定时，先核对任务再决定是否重发。
- **仍需 HTTPS**。中继处理注册登录、设备令牌和撤销，可见账号、设备及实例编号、在线状态、IP、时间与流量大小，也能延迟或中断传输。网页和 WebView 从中继加载代码，恶意网页能读取输入和解密后的内容；不信任网页代码时用从可信渠道安装的原生 App 配对。
- 这是手机与电脑间的传输保护，不加密两端的历史记录、草稿和缓存，不改变本机/LAN 直连、Mesh、模型服务或可选上报。配对密钥泄露可能影响之前被记录的密文；协议不提供前向保密。

**轮换**：手机丢失或密钥泄露时，立刻在电脑终端运行 `luban pair --rotate`。该绑定的在运行节点检测到变化后断开旧流并重新连接，所有仍需使用的手机须用新密钥重新配对。密钥轮换不会撤销账号凭据、清空已有副本或取消已执行的操作；旧绑定如仍在运行也应停掉。

**撤销**：手机网页和 Android 原生端的「设备 → 撤销授权」可移除在线或离线电脑，并使共用该设备令牌的实例失效。撤销不会删除文件、停止本机任务或关闭独立的局域网直连。仅退出手机账号不等于解绑。若要关闭自动连接，请将电脑的全局 `remote.enabled` 设为 `false`，停掉已在运行的中继连接并重启相关服务。

<a id="fleet"></a>

### 7.1 Mesh × Relay：跨网络发文件、远程执行和取回产物（Fleet）

先把**中继和两台电脑**升级到 2.16.16 或更新版本。A（笔记本）、B（构建机）分别运行 `luban login relay https://你的中继域名`，登录同一账号。已经分别登录就不用再登。每台电脑要有**自己的设备令牌**，不要复制 `relay.env`。登录也会配置手机远控，请先看上面的权限说明。两台电脑只需能主动访问中继，不必同一局域网，不用设置电脑 IP、端口、LAN Mesh 密钥或 `--mesh`。**登录本身不会开启文件接收或远程执行。**

#### 首次配对（A → B）

示例：A 的项目中有 `main.c`，B 安装了 `cc`。别名由各自的用户取，不需要改系统主机名。只想收文件时省略 `--command` 和 `--artifact`。

1. 在 **B 的空目录**打开系统终端，执行以下命令，保持窗口在线。`笔记本` 是 B 给发送方 A 取的名字。

   ```sh
   luban fleet receive --from 笔记本 --command "cc main.c -o hello" --artifact hello
   ```

2. 在 **A 的系统终端**执行 `luban fleet pair 构建机`。`构建机` 是 A 给 B 取的名字。用可信方式把 B 显示的 **43 位首次配对密钥**输入 A 的隐藏提示，程序会在同账号在线窗口中查找唯一匹配项。不要把密钥输入聊天框、命令行参数或日志。
3. 核对两边显示的 12 位设备指纹，一致才在 **B** 的提示中于 45 秒内输入 `y`。同一账号下的其他设备不会因此获准发送。配对是单向的，反向传文件需要另行配对；本次任务的产物回传不用反向配对。

#### 日常使用：一句话交给另一台电脑

B 保持上面的窗口在线，或重新执行同一条 `receive --from 笔记本 …` 命令，不必再传密钥。接收目录、命令、回传路径和执行许可都不会随配对保存。如果希望关掉窗口后仍能接收，请在 B 单独开启[后台接收](#fleet-background)。A 在项目目录启动普通 `luban`，在交互输入框说：

> 把当前项目发到构建机，编译并取回产物。

也可以说「只把 README.md 发到构建机，不要执行」。A 核对目标和路径后批准本次发送；B 默认先确认接收，检查新副本后再确认执行。完成后在 A 的 `fleet-out-*/hello` 找到结果。没有 `--artifact` 时只返回任务回执和退出码。命令由 B 预设，也可以是测试脚本，A 和模型不能临时指定任意命令或回传路径。

- `/peers` 列出 LAN 和已配对的跨网电脑；`/peers relay` 只列跨网别名、在线状态、平台和能力，`/peers lan` 只看局域网。`luban fleet list` 还列出同账号其他在线接收窗口的编号及本机接收授权。这里的「在线」指对应接收窗口在线，不代表手机远控是否在线。新增配对后重新打开 A 的终端。
- 不使用模型也可以在 A 执行 `luban fleet preview` 预览，`luban fleet send 构建机 --build` 发整个项目并请求执行，或 `luban fleet send 构建机 README.md` 只发一个文件。
- **B 需要暂时离开**：完成配对后关闭旧窗口，重新运行上面的接收命令并加 `--allow-next`，在 B 看清目录、命令和回传路径后确认。仅限指定设备在十分钟内提交的下一个任务，取消也会消耗许可。启动命令时若已过期，会再询问。该选项允许在查看副本之前授权执行代码，只适合可信项目；不会免除 A 的发送确认。
- **停止与撤销**：B 按 Ctrl+C 停止接收，不删除配对。在 B 执行 `luban fleet forget 笔记本` 撤销接收许可，A 执行 `luban fleet forget 构建机` 清理本地记录，均无需联网。删除 A 的记录不能替代在 B 撤销。已落盘的副本、已发生的操作不能自动撤回。不确定是否配对成功时，核对双方 `fleet list`，必要时清理旧记录再配对。
- 设备别名区分大小写，限 1–32 个字母、汉字、数字、下划线或短横线，不能以下划线、短横线或 `recv-` 开头。配对密钥保存在双方各自的 `~/.luban/relay-keys/`（设置 `LUBAN_HOME` 时在该目录下），按中继和设备令牌隔离，换账号或重新签发令牌后不会沿用原授权。

<a id="fleet-background"></a>

#### 后台接收：关闭终端后仍在线（B 需 2.16.17 或更新版本）

完成上面的指纹配对后，在 **B** 按 Ctrl+C 结束前台窗口。在希望存放副本的目录执行下面两条命令中的**一条**，也可在 `receive` 后指定已有目录。只需设置一次，A 仍按原来的别名发送，每次都要在 A 本机确认。

```sh
# 仅自动保存文件，拒绝构建请求
luban fleet receive --from 笔记本 --background

# 或：仅在可信的专用构建机上，允许自动执行固定命令并回传产物
luban fleet receive --from 笔记本 --background --command "cc main.c -o hello" --artifact hello
```

- 核对中继、发送端指纹和接收目录后，在 B 本机确认长期接收。带 `--command` 时还要核对命令和回传路径，按提示输入 `授权 笔记本`，否则整次设置取消。**此后 B 不再逐次询问**，该设备可持续写入新副本，获准构建后还能反复触发项目代码。独立目录不是安全沙箱，建议使用隔离环境。请勿在命令中写入凭据，定期清理磁盘。需要逐次检查或只授权一次请用前台模式；不能与 `--allow-next` 混用。
- 前台和后台共用一个接收位置，后台开启后不能再打开另一接收窗口。接收目录、命令和产物路径仅随专门的后台授权保存在本机私有配对文件。授权不会扩大到同账号的其他电脑或手机。常驻服务日志只记 Fleet 接收、构建等结果，不记录文件名、命令或编译输出。
- 复用已有 `luban daemon`，不把这次的目录追加到已运行的手机服务。若服务未运行，则以接收目录为工作区启动，默认仅监听本机回环，按已有设置连接手机中继。后台版本过旧时请等任务完成后按原监听设置重启。**本功能不安装系统开机启动项**：电脑需保持唤醒、联网且常驻服务在运行。断网时自动重连；重启电脑后可打开普通 `luban` 或运行 `luban daemon start` 恢复。断线不会自动重跑未完成的构建。

```sh
# 以下均在 B 执行
luban fleet status          # 查看本机授权、模式及实际后台连接状态
luban fleet stop            # 关闭后台接收，保留配对、已收到的文件和手机服务
luban fleet forget 笔记本   # 删除这个配对及其后台授权，不必先 stop
```

更改发送端、目录或预设命令时先 `fleet stop`，再重新确认新设置。`stop`、`forget` 无需联网；接收端会拒绝后续请求并尝试中断当前任务，不撤回已经发生的操作。`luban daemon stop` 会同时断开手机后台和 Fleet，**不撤销**长期授权。关闭中继或禁用网络权限只会暂停接收，恢复设置后仍使用原绑定的授权。目录丢失或被替换为指向别处的链接时不会改写到其他位置。

#### 临时传一次，不保存配对（2.16.15 起）

**只传文件**：在 B 的一个空目录打开终端，运行 `luban fleet receive`。等它显示接收编号和临时密钥。在 A 的项目目录执行以下命令（将 `recv-...` 换成实际编号）：

```sh
luban fleet list                       # 核对同账号在线接收窗口的编号
luban fleet preview                    # 本地检查完整项目清单，不联网发送
luban fleet send recv-... dist/app.exe # 只发送这一个文件，不执行
```

核对 B 显示的编号，在 A 的隐藏输入提示中粘贴 **B 本次接收密钥**。不是设备令牌，也不是 `luban pair` 的手机密钥。密钥不写配置或会话，请勿输入聊天框、命令行参数或日志。A 确认清单后先发文件名、大小和摘要，B 同意后才传文件内容。B 每次将副本保存到当前目录下新的 `fleet-in-*`，也可用 `receive <已有目录>` 指定父目录。按 Ctrl+C 关闭窗口，不会删除已收到的副本。

**申请构建并取回产物**：例如 A 的项目根目录有 `main.c`，B 已安装 `cc`。先关闭上面的只收窗口，改用：

```sh
# B：自己指定命令和产物路径，等待 A 发送
luban fleet receive --command "cc main.c -o hello" --artifact hello
# A：用 B 新显示的编号和密钥，发送当前项目
luban fleet send recv-... --build
```

B 可先打开副本核对文件，再单独同意执行。A 不能指定命令或回传路径。不带 `--build` 只传文件。命令在新副本根目录运行（Unix Bash，Windows cmd），最长 10 分钟；输出尾部只在 B 显示。`--artifact` 可省略；指定时必须是副本中**新生成**的普通文件，不要把同名产物包含在输入内。成功后 A 校验 SHA-256，保存到项目下新的 `fleet-out-*`，不自动运行。中断或未收到回执时，先在 B 核对状态，避免重复构建。断线重连后如验证失败，请重新配对。

**限制本机 Agent 的目标**：`luban --fleet 构建机` 只允许发给该别名。临时模式用 `luban --fleet recv-...`，进入交互界面前输入临时密钥。切换工作区会重新校验绑定。普通配对模式用 `fleet_devices` 查询设备，`fleet_send` 仅发文件，`fleet_build` 包含发送、请求执行和取回指定产物。路径 `.` 代表整个项目。发送操作都需在 A 本机逐次批准，`--yes` 不豁免。配对工具不传给子 Agent、手机、后台任务或 `--prompt`，也不从会话历史恢复。

#### 各种接收方式的共同限制

- 每份设备令牌同时只能开一个接收端，一次处理一个任务。前台两次确认各限 5 分钟，直接回车即拒绝。每次使用最新清单，复用上一次成功接收的相同内容，只传缺少的数据。内存缓存随接收端退出释放；磁盘上的副本、产物请自行清理，避免误提交到 Git。每次最多 8000 个文件，清单 1.5 MiB，输入总量与单个回传产物各限 128 MiB。若中继前有反向代理，需允许 `/tunnel/` 下至少 4 MiB 的请求体和长轮询。
- 项目快照包含未忽略的未跟踪文件。Git 项目取 Git 清单与 Mesh 过滤结果的交集，排除 `.git`、`.luban`、`node_modules`、链接、常见敏感路径及此前的 Fleet 副本和输出。显式发送单个文件可选 Git 忽略的产物，仍限制在工作区内并检查敏感路径。**文件名过滤不能识别文件内容中的秘密**，请先预览、移除凭据。
- **只构建可信代码**。固定命令也可能执行项目中的脚本，独立目录和缩减环境变量不是系统隔离。需要隔离时请在 B 配置沙箱后端或使用专用虚拟机。不要在命令中放秘密。回传的二进制也需要先核对来源再使用。
- 传输复用端到端加密通道，每次连接都使用新的会话。中继按登录凭据标识发送设备，可见账号、接收编号、连接时间和流量，不存项目或产物。临时窗口关闭后旧密钥失效；指定设备模式会保留配对密钥，直到手动撤销。接收窗口不提供手机工作区 API，手机密钥不能替代接收密钥。若设备令牌泄露，还需撤销设备授权。

## 8. 公网入口

- **直连 IP + IP 证书**：最简单，端口 443 直接暴露，`--public-url https://<IP>`。
- **Cloudflare 快速隧道**：`cloudflared tunnel --url https://localhost:443 --no-tls-verify`。
  域名每次重启都变，必须同步改 unit 里的 `--public-url` 并重启中继；仓库里的
  `scripts/setup-relay-tunnel.sh` 就是干这个的（改 unit + 备份 + `daemon-reload` + `restart`）。
  线上两个隧道已经是 systemd 单元：`luban-tunnel-relay.service`（→ `localhost:443`）和
  `luban-tunnel-stats.service`（→ `localhost:18080`，属统计服务）。
- **自有域名 + 命名隧道/反代**：长期方案，域名稳定，手机不用跟着换地址。

无论哪种入口，`--public-url` 都要跟它一致，这是最容易忘、也最难排查的一项。

## 9. 升级与回滚

**2.16.12 起已固定摘要时**：不要在运行中覆盖资源。先核验新包来源，在可信构建机取得对应摘要，备份原包和原摘要后 `sudo systemctl stop luban-relay`。替换完整产物，按 §3.1 独立更新摘要并离线核验，再启动服务。回滚也要先停服，同时恢复旧版对应的可信摘要；不支持完整性保护的旧版不会识别停用锁。下方普通升级示例不能直接用于已固定摘要的服务。

**2.15.19 迁移**：先保存草稿、确认待处理任务，备份并妥善保管账号库。升级中继及其 `dist/web-ui/`，升级并重启电脑上的 TUI、Web 和常驻后台，再更新 Android 原生端或重新加载手机网页。旧账号和已绑定令牌可继续使用，按 §7 配对；不兼容的工作区请求会被拒绝，不自动降级。新版启动时会清理账号库中旧的明文设备名称、路径和项目等字段，但不清理旧备份或第三方日志。工作区路由编号已改变，原编号可能显示为离线实例；请重新选择工作区，不要为清理旧编号而撤销仍在使用的共用令牌。回滚到旧协议会失去此保护。

**2.15.6 迁移**：先备份原账号库和环境文件，保留 `--accounts` 的原路径。移除 `--accounts none`、`--node-token`、中继的 `--token`、电脑的 `--relay-token` 及 `LUBAN_RELAY_ACCESS_TOKEN` / `LUBAN_RELAY_NODE_TOKEN`。升级中继和电脑端，重启两端服务。原账号设备令牌可继续使用；旧设备首次重连后才会记录令牌与设备的对应关系。以前只用共享令牌的用户按 §7 逐台绑定，收藏夹改为 `/m/`，旧 `?token=` 链接不能登录中继。本机 Web 直连的 `LUBAN_WEB_TOKEN` 不受影响。

升级手机端前先保存未发送的草稿，核对结果未知的任务。新版不沿用无法确认归属的旧缓存；重新登录后请在「任务」中确认执行结果，再决定是否重发。若撤销旧设备提示 `409`，说明尚未关联令牌，**授权并未撤销**。让原电脑使用原设备令牌重连一次再撤销；若原电脑已丢失，请先联系中继管理员限制访问，不能只隐藏设备记录。

常驻后台会复用正在运行的旧进程。确认没有未完成任务后，用 `luban daemon stop` 再 `luban daemon start /path/to/project`，使默认回环监听及新的授权配置生效；检查是否仍设有 `LUBAN_DAEMON_HOST=0.0.0.0`。无需手动打开 Mesh。

```bash
cd /home/luban/apps/luban
cp -a dist "dist.bak-$(date +%Y%m%d-%H%M%S)"
tar -xzf luban-relay-<新版本>.tar.gz -C .
sudo systemctl restart luban-relay
for i in $(seq 1 30); do
  curl -kfsS https://127.0.0.1/relay/health | grep -q '"version":"<新版本>"' && break
  sleep 1
done
```

健康检查没返回新版本就回滚：`rm -rf dist && cp -a dist.bak-<时间> dist && sudo systemctl restart luban-relay`。
`accounts.json` 不与版本一起回滚。

## 10. 排错

| 现象 | 先看什么 |
| --- | --- |
| 服务起不来 / 反复重启 | `journalctl -u luban-relay -n 80 --no-pager`、`systemctl show -p NRestarts luban-relay` |
| `EACCES` 绑 443 | 单元缺 `AmbientCapabilities=CAP_NET_BIND_SERVICE`，或换了非 root 用户却没给能力 |
| 提示升级或 426 | 同步升级中继、手机页面/原生 App 和全部电脑实例，确认没有旧后台在运行 |
| 配对或端到端验证失败 | 核对中继、电脑编号、两端时间及配对密钥，刷新设备列表；重绑或轮换后需重新配对 |
| 手机页面 404 | `dist/web-ui/` 没一起部署（`/m/` 由中继自己托管） |
| 手机能打开但连不上电脑 | `--public-url` 与实际入口不一致；或电脑端令牌/`--relay-ca` 不对 |
| Cloudflare `1033` | 隧道进程不在线（地址已换或 cloudflared 挂了），先 `systemctl status luban-tunnel-relay` |
| 证书报错 | 证书是否过期、是否被手机信任；续期后有没有重启中继 |
| 401 | 手机重新登录账号；电脑核对中继地址及设备令牌，撤销后需重新绑定 |
| 注册收不到验证码 | `relay.env` 的 SMTP 项；163 必须用应用专用密码 |
| 账号库读不出来 | `accounts.json` 权限必须是 `0600` 且属主是运行用户 |

## 11. 用域名访问（并决定要不要隐藏 IP）

手机现在是通过 `https://thickness-oxygen-life-resistant.trycloudflare.com/m/` 连到 relay 的。换成域名有两个独立的目标，
先把它们分开，否则容易选错方案：

1. **好记 + 证书受信**——浏览器不再报自签名告警，书签能换域名。
2. **隐藏源站 IP**——别人不知道服务器真实地址。

只有第 1 条的话，域名 A 记录直接指向服务器就够了；但只要这么做，`dig` 一次就能拿到 IP，
证书透明度日志（CT）也会把你的域名和证书公开归档，**第 2 条必然做不到**。要藏 IP，
流量必须先落到别人家（Cloudflare 之类的 CDN/隧道），由它转发给源站，源站不出现在任何
DNS 记录里。

### 免费能拿到域名的途径

| 类型 | 例子 | 能接 Cloudflare（隐藏 IP 的前提） |
| --- | --- | --- |
| 可改 NS 的免费真域名 | DigitalPlat 的 `xxx.us.kg` / `xxx.dpdns.org`、`xxx.eu.org`（人工审核）、`xxx.pp.ua`（短信激活） | ✅ |
| 免费子域名 / 动态 DNS | `duckdns.org`、`dynv6.net`、`freedns.afraid.org`、`is-a.dev`（GitHub PR） | ❌ 不能改 NS，IP 仍然公开 |
| 零注册偷懒款 | `203-0-113-7.nip.io`、`sslip.io` | ❌ 域名里直接写着 IP |

免费顶级域的通病是**没有 SLA**：注册局被滥用后整站停解析的先例不少（us.kg 这类）。
长期用建议买个 `.top`/`.xyz` 促销域名（一年十块钱级别），或者直接放在 Cloudflare 注册商按成本价。

### 三条路线与实测代价

在一台国内客户端到这台服务器实测，2026-11-19：

| 路线 | 隐藏 IP | 冷启动一次请求 | 复用连接后每次请求 | 额外工作 |
| --- | --- | --- | --- | --- |
| 直连 IP（现状） | ❌ | 145 ms | ~50 ms | 无 |
| 域名 + Cloudflare 隧道 | ✅ | 830 ms | ~520 ms | 装 cloudflared，见下方步骤 |
| 域名直连 443 + Let's Encrypt | ❌ | ~145 ms | ~50 ms | 必须 ICP 备案，见文末 |

隧道那 ~460 ms 的额外延迟不是配置问题：`curl https://www.cloudflare.com/cdn-cgi/trace`
显示这台服务器被调度到 `colo=LAX`，也就是「源站 → 洛杉矶边缘节点 → 手机所在边缘节点」，
每跳都算钱。聊天类界面因为有 SSE 长连接，交互感比数字看起来好一些，但每次 API 调用
确实多付一次跨洋往返。

结论：**隐藏 IP 一定要付出一个中转跳**，免费的代价就是上面这 460 ms。在意延迟就选
「便宜 VPS 反向代理」（香港/日本机器，RTT 50–80 ms，`nginx` 反代 + 防火墙只放行这台 VPS 的 IP），
或者干脆放弃隐藏 IP。

### 路线 A：Cloudflare 隧道（推荐，0 元、不用备案）

Cloudflare Tunnel 由服务器**主动向外**拨出长连接，公网不开放任何端口，因此：

- 源站 IP 不出现在 DNS 里；
- 不需要 ICP 备案（没有任何入站 HTTP 流量到国内 IP）；
- 证书由 Cloudflare 自动签发，手机不再看到自签名告警。

#### 1. 拿域名并托管到 Cloudflare

以 DigitalPlat 为例：注册账号 → 选 `us.kg`/`dpdns.org` → 把 NS 改成 Cloudflare 给的两个
域名服务器 → 在 Cloudflare 里等 zone 变成 Active。`eu.org` 是人工审核，几天到几周不等。

#### 2. 在这台服务器装 cloudflared

国内直连 GitHub 很慢（实测几十 KB/s），建议本机下好再 `scp`：

```bash
# 本机
curl -fL -o cloudflared-linux-amd64 \
  https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64
scp cloudflared-linux-amd64 <user>@<your-server>:~/apps/bin/cloudflared

# 服务器
chmod +x ~/apps/bin/cloudflared && ~/apps/bin/cloudflared --version   # 2026.11.1
```

#### 3. 建隧道、配 Public Hostname

Zero Trust → Networks → Tunnels → Create a tunnel（Cloudflared）→ 复制 token。
在 Public Hostname 里加：

- Subdomain/Domain：`relay.你的域名`
- Service：`https://localhost:443`
- 展开 Additional settings 勾上 **No TLS Verify**（源站是 relay 自签证书，必须勾）

#### 4. 一条命令接上

```bash
sudo ./scripts/setup-relay-tunnel.sh --domain relay.你的域名 --token <TUNNEL_TOKEN>
sudo ./scripts/setup-relay-tunnel.sh --domain relay.你的域名 --token <T> --dry-run   # 先看它要做什么
```

脚本做三件事，可重复执行：`cloudflared service install` 装服务；把 `luban-relay` 的
`--public-url` 改成 `https://<域名>`（先 `cp -a` 备份 unit，再 `daemon-reload` + `restart`）；
然后探活 `/m/`、`assets/mobile-*.js`、未授权的 `/api/node`（应 401）。

`--public-url` 必须改，否则 relay 生成的登录链接、节点连接命令里仍然是 IP。

#### 5. 验证

```bash
curl -sS -o /dev/null -w '%{http_code}\n' https://relay.你的域名/m/        # 200
curl -sSI https://relay.你的域名/m/ | grep -i '^cf-ray'                     # 有 cf-ray 就是在 Cloudflare 后面
dig +short relay.你的域名                                                   # 只有 104.x / 172.6x 的 CF 地址，没有服务器真实 IP
curl -sS -o /dev/null -w '%{http_code}\n' https://relay.你的域名/api/node   # 401
```

WebSocket/SSE 走 Cloudflare 免费版没问题，但要在真机上确认一次聊天流能推消息（免费版对
空闲连接有 100 秒超时，luban 的心跳能自己恢复）。

试用当天不想动 DNS 的话，可以用临时隧道（无需账号、URL 每次重启都变）：

```bash
~/apps/bin/cloudflared tunnel --url https://localhost:443 --no-tls-verify --no-autoupdate
# 日志里会给出 https://<随机词>.trycloudflare.com
```

2026-11-19 已在这台服务器上用临时隧道实测通过：`/m/` 200（2381 B，与直连同字节）、
静态资源 200、未授权 API 401、WS 升级请求能到达 relay（返回 401 而不是 CF 的错误页）。

**临时隧道不能当日常入口**：URL 每次启动都会换，进程一断这个域名就没人接了。这时浏览器
拿到的是 Cloudflare 的 `Error 1033`（Cloudflare Tunnel error，带 Ray ID），意思是「这个域名
对应的隧道当前没有在线连接」——不是 DNS 没配、也不是源站不通。重启 cloudflared 会换一个新
域名，旧域名就固定报 1033。

排查时先看错误页是谁给的：

| 现象 | 含义 |
| --- | --- |
| Cloudflare `Error 1033` / `1033 Cloudflare Tunnel error` | 请求已经到了 Cloudflare，只是没有 connector 接这条隧道：隧道进程没跑，或 URL 已过期 |
| 浏览器「无法连接 / 无法访问此网站」（没有 Ray ID） | 连接没到 Cloudflare：本机网络、DNS 或该域名被拦 |
| 能打开但空白页 | 通道通了，是前端资源或登录态问题：抓 `assets/*.js` 的状态码 |

2026-11-19 的实测：同一域名在国内手机上先报「无法连接」，重启隧道后报 `1033`。
`1033` 这一页是 Cloudflare 自己返回的，说明这个网络**能**到 Cloudflare 边缘，`*.trycloudflare.com`
并没有被整段拦掉；因此不要因为一次「连不上」就断定域名被封，先按上表区分是谁给的错误页。

### 路线 B：域名直连 443 + Let's Encrypt

适合「只想要好记的域名和受信证书，不在乎 IP 公开」的情况（延迟与现状一致）。

两个现实约束：

- 这台机器的 `:80` 已被别的进程占用，`--standalone` 的 HTTP-01 验证跑不了，只能用
  **DNS-01**（acme.sh 的 `dns_cf`/`dns_ali` 插件，或用 Cloudflare 的 DNS API token）。
- 国内服务器的 80/443 上跑未备案域名，云厂商会按备案要求阻断；要么走备案（实名 + 1–3 周），
  要么把域名指向境外机器。这也是现状里统计服务放在 `18080` 端口的原因。

拿到证书后 relay 不需要改代码，只换两个参数：

```bash
sudo systemctl edit --full luban-relay
#   --tls-key /path/fullchain.key  --tls-cert /path/fullchain.pem  --public-url https://你的域名
sudo systemctl daemon-reload && sudo systemctl restart luban-relay
```

此时把 `--tls-key/--tls-cert` 换成 Let's Encrypt 的全链证书，手机就再也不需要「继续访问」了，
`curl -k` 也可以去掉。

### 回滚

- 隧道：`sudo cloudflared service uninstall`；把 `luban-relay` 的 unit 从
  `/etc/systemd/system/luban-relay.service.bak-<时间戳>` 还原后 `daemon-reload` + `restart`。
  原来的 IP 访问路径全程没有被改动，回滚只是把域名那条链路关掉。
- 证书：换回 `tls/key.pem` + `tls/fullchain.pem`（relay 自签那套）即可。

### 内置默认地址（可由配置文件覆盖）

代码里只有一处默认地址：`src/core/service-defaults.ts`

| 用途 | 内置默认 | 配置文件键 | 环境变量 |
| --- | --- | --- | --- |
| 手机远控中继 | `https://thickness-oxygen-life-resistant.trycloudflare.com` | `remote.relay_url` | `LUBAN_RELAY_PUBLIC_URL` |
| 使用统计上报 | `https://submitting-reseller-trustee-fairy.trycloudflare.com/api/report` | `usage_stats.url` | `LUBAN_USAGE_STATS_URL` |

优先级都是 config.json > 环境变量 > 内置默认；所以隧道换域名后，既可以只改这一个常量重新发布，
也可以只在本机 `~/.luban/config.json` 里覆盖而不动代码。Android 端另有
`MainActivity.DEFAULT_SERVER`（首次启动的默认中继，之后以应用内设置的服务器为准）。

### 现状记录（2026-11-19）

- relay 由 systemd 以普通用户运行：`--host 0.0.0.0 --port 443 --public-url https://thickness-oxygen-life-resistant.trycloudflare.com
  --https --tls-key .../tls/key.pem --tls-cert .../tls/fullchain.pem --accounts ~/.config/luban/accounts.json`。
- `cloudflared 2026.11.1` 已放在 `~/apps/bin/cloudflared`（sha256 与本机下载件一致）。
- 该服务器到 Cloudflare 的出口走 `LAX`，隧道方案固定多约 460 ms；要更低延迟得换中转位置。

## 相关文件

| 位置 | 作用 |
| --- | --- |
| `src/web/relay.ts` | 中继服务端（HTTP/HTTPS、`/relay/health`、`/api/e2ee`、`/m/` 托管） |
| `src/web/relay-pair.ts`、`relay-endpoint.ts`、`client/relay-crypto.ts` | 本机配对、电脑与浏览器加密端点 |
| `src/web/accounts.ts` | 账号与设备库（`accounts.json`） |
| `src/web/tunnel.ts` | 电脑端拨出隧道（`luban web --remote`） |
| `src/web/relay-login.ts` | 电脑端 `luban login relay` 登录并写令牌 |
| `src/core/service-defaults.ts` | 内置默认中继地址（可用 `remote.relay_url` 覆盖） |
| `scripts/setup-relay-tunnel.sh` | 服务器侧改写 `--public-url` 的脚本 |
