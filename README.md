# QQ 魔法猫猫：独立 QQ 网关

一个独立运行的 QQ 机器人网关（v2.0）。它直接连接腾讯官方 QQ 机器人（WebSocket 长连接 + OpenAPI v2），**按每个聊天当前的模型，把消息交给对应 CLI 的常驻进程**（每个聊天一个，之后的消息都复用它，不再每次重新启动）；这些进程可以在桌面程序 **QQBot.exe** 里像 IDE 一样查看和管理。另外提供一个 **MCP 服务**，给没有适配的客户端接入：使用 QQ 工具，或者接管某个聊天、自己回复。不依赖 Antigravity App，不需要额外的 API Key 或公网服务器。

## 架构

```text
手机 QQ (私聊 / 群聊 @机器人)
   │  腾讯官方 WebSocket 网关
   ▼
QQBot.exe 内的 C 网关（native\src\gateway.c）
   │  看这个聊天的模型，决定交给谁（native\src\core.c 的 backend_of）
   ├─ Gemini 模型（hydrogen / neon / carbon …） → 这个聊天常驻的 agy 进程     （哈基米）
   ├─ Claude 模型（claude / sonnet / haiku）    → 这个聊天常驻的 claude 进程  （Claude，独立人设和记忆）
   └─ client:<名字>                             → 排队给这个 MCP 客户端（它用 qq_wait_messages 取、qq_bot_reply 回）
   │
   ├─ 管理接口   http://127.0.0.1:18790/api/  ← 本机管理工具
   └─ MCP 服务   http://127.0.0.1:18790/mcp   ← 未适配的客户端：Cursor、Claude Desktop、Codex 等
   ▼
腾讯官方 OpenAPI v2 → 手机 QQ 收到回复
```

| 聊天的模型 | 由谁回复 | 怎么切过去 |
|---|---|---|
| Gemini 系列 | agy CLI 常驻进程（`agy --input-format stream-json --model gemini-4-<型号> --effort <等级>`） | `/model neon`、`/model carbon low` … |
| Claude 系列 | Claude Code CLI 常驻进程（`claude -p --input-format stream-json`） | `/model claude`、`/model sonnet`、`/model haiku` |
| `client:<名字>` | 连到网关 MCP 的客户端 | QQ 里发 `/model client <名字>`，或客户端调用 `qq_claim_chat` |

CLI 适配器在 `native\src\sessions.c`。模型路由在 `core.c`，每轮消息的处理在 `turns.c`。

## 常驻进程（v2.0）

**为什么常驻**：以前每条消息都重新启动一次 CLI。实测 Claude 每条消息多花 6.5–7.5 秒在启动上（其中约 5 秒是 Claude Code 自己配置的 blender MCP）。现在每个聊天保留一个进程，消息从标准输入一条条送进去：实测 Claude 第一条约 2.4 秒出字，同一进程的第二条约 1.1 秒。不调用模型时不消耗额度，占用的只是本机内存（实测一个 Claude 进程连同它自己的 MCP 服务约 380 MB）。

**工具由 CLI 自己决定**：网关不再往 CLI 里塞任何 MCP 服务。Claude 用 Claude Code 自己注册的工具，Gemini 用 agy 自己注册的工具（包括 qq-bot 插件的 `qq-bot_bridge`）。网关只负责送消息、把最终回答发回 QQ。如果 CLI 自己用 QQ 工具回答过了（`qq_bot_reply`），网关就不再重复发送最终文字。
- 因此在 QQ 里直接拉起的 Claude **现在只能用文字回答**：发图片、表情包、卡片这些 QQ 工具，要等 Claude Code 自己注册了 QQ 的 MCP 才有（见下面「MCP 客户端接入」的 Claude Code 配置）。

**进程管理**（自动）：
- 第一条消息时启动；同一个聊天、同一个模型的后续消息复用。换模型、`/new` 会换成新进程。
- 空闲 15 分钟自动关闭，最多同时常驻 4 个（超出时先关最久没用的空闲进程）。两个数在 QQBot.exe 的「设置」页改，或在 `.env` 设 `CLI_IDLE_MINUTES` / `CLI_MAX_RESIDENT`。
- 进程意外退出时，下一条消息自动重新启动并接上同一个会话；会话找不到时开新会话并带上最近 12 条记录。
- `/stop` 直接结束正在回答的进程；超过时间限制（`CLAUDE_TIMEOUT_SEC` / `AGY_TIMEOUT_SEC`，默认 900 秒）也会结束。
- 改了 Claude 的人设文件或 CLI 自己的配置后，在 QQBot.exe 的进程详情里点「重启」，新进程才会读到。

## 桌面程序 QQBot.exe

双击本目录里的 **QQBot.exe**。C 网关、Win32 托盘和 TypeScript 界面打包在同一个文件中。窗口使用 WebView2 Runtime，运行机器人无需安装 Node.js。

- **打开时**：已有凭证时自动连接。第一次打开会进入「设置」，填好 AppID 和 AppSecret 后点「保存并连接」。关掉窗口时程序缩到托盘，机器人照常运行；要退出，右键托盘图标。
- **托盘图标**：右下角圆点表示状态：绿色已连接 QQ、黄色正在连接、蓝色正在启动、红色出错、灰色没有运行。鼠标停在图标上显示机器人名字；单击打开主窗口；右键菜单可以启动、停止、重启机器人，打开数据文件夹，用记事本查看日志，设置开机自启。从托盘退出会同时停止机器人和常驻 CLI。
- **主窗口**：顶部是 QQ 连接状态和启动、重启、停止按钮，下面四页：
  - 「常驻进程」：每个 CLI 进程的状态（空闲 / 运行中 / 已结束）、内存。选中一个，右边显示模型、PID、会话 ID、处理了几轮、它启动的子进程（例如它自己的 MCP 服务），以及**实时输出**：发给它的消息、正在生成的文字、用到的工具、报错。可以「重启」（同一个会话换一个新进程）或「停止」（运行中的会中断这一轮）。
  - 「聊天」：每个聊天由谁回复、用什么模型、最近一条消息。可以直接切换模型，或者「提前启动 CLI」，让下一条消息不用等启动。
  - 「MCP 客户端」：哪些客户端在线、各有多少消息在排队；可以复制 MCP 地址和 token。
  - 「设置」：QQ 机器人接入、空闲回收时间、最多常驻个数（立即生效），以及登录 Windows 时自动启动。
  - 窗口底部是实时的网关日志，最下面一行是状态栏：常驻个数、MCP 客户端、实时更新是否连上。
- **开机自启**：在「设置」页或托盘菜单打开。它写的是当前用户的启动项（注册表 `HKCU\…\Run`），登录后只在托盘运行并启动机器人，不弹窗口。切换时会清理旧版启动文件夹里的 `QQ Bot.vbs`。
- **数据从哪来**：网关在 `http://127.0.0.1:18790/api/` 提供管理接口（只有本机能访问，要带 token），桌面界面通过 WebView2 消息直接调用进程内的同一套处理函数，外部工具可以调用 HTTP 接口。网关不再提供网页。
- **重新编译**：`native\build.cmd`（先运行 `npm ci` 安装界面构建依赖，需要 Node、clang、Windows SDK 和 MSVC 链接库）。图标由 `native\make-icon.ps1` 从机器人头像生成。

### 单文件分发

运行 `native\build.cmd --dist`，把生成的 `dist\QQBot.exe` 发给使用者。接收者将 EXE 放到可写文件夹，双击打开，填写自己的 QQ 开放平台 AppID 和 AppSecret。Windows x64 需要 WebView2 Runtime。要自动生成模型回复，还需在接收者电脑上安装并登录对应的 Claude Code 或 agy CLI，或接入 MCP 客户端。

「验证凭证」向 QQ 请求一次临时令牌，便于在保存前检查输入。「保存并连接」会保存到本机并启动连接，连接结果显示在窗口顶部。AppID 不变且 AppSecret 留空时，保留现有密钥。保存后的凭证用 Windows 当前用户加密，保存在 `data\qq-credentials.dat`。分发时只发送 EXE，配置、聊天记录和日志由接收者本地生成。

换电脑时，在「设置 → QQ 机器人接入」点「导出凭证」，为当前已保存的 AppID、AppSecret 和主人 OpenID 设置备份密码，生成 `.qqbot-credentials` 文件。备份密码至少 12 个字符。到新电脑点「导入凭证」，使用原密码打开备份。成功导入后，本机凭证会被替换，机器人会尝试连接 QQ。备份只包含这三项接入信息。

升级已有配置时，可在设置里保留原 AppID 和 AppSecret，并填写自己的主人 OpenID。此前依赖程序内置主人身份的安装需要补填此项。可在 QQ 连接后从自己的账号给机器人发一条私聊，查看网关日志中 `Blocked unauthorized c2c sender` 后的 OpenID。OpenID 随机器人而异。

### 软件更新

在「设置 → 软件更新」查看版本、手动检查或关闭自动更新。桌面程序启动后及每 6 小时检查一次 GitHub 正式发布。下载的 Windows x64 程序须通过 SHA-256 校验，随后在正常退出时安装。

发布新版时，先更新 `native/src/version.h`，再推送与之匹配的 `v主版本.次版本.修订号` 标签。GitHub Actions 会构建、跑单元测试并发布 Windows x64 版 `QQBot.exe`。

## 会话上下文

在「常驻进程」双击一行，或点击该进程的「消息上下文」，可打开独立窗口。在「聊天」页选中聊天也能打开该窗口，方便查看进程已退出的记录。

当前对话的消息会存到数据目录下的 `context.sqlite3`。用 `/new` 开启新对话后，原消息可以在「历史归档」按对话查看。归档不会进入新对话的模型提示。不需要的归档可以删除：把鼠标移到归档上点「删除」，再点一次「确认删除」（3 秒内）；只删消息记录，当前上下文不能删，附件缓存照常按时清理。窗口按页读取完整文本，并直接预览还在附件缓存或媒体库里的图片、视频和音频。远程附件需要点击加载，普通文件和缓存已清理的附件会显示文件名。旧版本能导入的范围以本机仍保留的历史缓存为准。

## 共享媒体库

在 QQ Bot 左侧打开「媒体库」（Ctrl+5），切换「文本」「图片」「视频」分类。可以搜索名称、新建文本、通过 Windows 文件选择器导入图片和视频、查看详情、编辑名称或内容，也可以通过「更多」删除条目。视频可在界面内播放，遇到不兼容的编码时可用系统应用打开。

桌面界面、命令行和已连接的 MCP Agent 共用数据目录下的 `library` 文件夹。收藏成功会返回 `id`。图片和视频保留独立副本，原文件删除、消息附件缓存清理或程序重启后仍可发送。

| 操作 | PowerShell 命令 | UTF-8 请求文件示例 |
|---|---|---|
| 收藏文本 | `.\QQBot.exe media save text.json` | `{"kind":"text","name":"欢迎词","text":"欢迎加入！"}` |
| 导入图片或视频 | `.\QQBot.exe media save file.json` | `{"kind":"video","name":"介绍","file_path":"D:/素材/介绍.mp4"}` |
| 收藏聊天附件 | `.\QQBot.exe media save attachment.json` | `{"kind":"image","chat_key":"c2c:用户ID","msg_id":"原消息ID","attachment_index":0}` |
| 搜索收藏 | `.\QQBot.exe media list page.json` | `{"kind":"image","query":"风景"}`，下一页在同样的筛选条件下传入 `before` |
| 读取详情 | `.\QQBot.exe media get item.json` | `{"id":"收藏ID"}` |
| 编辑收藏 | `.\QQBot.exe media update item.json` | `{"id":"收藏ID","name":"新名称","if_revision":1}`，也可修改文本或替换同类文件 |
| 删除收藏 | `.\QQBot.exe media delete item.json` | `{"id":"收藏ID","if_revision":1}` |
| 发送收藏 | `.\QQBot.exe media send send.json` | `{"id":"收藏ID","chat_key":"group:群ID","msg_id":"本次要回复的消息ID"}` |

MCP Agent 使用 `qq_bot_library`，将相同参数与 `action`（`save`、`list`、`get`、`update`、`delete`、`send`）一起传入。`get` 返回全文或网关机器上的 `file_path`。编辑和删除可传入 `get` 返回的 `revision` 作为 `if_revision`，旧条目的初始版本为 `0`。列表每页最多 50 条，`next_before` 用作下页游标。

`data_base64` 支持最多 5 MiB 的图片或视频，网关本机文件上限为 200 MiB，文本上限为 65,536 个 UTF-8 字节。发送沿用当前聊天的回复额度和停止状态。

## 目录

| 位置 | 内容 |
|---|---|
| `QQBot.exe` | 桌面程序（C 语言、Win32 原生窗口；源码和编译脚本在 `native` 文件夹） |
| `native\src\`、`ui\`、`tests\` | C 网关和桌面宿主、TypeScript 界面、自动化测试 |
| `data\` | 运行数据：会话、记录、下载的图片、日志（`gateway.log`、`launcher.log`）、MCP token、常驻进程设置（`console-settings.json`） |
| `.env` | 配置 |
| `%USERPROFILE%\.gemini\config\plugins\qq-bot` | Antigravity 插件，只剩给 Gemini 用的规则、技能，以及 MCP 服务 `qq-bot_bridge`（执行项目根目录下的 `QQBot.exe mcp-stdio`）。agy CLI 运行 Gemini 时会加载它 |

Gemini 插件的 `mcp_config.json` 中，`mcpServers.bridge.command` 填写项目根目录下 QQBot.exe 的绝对路径，`args` 填写 `["mcp-stdio"]`。项目搬家后需要更新这个路径。

## 启动和停止

平时双击 **QQBot.exe** 就行（见上面）。也可以在 PowerShell 运行以下命令：

| 命令 | 作用 |
|---|---|
| `.\QQBot.exe start` | 在窗口里运行，能看到日志；关掉窗口或按 Ctrl+C 就停止 |
| `.\QQBot.exe start --background` | 在后台运行，没有窗口 |
| `.\QQBot.exe stop` | 停止机器人（前台、后台启动的都能停） |
| `.\QQBot.exe status` | 是否在运行、QQ 是否连上、agy 版本、MCP 服务是否在线 |

在项目目录用 PowerShell 运行 `.\QQBot.exe --help` 可以查看全部命令。

```powershell
.\QQBot.exe start --background
.\QQBot.exe status
.\QQBot.exe logs 40
.\QQBot.exe stop
```

- **开机自启**：`.\QQBot.exe autostart on`，`autostart off` 关闭。省略参数可查看当前设置。
- 命令行 `start` 启动的网关崩溃后会自动重启（2 秒起，逐步拉长到最多 60 秒）。同一时间只允许一个网关运行（`data\gateway.lock`）。

## MCP 客户端接入（v1.7）

### 在自己启动的 Antigravity CLI 会话中使用 QQ 工具

默认情况下 Gemini 聊天由网关常驻的 agy 进程自动回复（和 Claude 一样）。只有想改成手动处理时，才在 QQ Bot 的 `.env` 填写 `QQ_AGY_MCP_CLIENT=agy`：之后 Gemini 路由下的消息不再启动 agy，而是留在 QQ 收件箱，由名为 `agy` 的 MCP 客户端查看。普通消息会保存到收件箱。Claude 和其他命名的 MCP 客户端继续使用各自的路由。

Antigravity 插件的 `mcp_config.json` 注册本地 `QQBot.exe mcp-stdio`。QQ Bot 网关运行后，在 PowerShell 启动 `agy`，按需让它查看指定聊天。它可用 `qq_bot_list_chats` 找到 `lastMsgId`，用 `qq_bot_get_message` 读取消息，再按用户要求用 `qq_bot_reply` 回复。媒体库仍使用 `qq_bot_library`。

需要让某个 Claude 聊天也切到这个收件箱时，在该 QQ 聊天发 `/model client agy`。使用的具体 Gemini 模型在 `agy` 会话中选择。

### 通用 MCP 客户端

运行 `.\QQBot.exe mcp`，会打印地址、token，以及 Claude Code、Cursor、Antigravity、Codex 的配置写法，复制即可。

- 地址：`http://127.0.0.1:18790/mcp?client=<客户端名字>`。只有本机能访问；每个请求都要带 token（`Authorization: Bearer <token>`，不能设请求头的客户端可以在地址里加 `&token=`）。token 第一次启动时自动生成在 `data\mcp-token.txt`，也可以在 `.env` 里用 `QQ_MCP_TOKEN` 指定。端口用 `QQ_MCP_PORT` 改，设为 0 关闭。
- **当工具用**：客户端有和 Gemini 一样的 QQ 工具（`qq_bot_reply`、`qq_bot_send_media`、`qq_bot_list_chats`、`qq_bot_get_message`、卡片、撤回、定时、群管理……），发出的消息记在这个客户端名下。
- **接管聊天**：在 QQ 里发 `/model client <名字>`，或者让客户端调用 `qq_claim_chat`。之后这个聊天的消息不再拉起 CLI，而是排队等这个客户端：客户端循环调用 `qq_wait_messages`（最多等 55 秒，没消息就再调一次），对每条消息用 `qq_bot_reply` 回复。第一次收到某个聊天的消息时会附带之前几轮聊天记录。`qq_release_chat` 或 QQ 里 `/model default` 交还给网关。
- 客户端没连上时，QQ 里会提示"它现在没有连接，消息已排队"。`/stop` 会丢掉它还没取走的消息，并拒绝它对这些消息的回复；`/new` 会通知它清空这个聊天的上下文；`/status`、`/ping` 会显示它是否已连接。
- 排队的消息在网关内存里，网关重启后会丢失（消息本身仍在 `data\state.json` 的 inbox 里）。
- MCP 的 HTTP、stdio 和客户端队列在 `native\src\mcp.c`，QQ 工具在 `native\src\tools.c`。

## Gemini 改用 agy CLI 后的变化（v1.6）

| | 以前（agentapi → Antigravity App） | 现在（agy CLI） |
|---|---|---|
| 需要打开 Antigravity App | 是 | 否 |
| `/stop` | 只能把消息标记为取消，她手上的事停不下来 | 直接结束她正在跑的进程，并取消排队的消息 |
| 超时 | 只提示"好像卡住了" | 超过 `AGY_TIMEOUT_SEC`（默认与 `CLAUDE_TIMEOUT_SEC` 相同，900 秒）直接停止并告诉你 |
| 她忘了调用 `qq_bot_reply` | 你什么也收不到 | 网关把她最后写的文字发给你 |
| 会话在哪看 | App 侧边栏 | `agy conversations list`（App 侧边栏里看不到） |
| 工具、MCP、插件、人设 | App 里的那一套 | 同一套（agy CLI 读同样的插件和 MCP 配置，已实测能调用 `qq-bot_bridge`） |

- 旧的 App 会话 ID 在 CLI 里找不到。遇到这种情况网关会自动开新会话，并带上最近 12 条聊天记录，所以对话不会断。
- 可选配置（`.env`）：`AGY_BIN=<agy.exe 路径>`（默认 `%LOCALAPPDATA%\agy\bin\agy.exe`）、`AGY_TIMEOUT_SEC=900`。
- `/status` 里 Gemini 的"任务"一栏现在显示：正在处理，或者还有几条在排队。

## 快速配置与自检

1. **凭证配置**：打开「设置 → QQ 机器人接入」，填入 AppID 和 AppSecret。命令行部署可通过环境变量或 `.env` 设置 `QQ_APP_ID`、`QQ_APP_SECRET` 和 `QQ_OWNER_OPENID`。这三项优先使用桌面保存的本机配置，其次使用进程环境变量，再读取 `.env`。
2. **连接自检**：
   ```powershell
   .\QQBot.exe test-connection
   ```
   强制刷新 Access Token，获取网关地址并验证 WebSocket 握手。使用官方 API 时也尝试打印本机公网 IP（如遇 IP 白名单提示可填入 QQ 开放平台「开发设置 -> IP 白名单」）。

## QQ 内置快捷指令

- `/ping`：瞬间检测网关是否在线（不消耗模型额度）
- `/new` 或 `/reset`：重置当前 QQ 聊天的 Antigravity 绑定会话，下一条消息开启全新对话
- `/status`：查看当前网关状态、当前生效模型与绑定的 Antigravity 会话 ID
- `/model`（或 `/模型`）：热切换模型（无需重启网关）
  - `/model`：查看当前模型与可用别名
  - `/model hydrogen`：切到 **Gemini 4 Hydrogen (High)**（`gemini-4-hydrogen-high`，默认）
  - `/model neon`：切到 **Gemini 4 Neon (High)**（`gemini-4-neon-high`）
  - 支持档位后缀：`-low` / `-medium` / `-high` / `-xhigh`（如 `/model hydrogen-xhigh`、`/model neon-medium`）
  - 支持一句话切模型并直接提问：`/model neon 帮我总结一下今天的新闻`
  - `/model global neon`：热切换全局默认模型
  - `/model default`：恢复默认模型（`Gemini 4 Hydrogen High`）
  - 也可直接修改 `.env` 中的 `AGY_MODEL=`，下条消息自动热生效

## 文件位置

- 凭证配置：设置页保存到 `data\qq-credentials.dat`，命令行部署也支持 `.env`。
- 自检命令：`.\QQBot.exe test-connection`
- 网关代码：`native\src\`
- 网关日志：`<项目目录>\data\gateway.log`
- 会话状态：`<项目目录>\data\state.json`
- Antigravity 插件（只剩 Gemini 的规则、技能和 `qq-bot_bridge`）：`%USERPROFILE%\.gemini\config\plugins\qq-bot\`

## Claude（独立人格，共用同一个 QQ 机器人账号）

- `/model claude`（Opus 5.5）、`/model claude-sonnet`（Sonnet 5.5）、`/model haiku`（Haiku 5.5）：切到 Claude，走本机 Claude Code，不经过 Antigravity 会话
- `/model neon`、`/model default` 等：切回 Gemini。`/model opus`、`/model sonnet` 也是直连 Claude；Antigravity 里的 Claude 改用 `/model agy-opus`、`/model agy-sonnet`
- 两边的人设、会话、历史、排队互相独立；Claude 模式下的 `/new` 只清空 Claude 的对话
- 桌面「人设卡」里分别管理 Claude、Gemini 和第三方 MCP 的人设。已有卡片留在 Claude，仍写入 `claude-system-prompt.md`，重启 Claude 常驻进程后生效。Gemini 从下一条 QQ 回合读取自己的启用卡。第三方通过 MCP 连接指引和待处理消息读取自己的卡，已连接的客户端可重新连接以刷新指引。
- 权限：与 Gemini 对齐，完整工具（命令行、读写文件、联网）、免确认执行，并加载 Claude Code 自己的 MCP/连接器以及 Antigravity 的 MCP（Obsidian、agentlimb、表情包 stickers、gemini-api-docs）；能发送本机任意文件、发进度消息，但只会发到当前聊天
- 主人由设置页的「主人 OpenID」或 `QQ_OWNER_OPENID` 指定，Claude、`/stop`、`/model global` 只对主人生效（私聊、群聊都一样）。
- 可选配置（`.env`）：`CLAUDE_TIMEOUT_SEC=900`（默认 900 秒）、`CLAUDE_BIN=<claude.exe 路径>`
- Claude 的派发和记忆在 `native\src\turns.c` 和 `claude.c`，Claude 的记忆在 `data\claude-state.json`

## v1.4 改进（2026-11-30）

- **回复次数管理**：QQ 对每条消息只允许回复几次（官方 2026-11-17 规则：私聊 4 次、群聊 5 次，都是 60 分钟内；你是群主或管理员的群可达 50 次，可在 `.env` 设 `QQ_GROUP_REPLY_LIMIT=50`）。网关现在会记录每条消息用掉了几次（`data\reply-ledger.json`）。"正在输入"提示只在名额够用时发；回答太长、超过剩余次数时，先发能发的部分并提示"后面还有内容"。
- **补发没送达的回复**：QQ 因超时或超次数拒收的回复会存进 `data\outbox.json`，你下次发消息时自动补发（最多保留 3 条，24 小时内有效）。
- **`/stop`（或 `/停止`）**：停止 Claude 在当前聊天正在做的任务，并取消排队的消息。切回 Gemini 后也能用，只要 Claude 还有任务没做完。Claude 忙的时候，新消息会收到"前面还有 N 条"的提示。
- **语音消息**：直接用 QQ 自带的语音转文字作为消息内容，录音文件改下载为 .wav。
- **私聊权限**：设置页按 OpenID 配置主人，`.env` 的 `ALLOWED_USERS` 可额外放行使用 Gemini 的访客。
- **稳定性**：
  - 三个进程写 `state.json` 时加了文件锁，不会再互相覆盖。
  - 超过一天的 inbox 记录自动清理。
  - 连续 2 次收不到心跳回应时主动重连。
  - 新建 Gemini 会话改为逐个创建，避免两个聊天绑错会话。
  - `gateway.log` 超过 2MB 时自动切分（旧日志存为 `gateway.log.1`）。

## Gemini 与 Claude 功能对齐（2026-11-30）

| 功能 | Claude | Gemini |
|---|---|---|
| `/stop` | 直接结束正在跑的进程，并取消排队消息 | v1.6 起同样直接结束她正在跑的 agy 进程并取消排队消息；没回复的消息也会标记为已取消，进程停下前发出的工具调用会被拒绝 |
| "前面还有 N 条"提示 | ✅ | ✅（按"已转给 Gemini、15 分钟内还没回复"来计数） |
| `/status` 里的任务状态 | ✅ | ✅ |
| `/nick` 用当前人格的口吻回复 | ✅ | ✅ |
| 回复次数规则写进规则或人设文件 | 人设文件 | `rules/AGENTS.md`（回复次数上限、`deferred`/`stopped` 怎么处理、语音转文字） |
| 工具结果里显示剩余回复次数 | `qq_send_text` | `qq_bot_reply` / `qq_bot_send_media` 的 `repliesLeft` |
| 补发、管理员专用指令、语音转文字 | 两边共用同一套实现 | 两边共用同一套实现 |

- 接口域名已按官方要求从 `api.sgroup.qq.com` 换成 `api.bot.qq.com`（2026-08-10 起统一）。

## v1.5：适配官方新功能（2026-11-30）

| 功能 | 说明 |
|---|---|
| 真实昵称和群身份 | 用 QQ 消息里带的昵称（群里优先用群名片），不再显示"群成员2"。群主、管理员身份也会告诉模型。`/nick` 设的称呼仍然优先。 |
| @ 提及 | 消息里的 @某人 会换成对方的昵称。 |
| 引用消息 | QQ 现在会把被引用消息的内容一起发过来，所以引用别人的话（包括图片）模型也能看到。 |
| 卡片、转发的聊天记录 | 分享链接、小程序、名片等卡片和合并转发的聊天记录都会转成文字，里面的图片也会下载。 |
| 主动消息 | 被动回复次数用完后，剩下的内容马上用主动消息发出去（私聊已实测可用）。主动消息也发不出去时，才存起来等你下次发消息。对方关闭了主动消息，或者上次主动发送失败时，会暂停 6 小时不再尝试。 |
| 定时消息和提醒 | 两边模型都有 `schedule` 工具，只对机器人管理员开放。到点由网关发送，最多提前 30 天。重启后继续发送到期的待处理提醒。发送期间中断、且 QQ 投递结果无法确认的提醒会保留为 `delivery: unknown`，可用 `schedule` 的 `list` 和 `cancel` 查看和取消。 |
| 大文件 | 超过 5MB 的文件自动分片上传，最大 200MB。语音必须是 silk 格式，其他格式的音频会改成文件发送。 |
| Claude 私聊流式输出 | Claude 在私聊里的回答边写边显示（`.env` 里 `QQ_STREAM_C2C=false` 可以关掉）。流式发送中途出错时，没显示出来的部分会再正常发一次。 |
| 撤回 | 两边模型都有 `recall` 工具，可以撤回自己 2 分钟内的消息。机器人管理员还可以发 `/撤回` 撤回机器人的上一条。 |
| 图文卡片 | 新增 `send_card` 工具。群里不允许直接发网址时，用卡片可以带链接。 |
| 按钮 | `/model` 的帮助下方有切模型按钮，排队提示下方有"全部停止"按钮；模型发的消息也可以带指令按钮。这些都是"指令按钮"，不需要额外权限。按钮被 QQ 拒收时自动去掉，改成纯文字发送。 |
| 私聊菜单和指令面板 | `.\QQBot.exe setup-menu` 预览私聊菜单、私聊和群聊指令面板。`.\QQBot.exe setup-menu --remove` 可以撤销。 |
| 按钮回调、入群申请通知 | 需要先在 QQ 开放平台申请对应权限，再在 `.env` 设 `QQ_ENABLE_INTERACTION=true` / `QQ_ENABLE_GROUP_MEMBER_EVENT=true`。没有权限时 QQ 会断开连接，网关会自动去掉这两项后重连，不影响正常使用。 |
| 接收群里所有消息 | 群主在 QQ 里打开"接收所有消息"后，群里没 @机器人 的聊天会作为背景交给模型（最近 2 小时、最多 30 条，下次 @机器人 时一并带上）。`QQ_GROUP_CONTEXT=false` 可以关掉。 |
| 群消息私聊回复 | 两边的发消息工具都能把回答改成私聊发给提问的人（对方需要是机器人的好友）。 |
| @全体成员 | 只在机器人管理员要求时才会用。机器人必须是群管理员，每个群每天限 1 次。模型自己写出来的 @全体 标记会被去掉。 |
| 素材库图片 | `upload_markdown_image` 工具可以把图片放进 Markdown 消息里，让文字和图片作为一条消息发出。 |
| 群管理 | `group_admin` 工具：成员列表和信息、禁言/解禁、移除、黑名单、入群审批和自动审批，只对机器人管理员开放。部分接口在 QQ 侧还处于邀请内测阶段。 |
| 查询用户信息 | `user_info` 工具。 |
| 消息去重 | 除了按消息 ID 去重，还按 msg_idx 去重。 |

群内可在 `qq_bot_reply` 传 `mention_user`，值为该群成员的 `member_openid`。原生引用用 `reference_id`，接收的消息取 `msgIdx`，机器人发出的消息取 QQ 返回的 `ref_idx`。这两个字段和被动回复用的 `msg_id` 用途不同。[腾讯文本交互说明](https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/trans/text-chain.html) · [群聊消息字段](https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_messages.post.html)

### 调用私聊与普通群的开放接口

本机运行 `.\QQBot.exe platform --help` 查看操作名、HTTP 方法和路径。请求可以来自 UTF-8 JSON 文件或标准输入。下例查询群指令面板第一页。

```powershell
'{"query":{"scope":"group","limit":10}}' | .\QQBot.exe platform panel-list -
```

| 入口 | 可用功能 |
|---|---|
| `qq_bot_reply` | 文本、Markdown、原生引用、群内 @ 指定成员。用 `keyboard` 传键盘模板 ID 或官方 `content.rows` 按钮布局，用 `markdown_template` 传模板和参数，用 `force_verify_image_resource` 要求 QQ 确认图片转存成功。 |
| `qq_bot_platform`、`platform` 命令 | 机器人、用户和群信息，机器人在群内的状态，带回传参数的分享链接，私聊菜单，面板增删改查及关联群或用户，批量成员禁言，自动审批策略和白名单，素材列表和删除。MCP 调用需要提供主人发送的原始消息的 `chat_key` 和 `msg_id`。 |
| `event-list`、`subscription-status` | 查看最近 200 条成员进退群、入群申请、好友、推送开关、互动和订阅等事件，以及每个订阅模板最近的授权结果。`subscription-status` 可用 `{"id":"c2c:<openid>"}` 或 `{"id":"group:<openid>"}` 过滤。 |
| 本机 `c2c-send`、`group-send`、`c2c-stream`、`interaction-ack` | 直接提交腾讯请求体。调用者负责填写对应消息类型、目标、被动回复 ID 和序号；涉及真实对象时会立即生效。 |

`platform group-mute-set` 支持一次提交最多 20 个成员的禁言操作。腾讯公开的设置接口作用于成员；全群禁言规则可通过群禁言状态接口查询。[腾讯成员禁言接口](https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_restrict_chat_setting.post.html)

### 选择事件接入方式

默认沿用单连接 WebSocket。需要分片时，在 `.env` 设 `QQ_WS_SHARDS=auto` 或明确的分片数，然后重启机器人。后端向 `/gateway/bot` 查询推荐数量及鉴权额度，为每片分别维护心跳、会话和恢复序号。[腾讯分片网关](https://bot.q.qq.com/wiki/develop/api-v2/openapi/wss/shard_url_get.html)

使用 Webhook 时，设 `QQ_EVENT_TRANSPORT=webhook` 和 `QQ_WEBHOOK_PORT=18791`，重启机器人。在自己的 HTTPS 反向代理上仅转发回调路径，保留原始请求体和签名请求头。例如在 Caddy 配置中使用自己的域名替换示例域名。

```caddyfile
bot.example.com {
    handle /qq/webhook {
        reverse_proxy 127.0.0.1:18791
    }
    handle {
        respond 404
    }
}
```

在 QQ 开放平台填写 `https://你的域名/qq/webhook` 并选择需要的事件。桌面显示“Webhook 已监听”表示本地端口就绪，首次收到通过验签的业务事件后显示“已连接 QQ”。正式使用时需要准确的系统时钟。管理和 MCP 服务使用单独的本机端口。签名实现静态链接 Monocypher 4.0.2，许可证见 `native/third_party/monocypher/LICENCE.md`。[腾讯 Webhook 配置与签名样例](https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/event-emit/webhook.html)



## 模型与推理等级

桌面「聊天」页、QQ 的 `/model list` 和 MCP 模型预设共用以下六个选项。点击「跟随默认」可撤销当前聊天的独立设置。

| 模型 | 指令 | 推理等级 |
|---|---|---|
| Gemini 4 Carbon | `/model carbon` | low / medium / high |
| Gemini 4 Neon | `/model neon` | low / medium / high / xhigh |
| Gemini 4 Hydrogen | `/model hydrogen` | low / medium / high / xhigh |
| Claude 5.5 Opus | `/model claude-opus` | low / medium / high / xhigh / max |
| Claude 5.5 Sonnet | `/model claude-sonnet` | low / medium / high / xhigh / max |
| Claude 5.5 Haiku | `/model claude-haiku` | low / medium / high / xhigh / max |

- 不指定等级时一律用 **high**。
- 指定等级的写法：`/model carbon low`、`/model carbon-low`、`/model claude-sonnet max`；也可以切模型并直接提问：`/model haiku low 帮我看看`。
- `/effort <等级>`（也可以写 `/推理`、`/等级`）只改当前模型的推理等级。不带参数时会列出可选等级和按钮。中文写法也认：低 / 中 / 高 / 超高 / 最高。
- 两边用同一种方式启动：Claude 是 `claude --model <型号> --effort <等级>`，Gemini 是 `agy --model gemini-4-<型号> --effort <等级>`（agy 1.5.20 起支持 `--effort`，等级由 agy 自己校验）。同一个型号换等级都会接着原来的对话继续（每个聊天每个型号一个会话）；换型号时新会话会自动带上最近的聊天记录。
- `/model sonnet`、`/model opus` 现在也是直连 Claude（同 `claude-sonnet`、`claude`），可以带等级，如 `/model sonnet low`。Antigravity 里的 Claude 改用 `/model agy-sonnet`、`/model agy-opus`。
- 私聊菜单已更新：Gemini、Claude、推理等级三个子菜单；指令面板也加了 `/effort`。

## 群聊指令（已通过接口建好，后台「菜单与指令 → 群聊场景」可见，最多 10 条）

| 指令 | 功能说明（≤30 字） | 仅管理员可见 | 机器人怎么处理 |
|---|---|---|---|
| /帮助 | 查看机器人能做什么、怎么用 | 否 | 列出指令，附按钮 |
| /总结 | 总结群里最近的聊天要点 | 否 | 让当前模型根据群聊背景（需要群主打开"接收所有消息"）和聊天记录做总结 |
| /翻译 | 翻译引用的消息或后面的文字 | 否 | 中文↔英文；没给内容也没引用时提示用法 |
| /搜索 | 联网搜索并整理要点和来源 | 否 | 3 到 5 条要点加来源，链接用图文卡片发 |
| /表情 | 根据聊天气氛发一张应景表情包 | 否 | 从表情包库里挑一张发出来 |
| /提醒 | 定时提醒，例：10分钟后 开会 | 是 | 仅限机器人管理员，到点由网关发出 |
| /模型 | 查看或切换 AI 模型和推理等级 | 是 | 仅限机器人管理员 |
| /新对话 | 清空上下文，开始新话题 | 是 | 等同 /new，仅限机器人管理员 |
| /停止 | 停止机器人正在做的事 | 是 | 等同 /stop，仅限机器人管理员 |

- 指令定义在 `native\src\commands.c`，两个模型都能用。
- 中文写法 `/新对话`、`/状态`、`/帮助`、`/菜单` 也能直接打字使用。
- 指令说明最多 30 个单位，中文按 2 个算；超了平台会报「超出数量限制」（40030013），其实是说明太长。
- 平台存储时会去掉指令名开头的 `/`，所以机器人也认不带 `/` 的写法，例如单独发「总结」。

## 好友（私聊）指令（已通过接口建好，后台「菜单与指令 → 好友场景」可见）

| 指令 | 功能说明 | 机器人怎么处理 |
|---|---|---|
| /帮助 | 查看机器人能做什么、怎么用 | 列出指令，附按钮 |
| /模型 | 查看或切换 AI 模型和推理等级 | 等同 /model |
| /推理 | 切换推理等级，默认 high | 等同 /effort，例如 `/推理 low` |
| /新对话 | 清空上下文，开始新话题 | 等同 /new |
| /停止 | 停止机器人正在做的事 | 等同 /stop |
| /撤回 | 撤回机器人刚发的上一条消息 | 2 分钟内有效 |
| /提醒 | 定时提醒，例：10分钟后 开会 | 到点由网关主动发消息 |
| /翻译 | 翻译引用的消息或后面的文字 | 中文↔英文 |
| /搜索 | 联网搜索并整理要点和来源 | 3 到 5 条要点加来源 |

- 私聊里还保留了输入框旁的菜单：Gemini、Claude、推理等级三个子菜单，外加状态、新对话、停止、撤回。
- `/总结`、`/表情`、`/状态` 没放进面板，但直接打字也能用。
- 两个面板都由 `.\QQBot.exe setup-menu` 管理，私聊用 `C2C_COMMANDS`，群聊用 `GROUP_COMMANDS`。用 `.\QQBot.exe setup-menu --apply` 重建，用 `--remove` 删除。

- 画图只给 Gemini 用：`/画图` 在 Gemini 模式下转给哈基米（Antigravity 的 generate_image）；Claude 模式下网关直接提示切到 Gemini，Claude 启动时也用 `--disallowedTools mcp__blender__generate_image` 禁掉 Blender 里的画图工具。

## Gemini 与 Claude 功能对齐（第二轮）

| 能力 | Gemini | Claude |
|---|---|---|
| 按用户要求切换模型或推理等级 | `qq_bot_set_model` | 新增 `qq_set_model`（只能是机器人管理员要求） |
| 清空对话上下文 | `qq_bot_reset_session` | 新增 `qq_reset_context`（只清 Claude 自己的记忆） |
| 查看当前模型、推理等级、剩余回复次数 | `qq_bot_status` | 新增 `qq_status` |
| 表情包：识别 `:表情名:`、发表情包、"收藏这张图" | 规则里有 | 人设里补全了同样的规则 |
| 长时间没反应时提醒用户 | 新增：超过 `CLAUDE_TIMEOUT_SEC`（默认 900 秒）还没回复，会提示"好像卡住了"，并附「全部停止」按钮 | 原本就有：超时后报错 |

仍然无法对齐的（受平台限制，或出于安全考虑）：
- 私聊流式输出：只有 Claude 有（Gemini 用工具回复，没有可流式显示的正文）。`/stop` 立即终止在 v1.6 改用 agy CLI 后两边都有了。
- Gemini 的工具可以发到任意聊天、列出所有聊天；Claude 只能操作当前聊天，因为它能执行本机命令，所以故意限制了范围。
- 表情包：内置的 64 张表情画的都是哈基米本人。Claude 可以借用，但配文里一定会写明是借的（自己写，或者由网关自动补上「（借哈基米的表情）」），也不会模仿她的口癖。用户自己收藏的表情不加这个标注。
- 流式输出修复（2026-11-30）：以前私聊流式回复经常一直显示"回复中"。原因是 QQ 每次返回的 `remain_msg_len` 都是 0，旧代码把它当成剩余字数，于是第一段发出后就停止推送，也没有发"生成结束"。现在不再看这个值，只要流式消息开始了就一定会正常结束（中途出错也一样），已在真实 QQ 上验证。
