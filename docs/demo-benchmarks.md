# 体素花园 Demo 实测 / Voxel Garden Demo Benchmarks

[测试提示词 / Benchmark prompt](demo-prompt.md)

## 中文

### 2.10.19 实测（同一任务）

<img src="assets/bench/luban-2.10.19.jpg" alt="Luban 2.10.19 体素花园实测截图" width="720" />

在 Linux 的空工作区使用原始提示词、`deepseek/deepseek-flash` 和 `--thinking off` 跑了一次。产物是 46 KiB、1,214 行的单文件 HTML，包含 66,043 个体素。用成品单独复渲了这张 1280×800 截图，边缘密度为 0.0165，无控制台错误、页面异常或失败请求。下表的耗时取原始运行。

| 指标 | 2.10.16 | 2.10.19 |
| --- | ---: | ---: |
| 墙钟耗时 | 1045.56 秒 | **632.54 秒** |
| 模型调用 / 步数 | 49 / 47 | 60 / 60 |
| 输入 token | 4,217,074 | 2,833,547 |
| 缓存命中 | 3,904,768（92.6%） | 2,739,328（96.7%） |
| 未命中输入 token | 312,306 | 94,219 |
| 输出 token（推理） | 134,962（91,375） | 33,307（0） |
| 上下文压缩 | 2 次 | 0 次 |
| 估算总费用 | $0.279 | **$0.085** |

2.10.19 同时调整了视觉验证指令并关闭了显式推理，两项变化的收益尚未分别测量。模型累计耗时从 789.3 秒降到 184.4 秒，但 24 次 `render_html` 仍累计用了 427.7 秒，是本轮最大的耗时项。费用按相同的峰时单价估算，包含缓存输入、未命中输入及输出。 [DeepSeek 官方价格](https://api-docs.deepseek.com/quick_start/pricing/)

### 2.9.3 历史评测

<img src="assets/bench/luban.jpg" alt="luban 产物" />

| | luban 2.9.3 |
| --- | --- |
| 端到端耗时 | 24.0 分钟（1442 s） |
| 模型调用 | 128 次（124 步） |
| 输入 token | 11,598,594 |
| 缓存命中 | 11,044,224（95.2%） |
| 全价计费的输入 | 554,370 |
| 输出 token | 152,759（其中推理 94,471） |
| 产物结构 | 58 个函数 / 25 类道具 |
| 画面细节（边缘密度） | 0.0237 |
| 渲染复检 | 0 console error，canvas 1280×800 |

读法：token 是各自运行时上报的官方计数，耗时是本机 `/usr/bin/time -p` 的 wall clock；输入 token 主要是每步把已生成的 HTML 重新塞回上下文，所以真正花钱的是没命中的那部分——luban 这轮 11.6M 输入里只有 554,370 按全价计费，其余 95.2% 走了缓存（同一任务的 2.9.1 是 86%）。

2.9.3 这一轮调用了 128 次模型，上一轮只有 45 次。内置 `render_html` 自检反复报「画面偏薄」，于是它不断重渲、重测、补道具——桥、鸟居、石灯、竹子、锦鲤、落樱、浮空小岛——直到边缘密度 0.0237、45.8 万个方块、25 类道具，三家里最密的也是道具最多的。2.9.1 是「快而略薄」，2.9.3 把时间花在画面本身；缓存修复的意义是让这种反复迭代变便宜：124 步、4 次压缩，命中率仍有 95.2%。

### 2.10.15 实测（同一任务）

<img src="assets/bench/luban-2.10.15.jpg" alt="luban 2.10.15 在同一任务上的产物" width="720" />

同一份提示词、同一个 `deepseek-flash`：**16.8 分钟**（1005 秒），67 步 / 69 次模型调用，**69 KB** / 1,684 行，59,137 个实例化体素。自检报告无 console 报错、无失败请求、无风格警告，边缘密度 0.0303（上面 2.9.3 那一轮是 0.0237）。每次运行都会自己生成场景，所以这张和上面三家对比里的不是同一个花园——那张表保持当时的实测数据。

### 2.10.16 实测（同一任务）

<img src="assets/bench/luban-2.10.16.jpg" alt="luban 2.10.16 实测产物 Blossom Pagoda" width="720" />

在空工作区用原提示词和 `deepseek/deepseek-flash` 重跑，**墙钟耗时 17 分 26 秒（1045.56 秒）**，共 47 步、49 次模型调用、2 次上下文压缩。产物为 64 KiB 的单文件 HTML（1667 行），包含 98,807 个体素。用成品 HTML 单独复渲了 1280×800 截图。复渲无控制台错误、页面异常或失败请求，边缘密度为 0.0175。墙钟耗时仍取原始 demo 运行。

- **模型耗时 789.3 秒，占墙钟时间约 75%。** 最慢的一次调用用了 210.7 秒，0.29 秒就收到首段输出，33,444 个输出 token 中有 33,270 个推理 token。对照上一轮，调用数从 69 次降到 49 次，模型总耗时却从 712.6 秒升到 789.3 秒。
- **18 次渲染累计 251.7 秒，工具总耗时为 253.0 秒。** 场景已能正常出图后，仍有多轮渲染用于调整构图。接下来值得用同一验收标准测试更低的推理强度，并把可选的画面验证合并进行。
- 首跑在截图写出后卡住。浏览器断开时，等待中的 DevTools 命令可能永远等不到回复。修复后，断开会让这些命令及时返回错误。上面的完成耗时来自修复后的重跑。

上面标为 2.10.15 的旧记录保留原发布口径，其归档 CLI 日志的启动横幅显示 2.10.14。每份数据都来自单次运行，各自产出不同场景，Codex 数据来自更早的一轮。


## English

### 2.10.19 on the same task

<img src="assets/bench/luban-2.10.19.jpg" alt="Voxel garden from the Luban 2.10.19 benchmark" width="720" />

One run in a fresh Linux workspace used the original prompt, `deepseek/deepseek-flash`, and `--thinking off`. It produced a single 46 KiB HTML file with 1,214 lines and 66,043 voxels. A separate render of the finished file at 1280×800 gave an edge density of 0.0165 with zero console errors, page exceptions, or failed requests. Wall-clock time below comes from the original run.

| Metric | 2.10.16 | 2.10.19 |
| --- | ---: | ---: |
| Wall clock | 1045.56 s | **632.54 s** |
| Model calls / steps | 49 / 47 | 60 / 60 |
| Input tokens | 4,217,074 | 2,833,547 |
| Cache hits | 3,904,768 (92.6%) | 2,739,328 (96.7%) |
| Uncached input tokens | 312,306 | 94,219 |
| Output tokens (reasoning) | 134,962 (91,375) | 33,307 (0) |
| Context compactions | 2 | 0 |
| Estimated total cost | $0.279 | **$0.085** |

This run combined revised visual verification instructions with explicit thinking disabled. Their individual effects were not measured. Model time fell from 789.3 s to 184.4 s, while 24 `render_html` calls still took 427.7 s, the largest share of wall time. Estimates apply the same peak rates to cached input, uncached input, and output. [DeepSeek pricing](https://api-docs.deepseek.com/quick_start/pricing/)

### 2.9.3 historical benchmark

<img src="assets/bench/luban.jpg" alt="luban output" />

| | luban 2.9.3 |
| --- | --- |
| Wall clock | 24.0 min (1442 s) |
| Model calls | 128 (124 steps) |
| Input tokens | 11,598,594 |
| Cache hits | 11,044,224 (95.2%) |
| Input billed at full rate | 554,370 |
| Output tokens | 152,759 (of which reasoning 94,471) |
| Structure | 58 functions / 25 prop types |
| Frame detail (edge density) | 0.0237 |
| Render check | 0 console errors, canvas 1280×800 |

How to read it: token counts are each runtime's own accounting, wall clock is measured with `/usr/bin/time -p`. Input is mostly the already-written HTML being pushed back into context on every step, so what actually costs money is the uncached part — luban was billed at full rate for 554,370 of its 11.6M input tokens, and 95.2% of the rest came back as cache hits (the previous 2.9.1 run on this same task was 86%).

In the 2.9.3 run, it made 128 calls where the old run made 45. The built-in `render_html` self-check kept reporting the frame as thin, so the agent kept re-rendering, re-measuring and adding detail — bridges, torii, stone lanterns, bamboo, koi, drifting petals, floating islets — until edge density reached 0.0237 with 458,160 voxels in 25 prop types, the densest and most varied of the three. Where 2.9.1 was fast and slightly thinner, 2.9.3 spends wall clock on getting the frame right; the cache fix is what keeps that iteration cheap, since four compactions and 124 steps still landed at a 95.2% hit rate.

### 2.10.15 on the same task

<img src="assets/bench/luban-2.10.15.jpg" alt="luban 2.10.15 output of the same task" width="720" />

Same prompt and `deepseek-flash`: **16.8 min** (1005 s), 67 steps / 69 model calls, **69 KB** in 1,684 lines, 59,137 instanced voxels. The self-check reported no console errors, no failed requests and no style warnings; edge density 0.0303, against 0.0237 for the 2.9.3 run above. Every run builds its own scene, so this is a different garden from the one in the three-way comparison — that table stays as measured.

### 2.10.16 on the same task

<img src="assets/bench/luban-2.10.16.jpg" alt="Blossom Pagoda from the luban 2.10.16 benchmark" width="720" />

In a fresh workspace, using the same prompt and `deepseek/deepseek-flash`, luban finished in **17m 26s (1,045.56 s wall clock)** with 47 steps, 49 model calls and two context compactions. It produced a single 64 KiB HTML file (1,667 lines) with 98,807 voxels. The finished HTML was rendered again at 1280×800 for the comparison image. It reported zero console errors, page exceptions or failed requests, and edge density 0.0175. Wall-clock time comes from the original demo run.

- **Model calls took 789.3 s (75% of wall time).** The slowest call took 210.7 s. Its first output arrived in 0.29 s, and 33,270 of its 33,444 output tokens were reasoning tokens. Compared with the earlier luban run above, model calls fell from 69 to 49, while model time rose from 712.6 s to 789.3 s.
- **18 renders took 251.7 s out of 253.0 s of cumulative tool time.** Several rounds adjusted the composition after the scene already rendered without runtime errors. The most promising follow-ups are to test lower reasoning effort and consolidate optional visual checks while keeping the same acceptance criteria.
- The first attempt stalled after saving a screenshot. Pending DevTools commands could wait forever after the browser disconnected. The fix makes those commands finish with an error on disconnect. The successful run above was measured after that fix.

The earlier 2.10.15 section is retained as published. Its archived CLI log reports a 2.10.14 startup banner. Each benchmark is a single run with a newly generated scene, and the Codex result comes from an earlier run.
