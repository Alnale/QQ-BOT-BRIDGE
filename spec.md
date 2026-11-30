# 性能与内存审查规格（QQ Bot / native C + TypeScript UI）

## 1. 目标与范围

- 目标：回答“当前性能是否还能优化、是否存在内存泄露”，并给出可落地的最小改动方案。
- 范围：`native/src/*.c`（rt / sessions / console / host / core / history / jv / fsx / net / mcp / library）与 `ui/src` 轮询逻辑。
- 非目标：不改架构、不换运行时、不重写 JSON 层；所有改动必须可独立回滚。

## 2. 审查结论（现状）

### 2.1 是否存在内存泄露

未发现“每轮/每条消息必然泄漏”的堆内存或句柄泄漏。引用计数、句柄关闭、线程句柄回收路径均已闭合：

- 会话引用计数 `sessions.c:258-274, 645-650, 665-676`：live 列表 1 + 3 个 IO 线程 + 调用方，全部 `session_unref` 收口；`KEEP_EXITED=8` 修剪。
- 线程句柄 `rt.c:57-71`：`CreateThread` 后立即 `CloseHandle`；任务结束 `tmp_reset()` 释放线程本地 arena。
- HTTP 连接 `net.c:559-594`：每连接释放 req 字段并关闭 socket。
- MCP 客户端/会话 `mcp.c:728-747`：`MAX_QUEUE=200`，1 小时过期回收。
- 订阅者 `console.c:449-501`：发送失败即摘除并释放队列。
- UI 侧 `g_stateJson` 在 `host.c:1022-1027` 每次替换前 `free`。

存在 3 个**有界但有风险**的增长点，需要实测确认是否造成长期上涨：

| 编号 | 位置 | 现象 | 上限 | 风险 |
|---|---|---|---|---|
| M1 | `console.c:38-45` `sub_send` / `broadcast` | 每个订阅者独立队列，每个事件 `jv_clone` 一份；队列无长度上限 | 无 | 慢客户端 / UI 线程阻塞时无界增长（最像“泄露”的点） |
| M2 | `sessions.c:280-291` `add_log` | 每会话日志 400 条 × 单条 ≤8000 字符 | ≈3.2 MB/会话；4 常驻 + 8 历史 ≈38 MB | 常驻占用偏高，非泄露 |
| M3 | `core.c:642`、`gateway.c:602` `memberNicks` | 全局 `senderId -> 昵称`，永不修剪 | 无 | state.json 随用户量单调变大（慢增长） |

其余缓冲均有硬上限：单轮流式 16 MiB（`sessions.c:380,394`）、stdout 行缓冲 16 MiB 且有 1 MiB 空闲回收（`sessions.c:549,568`）、WebSocket 帧 16 MiB（`net.c:256`）、服务端 body 64 MiB/2 MiB（`net.c:416`）。

### 2.2 性能热点（按收益排序）

| 优先级 | 位置 | 问题 | 影响 |
|---|---|---|---|
| P0 | `host.c:147-161` + `core.c:673-677` | watcher 每 700 ms 调 `state_read()`：读文件 + 全量 JSON 解析 + `normalize_state` 深拷贝（当前 state.json ≈39 KB） | 持续 CPU/分配抖动，UI 每次 overview/chats 同样全量解析 |
| P0 | `history.c:13-27, 70-77, 214-218` | 每次读写都 `sqlite3_open` + 执行 3 条 `CREATE TABLE/INDEX IF NOT EXISTS` + `close`；未开 WAL | 每条消息 2~3 次，磁盘与解析开销放大 |
| P0 | `core.c:681-730`、`880-887`、`1007-1029` | state.json / reply-ledger.json / outbox.json 全量读+写+文件锁；一条消息链路里多次 | 每条消息 I/O 放大、锁竞争 |
| P1 | `console.c:244-262` `walk` + `sessions_with_stats` | 进程快照后对每个 pid 线性扫描全表，且递归全表匹配 → O(n²) | `/api/sessions` 每次 4 s 轮询成本随系统进程数增长 |
| P1 | `rt.c:57-71` + `core.c:1970-1985` | 每个任务一个线程；每个 C2C 流式 delta 触发一个 1.2 s 定时线程 | 线程创建/销毁频繁，GIL 唤醒多 |
| P1 | `core.c:103-133, 169-200` | `config_load()` 每次读两份 .env 并解析 | 每条消息多次调用 |
| P2 | `jv.c:81-86` | 对象 key 线性 `strcmp` 查找 | chats/inbox 等大对象上 O(n) |
| P2 | `core.c:155-211` `chats_view` | 每个 chat 遍历全部 sessions | O(chats × sessions)，50 条截断缓解 |

### 2.3 已确认无需处理

- `rt.c` 的 GIL/SRW 锁与 `rt_wait` 条件变量用法正确（`rt_wait` 原子释放/重取）。
- 定时器线程数量固定（cli-sweep 30 s、config-watch 3 s、schedules、mcp-idle、claude-nudges），不随消息增长。
- UI 轮询为 4 s / 8 s / 10 s，且 `document.hidden` 时跳过，无压力。
- 图片/媒体文件已按 80 个修剪（`core.c:2060-2089`）。

## 3. 方案（最小改动，按阶段）

### 阶段 A：内存风险收口（低风险，先做）

1. `console.c` 订阅队列限长
   - `sub_send` 入队后若 `s->queue->len > 1000`，丢弃最旧的 `delta` 事件（保留 `sessions`/`overview`/`gwlog`），连续丢弃时给该订阅者发一条 `sessions` 全量快照并清空其后 delta。
   - 不改动 EventSink 接口；仅改 `sub_send`。

2. `memberNicks` 修剪
   - 在 `state_commit`（`core.c:715`）中调用 `prune_by_age` 的思路不适用（无时间戳），改为：上限 2000 条，超出时删除最早插入的前 20%（JSON 对象保持插入序）。
   - 新增静态函数 `prune_object_cap(Jv*, size_t)`，仅对 `memberNicks` 使用。

3. 会话日志上限下调
   - `sessions.c:11` `LOG_LIMIT 400 -> 200`；保持 8000 字符单条限制。预留开关 `QQ_CLI_LOG_LIMIT` 便于回归。

### 阶段 B：P0 性能优化

4. `state_read` 增加 mtime/size 缓存
   - 新增进程内 `static Jv *g_stateCache; static int64_t g_stateMtime; static int64_t g_stateSize;`
   - `state_read()` 先 `file_mtime_ms` + `file_size`，与缓存一致则返回 `jv_clone(g_stateCache)`（调用方语义不变：仍拥有返回值）。
   - `state_commit()` 写成功后更新缓存（或直接失效置 NULL，简单安全）。
   - 线程安全：在 GIL 下调用，无需额外锁。

5. SQLite 优化（实施时调整）
   - 原方案为进程级长连接；但 `tests/acceptance/history.test.ts` 会在进程运行时重命名 `context.sqlite3`，长连接会持有文件句柄导致 EBUSY。
   - 最终实现：保留每次操作 open/close，仅在文件不存在时执行建表语句（去掉每条消息的 3 条 DDL），并开启 `PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;`。

6. 合并每次发送的 state 写
   - `core.c:1471-1516` `send_once`：`record_sent` 与 `msgIdxMap` 写入合并为一次 `state_begin/commit`（把 `record_sent` 改为接收已打开 state 的内部函数 `record_sent_into(Jv*, ...)`）。
   - 不改 `record_sent` 的公开语义，保留旧包装。

### 阶段 C：P1/P2（可选，单独批准）

7. watcher 轮询 700 ms → 1200 ms，并在 `state.json` mtime 未变时跳过 `state_read`。
8. `console.c` `walk` 预建 `parent -> children` 索引（一次 O(n)，替换 O(n²)）。
9. `config_load` 增加 mtime 缓存。
10. `jv` 对象键查找：仅当 `len > 32` 时建立临时哈希；小对象保持线性。

## 4. 验证

必须全部通过：

1. `npm run typecheck` — 通过
2. `npm run test:c` — 37 通过；4 个失败为**改动前已存在**的基线文案差异（Gemini/Neon 残留、少一条 `sys` 事件），已用改动前二进制复现
3. `npm run test:unit` — 通过
4. `npm run test:desktop` — 需可见桌面窗口，本次未完成
5. 手动内存观察（关键验收）：
   - 启动 `QQBot.exe`，记录 0/10/20/30/60 分钟 `WorkingSet64`、`PrivateMemorySize64`、`HandleCount`、`Threads.Count`。
   - 空闲状态下曲线应进入平台期（±10% 波动），`HandleCount` 与线程数不得单调上升。
   - 连续发送 50 条消息后再静置 10 分钟，WorkingSet 应回落接近基线。
6. 压测订阅队列：临时把 `sub_send` 上限调为 10 并在 UI 中断开后恢复，确认进程不增长。

## 5. 风险与回滚

- 改动集中在 `console.c`、`sessions.c`、`core.c`、`history.c`，均为函数级最小修改。
- 每阶段独立提交；任一阶段测试失败即回滚该阶段。
- SQLite 复用连接需重点回归：并发写、进程退出时 `sqlite3_close`（`atexit` 或 `gateway_bot_stop`）。

## 6. 待批准决策

1. 是否执行阶段 A（内存风险收口）？
2. 是否执行阶段 B（P0 性能）？
3. 阶段 C 是否纳入本次？
