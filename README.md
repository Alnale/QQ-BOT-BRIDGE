# QQ Bot Bridge

面向 Windows 的单文件 QQ 官方机器人桌面网关与 MCP 桥接器（`QQBot.exe`）。

它将 **C 语言网关**、**Win32 系统托盘** 与 **TypeScript / WebView2 桌面控制台** 打包为单个可执行文件，直连腾讯官方 QQ 机器人（OpenAPI v2 + WebSocket / Webhook），按聊天将消息路由到本地常驻 AI CLI 进程（`agy` / `claude` / `dsh`）或任意 MCP 客户端。运行时无需安装 Node.js（使用 DeepSeek Harness 除外）、无需额外 API Key，默认 WebSocket 模式也不需要公网服务器。

---

## 核心特性

- **单文件原生桌面程序**：双击 `QQBot.exe` 即用，内置液态玻璃桌面控制台（首次启动引导仅展示一次）、系统托盘、实时网关日志、Windows 开机自启，以及基于 GitHub Releases 的自动更新（SHA-256 校验，伴随进程存活时也可安全两步替换）。
- **常驻进程复用与自动管理**：每个活跃聊天按模型维护独立的常驻 CLI 进程，避免每条消息冷启动；支持自定义空闲回收时长与最大常驻数，异常退出时自动拉起并续接上下文。
- **三家族多模型热切换**：在 QQ 内或桌面端随时切换 **Gemini / Claude / DeepSeek** 模型及专属推理挡位（桌面端悬浮模型即可在右侧直接选挡位），各后端会话、记忆与人设卡彼此独立。
- **标准 MCP 服务接入**：内置本机 HTTP（`/mcp`）与 `stdio`（`mcp-stdio`）两种 MCP 接口，可供 Claude Code、Cursor、Codex、Antigravity 等客户端调用 QQ 工具或临时接管指定聊天；DeepSeek 原生后端启动会话时自动挂载网关 HTTP MCP。
- **完整适配 QQ 官方能力**：支持私聊/群聊、真实昵称与群身份、@ 提及、引用消息、卡片/合并转发解析、语音转文字、200 MB 分片大文件、私聊流式输出、指令按钮、菜单与指令面板、定时提醒、撤回与群管理。
- **回复额度与可靠性保障**：自动跟踪每条消息的被动回复次数（私聊 4 次 / 群聊 5 次，60 分钟内），额度耗尽时自动降级为主动消息，仍无法送达时存入本地发件箱并在下次对话自动补发。
- **会话归档与共享媒体库**：当前会话与历史归档持久化到 `context.sqlite3`，支持独立窗口查阅；文本/图片/视频媒体库在桌面端、CLI 与 MCP Agent 之间共享。
- **安全凭证管理**：本机凭证经当前 Windows 用户加密保存在 `data\qq-credentials.dat`，支持通过密码加密导出/导入 `.qqbot-credentials` 跨机迁移。

---

## 工作原理

```text
手机 QQ（私聊 / 群聊 @机器人）
   │  腾讯官方 WebSocket 网关（或 Webhook HTTPS 回调）
   ▼
QQBot.exe（C 网关 + WebView2 桌面宿主）
   │  根据当前聊天模型路由
   ├─ Gemini 系列    ──► 常驻 agy CLI 进程
   ├─ Claude 系列    ──► 常驻 claude CLI 进程
   ├─ DeepSeek 系列  ──► 常驻 dsh ACP 进程（自动挂载网关 HTTP MCP）
   └─ client:<名称>  ──► 本地 MCP 队列（客户端通过 qq_wait_messages / qq_bot_reply 交互）
   │
   ├─ 本机管理接口  http://127.0.0.1:18790/api/
   └─ 本机 MCP 服务 http://127.0.0.1:18790/mcp
   ▼
腾讯官方 OpenAPI v2（api.bot.qq.com）──► 手机 QQ 收到回复
```

---

## 快速开始

### 运行环境

- **操作系统**：Windows 10 / 11（x64），已安装 Microsoft Edge WebView2 Runtime（Windows 11 默认自带）。
- **AI 后端（按需准备）**：
  - 使用 Gemini 模型：本机安装并登录 `agy` CLI。
  - 使用 Claude 模型：本机安装并登录 Claude Code（`claude` CLI）。
  - 使用 DeepSeek 模型：本机安装并登录 DeepSeek Harness（`npm install -g @deepseek-ai/dsh`，支持 DeepSeek 账号或 API Key）。
  - 或不安装上述 CLI，直接通过 MCP 接入任意支持的客户端。

### 三步启动

1. **获取程序**：从 [Releases](https://github.com/Alnale/QQ-BOT-BRIDGE/releases) 下载 `QQBot.exe`（或按文末说明从源码编译），放到任意可写目录中双击打开。
2. **填写 QQ 凭证**：首次启动会引导进入「设置 → QQ 机器人接入」，填入腾讯 QQ 开放平台的 **AppID**、**AppSecret** 和 **管理员（主人）OpenID**。
   - 可先点击 **验证凭证** 检查密钥是否有效，再点 **保存并连接**。
   - **如何获取管理员 OpenID**：先填好 AppID 和 AppSecret 并连接 QQ，用自己的 QQ 给机器人发一条私聊，在底部网关日志中查看 `Blocked unauthorized c2c sender` 后面打印的 OpenID 并回填保存即可（OpenID 随机器人变化）。
3. **验证可用**：顶部状态栏显示 **已连接 QQ** 后，在 QQ 中发送 `/ping` 或 `/帮助`。

> **跨机迁移凭证**：在「设置 → QQ 机器人接入」点击 **导出凭证**（设置不少于 12 位的备份密码），生成 `.qqbot-credentials` 文件；在新电脑点击 **导入凭证** 即可恢复 AppID、AppSecret 与管理员 OpenID。

---

## 桌面控制台

关闭主窗口时程序最小化到系统托盘，机器人持续在后台运行；右键托盘图标可启停、查看日志、打开数据目录或彻底退出。

| 页面 | 快捷键 | 功能说明 |
|---|---|---|
| **常驻进程** | `Ctrl+1` | 查看各 CLI 进程状态、PID、内存占用、子进程与实时输出流；支持单会话重启/停止，双击可打开消息上下文窗口。 |
| **聊天** | `Ctrl+2` | 查看所有私聊与群聊记录，点开模型列表悬浮即可在右侧选择专属推理挡位，支持提前预热 CLI、打开会话上下文与历史归档。 |
| **MCP 客户端** | `Ctrl+3` | 查看在线 MCP 客户端及排队消息数，一键复制 MCP 地址与访问 Token。 |
| **设置** | `Ctrl+4` | 管理 QQ 接入凭证与导入导出、常驻进程空闲回收/数量上限、外观主题（可重看开场引导）、Windows 开机自启与软件更新。 |
| **媒体库** | `Ctrl+5` | 管理文本、图片、视频素材（支持预览、搜索、编辑、删除），与 CLI 和 MCP Agent 共用 `data\library`。 |
| **人设卡** | `Ctrl+6` | 分别为 Claude / Gemini / DeepSeek / 第三方客户端维护和切换人设提示词卡片。 |
| **帮助与接入指南** | `F1` | 查看内置快速上手与排错说明。 |

---

## 模型切换与 QQ 指令

### 支持的模型与推理等级

桌面「聊天」页、QQ 指令 `/model` 以及 MCP 工具共用以下预设（QQ `/model` 不写等级默认 `high`；桌面模型列表悬浮展开右侧推理挡位时，Gemini / Claude 默认选 `中`，DeepSeek 默认选 `高`）：

| 模型 | 切换指令 | 支持的推理等级 |
|---|---|---|
| Gemini 4 Carbon | `/model carbon` | `low` / `medium` / `high` |
| Gemini 4 Neon | `/model neon` | `low` / `medium` / `high` / `xhigh` |
| Gemini 4 Hydrogen | `/model hydrogen` | `low` / `medium` / `high` / `xhigh` |
| Claude 5.5 Opus | `/model claude-opus`（别名 `claude` / `opus`） | `low` / `medium` / `high` / `xhigh` / `max` |
| Claude 5.5 Sonnet | `/model claude-sonnet`（别名 `sonnet`） | `low` / `medium` / `high` / `xhigh` / `max` |
| Claude 5.5 Haiku | `/model claude-haiku`（别名 `haiku`） | `low` / `medium` / `high` / `xhigh` / `max` |
| DeepSeek V4.1 Flash | `/model deepseek-flash`（别名 `deepseek` / `ds` / `dsh` / `flash`） | `off` / `low` / `high` / `max` |
| DeepSeek V4 Pro | `/model deepseek-pro`（别名 `ds-pro` / `dsh-pro` / `pro`） | `off` / `low` / `high` / `max` |

- **指定等级**：支持 `/model neon xhigh`、`/model claude-sonnet-low`、`/model deepseek off` 等写法，也可只调整当前模型等级：`/effort low`（支持中文 `/推理 关|低|中|高|超高|最高`）。
- **切模型并提问**：`/model neon 帮我总结一下这段内容`。
- **全局与恢复**：`/model global <模型>` 修改全局默认，`/model default` 恢复当前聊天跟随默认。

### 内置 QQ 指令

| 指令 | 别名 | 权限 | 说明 |
|---|---|---|---|
| `/帮助` | `/help`、`/菜单` | 所有人 | 查看可用指令并附快捷按钮 |
| `/ping` | `/在吗` | 所有人 | 检测网关在线状态（不消耗模型额度） |
| `/状态` | `/status` | 所有人 | 查看当前生效模型、常驻进程与任务状态 |
| `/总结` | — | 所有人 | 总结近期聊天要点（群聊需开启“接收所有消息”） |
| `/翻译` | — | 所有人 | 中英互译（支持直接输入或引用消息） |
| `/搜索` | — | 所有人 | 联网检索并整理要点与来源 |
| `/画图` | — | 所有人 | 按描述生成图片（仅 Gemini 模式可用） |
| `/表情` | — | 所有人 | 发送应景表情包 |
| `/nick <称呼>` | — | 所有人 | 设置机器人在当前聊天对你的称呼 |
| `/模型` | `/model` | 管理员 / 白名单 | 查看或切换模型与推理等级（`/model global` 仅管理员） |
| `/推理` | `/effort`、`/等级` | 管理员 / 白名单 | 切换当前模型的推理等级 |
| `/新对话` | `/new`、`/reset` | 管理员 / 白名单 | 归档当前上下文并开启全新对话 |
| `/停止` | `/stop` | 管理员 / 白名单 | 立即终止当前正在执行的任务并清空排队消息 |
| `/撤回` | `/recall` | 仅管理员 | 撤回机器人 2 分钟内发出的上一条消息 |
| `/提醒` | — | 仅管理员 | 设定定时提醒（如 `/提醒 10分钟后 开会`） |

> 在 PowerShell 运行 `.\QQBot.exe setup-menu --apply` 可将私聊菜单与私聊/群聊指令面板一键同步到 QQ 开放平台（不带参数为预览，`--remove` 为移除）。

---

## MCP 客户端接入

运行以下命令即可打印本机 MCP 地址、Token 以及常见客户端（Claude Code、Cursor、Codex、Antigravity）的即用配置：

```powershell
.\QQBot.exe mcp
```

- **HTTP 端点（推荐）**：`http://127.0.0.1:18790/mcp?client=<客户端名称>`（仅限本机访问，需携带 `Authorization: Bearer <token>`，Token 位于 `data\mcp-token.txt` 或通过 `QQ_MCP_TOKEN` 指定）。Claude Code、Antigravity（`agy`）、Cursor、Codex 等均推荐直连 HTTP，不会额外拉起常驻子进程；DeepSeek 原生后端在创建会话时也会自动挂载该端点。
- **Stdio 模式（可选）**：支持以 `QQBot.exe mcp-stdio` 作为本地 stdio MCP 服务注册，适用于不支持 Streamable HTTP 的客户端。
- **自动挂载**：Gemini（`agy`）与 DeepSeek 后端无需手动配置。网关在启动常驻 `agy` 会话前会在 `~/.gemini/config/mcp_config.json` 中维护 `qq-bot` 服务（指向当前 `QQBot.exe mcp-stdio`），因此 Gemini 也能直接调用 `qq_bot_send_media` 等全部 QQ 工具；DeepSeek 则通过 ACP 自动挂载本机 HTTP MCP。

### 两种使用模式

1. **作为 QQ 工具集调用**：客户端可直接调用 `qq_bot_reply`、`qq_bot_send_media`、`qq_bot_send_card`、`qq_bot_list_chats`、`qq_bot_get_message`、`qq_bot_recall`、`qq_bot_schedule`、`qq_bot_group_admin`、`qq_bot_library`、`qq_bot_platform` 等工具。
2. **接管指定聊天**：在 QQ 发送 `/model client <名称>`，或由客户端调用 `qq_claim_chat` 锁定聊天；随后循环调用 `qq_wait_messages` 接收新消息并用 `qq_bot_reply` / `qq_bot_send_media` 回复，完成后调用 `qq_release_chat` 或在 QQ 发送 `/model default` 交还给网关。

> 如果希望 Gemini 路由的消息不自动拉起常驻 `agy`，而是统一转入手动收件箱由独立启动的 `agy` 处理，可在 `.env` 中设置 `QQ_AGY_MCP_CLIENT=agy`。

---

## 命令行与配置

### 常用 CLI 命令

在 `QQBot.exe` 所在目录的 PowerShell 中可直接执行：

```powershell
.\QQBot.exe start                # 前台启动网关并输出日志（Ctrl+C 停止）
.\QQBot.exe start --background   # 后台启动网关（崩溃后自动退避重启）
.\QQBot.exe stop                 # 停止运行中的网关
.\QQBot.exe restart              # 重启网关
.\QQBot.exe status               # 查看网关、QQ 连接、CLI 与 MCP 状态
.\QQBot.exe logs 50              # 查看最近 50 行网关日志
.\QQBot.exe test-connection      # 校验凭证、获取网关地址并测试 WebSocket 握手
.\QQBot.exe autostart on         # 开启开机自启（off 关闭，无参查询）
.\QQBot.exe setup-menu --apply   # 同步 QQ 官方私聊菜单与指令面板
.\QQBot.exe mcp                  # 打印 MCP 连接信息与客户端配置模板
.\QQBot.exe media --help         # 命令行操作共享媒体库（save/list/get/update/delete/send）
.\QQBot.exe platform --help      # 调用 QQ 开放平台扩展管理接口（面板/策略/事件/禁言等）
```

### 环境变量与 `.env`

配置加载优先级：**桌面端保存的加密凭证 > 进程环境变量 > `.env` 文件**。完整示例见 [`.env.example`](.env.example)，常用项如下：

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `QQ_APP_ID` / `QQ_APP_SECRET` | — | QQ 开放平台凭证（命令行/无头部署时使用） |
| `QQ_OWNER_OPENID` | — | 管理员 OpenID（限制敏感指令与私聊默认权限） |
| `ALLOWED_USERS` | 留空 | 私聊白名单：额外允许私聊的访客 OpenID（逗号分隔），留空时私聊只接受主人 |
| `GROUP_ALLOWED_USERS` | 留空 | 群聊功能白名单：允许在群里使用切换模型、画图、搜索等高级指令的成员 OpenID（逗号分隔）；普通群成员仍可聊天，敏感操作仍仅主人可用；与私聊白名单互不通用 |
| `ALLOWED_GROUPS` | 留空 | 额外放行的群 OpenID（逗号分隔） |
| `AGY_MODEL` | `claude-sonnet-high` | 全局默认模型 |
| `CLI_IDLE_MINUTES` / `CLI_MAX_RESIDENT` | `15` / `4` | 常驻 CLI 空闲回收分钟数与最大并发常驻数 |
| `AGY_TIMEOUT_SEC` / `CLAUDE_TIMEOUT_SEC` / `DSH_TIMEOUT_SEC` | `900` | 单轮回答超时时间（秒） |
| `AGY_BIN` / `CLAUDE_BIN` / `DSH_BIN` | 自动探测 | 自定义 `agy` / `claude` / `dsh` 可执行文件或入口脚本路径 |
| `DSH_PROVIDER` | 自动探测 | `deepseek-account` 只加载账号提供方，`deepseek-official` 只加载 API Key 提供方。留空时自动探测，优先使用账号提供方 |
| `QQ_MCP_PORT` / `QQ_MCP_TOKEN` | `18790` / 自动生成 | 本机管理与 MCP 端口（设为 `0` 关闭）及鉴权 Token |
| `QQ_GROUP_REPLY_LIMIT` | `5` | 群聊单条消息被动回复上限（管理员所在群可设为 `50`） |
| `QQ_STREAM_C2C` | `true` | 是否开启 Claude / DeepSeek 私聊流式输出 |
| `QQ_GROUP_CONTEXT` | `true` | 群聊是否收集未 `@机器人` 的近期聊天作为上下文背景 |
| `QQ_EVENT_TRANSPORT` | `websocket` | 事件接入方式：`websocket` 或 `webhook` |
| `QQ_WS_SHARDS` | `1` | WebSocket 分片数（`1`、`auto` 或具体数字） |
| `QQ_WEBHOOK_PORT` | `18791` | Webhook 本地监听端口 |

#### 使用 Webhook 模式（可选）

若希望改用 QQ 官方 Webhook 回调而非 WebSocket 长连接，在 `.env` 设置：

```env
QQ_EVENT_TRANSPORT=webhook
QQ_WEBHOOK_PORT=18791
```

在公网 HTTPS 反向代理上仅转发 `/qq/webhook` 到 `127.0.0.1:18791`（保留原始请求体与签名请求头），并在 QQ 开放平台填入该回调地址。以 Caddy 为例：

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

---

## 从源码构建与测试

### 构建依赖

- **Node.js 24+**（仅用于打包前端界面与运行自动化测试）
- **LLVM Clang + `llvm-rc`**
- **Windows SDK & MSVC 链接库**

### 构建与测试命令

```powershell
npm ci                        # 首次安装 UI 构建与测试依赖

native\build.cmd              # 打包 UI、编译 C 源码并覆盖根目录 QQBot.exe
native\build.cmd --dist       # 构建无调试符号的分发版 dist\QQBot.exe
native\build.cmd --test-only  # 仅编译到 native\out\QQBot.exe（供测试使用）

npm run typecheck             # TypeScript 类型检查（测试 + 界面）
npm run test:unit             # C 运行时 / JSON / 自更新单元测试
npm run test:c                # 端到端验收测试（模拟 QQ 服务器 + 临时数据目录）
npm run test:desktop          # WebView2 桌面端自动化测试（需先停止正在运行的实例）
```

### 目录结构

| 路径 | 说明 |
|---|---|
| `native/src/` | C11 网关、常驻进程调度、MCP 服务、Win32/WebView2 桌面宿主源码 |
| `native/build.cmd` | 一键构建脚本（嵌入前端资源并生成单文件 `QQBot.exe`） |
| `ui/src/` | TypeScript 桌面控制台源码（构建时经 `#embed` 编入可执行文件） |
| `tests/` | 单元测试、验收测试与桌面端测试 |
| `docs/REWRITE.md` | C + TypeScript 架构设计文档与模块说明 |
| `data/` | 运行时本地数据（加密凭证、会话数据库 `context.sqlite3`、媒体库、日志与状态文件） |

### 发布新版本

更新 [`native/src/version.h`](native/src/version.h) 中的 `QQBOT_RELEASE_VERSION` 与 [`native/app.rc`](native/app.rc) 中的版本字段，提交并推送匹配的 `vX.Y.Z` Git Tag，GitHub Actions（[`.github/workflows/release.yml`](.github/workflows/release.yml)）会自动构建、运行测试并发布 Windows x64 版 `QQBot.exe`。

---

## 第三方致谢

- Webhook Ed25519 验签基于静态链接的 [Monocypher 4.0.2](native/third_party/monocypher/LICENCE.md)。
- 桌面容器使用 Microsoft Edge WebView2 SDK。
