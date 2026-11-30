# 重写计划：C 后端 + TypeScript 界面，合成一个 QQBot.exe

2026-11-30 定下的方向：

- 后端（网关、QQ 接口、常驻 CLI、MCP 服务、管理接口）全部用 C 重写，不依赖 Node。
- 界面用 TypeScript 写，在 exe 里用 WebView2 显示（Win11 自带运行时）。仍然是桌面程序，保留托盘，不打开浏览器。
- 后端和界面在同一个 `QQBot.exe` 里。退出程序时机器人也停止。
- 按模块逐步替换。每一步都用同一套黑盒验收测试检查，全部通过以后才删除 Node 版本。

## 不变的东西（验收测试依赖它们）

- QQ 侧的行为：WebSocket 收事件，OpenAPI v2 的请求内容。
- `data\` 里的文件格式：`state.json`、`reply-ledger.json`、`outbox.json`、`schedule.json`、`claude-state.json`、`console-settings.json`、`mcp-token.txt`、`gateway.log`。现有数据可以直接沿用。
- `/mcp`、`/api/*`、`/health` 的接口，以及 `.env` 的配置项。
- Gemini 插件用的 stdio MCP 服务：改成 `QQBot.exe mcp-stdio`，工具和行为不变。

## exe 的运行方式

| 命令 | 作用 |
|---|---|
| `QQBot.exe` | 打开窗口和托盘，在本进程里运行网关并启动机器人。关窗口后留在托盘；退出程序时机器人也停止 |
| `QQBot.exe --autostart` | 开机自启用：只显示托盘（这时不启动 WebView2，打开窗口时才启动） |
| `QQBot.exe gateway` | 不带界面，只运行网关（验收测试和排错用；相当于原来的 `node app\gateway.mjs`） |
| `QQBot.exe mcp-stdio` | stdio MCP 服务，给 agy 的 qq-bot 插件用 |
| `QQBot.exe status / stop / mcp / logs [n]` | 相当于原来 `node qqbot.mjs` 的对应命令，输出到调用它的控制台 |

## 后端结构（C）

并发模型：Node 版本是单线程加 async/await。C 版本用"每个任务一个线程 + 一把全局锁"：
- 一个任务就是一个线程，比如处理一条 QQ 消息、一个 HTTP 连接、一个定时器。线程运行时必须持有全局锁。
- 只在阻塞 I/O 前后释放全局锁（HTTP 请求、等子进程输出、sleep、等待长轮询）。
- 这样只有在原来写 `await` 的地方才可能被别的任务插进来，和 JS 的语义一致，可以逐个函数对照移植。

| C 模块（`native\src\`） | 对应的 Node 模块 | 内容 |
|---|---|---|
| `base.*` | — | 内存、字符串、UTF-8/UTF-16、时间、随机数、哈希、base64 |
| `jv.*` | — | JSON：可修改的树，解析和输出（输出与 `JSON.stringify` 一致） |
| `rt.*` | — | 全局锁、任务线程、sleep、定时器、子进程和管道 |
| `fsx.*` | `qq-core` 的文件部分 | 原子写、跨进程文件锁、读写 JSON 文件、日志（2MB 切分） |
| `net.*` | `fetch`、`WebSocket`、`http` | WinHTTP 客户端（http/https、上传）、WebSocket 客户端、winsock HTTP 服务端 |
| `core.*` | `qq-core.mjs` | 配置、模型表、状态、回复次数账本、补发队列、token、发消息、上传媒体 |
| `inbound.*` | `qq-inbound.mjs` | 昵称、@、引用、卡片、聊天记录 |
| `commands.*` / `actions.*` | `qq-commands.mjs` / `qq-actions.mjs` | 指令、定时消息、群聊背景、撤回、群管理 |
| `sessions.*` | `cli-sessions.mjs` + `agy-runner` + `claude-runner` | 常驻 CLI 进程和两个适配器 |
| `claude.*` | `claude-dispatch/store/nudge.mjs` | Claude 的记忆和派发 |
| `mcp.*` | `mcp-rpc/hub/clients.mjs` + `qq-tools.mjs` | MCP 协议、HTTP 服务、客户端队列、QQ 工具 |
| `console.*` | `console-api.mjs` | 管理接口和事件流 |
| `gateway.*` | `gateway.mjs` | 连接 QQ、分派消息、各后端分支 |
| `host.*` | `native\qqbot.c` | WebView2 窗口、托盘、单实例、开机自启（命令行子命令在 `main.c`） |

界面和后端在同一个进程里，界面通过 WebView2 的 `postMessage` 直接调用管理接口的处理函数（`console_call`），事件也用同样的方式推给界面（`console_events`，和 `/api/events` 是同一份代码）。HTTP 的 `/api` 仍然保留，给测试和外部工具用。

界面线程不拿全局锁：页面发来的每个请求都交给一个任务去做，结果用 `PostMessage` 送回界面线程再转给页面。页面重新加载时编号加一，旧页面的回答会被丢掉。页面和宿主之间的消息：

| 方向 | 消息 |
|---|---|
| 页面 → 宿主 | `{kind:"ready"}`（开始推事件）、`{kind:"api", id, method, path, body}`、`{kind:"bot", id, action:"start"/"stop"/"restart"}`、`copy`、`copy-token`、`autostart`、`open`、`exit` |
| 宿主 → 页面 | `{type:"reply", id, status, body}`、`{type:"event", event, data}`（和 `/api/events` 的事件相同）、`{type:"host", state, botName, lastError, startError, version, dataDir, autostart}` |

机器人可以在进程里停止和重新启动（`gateway_bot_stop` / `gateway_bot_start`）：停止时断开 QQ、关闭常驻 CLI、释放 `gateway.lock`，正在进行的回合不再往 QQ 发东西；程序和窗口继续运行。如果另一个网关占着 `gateway.lock`，启动失败，界面和托盘显示原因。

## 界面结构（TypeScript）

`ui\src\*.ts`，不用框架。`ui\build.mjs` 用 esbuild 把脚本和样式打包进 `ui\index.html`，得到一个 HTML 文件（`native\out\ui.html`，30 多 KB）。`host.c` 用 `#embed` 把它编进 exe，用 `NavigateToString` 加载。页面和原来的原生窗口一致：常驻进程（实时输出、重启/停止）、聊天（切模型、提前启动）、MCP 客户端、设置、底部网关日志（可拖动高度、可收起）、状态栏。界面跟随系统的浅色/深色主题。Node 只在编译界面时需要。

## 阶段

| 阶段 | 内容 | 状态 |
|---|---|---|
| 0 | TS 验收套件 `tests\acceptance`（原 e2e 的 29 个用例），在 Node 网关上全部通过 | ✅ 完成 |
| 1 | C 基础库：base、jv、rt、fsx、net；`QQBot.exe gateway` 入口 | ✅ 已写完。JSON 与 Node 逐字节一致、HTTP 服务端并发、日志格式都有测试（`npm run test:unit`）。HTTP/WebSocket 客户端在阶段 2 连模拟 QQ 时验证 |
| 2 | core + inbound：能连上 QQ，`/ping`、`/model`、`/effort` 等指令 | ✅ 网关连接、心跳、断线重连、所有内置指令、发送（被动回复账本、Markdown 回退、主动消息、补发）。验收套件里不依赖 CLI 和 MCP 的 14 个用例在 C 版本上全部通过；`differential.test.ts` 把 44 条指令同时发给 Node 和 C 版本，发往 QQ 的请求逐字节一致 |
| 3 | commands + actions：定时、群聊背景、撤回、按钮回调、去重 | ✅ 网关这一侧已完成。卡片、群管理等 `qq_bot_*` 工具的动作随阶段 5 的工具一起移植 |
| 4 | sessions + claude：常驻 agy / claude 进程，`/stop`、超时 | ✅ `sessions.c`（常驻进程：管道、每个进程一个 Job 对象，停止时连同它启动的子进程一起结束，网关退出时全部结束；空闲关闭、超出上限时关闭最久没用的、重启）和 `turns.c`（Gemini 一轮、Claude 一轮、私聊流式回复、Claude 主动找人）。C 版本通过 24/31 个验收测试，剩下 7 个是 MCP 和管理接口；第二个对照测试开启流式回复，比较 Claude 和 Gemini 的真实回合，结果一致。另外手动对比了上限淘汰、CLI 退出后重启、空闲关闭、网关退出后不留子进程，两个版本行为一致 |
| 5 | mcp：`/mcp` 服务、客户端接管聊天、`mcp-stdio` | ✅ `mcp.c`（JSON-RPC、客户端消息队列和长轮询、`/mcp` 端点、`QQBot.exe mcp-stdio`）、`tools.c`（全部 qq_bot_* 工具），发图片/文件（含分片上传）、图文卡片、图床、定时消息、群管理移进 `core.c` / `actions.c`。工具定义、端点说明和模型预设放在 `native\src\mcp-tools.json`，用 `#embed` 编进 exe，它现在是这些文字的唯一来源。C 版本通过 29/32 个验收测试，剩下 3 个是管理接口；`mcp-differential.test.ts` 对 HTTP 端点做 67 次调用、对 stdio 服务做 59 次调用，两个版本的回答和发往 QQ 的请求一致 |
| 6 | console：`/api/*` 和事件流。到这一步，验收套件应该在 C 版本上全部通过 | ✅ `console.c`：`/api` 全部接口和 `/api/events` 实时事件。进程内存和子进程改用系统进程快照，不再启动 PowerShell。C 版本通过全部 33 个验收测试（含 3 个对照测试）；`console-differential.test.ts` 对比了 40 多个接口调用和一轮真实对话期间的事件流 |
| 7 | 界面：WebView2 宿主 + TS 界面 + 托盘、单实例、开机自启 | ✅ `host.c`（WebView2 窗口、带状态圆点的托盘图标和菜单、单实例、开机自启、深色标题栏）和 `ui\`。`QQBot.exe gateway` 不变，33 个验收测试仍然全部通过。`tests\desktop\desktop.test.ts`（`npm run test:desktop`）通过 WebView2 的调试协议操作界面，检查：一轮对话后的进程列表、实时输出和内存数字；第二次启动只唤醒第一个；切模型；保存设置；停止后 `gateway.lock` 释放，重新启动后连上；退出后进程结束。另外检查 `--autostart` 只在托盘运行，不启动 WebView2。这个测试会打开真实窗口，所以不在默认测试里 |
| 8 | 命令行、菜单、连接自检、插件与运行入口切换 | ✅ C 版支持前后台启动、崩溃重启、停止、状态、日志、MCP 配置、开机自启，以及菜单预览、安装和撤销。Gemini 插件运行根目录的 `QQBot.exe mcp-stdio`。旧 Node 运行代码已从工作树移除，验收测试使用迁移前录下的 Node 响应。 |

与 Node 版本有意不同的地方：
- `/推理等级 low` 在 Node 版本里会被当成 `/推理` 加参数"等级 low"，结果报错；C 版本按完整的指令名识别。
- 发消息失败时只写日志。Node 版本在这种情况下会出现未处理的 Promise 拒绝，可能导致网关重启。
- `qq_bot_reply` 返回的每段发送结果里，带按钮时 Node 版本的 `markdown` 字段是整个按钮对象（JS 的 `(a && b) || c` 写法造成的），C 版本是 `true`。
- MCP 的一批（batch）请求在 C 版本里按顺序处理，Node 版本是同时处理；单个请求没有区别。
- 管理接口收到无法解析的 JSON 时，两个版本都回 500，但错误文字不同（各自 JSON 解析器的原话）。

连接自检已在独立临时数据目录对腾讯验证过凭证、获取网关地址和 WSS 握手。登录后的收发、菜单写入和会话路由使用本地模拟 QQ 验证。

和原来的桌面程序（`native\qqbot.c`）不同的地方：
- 退出程序时机器人一定停止，没有"退出但机器人继续运行"。
- 新程序的单实例互斥量是 `Local\QQBotApp`，窗口类是 `QQBotAppWnd`，所以迁移期间可以和旧程序同时运行。两个网关靠 `gateway.lock` 保证只有一个连 QQ。
- 开机自启仍写注册表 `Run` 里的 `QQ Bot`，所以在新程序里打开开机自启，会替换旧程序的那一项。
- WebView2 的浏览器数据放在 `%LOCALAPPDATA%\QQBot\WebView2`。
- 设 `QQBOT_DEVTOOLS=1` 时界面可以右键，也可以打开开发者工具。这是测试用的，平时关闭。

## 编译和测试

```powershell
npm ci
native\build.cmd              # 编译并将成品复制到根目录 QQBot.exe
native\build.cmd --test-only  # 只生成 native\out\QQBot.exe
npm run typecheck
npm run test:unit
npm run test:c
npm run test:desktop
```

`test:c` 覆盖 41 项验收，其中 4 项对照 `tests/fixtures/` 里的 Node 版响应，2 项覆盖新增的命令行，3 项覆盖 Webhook、分片恢复及私聊和群功能的公开入口，另有 3 项覆盖跨进程写入、存储失败和提醒重启恢复。桌面测试单独打开 WebView2 窗口，使用临时数据目录和可用的本地调试端口。旧后端及其内部函数测试保存在 Git 提交 `4cfb4af`。

`QQBot.exe start` 和 `start --background` 用同一可执行文件看护一个无界面网关；`gateway` 直接运行网关，退出时返回退出码。桌面窗口直接持有网关。命令行 `stop` 根据当前数据目录中的运行记录通知对应的进程，因此也支持 `QQ_MCP_PORT=0`。从桌面停止后可用 `start --background` 让原窗口恢复运行。

WebView2 SDK（`WebView2.h` 和静态加载库 `WebView2LoaderStatic.lib`，1.0.4370.26）放在 `native\third_party\webview2`。程序直接用 C 调用 WebView2，加载库是静态链接的，exe 不需要额外的 DLL。
