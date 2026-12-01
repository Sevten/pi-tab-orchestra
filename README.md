# pi-tab-orchestra（沿革：曾名 pi-project-switcher，2026-11-23 改名）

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
ln -s /path/to/pi-tab-orchestra ~/.pi/agent/extensions/pi-tab-orchestra

# 2. 始终在 tmux 里启动 pi（tab 功能的前提）
alias pi='tmux new-session -A -s pi-main pi'
```

然后直接用自然语言说：

> “去 /path/to/api 修一下登录 bug，修完汇报。”

agent 调 `tab_spawn` 派遣新 tab，本会话继续干别的；tab 修完的回复会作为卡片自动出现在你面前（不触发额外的 LLM 回合），问题会带提问编号（`@n`），你直接答 `@n <答复>` 即可送达该 tab（编号与 tmux 窗 id 无关）。随时 `/tab-board` 看全局，`/tabs` 切进 tab 亲自接管。

## 一个典型的工作流

```text
你（origin 会话）                    后台 tab（独立 pi 进程）
│ "去修登录 bug，修完汇报"        │
├── tab_spawn ──────────────────→  读代码、写测试、修 bug
│ 继续手头的重构，零打扰            │ 修完，回合收尾
│ ←── 卡片自动出现："修好了，commit abc123"
│ `/tab-board` 看全局 ──────────→  （或还在跑：看行内水位/轮次）
│ `@1 顺便补个 changelog` ──────→  收到追问，继续干
└── `/tabs` 切进去亲自接管           （或 `/handoff` 带简报切换）
```

## 核心特性

**派遣与自动回报** — `tab_spawn` 支持 clean（新任务）/ adopt（续旧会话）/ carry（带上下文分身）三种模式；投递零 LLM、原文直通用户、懒注入 origin 上下文，可带 `model`、`toolPolicy`（readonly / 白名单 / denyRules，机器强制任务边界）。

**确定性看板** — `tab_board` / `/tab-board`：每个 tab 一行（相位、轮次、运行龄、上下文水位），计数行 `待处置 N / 未读 M / ⚑ / 异常` 一眼看清；`--full` 展开全史，`label/status/q/debt` 组合筛选，`debtIds=true` 验收纯清单（每行 `deliveryId | kind | 主题行`，直接喂 tab_ack），`detail=true` 纯考古视图（回执三字段/任务书指针，待处置只留计数），零 LLM。label 过滤时本席行不出现。

**过程观察** — `tab_history` 拉 tab 的 session 文件（append-only，零协作前提，不打扰运行中的 tab）：对话/过程/分支四种视图，`q` 内容定位，`fromTurn` 增量游标续读。

**过程干预** — `tab_steer`（打断纠偏）/ `tab_message`（给空闲 tab 追加任务，持久下行队列）/ `tab_abort`（中止回合留窗）/ `tab_remodel`（供应商异常时原地换模型不丢记忆）/ `tab_close`（两档关闭，reason 审计入账）。

**紧急唤醒** — `tab_urgent`：tab 侧出事时直唤来源会话，仅四个封闭理由码（现场过期 / 半开的不可逆操作 / 窗口将关 / 数据在丢），机械节流防滥用。

**监督与处置** — watchdog 常驻只盯纯异常五信号（err-burst / provider-error / tool-void-burst / out-stuck / turn-hung），状态提醒类永不打扰、只上看板；err-burst 口径注：纪律闸拒绝（bash 预算闸次数/时间维 block，anomaly-signal-hygiene 2026-11-29）不构成异常、不计 failStreak——闸拦住→agent 按指引收尾是机制正常工作；`tab_ack` 投递处置台账（已交付/欠账/追问/放弃），死信与 GC 一条 `--void-stale` / `--gc-*` 收拾干净。

**默认全纳管** — 任何 tmux 里跑着的 pi 窗口都被自动认领进看板与工具面（来源标「自动」，约 15s 内，每拍至多 3 窗），无需 `/attach`；用户显式说「不让碰」的窗才例外：`/detach <tab>`（按 T 号或 label；临时/持久，进程不动）或 `PI_PPS_UNMANAGED_WINDOWS` env 持久排除（tmux 窗 id 形态——tmux 协议层自证）。非 pi 窗口（bash/vim 等）不在纳管范围。

**手动协作同样一等公民** — `/tabs` 手动开/切/关/排除，`/attach` 把被 `/detach` 的窗重新纳管（与 `/detach` 成对），`/handoff` 前台切换带机械交接简报、回来时自动出回执；`tab_reopen` 零注入重开旧会话供浏览。

### 纪律与边界

- **tab 形态是唯一形态**：无 tmux 即无 tab 功能，明确报错、不做进程内降级
- **投递不靠模型自觉**：投递是扩展在 `agent_settled` 钩子上的机械职责（零 LLM），tab 忘标 `kind` 也兜底为「结论」——原文永远直通用户，不丢弃、不延迟
- **默认全纳管，排除要显式**：pi 窗口自动进看板与工具面；`/detach` 或 `PI_PPS_UNMANAGED_WINDOWS` 显式排除的窗才不可管（`/attach` 可重新纳管）。硬的边界不变：用户前台窗口与自身窗口永不被关闭，`tab_close` 理由必填并审计入账
- **紧急唤醒是封闭通道**：`tab_urgent` 只收四个理由码、10 分钟节流、每 tab 每日 3 次封顶，每次唤醒必须事后交代事实
- **告警永不哄骗**：watchdog 只盯纯异常五信号并陈述事实，不处置、不生成内容；状态提醒一律上看板、不告警

### 附加信号（呈现面 = 邮件，非看板）

- **spawn-vanished（第六信号，2026-11-28 拍板）**：worker 出生即失踪检测——spawn 后在扩展
  session_start 完成前秒死（快照未建、任务书未消费）→ 五信号全无数据源，异常体系结构性不可见。
  判定：spawn 事件落账后 60s（`PI_PPS_WD_SPAWN_VANISHED_SEC` 可覆）**单点判定**（不轮询）：
  ctl 快照文件存在 ∨ downlink consume 事件落账，任一即静默撤销（零留痕）；皆无 → 触发。
  spawn 失败本身不进观察（没 spawn 成功就没有 vanished 可言）；手动开窗不观察。
  呈现：watchdog 邮件直达派遣方 PM 席（归心规则同补录四十），**不进看板异常面**（死窗无活窗
  行，邮件面是唯一干净出口）；事件落 `watchdog/events.json`（kind `spawn-vanished`），
  `watchdog_events` 可标 real/false-alarm。代码：`watchdog/spawn-vanished.ts`；
  五信号历史口径不变（不改为六信号），本节即其附加呈现面说明。

### 会话迁移与多项目

- `/switch-here <路径>`：当前会话**原地**迁到目标项目继续（不新开 tab、不换窗格）
- `/switch-project <路径>`：在别的项目开一个新 tab（或 picker 选旧会话 adopt）
- `migrate_sessions`：把历史会话文件迁入目标项目并修正头部（项目改名/目录合并用）

## 前提与注意

- pi 必须运行在 tmux 内，否则 tab 功能不可用（明确报错，无降级）
- 一个会话文件同时只能被一个 pi 进程打开（ownership 守门 + session 锁 fail-closed，重复派遣/双 claim 会被拒绝）
- **tab 寻址 = T 号 / label / 项目路径；tmux 窗 id（`@N`/`%N`）已彻底退役**（2026-12-01 拍板，承接 2026-11-29 拍板与 TAB-IDENTITY 规格）：所有工具的目标参数是 `tab`（T 号、label 精确/唯一前缀、或项目路径）；传窗 id/pane id 明确拒绝且回执带真身份（该窗现行 T 号 + label，fail-closed 迁移自 2026-11-29 绑定核验）。T 号绑定 sessionId 而非窗口：换窗保号、换会话作废；`/resume`、`/new` 换掉会话后旧引用不可信——机械探针核验窗内现行 session，绑定不符拒绝；看板序号列即 T 号，所见即所寻址
- 升级扩展后需重载 pi / 重启 `pi-web-sessiond`（长宿主进程的模块缓存不自动刷新；新版 watchdog 有版本自保，发现不一致会自停并提示）
- 依赖：tmux、全局安装的 pi

## 文档

- **架构与现状** → [docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md)（按子系统组织，以代码为真值）
- **设计决策与为什么** → [docs/DESIGN-final.md](../docs/DESIGN-final.md)
- **看板与事件口径** → [docs/BOARD-EVENTS-UNIFY.md](../docs/BOARD-EVENTS-UNIFY.md)、通信架构 → [docs/COMM-ARCH-V2.md](../docs/COMM-ARCH-V2.md)
- **完整使用手册** → docs/GUIDE.md（即将发布）

## 速查

| 工具 / 命令 | 一句话 |
|---|---|
| `tab_spawn` | 派遣新 tab（clean / adopt / carry，可钉模型与任务边界） |
| `route` / `go` | 带话切换（接力信封必填）/ 纯切现场（零投递）——同项目多窗只认管家正席（seat=pm），非正席窗看板标「·副席」 |
| `tab_message` | 给已有 tab 追加任务（不打断当前回合） |
| `tab_history` | 拉取 tab 的过程/对话/分支视图（零协作前提） |
| `tab_steer` / `tab_abort` | 打断纠偏 / 中止回合（进程留窗） |
| `tab_remodel` / `tab_urgent` | 原地换模型 / 封闭理由码紧急直唤 |
| `tab_board` / `/tab-board` | 确定性生命周期看板（同名同源） |
| `tab_ack` | 投递处置台账（活窗与离线皆可） |
| `tab_note` / `tab_reopen` | 自由笔记 / 零注入重开旧会话 |
| `/tabs` / `/detach` / `/attach` | 手动开关切换 / 排除纳管窗（进程不动）/ 重新纳管 |
| `/handoff` / `/handoff back` | 带简报切前台 / 回切自动出回执 |
| `/switch-here` / `/switch-project` | 原地迁项目 / 新项目开 tab |
| `watchdog_events` | 标注告警真伪，攒阈值校准数据 |

完整命令参考与配置项 → docs/GUIDE.md（即将发布）。

命名说明：`tab_spawn` 是派遣的正名——v2 收窄后它只派生新子 tab，不再"切换"当前会话；旧名 `switch_project`/`switch_project` 仅为 schema 兼容保留的废弃别名。`return_project`/`ask_user` 已退役：投递是扩展的机械职责，tab 结束回合即自动送达。

## origin 回合预算（软提醒）

指挥席（origin 席 / PM 席）会话内**非只读工具调用**每回合计数，第 3 次起在该次工具结果
尾部追加一行提醒（考虑 `tab_spawn` 派遣）——**只提醒，永不拦截**（硬拦截已退役）。
用户也能看见：状态栏常驻一行 `预算 N/3`（达阈带 `⚠`），达阈那一次另有一条通知。

- **计数口径 = 豁免制**：豁免 `read/grep/find/ls` 与本扩展自有工具（`tab_*`/`tab_ledger`/
  `list_*`/`route`/`go` 等），**未列出的工具一律计数**（含 bash/edit/write 与任何第三方
  扩展工具如 web_search/MCP）。
- **启用口径 = 席位**：origin 席与 registry 钉座 `seat=pm` 启用；纯 worker 席不启用
  （受 toolPolicy 约束）；无钉座老记录保守回退不启用。
- 配置优先级：env `PI_TAB_ORCHESTRA_ORIGIN_BUDGET`（JSON 整体覆盖）>
  项目级 `.pi/origin-budget.json` > 内置默认；字段：`enabled` / `softThreshold` /
  `exemptTools`。**显式关闭**：`{"enabled": false}`（文件或 env）。
- 老配置兼容：`longTools`（黑名单语义）按并集并入 `exemptTools`，不崩、不会变成全豁免；
  `hardThreshold` / `maxConsecutiveBlocks` 已退役，静默容忍忽略。
- watchdog 启用口径同此席位判据（PM 席也起 watchdog；纯 worker 席不起，tab 侧异常走
  errorWatcher 原路）。

### 违规治理双层（补录五十二）

软提醒是**回合内**信号（新回合计数清零）——实测 PM 席连吃提醒仍 16 次前台硬扛，根因之一是
「回合间失忆」。两层补上：

- **层 A 启动注入**：回合收尾把最终违规计数落盘 `STATE_ROOT/violation-state.json`；下一回合
  开工时若上一回合已达**升级档**（≥ 软阈值+2），session_start 注入一张 `tab-violation-recall`
  纪律回顾卡（不碰回合、不耗唤醒预算）。用户发话即失效：注入只说上回合的事。
  文件损坏/缺失/老格式 → 一律按零违规（不会阻塞开工）。
- **层 B 唤醒降级**：上一回合过升级档时，idle 看板唤醒照常发生，但尾巴由「请处置或继续」
  换成「本回合限派单/只读——如需长动作请后台跑或派 tab」，事件留痕
  `wake-gate reason=violation-gate:N`。**用户真实输入起的回合永不拦**；一次零违规回合计数清零、
  门自动抬起。

## 开发

```bash
npm test                          # 纯函数单测（node:test）
node scripts/e2e-tabs.ts          # 无模型 e2e：spawn/就绪/粘贴
npx tsx scripts/e2e-adopt.ts      # 无模型 e2e：默认全纳管（自动认领/detach/attach），隔离 tmux 场地
debug: PI_PPS_DEBUG=1             # 内部诊断输出到 stderr（默认静默）
```

### 冒烟脚本（`scripts/`，改产品口径时同单复跑）

两类：**零模型冒烟**（12 项，隔离 tmp 场地，不发模型、不需要 tmux——`npm run smoke` 跑这一批）
与**真机 e2e**（`e2e-*`、`smoke-qchannel-tui.mjs`，需 tmux，部分需真模型；按需手动）。
另有一项归类遗留 `smoke-reopen.ts`（`node --test` 形态，无 tmux、无模型，可单跑，待拍板归位）。

```bash
npm run smoke                     # 零模型冒烟全量（12 项，逐条记账，约 11~18s）
npx tsx scripts/run-smoke.ts smoke-counts smoke-board   # 只跑部分
node scripts/e2e-route.ts         # 真机 e2e（隔离 tmux socket，零模型）示例
```

`npm run smoke` 跑 `scripts/run-smoke.ts`：逐条串行，**退出码 0 且输出有结论标记**才算过
（哑绿=失败）；每脚本有断言下限（防悄悄删断言）；90s 超时整组杀；runner 注入
`PI_PPS_TEST=1` + 事件项目 `smoke-junk` + 兜底隔离 STATE_ROOT（`.tmp/`）。真机 e2e 层
（`e2e-*`、`smoke-qchannel-tui.mjs`）不进本入口，按需手动。

#### 各脚本覆盖什么 / 哪些需 tmux

**全部 12 项都不需要 tmux、不需要模型、不需要 pi 进程**——它们跑在隔离 tmp 场地
（`mkdtemp` + 兜底 `STATE_ROOT`）。tmux 只出现在夹具文本与假替身里（如
`smoke-board-zones` 手工构造 `OwnershipContext`、`smoke-downlink` 用 `fakeTmux`）。

| 脚本 | 守什么（变了就得同步改断言的面） |
|---|---|
| `smoke-17.ts` | 信封结构化（必需字段/缺字段留 —/截断标记）、§6 处置台账（入账→ack 五档→幂等→open item）、§8-4 系统通知入队 |
| `smoke-align.ts` | COMM-ARCH-V2 对齐：接收人列表、懒注入预算折叠、死信口径、`from=user` 作者标记 |
| `smoke-board.ts` | `tab_board` 工具路径 ≡ `/tab-board` 命令路径逐行一致（+ 非空渲染、缺 ownership 必生差异的否定对照） |
| `smoke-board-zones.ts` | 看板三区呈现（活窗区/挂账区/历史折叠）+ 存活核对行口径 |
| `smoke-counts.ts` | 注入面零改写（前缀字节不变、零 `context_edit`）、`turn_end` 边界、⚑ 计数真源 `countsLine` |
| `smoke-delivery.ts` | `agent_settled` → 机械投递全回路（三种 kind + 未分类兜底） |
| `smoke-downlink.ts` | 建窗与投递分离、任务书原样注入、取件恰好一次、队列按会话隔离、下行 TTL 收尾 |
| `smoke-guard20-coexist.ts` | 护栏 20 收窄 × 席位唯一（PM 与同仓活工人共存放行、PM 不放松、工人×工人互斥） |
| `smoke-origin-budget.ts` | origin 回合预算：无配置场地第 3 次长动作出软提醒且不拦截、老配置字段容忍忽略 |
| `smoke-retire.ts` | **退役≠移除**：三个退役面在**运行时注册表**里仍注册、description 即退役口径、`execute` 无投递副作用（体内零投递原语）、`--close` 保留、harvest 撤除、settle 接 |
| `smoke-seat-pm.ts` | SEAT-SINGLE-PM 路径 A：同项目活正席时拒开新管家席、`go` 切焦零下行 |
| `events-smoke.ts` | 事件日志与旧存储真机对照（`downlink`/`consume` 同 id 同序） |

**不在 `npm run smoke` 内**（需 tmux/真模型故按需手动，或属归类遗留）：

| 脚本 | 需要什么 |
|---|---|
| `e2e-tabs.ts` / `e2e-marker.ts` / `e2e-route.ts` | **tmux**（真起 pi TUI 验就绪/面包屑/路由），**零模型** |
| `e2e-adopt.ts` | **tmux**（默认全纳管：自动认领 / `/detach` / `/attach` 重新纳管 / 本席不认领），**零模型**；`/tmp` 隔离场地（临时 HOME + `PI_CODING_AGENT_DIR`） |
| `e2e-model.ts` / `e2e-handoff.ts` | tmux + **真模型**（要真跑一个模型回合验 `--model` 生效 / handoff 简报） |
| `smoke-qchannel-tui.mjs` | tmux + 两个真 pi 进程 + 真模型（提问→答复→@me 全链路） |
| `smoke-reopen.ts` | 无 tmux，但是 `node --test` 形态（可单跑；归类遗留待拍板） |

**改哪就跑**：动 `board/`、`domain/`、`delivery/`、`dispatch/`、`infra/`、`tools/`、`handlers.ts`、
`commands.ts` 或任一脚本 → 必跑 `npm run smoke`（纪律正本 `docs/ARCHITECTURE.md` §11）。

纪律（详见 `docs/ARCHITECTURE.md` §11）：

- 脚本断言写的是**产品现状**：产品口径变更（重构路径、解析口径、字段/入口退役）必须同单
  改脚本断言；断了无人复跑即「守卫自己坏了」（2026-11-17 体检：12 冒烟中 3 真坏）。
- 不许为了让脚本通过改产品代码；发现产品缺陷上报，不在脚本单里动手。
- 隔离场地是硬要求：`mkdtemp` + `PI_TAB_ORCHESTRA_STATE_ROOT`/台账目录指 tmp，禁写
  `~/.pi/agent/pi-tab-orchestra`。

全回路验证靠真实模型调用与实际使用。新会话的标签、投递记录、面包屑等状态存于 `~/.pi/agent/pi-tab-orchestra/`，格式变更向后兼容（老 tab 进程可能仍在跑）。

## License

MIT
