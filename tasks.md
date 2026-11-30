# 任务清单（对应 spec.md）

> 状态：已实施并验证。B2 因验收测试约束做了调整（见下）。

## 阶段 A：内存风险收口

- [x] A1 `console.c` 订阅队列限长
  - 变更：新增 `SUB_QUEUE_LIMIT 1000` / `SUB_RESYNC_AFTER 200`；`sub_trim` 优先丢弃最旧 `delta`；丢弃达阈值时由事件循环补发 `sessions`+`overview` 快照。
  - 结果：慢订阅者队列不再无界增长。
- [x] A2 `memberNicks` 上限
  - 变更：`state_commit` 调用新增的 `prune_object_cap(..., 2000)`，超限按插入序删除最早 20%。
  - 结果：state.json 不再随用户量单调变大。
- [x] A3 会话日志上限
  - 变更：`LOG_LIMIT 400 -> 200`，新增 `log_limit()` 支持 `QQ_CLI_LOG_LIMIT` 覆盖。
  - 结果：常驻会话日志占用从最坏约 38 MB 降到约 19 MB。

## 阶段 B：P0 性能

- [x] B1 `state_read` mtime/size 缓存
  - 变更：`g_stateCache` + mtime/size 命中返回 `jv_clone`；`state_commit` 写成功后同步缓存。
  - 结果：watcher 轮询不再每次都读文件+解析+normalize。
- [x] B2 SQLite 优化（方案调整）
  - 变更：保留每次操作 open/close（`history.test.ts` 会在运行中重命名 DB 文件，长连接会 EBUSY）；改为仅在文件不存在时执行 schema，并开启 `journal_mode=WAL`、`synchronous=NORMAL`。
  - 结果：去掉了每次消息的 3 条 DDL，WAL 降低写放大；重命名场景测试通过。
- [x] B3 合并发送链路的 state 写
  - 变更：新增 `record_sent_into(Jv*, ...)`；`send_once` 将 `sentLog` 与 `msgIdxMap` 合并为一次 `state_begin/commit`，`record_sent` 保留旧包装。
  - 结果：每条发出的消息少一次 state.json 全量读+写。

## 阶段 C：P1/P2

- [x] C1 watcher 轮询 700 ms → 1200 ms，并在 state.json mtime 与信号序号都未变时跳过读取（`host.c`）。
- [x] C2 进程树预建 `pid` / `parent` 排序索引，`walk` 由 O(n²) 降为 O(n log n)（`console.c`）。
- [x] C3 `.env` 合并结果按 mtime/size 缓存（`core.c` `load_env_files`）。
- [x] C4 `jv` 对象键索引：`len > 32` 时惰性建开放寻址哈希，结构性变更自动失效（`jv.h`/`jv.c`）。

## 通用验收

- [x] `npm run typecheck` 通过
- [x] `npm run test:c`：37 通过，4 个为**改动前已存在**的基线文本差异（Gemini/Neon 文案、缺少一条 `sys` 事件），已用改动前的 `QQBot.exe` 复现确认
- [x] `npm run test:unit` 全部通过（含 JSON 语义测试，覆盖 jv 索引改动）
- [x] `tests/acceptance/history.test.ts` 全部通过（含“归档失败保留上下文”重命名场景）
- [ ] `npm run test:desktop`：需要可见桌面窗口，本次被中止，未完成
- [ ] 内存曲线采样（0/10/20/30/60 分钟）：需要启动桌面程序长时间运行，未执行
