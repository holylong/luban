<div align="center">

<img src="docs/assets/luban-logo.png" alt="luban" width="380" />

**A distributed general-purpose AI assistant**

Terminal · Desktop · Browser · Phone — one project, one session

**English** · [简体中文](README.zh-CN.md)

[Install](#install) · [Quick start](#quick-start) · [Bot](#resident-bot) · [Desktop workbench](#desktop-workbench) · [Models](#configure-models) · [Reference](docs/reference.md)

</div>

luban reads code, edits files, runs commands and verifies the result inside your project — it carries an idea all the way to something that runs and can be checked. It can also hand a task to another computer on your LAN.

> **Off by default:** LAN collaboration, phone relay access and [usage reporting](docs/usage-stats.md). The daemon listens on loopback by default. For LAN collaboration, set the same `LUBAN_MESH_TOKEN` on trusted computers and start each with `--mesh`. For phone access, run `luban login relay <HTTPS relay URL>` on the computer, review the permissions, restart luban and sign in on the phone with the same account. Run `luban pair` in a local terminal, match the computer ID and enter the pairing key under Devices. Relay workspace traffic is end-to-end encrypted; the browser still trusts the code served by the relay. See [pairing and revocation](docs/relay.md#7-电脑端接入与手机).

> **Before your first message:** the default model is a third-party cloud service. Review the address before sharing messages, workspace context, files, images or tool results. Choose a trusted local model for sensitive work. File changes require confirmation by default, and [computer control](docs/computer-control.md) starts off. Upgrading? Review [permissions, stored keys and unattended jobs](docs/security.md).

## Highlights

| Capability | What it means |
| --- | --- |
| **Everything visible** | The plan, command output, and every edit with its file path, line numbers and before/after |
| **One session, four front ends** | Terminal TUI, desktop app, browser workbench, phone remote — progress and approvals stay in sync |
| **Paired computers** | [Pair via Mesh × Relay](docs/relay.md#fleet), then ask the terminal to “build this project on my workstation and bring back the artifact.” Discover by alias, transfer only changed content and run a receiver-approved preset across networks. [Background receiving](docs/relay.md#fleet-background) is opt-in |
| **LAN collaboration** | [Set up Mesh on two computers](docs/reference.md#mesh) with a shared key, check connectivity, sync files and delegate tasks without a relay account |
| **Any model** | Cloud and local models, OpenAI-compatible endpoints, Anthropic, Responses, or reuse a Codex account |
| **Extend on demand** | Skills, MCP, editor plugins, and a searchable [plugin store](docs/plugins.md) |
| **No hidden permissions** | Commands and file edits run on your machine with your user's rights — this is not a sandbox |

## Same model, same task

One model (`deepseek-flash`), one task (a single-file HTML + Three.js voxel pagoda garden with at least 2000 blocks), with the original three-way comparison run on one Mac and luban 2.10.19 measured later on Linux. Final scenes:

<table>
<tr>
<td align="center" width="33%"><img src="docs/assets/bench/luban-2.10.19.jpg" alt="luban 2.10.19 output" /><br /><b>luban 2.10.19</b><br />46 KiB · 1,214 lines</td>
<td align="center" width="33%"><img src="docs/assets/bench/codex.jpg" alt="codex output" /><br /><b>codex-cli 0.166.0</b><br />76 KB · 2,065 lines</td>
<td align="center" width="33%"><img src="docs/assets/bench/dsh.jpg" alt="dsh output" /><br /><b>dsh 0.2.2-rc.5</b><br />89 KB · 2,445 lines</td>
</tr>
</table>

| | luban 2.10.19 | codex-cli 0.166.0 | dsh 0.2.2-rc.5 |
| --- | --- | --- | --- |
| Wall clock | **10m 33s** (632.54 s) | 15.1 min (906 s) | 36.4 min (2182 s) |
| Model calls | 60 (60 steps) | 62 commands + 10 file changes + 1 MCP | 123 steps |
| Input tokens | 2,833,547 | 10,557,747 | 18,319,535 |
| Cache hits | 2,739,328 (96.7%) | 10,343,168 (98%) | 18,245,504 (99.6%) |
| Input billed at full rate | 94,219 | 214,579 | **74,031** |
| Output tokens | 33,307 (reasoning 0) | 126,819 (reasoning 69,946) | 174,860 |
| Estimated total cost | **$0.085** | $0.279 | $0.342 |
| Structure | 66,043 voxels | 46 / 19 | 68 / 21 |
| Frame detail (edge density) | 0.0165 | **0.0220** | 0.0208 |
| Render check | 0 console errors, canvas 1280×800 | 0 console errors, canvas 1280×800 | 0 console errors, canvas 1280×800 |

Wall-clock time comes from `/usr/bin/time -p`. Each runtime reports its own token counts. Luban 2.10.19 was measured on Linux with explicit thinking disabled, and the Codex and dsh results come from earlier Mac runs. Each column represents a single run.
Costs apply the same [DeepSeek peak rates](https://api-docs.deepseek.com/quick_start/pricing/) to cached input, uncached input, and output. The Luban screenshot was rendered separately at 1280×800.

Reproduce:

```bash
LUBAN_TRUST_MODEL_URL=https://api.deepseek.com/chat/completions \
node dist/cli.js -p "$(cat docs/demo-prompt.md)" --yes --model deepseek/deepseek-flash --thinking off
```

luban's self-check comes from the built-in `render_html` tool: one call returns a screenshot, console errors, canvas/WebGL state and pixel statistics (luminance, saturation, edge density, region map), so a model without vision can still tell whether the page actually draws something.

[Detailed results, screenshots, and timing analysis for all Luban runs](docs/demo-benchmarks.md#english)

## Install

On [GitHub Releases](https://github.com/holylong/luban/releases), choose **Desktop** for the file tree, editor and terminal, or **Desktop DSH** for chat. Starting with v2.15.15, you can install and run both. They share settings and conversations but remember their last workspaces separately and check for updates to their own edition.

| Platform | CLI | Desktop · workbench | Desktop DSH · chat |
| --- | --- | --- | --- |
| macOS x64 / arm64 | `luban-cli-<version>-mac-<arch>.zip` → `./luban` | `luban-desktop-<version>-mac-<arch>.dmg` → `luban.app` | `luban-desktop-dsh-<version>-mac-<arch>.dmg` → `luban Desktop DSH.app` |
| Windows x64 | `luban-cli-<version>-win-x64.zip` → `luban.cmd` | `luban-desktop-<version>-win-x64.zip` → `luban-desktop.cmd` | `luban-desktop-dsh-<version>-win-x64.zip` → `luban-desktop-dsh.cmd` |
| Linux amd64 / arm64 | `luban-cli_<version>_<arch>.deb` → `luban` | `luban-desktop_<version>_<arch>.deb` → `luban-desktop` | `luban-desktop-dsh_<version>_<arch>.deb` → `luban-desktop-dsh` |

On Windows, choose `-setup.exe` instead of `.zip` for a Start menu shortcut. On macOS, drag the app into Applications. If no DMG was built, use the matching `.zip`.

The packages bundle Node.js, so unpacking or installing is enough. If macOS Gatekeeper blocks the first launch, run `xattr -dr com.apple.quarantine .`.

From source (Node.js 20 or newer):

```bash
npm install && npm run build && npm link
```

## Quick start

```bash
luban                                       # start in the current project
luban /path/to/project                      # start in a given project
# One shot, only if you trust the default cloud endpoint with this project's context:
LUBAN_TRUST_MODEL_URL=https://opencode.ai/zen/v1 luban . --prompt "explain the entry point"
luban gui .                                 # launch chat in the default browser
luban web . --port 8642                     # serve chat without opening a browser
```

For the desktop app, see [launch commands](#launch-commands) to choose between chat and the original workbench.

After startup, just state the goal, for example "explain this project's entry point". You can keep adding requirements while it works, or queue work with `/queue <task>`.

Common commands: `/models` pick a model · `/sessions` resume a session · `/diff` review changes · `/export` export a transcript · `/theme` change colours · `/skin` change the skin · `/report weekly` generate a weekly report · `/help` list everything.

Use `/goal <objective and acceptance criteria>` in the terminal or Desktop composer for work that should continue until the agent reports a verified outcome. For a one-shot CLI run, pass it as `luban --prompt '/goal <objective and acceptance criteria>'`. Goal mode spans the normal step budget and keeps the current permissions. A genuine blocker, repeated lack of progress, or cancellation pauses execution. Send `/goal` in the same session to resume an unfinished goal.

In Desktop and Web, click **目标** to insert `/goal`. With a vision model selected, click **图片**, paste a screenshot, or drop images into the composer, including while a task is running. Each message can upload up to 8 PNG, JPEG, WebP or GIF images totalling 8 MB. Sent images remain in the Luban data directory under `attachments`, grouped by workspace for session replay. In the terminal, reference workspace images with `@screen.png` or quote names that contain spaces, as in `luban --prompt '/goal Compare the home page with @"design draft.png" and verify the layout'`.

If startup feels slow, `LUBAN_STARTUP_TRACE=1 luban` prints per-phase timings (`modules` / `config` / `mesh` / `render`, in milliseconds, cold start included). On Windows `modules` usually dominates: antivirus scans every module file read at startup, so dependencies are loaded on demand and a cold start reads ~260 files (early versions read ~840).

## Resident bot

The bot is what makes the desktop pet tick — inside it calls itself the creator. **The desktop app starts a worker automatically**; the status light shows not started / idle / working / error / stale lock, and opening it reveals machine load and memory, active agents, process info, recent task results, token usage and pending approvals. Quitting the app asks the worker it started to stop (a worker started elsewhere is never taken over or stopped).

It also runs entirely without the desktop app:

```bash
luban bot run                                        # start the local background queue
luban bot add "review the project and summarise the risks" -w /path/to/project  # queue from another terminal
```

Scheduling with `--at`, repeating with `--every`, `list` to see results, `cancel` to stop a task. Operations that need approval are granted through a separate permission file; without it they are recorded as requests. Initialise with `luban bot permissions`, inspect requests with `luban bot requests`.

Launch-at-login on macOS and the exact permission boundary are in the [bot guide](bot.md).

## Desktop workbench

### Launch commands

Desktop DSH, the source checkout and the browser start in chat. The original Desktop package opens the workbench without a flag.

| Interface | Installed (run in your project) | From source (run in the luban repository root) |
| --- | --- | --- |
| Desktop workbench | `luband .` or `luban-desktop .` | `npm run desktop -- --workbench .` |
| Desktop chat | `luban-desktop-dsh .` | `npm run desktop -- .` |
| Browser chat | `luban gui .` | `npm run gui -- .` |

`.` means the current directory. Replace it with a project path, for example `npm run desktop -- --workbench /path/to/project`. Before the first source launch, run `npm install && npm run build` with Node.js 20 or later. For Windows/macOS portable packages, add the unpacked directory to `PATH`.

Use `luban-desktop-dsh --workbench .` to open the editor directly in DSH. Omitting the folder reopens the last workspace (your home directory on first launch). `luband` runs the installed Desktop, not the checkout. If `luban gui .` reports an unknown command, check the CLI with `luban --version` or use the source command above.

**Command returned immediately?** The checkout and both editions can run side by side. Relaunching the same edition forwards the request to its running process. Closing a window usually hides it in the tray; to restart, quit that edition from its tray menu first.

### Switch views and workspaces

In Desktop chat, choose 更多 → 打开工作台 (More → Open workbench). Click 对话 (Chat) to return. The same menu in a browser opens the original Web workbench (`?workbench=1`), not the desktop app. Switch projects with File → Open project folder (`Ctrl/⌘ O`).

Create or search conversations in the sidebar, send with Enter (Shift+Enter inserts a newline), and use 轨迹 to see execution details. Add a model provider in settings at the bottom left.

- **Standard** runs tasks with workspace permissions. **Chat** retains the conversation history but only offers a public web link reader, not file, shell or plugin tools.
- **PTC** batches independent calls and filters, deduplicates and counts text lines from their results. **Minimal** offers only shell and image tools. **Creator** helps write reusable workspace skills. These three modes still respect workspace permissions.

### Workbench features

| Area | What it does |
| --- | --- |
| **Pet** | Appears when the desktop app starts and launches the bot worker; the creator status light expands into a task and runtime panel, and a speech bubble reports finished bot tasks. Click the robot to open the main window; drop a text or code file and confirm "feed to luban" to have it processed, with the result in a bubble when done. Closing the main window hides it and keeps the pet alive; quit from the file menu |
| **Editor** | File tree plus multi-tab editing, syntax highlighting, `⌘P` quick open, `⌘S` save; saving validates the on-disk version first and refuses silent overwrites |
| **Middle area** | "Code" and "current change" share the same slot, and a new edit shows its diff immediately; the editor is not unmounted, so unsaved content survives |
| **Console** | One-off commands with live output, stop and replay, switchable between Markdown and raw text |
| **Terminal** | A real PTY (xterm.js): prompts, colours, `cd`, `ssh`, `vim` all behave like a normal terminal |
| **Sessions** | Several turns merged into one timeline; you can append instructions mid-run and they queue automatically; reasoning is collapsed by default; the title is named by the model from the task |
| **Theme and model** | Reuses the CLI palettes and model list, supports reasoning-effort levels and remembers the choice |

Details and known limits: [desktop workbench reference](docs/reference.md#桌面工作台).

## Configure models

The default cloud model (`opencode-zen/deepseek-v4.1-flash-free`) needs no personal key. Review the destination before the first request. To use your own model or account:

| Goal | How |
| --- | --- |
| Switch model | `/models`; models with native reasoning effort expose extra levels |
| Set an API key | In `/models` select the provider and press `Ctrl+A`: `K` to enter, `D` to delete, `O` to open the provider's key console |
| Use a Codex account | Install `@openai/codex` first, press `L` in `/models` for device-code login, then choose `codex/default` |
| Point at your own OpenAI-compatible endpoint | Set `base_url`, `api_key_env` and `models` in `~/.luban/config.json`; see [config.example.json](config.example.json) |

**Built-in providers**: `codex`, `deepseek`, `dashscope`, `opencode-go` / `opencode-zen`, `opendesign`, plus local Qwen / Strata. `opendesign` ships a model table but no gateway URL, so set `providers.opendesign.base_url` and `OPEN_DESIGN_API_KEY` first; OpenCode uses `OPENCODE_API_KEY` or `OPENCODE_ZEN_API_KEY`.

**Where keys live**: newly saved keys are bound to the provider and endpoint and use the OS credential store by default. If unavailable, unlock it or use a provider-specific environment variable; there is no automatic plaintext fallback. In `/models`, check the address and re-save or remove legacy unbound keys with `Ctrl+A`. Old entries remain on disk until replaced or removed. Check usage and rotate keys if exposure is suspected.

**Startup**: luban creates `~/.luban/config.json` without secrets or [fills in missing defaults](docs/default-config.md) without replacing existing settings. File tools stay in the workspace and ordinary changes require approval by default. Old automatic grants are not silently restored. Project configuration can adjust display preferences and lower the step limit, but cannot choose endpoints, grant permissions or activate MCP servers.

**Unattended runs**: `--yes` covers ordinary tools, not model consent. Use a trusted loopback model without credentials or custom headers, or set `LUBAN_TRUST_MODEL_URL` to the exact reviewed base URL for that command only. This authorizes that endpoint across workspaces for processes inheriting the variable.

Protocol switching, quotas and reconnection: [reference](docs/reference.md#配置).

## Packaging

With dev dependencies installed, `npm run release` builds CLI, Desktop, Desktop DSH, Creator and Soul for the current system and writes the packages and SHA-256 manifest to `release/`. Soul opens directly in voice mode and includes its own copy of Creator's voice runtime.

```bash
npm run release -- --kind desktop       # workbench edition only
npm run release -- --kind desktop-dsh   # chat edition only
npm run release -- --kind soul          # voice mode only
npm run release -- --dry-run            # show the plan without building
```

Linux, Windows and macOS are supported, and each must build on its own system. Full options and the publishing flow are in the [release guide](docs/release.md). The script never commits, tags or uploads.

## More

LAN collaboration, phone remote, skins and loading pets, daily and weekly reports, MCP and editor integration, the security boundary and development verification are all in the [reference](docs/reference.md). Skill packs come from the [plugin store](docs/plugins.md): one JSON catalog, install and uninstall from the desktop status bar. To quickly check a whole chain (model, tools, approvals, rendering, remote control) end to end, see the [self-test prompts](docs/prompts.md). Version history and upgrade notes live in the [changelog](CHANGELOG.md).

## License

[MIT](LICENSE). Third-party dependencies keep their own licences. Most use MIT / ISC / Apache-2.0 / BSD. Both Desktop editions, Creator and Soul also contain Electron and Chromium under their own licences.
