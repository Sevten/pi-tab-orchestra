# pi-project-switcher

在一个 tmux 窗口集里管理多个 pi 进程（tab）：手动开/切/关，或让 Agent 把任务派遣到后台 tab，完成后自动汇报回来。设计正本与实施路线见项目枢纽 `/opt/workspace/projects/pi-project-switcher/docs/DESIGN-final.md`（最终产品形态、架构、已实现状态、Phase 0–8 分阶段方案，自包含）；同目录其余 DESIGN*.md 为各版本设计存档。

## 安装

```bash
# 1. 扩展用户级安装（tab 里的 pi 也靠它收契约、发报告）
ln -s /path/to/pi-project-switcher ~/.pi/agent/extensions/pi-project-switcher

# 2. 始终在 tmux 里启动 pi（tab 功能的前提）
alias pi='tmux new-session -A -s pi-main pi'
```

## 手动使用（裸操作，不注入任何东西）

| 命令 | 作用 |
|---|---|
| `/tabs` | 列出所有 tab：focus 切换焦点 / swap 交换前后台 / close 关闭 / new 新开。手动启动的 pi 窗口也会列出（标注 unmanaged），可 focus，不可 swap/close；attached 条目可 focus / detach |
| `/attach <windowId>` | 把手动开的 unmanaged pi 窗口纳入管理（用户显式授权）：之后 tab_steer/tab_abort/tab_history 对它可用（swap/close 仍不授权，窗口处置仍归你）。撤销：/tabs 里 detach，或窗口关闭后记录自动清除 |
| `/handoff <tab>` | 前台切换带交接：机械生成交接简报（台账目标与现状 + 最后回复摘要，预览后可补一段用户偏好/约束）经 [handoff from dispatcher] 标注注入目标 tab，记 sinceTurn 检查点，再 swap 槽位切过去。歧义（多个候选）会弹选择，windowId 显式兜底。模型侧对应工具 `tab_handoff`（userNotes 即简报里的用户偏好节） |
| `/handoff back` | 切回回执：从交接点（sinceTurn+1）机械增量压缩目标 tab 的 tab_history（不依赖 tab 自述），出完即弃；合并时间线不做（T2 课题） |
| `/switch-project <路径>` | 在别的项目开一个新 tab（落地即等待你输入） |
| `/switch-project` | picker：当前项目的旧会话 adopt 成 tab，或去别的项目开新 tab |
| `/switch-here <路径>` | 把当前会话迁到目标项目并**原地切换**：不新开 tab、不退出 pi，保持 tmux 窗口布局 |
| `/return-project [--close]` | （在 tab 里）给派遣来源发一份报告；`--close` 发完退出 |
| `/tab-board [--all]` | 确定性 tab 生命周期看板（派遣/回执/自退）：与工具 `tab_board` 同名同源；`--all` 全史不折叠。`/board` 为废弃别名（同 handler，逐行一致，将移除） |
| `/quit` | pi 原生命令，退出即关闭本 tab |

切走后原 tab 继续输出，随时 `/tabs` 切回去看。

## 让 Agent 派遣（自动任务）

直接用自然语言说，模型会调工具：

> "去 /path/to/api 修一下登录 bug，修完汇报" → `switch_project`（clean 模式 + briefing + 契约）
>
> "继续 api 项目上次那个会话" → `list_sessions` 找到目标 → `switch_project` adopt

派遣后：

- 本会话**零打扰**，继续手头工作；同回合还能再派别的 tab（上限 8 个）
- tab 完成后调 `return_project`，报告自动以 follow-up 消息出现在本会话（几秒内）
- `/tabs` 随时切进 tab 接管对话——接管后它就是个普通 pi 会话

## 契约（自动汇报的规则）

派遣消息末尾会拼一份契约（B3 收编 2026-11-08：统一 return 契约，stay 分支已删除），tab 据此行事：

- **return**（唯一契约）：完成/受阻/超范围时必须 `return_project`，报告含结果、改动文件、commit、遗留项；报告经邮箱搭便车回投 origin，不占 tab 回合。

## 过程观察（tab_history，拉取不打扰）

读 tab 的 session 文件（append-only，零协作前提），四种视图：

```
tab_history({windowId, view})                    # summary：最后一条 assistant 回复（默认）
tab_history({windowId, view: "messages", ...})   # 对话级：user/assistant 文本
tab_history({windowId, view: "full", ...})       # 过程级：含工具调用与结果摘要
tab_history({windowId, view: "tree"})            # 分支地图：/tree 分叉出的各条线
```

- 轮次 = 所读路径上的顶层 user 消息，从 1 起（轮号是机器坐标：footer 报告 `totalRounds` 与增量游标"下次 fromTurn=N+1 携带 branchLeaf"，照抄即可）；`fromTurn/toTurn` 范围查询（含两端），`tail` 只留最新 N 轮（默认 20）；
- 内容找位置用 `q`（仅 messages/full）：只留命中轮并报命中数，如 `q: "Error"` 定位报错上下文；
- 会话里 `/tree` 分叉过：`view: "tree"` 列出全部分支（轮数/末条摘要/分叉点），`branchLeaf` 选定任意分支回放；
- 结果尾部报 `totalRounds` 和增量游标（下次 `fromTurn: N+1` 携带同一 `branchLeaf`）；
- 三级截断预算兜底（单行 500 字符 / 单轮 500 行 20KB / 全局 2000 行 50KB），截断必标注，token 开销可预期。

## 过程干预（tab_steer / tab_abort / tab_remodel，ctl socket）

tab 侧扩展启动即在 `~/.pi/agent/pi-project-switcher/ctl/<sessionId>.sock` 开 unix socket（协议对齐 pi RPC 的子集），origin 侧两个工具经它干预：

```bash
tab_steer({windowId, message})   # 打断当前回合注入纠偏消息（自动加 [steer from dispatcher] 前缀）
tab_abort({windowId})            # 中止当前回合与积压消息；进程与窗口不动（abort ≠ close）
tab_remodel({windowId, model})   # 运行时换当前会话模型（补录五：供应商额度/限流异常时原地换家，不丢会话记忆）
tab_close({windowId, reason})    # 关闭受管 tab 的窗口（两档：已交付/idle 优雅 /quit；force 直接 kill）
```

- 只对受管 tab（registry 有账）开放——看免费，管凭身份；socket 目录 0700，本机同用户即边界；
- `tab_remodel` 走 tab 扩展侧现成 pi API（目录解析 + setModel，只改当前会话、不动新会话默认）；名字查无或 provider 未配认证如实报错；与 dispatch `model` 参数（事前钉模型）互补；
- `tab_close` 红线：用户前台窗口与本会话自身窗口拒绝关闭，手动 tab 归 `/tabs`；reason 必填并审计入台账（portfolio 时间线呈现）；强制关闭运行中 tab 时未竟任务转挂账；
- `tab_board({all?, detail?})` 与 `/tab-board` 命令同名同源（2026-11-08 看板单一口径收敛；原 tab_status 已退役；/board 为废弃别名）：输出与 /tab-board、活看板卡同一来源（collectRecords+renderBoard），补录十一（2026-11-08）起统一表格化：一行表头 `名称(项目) | 相位 | 轮次 | 运行龄 | 上下文水位 | 最近工具 | 模型 | 来源 | 要点`，缺值填 —，已结束行照排轮次/龄/ctx%，来源只分 派遣/自有 两值，要点单行 ≤60 字，计数行 `待答 N` 取代 ⚑N、图例取消，句子式占位（「无。另述…」）亦沉底（原 label·相位·… 点列格式废弃）；`all`=全史不折叠、`detail`=回执三字段全文；自发会话（reopen/手工 pi，近窗内有快照）以在跑行兜底呈现；
- input 侧看板投影已撤除（补录十一追加拍板）：每次输入不再 ui.notify 统计行/在跑行（与门铃计数行、拉取式看板职责重叠），PI_PPS_INPUT_BOARD env 一并废弃；
- 打不通 = tab 不在控制面，如实报错（无旧版兼容负担）。

## 派遣硬约束 toolPolicy（P6）

派遣时可声明机器强制的任务边界（随任务书交给 tab，tab 侧 tool_call 事件拦截，越界 block 并把 reason 回给模型）：

```
switch_project({..., toolPolicy: { readonly: true }})                    # 只读派遣
switch_project({..., toolPolicy: { allow: ["bash"] }})                   # 白名单
switch_project({..., toolPolicy: { denyRules: [{tool:"bash", pattern:"rm -rf"}] }})  # 禁危险命令
```

- 组合语义（最严者赢）：denyRules 一票否决 → allow 白名单优先于 readonly → 缺省不受限；
- readonly 白名单：read/grep/find/ls + 只读观察工具 + return_project（硬豁免，blocked 也要能回报）；**不含 bash**——要 bash 显式 allow；
- **回合归属制**：真人接管打字（interactive）触发的回合不受限；origin 注入指令（steer/kickoff）触发的回合受限——同会话内接管/交还零仪式双向切换；
- 边界写进任务书（模型知情，被拦即懂换路）；同回合第 3 次 block 起提示模型收束；
- 策略与面包屑同存 session（/resume 仍生效）；快照透出 policy 摘要，tab_board 可见。

## tab 模型选择（§3.3.7）

派遣时可指定 tab 进程用的模型；未指定时可用 env 设场地默认：

```
switch_project({..., model: "deepseek-flash"})          # 支持 id / "provider/id" / glob / "id:thinking"
# 或：origin 进程 env PI_PROJECT_SWITCHER_MODEL=deepseek-flash   # 所有未显式指定 model 的派遣
```

- 机制：spawn 时追加 `pi --model <spec>` CLI 参数（adopt/carry 同路径）；
- 无效模型名：派遣前经 `pi --list-models` 预检，零命中即报错拒绝（不降级——降级会留死窗口）；
- 未配置也不传：pi 自身默认，行为不变。

## origin 回合预算（场地开关）

对 origin 自己“该派没派”的机械兜底：同一回合内统计长动作工具调用（默认 bash/edit/write，轻只读不计），软阈值（默认 3）在该次工具结果尾部附提醒（考虑 switch_project 派遣），硬阈值（默认 6）block 并提示派遣或向用户说明；同回合连续被拦 3 次自动放行并如实提示（防死锁）。回合边界同 P6（新输入即新回合，计数清零）。

启用是场地级的，不配不开：项目目录放 `.pi/origin-budget.json`（如 `{"softThreshold":3,"hardThreshold":6}`，字段均可缺省），或用 env `PI_PROJECT_SWITCHER_ORIGIN_BUDGET`（JSON，整体覆盖文件）。被派遣的 tab 不启用（tab 受 toolPolicy 约束）。

## 问答直通（tab ⇄ 用户，零 token）

被派遣的 tab 缺事实/要决策时，调 `ask_user` 工具把问题投到管家会话，不必为此 return：

- **tab 侧**：问题经 mailbox 投递（durable，管家不在也能等），工具立即返回并提示"先结束本回合或继续不依赖答案的工作"；答案稍后以 `[steer from dispatcher]` 消息回到 tab 会话。
- **管家侧**：问题以卡片出现在对话流（`@N` 编号 + tab 标识），**不触发管家 LLM 回合**；状态栏常显挂起问题（"下一条 → @1 api-abc · @me 留给管家"）。问题不过期、不丢失（pi 重启 / /resume 后从会话卡片自动重建挂起状态）。
- **回答路由**（仅真人输入，扩展注入的消息永不拦截）：有多条挂起时，普通输入默认回答**最新一条**；`@N <内容>` 回指定条；只输入 `@N` 仅切换默认目标；`@me <内容>` 剥前缀留给管家 LLM；无挂起问题时完全放行。送达成功在对话流回一张"已送达 @N"回执卡片，全程零 token；tab 打不通时回执"送达失败"且问题仍挂起，可直接重发。
- tab 侧的 `ask_user` 与 `return_project` 同属硬豁免（readonly 派遣也拦不住——缺事实也得能问人）；return/stay 契约文案已改为"缺事实先 ask_user"。
- 测试：`npm test`（含 extension-wiring 集成测试）；真机全链路冒烟：`node scripts/smoke-qchannel-tui.mjs`（双真 pi + tmux，需已配模型）。

## tab 空闲计时自杀（回报后自动退出）

语义 = "回报验收后一段时间无追问再关"（DESIGN-final §3.3.3 ④）：`return_project` 之后（及此后每次收到 steer/注入消息后）启动空闲计时器，期间任何消息/回合活动即重置；到期未动则给自己所在 tmux 窗口发 `/quit`，退出前先给 origin mailbox 投一封 tombstone 邮件（含 sessionId 与退出时间）——管家侧以零 token 卡片呈现，并顺手清掉该 tab 的挂起问题。仅被派遣的 tab 装表，return 才启动；`/return-project --close` 立即退出仍保留。

配置（就近优先，`0` = 禁用，默认 30 分钟）：env `PI_PROJECT_SWITCHER_TAB_IDLE_MINUTES` > tab 项目目录 `.pi/tab-idle.json` `{"idleTimeoutMinutes": N}`。tab 状态栏会显示剩余倒计时。

邮箱目录/轮询间隔可用 env `PI_PROJECT_SWITCHER_MAILBOX` / `PI_PROJECT_SWITCHER_MAILBOX_INTERVAL_MS` 整体覆盖（场地隔离/测试用）。

## watchdog（P9：tab 异常看门狗，扩展常驻）

非派遣会话（origin 侧）启动即常驻扫描台账（board）+ 状态快照，确定性判定 6 种异常信号：unanswered-question（未答 ask_user 超时）、silent（活动相位事件静默）、long-command（单命令超长）、overdue（超时未回执）、silent-idle（干完活在发呆不 return）、err-burst（连续工具失败）。告警经 mailbox 以 `[watchdog]` followUp 唤醒对应 origin（零 LLM，只陈述事实不处置）。

扫描集身份过滤（2026-11-08 噪声修复）：只有「registry 内派遣中 ∧ 对应相位」的 tab 进扫描——silent-idle/overdue 只在台账 running 相位判；已回执/已自退/自发会话根本不进扫描集（也不打「no dispatch breadcrumb」行）；origin 地址由 registry 直接供出，不再逐会话文件反查面包屑。台账相位由邮箱回执/自退即时强同步（不等 ticker 下一轮）。

节流：per-signal 冷却（默认 60min）+ 全局最小唤醒间隔（5min）+ `~/.pi/agent/pi-project-switcher/watchdog.json` `{"enabled": false}` 一键关（tick 即时生效）。阈值优先级：env `PI_PPS_WD_*` > watchdog.json > 默认。

阈值反馈闭环：每次告警落 `watchdog/events.json`（邮件行内带 event id）；用 `watchdog_events` 工具把每条标注为 `real`（真问题）或 `false-alarm`（虚惊），攒阈值校准数据。取舍：pi 未运行时 watchdog 不工作（知情接受，下个会话首扫补报）。

## 注意

- pi 必须运行在 tmux 内，否则 tab 功能不可用（会明确报错，无降级）
- 一个会话文件同时只能被一个 tab 打开（重复派遣会被拒绝并提示聚焦已有 tab）
- 依赖：tmux、全局安装 pi；tab 内 pi 需能读到本扩展（上面的用户级安装即满足）
