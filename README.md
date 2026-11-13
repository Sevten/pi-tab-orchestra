# pi-project-switcher

一个 pi 扩展：把多个 pi 进程当作 tmux 窗口里的 tab 来编排——agent 可以把任务派遣到后台 tab，tab 完成后自动回报，全程可监控、可干预。让一个会话同时推进多件事，而不丢监督。

## 为什么需要

| 痛点 | 解法 |
|---|---|
| 一个会话只能干一件事，改 A 等构建时干瞪眼 | `tab_spawn` 把任务派给后台 tab（独立 pi 进程），本会话零打扰继续手头工作 |
| 后台任务跑着跑着就失联：不知道进展、不知道死没死 | 投递是扩展的机械职责——tab 每回合收尾自动把回复投回来源会话，确定性看板随时看全局 |
| 后台跑偏了只能等它跑完再看 | `tab_steer` 打断纠偏、`tab_abort` 中止、`tab_remodel` 原地换模型、`tab_urgent` 紧急直唤来源 |

## 快速开始

```bash
# 1. 用户级安装（tab 里的 pi 也靠它收契约、发报告）
ln -s /path/to/pi-project-switcher ~/.pi/agent/extensions/pi-project-switcher

# 2. 始终在 tmux 里启动 pi（tab 功能的前提）
alias pi='tmux new-session -A -s pi-main pi'
```

然后直接用自然语言说：

> “去 /path/to/api 修一下登录 bug，修完汇报。”

agent 调 `tab_spawn` 派遣新 tab，本会话继续干别的；tab 修完的回复会作为卡片自动出现在你面前（不触发额外的 LLM 回合），问题会标 `@N` 等你直接答 `@N <答复>`。随时 `/tab-board` 看全局，`/tabs` 切进 tab 亲自接管。

## 核心特性

**派遣与自动回报** — `tab_spawn` 支持 clean（新任务）/ adopt（续旧会话）/ carry（带上下文分身）三种模式；投递零 LLM、原文直通用户、懒注入 origin 上下文，可带 `model`、`toolPolicy`（readonly / 白名单 / denyRules，机器强制任务边界）。

**确定性看板** — `tab_board` / `/tab-board`：每个 tab 一行（相位、轮次、运行龄、上下文水位），计数行 `待处置 N / 未读 M / ⚑ / 异常` 一眼看清；`--full` 展开全史，`label/status/q/debt` 组合筛选，零 LLM。

**过程观察** — `tab_history` 拉 tab 的 session 文件（append-only，零协作前提，不打扰运行中的 tab）：对话/过程/分支四种视图，`q` 内容定位，`fromTurn` 增量游标续读。

**过程干预** — `tab_steer`（打断纠偏）/ `tab_message`（给空闲 tab 追加任务，持久下行队列）/ `tab_abort`（中止回合留窗）/ `tab_remodel`（供应商异常时原地换模型不丢记忆）/ `tab_close`（两档关闭，reason 审计入账）。

**紧急唤醒** — `tab_urgent`：tab 侧出事时直唤来源会话，仅四个封闭理由码（现场过期 / 半开的不可逆操作 / 窗口将关 / 数据在丢），机械节流防滥用。

**监督与处置** — watchdog 常驻只盯纯异常五信号（err-burst / provider-error / tool-void-burst / out-stuck / turn-hung），状态提醒类永不打扰、只上看板；`tab_ack` 投递处置台账（已交付/欠账/追问/放弃），死信与 GC 一条 `--void-stale` / `--gc-*` 收拾干净。

**手动协作同样一等公民** — `/tabs` 手动开/切/关，`/attach` 纳管手动窗口，`/handoff` 前台切换带机械交接简报、回来时自动出回执；`tab_reopen` 零注入重开旧会话供浏览。

## 前提与注意

- pi 必须运行在 tmux 内，否则 tab 功能不可用（明确报错，无降级）
- 一个会话文件同时只能被一个 pi 进程打开（ownership 守门，重复派遣会被拒绝）
- 升级扩展后需重载 pi / 重启 `pi-web-sessiond`（长宿主进程的模块缓存不自动刷新；新版 watchdog 有版本自保，发现不一致会自停并提示）
- 依赖：tmux、全局安装的 pi

## 文档

- **架构与现状** → [docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md)（按子系统组织，以代码为真值）
- **设计决策与为什么** → [docs/DESIGN-final.md](../docs/DESIGN-final.md)
- **看板与事件口径** → [docs/BOARD-EVENTS-UNIFY.md](../docs/BOARD-EVENTS-UNIFY.md)、通信架构 → [docs/COMM-ARCH-V2.md](../docs/COMM-ARCH-V2.md)
- **完整使用手册** → docs/GUIDE.md（即将发布）

## 开发

```bash
npm test          # 纯函数单测（node:test）
scripts/e2e-tabs.ts / e2e-marker.ts   # 无模型 tmux 行为 e2e
```

## License

MIT
