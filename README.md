# pi-project-switcher

在一个 tmux 窗口集里管理多个 pi 进程（tab）：手动开/切/关，或让 Agent 把任务派遣到后台 tab，完成后自动汇报回来。设计正本与实施路线见项目枢纽 `/opt/workspace/projects/pi-project-switcher/docs/DESIGN-final.md`（最终产品形态、架构、已实现状态、Phase 0–8 分阶段方案，自包含）；同目录其余 DESIGN*.md 为各版本设计存档。

> **时效声明（2026-11-11）**：本 README 早于看板事件统一改造（BOARD-EVENTS-UNIFY），下文「邮件直通与路由」「watchdog」「tab 空闲计时自杀」「tab_board 列结构」等节为旧口径；看板记号同日改为人话（待处置 N / 未读 M，出 N 仅 `--full`，头部带一行图例）（拉模式后普通回执不渲染不注入；watchdog 规则集/页脚/idle 默认值已演进）；现行口径以 `docs/BOARD-EVENTS-UNIFY.md` 与 `docs/COMM-ARCH-V2.md` 为准，本文按节逐步收敛中。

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
| `/tab-board [--full]` | 确定性 tab 生命周期看板（派遣/回执/自退）：与工具 `tab_board` 同名同源；默认 = 活跃+欠账+未读+「已退历史 N 单」计数行，`--full` 逐行全史（唯一历史开关）。`--all` 与 `/board` 均为废弃别名（等价，将移除） |
| `/quit` | pi 原生命令，退出即关闭本 tab |

切走后原 tab 继续输出，随时 `/tabs` 切回去看。

## 让 Agent 派遣（自动任务）

直接用自然语言说，模型会调工具：

> "去 /path/to/api 修一下登录 bug，修完汇报" → `tab_spawn`（clean 模式 + briefing + 契约）
>
> "继续 api 项目上次那个会话" → `list_sessions` 找到目标 → `tab_spawn` adopt

> 命名（DESIGN-final 补录十四）：`tab_spawn` 是正名——v2 收窄后它只派生新子 tab（建窗+登记父子面包屑，任务书走下行消息），不再"切换"当前会话，与 tab_reopen/tab_close 同族；`switch_project` 保留一个版本为废弃别名（同 handler、同参数，将移除）。

派遣后：

- 本会话**零打扰**，继续手头工作；同回合还能再派别的 tab（上限 8 个）
- tab 每回合收尾（agent_settled）扩展**自动投递**其最后一条正文到本会话：直通卡片呈现给用户（kind: 结论/提问/中间叙述，忘标兜底结论+未分类），原文不占管家上下文，下次用户发消息时才懒注入（补录十三 通信架构 v2）
- `/tabs` 随时切进 tab 接管对话——接管后它就是个普通 pi 会话

## 契约（自动投递的规则）

派遣消息末尾会拼一份契约（补录十三 通信架构 v2：**投递是扩展的机械职责**——tab 每回合收尾，agent_settled 钩子零 LLM 打包最后一条正式回复为信封投邮箱；`return_project`/`ask_user`/origin 侧机械收割全部退役，工具仅存 schema 兼容期顾问文案），tab 据此行事：

- **kind 标记**（可选）：最终消息带一行 `kind: 结论|提问|中间叙述`（全半角冒号皆收）；忘标兜底按「结论」处理并标「未分类」。所有投递直通用户原文，错标零损失，禁止丢弃或延迟。
- **缺事实**：以 `kind: 提问` 收尾即可，用户答复以 `[steer from dispatcher]` 消息回 tab。
- 授权分级档位（哪些问题 origin 可代答）仅立档，暂不实施。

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
tab_message({windowId, message}) # 下行消息：给已存在的 tab 追加任务（不重派、不打断当前回合；走持久下行队列）
tab_abort({windowId})            # 中止当前回合与积压消息；进程与窗口不动（abort ≠ close）
tab_remodel({windowId, model})   # 运行时换当前会话模型（补录五：供应商额度/限流异常时原地换家，不丢会话记忆）
tab_close({windowId, reason})    # 关闭受管 tab 的窗口（两档：已交付/idle 优雅 /quit；force 直接 kill）
```

- 只对受管 tab（registry 有账）开放——看免费，管凭身份；socket 目录 0700，本机同用户即边界；
- `tab_message` 走 `downlink.ts` 持久队列（按 tab 会话 id 寻址，`session_start` 自取 + ~3s 轮询补取，消费即删）：空闲 tab 追加任务不需重派；`task: true` 原样注入（任务书形态），缺省带 `[downlink from dispatcher <project>]` 前缀。§8-9 起 `tab_steer`/`tab_message` 的消息同时以卡片回显给用户（原文只在 details，origin 上下文留信封头）；
- `tab_remodel` 走 tab 扩展侧现成 pi API（目录解析 + setModel，只改当前会话、不动新会话默认）；名字查无或 provider 未配认证如实报错；与 dispatch `model` 参数（事前钉模型）互补；
- `tab_close` 红线：用户前台窗口与本会话自身窗口拒绝关闭，手动 tab 归 `/tabs`；reason 必填并审计入台账（portfolio 时间线呈现）；强制关闭运行中 tab 时未竟任务转挂账；
- `tab_board({all?, detail?})` 与 `/tab-board` 命令同名同源（2026-11-08 看板单一口径收敛；原 tab_status 已退役；/board 为废弃别名）：输出与 /tab-board、活看板卡同一来源（collectRecords+renderBoard），补录十一（2026-11-08）起统一表格化：一行表头 `名称(项目) | 相位 | 轮次 | 运行龄 | 上下文水位 | 最近工具 | 模型 | 来源 | 要点`，缺值填 —，已结束行照排轮次/龄/ctx%，来源只分 派遣/自有 两值，要点单行 ≤60 字，计数行 `待答 N` 取代 ⚑N、图例取消，句子式占位（「无。另述…」）亦沉底（原 label·相位·… 点列格式废弃）；`all`=全史不折叠、`detail`=回执三字段全文；自发会话（reopen/手工 pi，近窗内有快照）以在跑行兜底呈现；
- input 侧看板投影已撤除（补录十一追加拍板）：每次输入不再 ui.notify 统计行/在跑行（与门铃计数行、拉取式看板职责重叠），PI_PPS_INPUT_BOARD env 一并废弃；
- 打不通 = tab 不在控制面，如实报错（无旧版兼容负担）。

## 派遣硬约束 toolPolicy（P6）

派遣时可声明机器强制的任务边界（随任务书交给 tab，tab 侧 tool_call 事件拦截，越界 block 并把 reason 回给模型）：

```
tab_spawn({..., toolPolicy: { readonly: true }})                    # 只读派遣
tab_spawn({..., toolPolicy: { allow: ["bash"] }})                   # 白名单
tab_spawn({..., toolPolicy: { denyRules: [{tool:"bash", pattern:"rm -rf"}] }})  # 禁危险命令
```

- 组合语义（最严者赢）：denyRules 一票否决 → allow 白名单优先于 readonly → 缺省不受限；
- readonly 白名单：read/grep/find/ls + 只读观察工具（`return_project`/`ask_user` 已退役，不再入白名单）；**不含 bash**——要 bash 显式 allow；
- **回合归属制**：真人接管打字（interactive）触发的回合不受限；origin 注入指令（steer/kickoff）触发的回合受限——同会话内接管/交还零仪式双向切换；
- 边界写进任务书（模型知情，被拦即懂换路）；同回合第 3 次 block 起提示模型收束；
- 策略与面包屑同存 session（/resume 仍生效）；快照透出 policy 摘要，tab_board 可见。

## tab 模型选择（§3.3.7）

派遣时可指定 tab 进程用的模型；未指定时可用 env 设场地默认：

```
tab_spawn({..., model: "deepseek-flash"})          # 支持 id / "provider/id" / glob / "id:thinking"
# 或：origin 进程 env PI_PROJECT_SWITCHER_MODEL=deepseek-flash   # 所有未显式指定 model 的派遣
```

- 机制：spawn 时追加 `pi --model <spec>` CLI 参数（adopt/carry 同路径）；
- 无效模型名：派遣前经 `pi --list-models` 预检，零命中即报错拒绝（不降级——降级会留死窗口）；
- 未配置也不传：pi 自身默认，行为不变。

## origin 回合预算（场地开关）

对 origin 自己“该派没派”的机械兜底：同一回合内统计长动作工具调用（默认 bash/edit/write，轻只读不计），软阈值（默认 3）在该次工具结果尾部附提醒（考虑 tab_spawn 派遣），硬阈值（默认 6）block 并提示派遣或向用户说明；同回合连续被拦 3 次自动放行并如实提示（防死锁）。回合边界同 P6（新输入即新回合，计数清零）。

启用是场地级的，不配不开：项目目录放 `.pi/origin-budget.json`（如 `{"softThreshold":3,"hardThreshold":6}`，字段均可缺省），或用 env `PI_PROJECT_SWITCHER_ORIGIN_BUDGET`（JSON，整体覆盖文件）。被派遣的 tab 不启用（tab 受 toolPolicy 约束）。

## 邮件直通与路由（tab ⇄ 用户，补录十三 v2）

- **直通渲染**：tab 的任何投递（结论/提问/中间叙述）都以卡片直通用户（`@N`=提问、`#N`=其余），**不触发管家 LLM 回合**；进上下文的只有信封头一行，原文在渲染层（上下文零占用）。
- **懒注入**：未消化的投递原文在用户下一次发消息时才随消息注入 origin 上下文；用户↔tab 直接对话过的 tab 改注入**对账摘要**（机械拼：轮数统计+最后回复，不用小模型；细节走 tab_history）。预算：单封首 30 行、全批 200 行，超出折叠为摘要行（发送人/kind/首行/轮数）。信封带接收人列表 `to: ["用户面", "origin(lazy)"]`（一条消息一个路由表）。
- **回答路由**（默认 origin，@tab 直回）：普通输入一律回管家 LLM（携懒注入上下文）；`@N <答复>`/`@N` 显式直回提问的 tab（唯一进 tab 通道）；`@me <内容>` 是默认的同义别名；空看板完全放行。tab 打不通时回执"送达失败"且问题仍挂起，可重发。
- 旧式 `ask_user` question 邮件仍兼容投递（卡片+路由不变），工具本体已退役。旧式 tombstone/watchdog 邮件一期保持现状（不入队）。
- **作者标记**：用户直通回复进 tab 会话时前缀 `[reply from user <project>]`（机器注入仍是 `[steer from dispatcher …]`）；`tab_history` 新增 `from=user` 过滤（前缀扫描，轮内成对返回用户消息+tab 紧随回复）。
- **死信**：投递/提问超过 24h 未被消费（接收人会话已死）转挂账清单 `mailbox/dead-letters.jsonl` 后出队（`PI_PPS_DEAD_LETTER_MS` 可覆盖），不发丢失。
- **方向语义**（COMM-ARCH-V2 §2）：消费策略按消息方向不按身份——下行立即消费（steer/kick/用户输入），上行（子→父）懒注入，上行呈现（子→用户面）立即渲染；机制不做角色/层级判断，同一会话可同时是父与子。「tab 不得再派 tab」是章程纪律，非技术拦截。
- 测试：`npm test`（含 extension-wiring 集成测试）；真机全链路冒烟：`node scripts/smoke-qchannel-tui.mjs`（双真 pi + tmux，需已配模型）。

## tab 空闲计时自杀（回报后自动退出）

语义 = "验收后一段时间无追问再关"（DESIGN-final §3.3.3 ④）：被派遣 tab 每回合收尾（agent_settled，与自动投递同一钩子）启动/重臂空闲计时器，期间任何消息/回合活动即重置；退出留痕为看板事件（exit + system(subtype=tombstone) 双事件，无信封；旧 tombstone 邮件叙事已退役，见 BOARD-EVENTS-UNIFY §8-1/§10）。`/return-project --close` 立即退出仍保留（命令其余部分已退役为顾问文案）。

配置（就近优先，`0` = 禁用，**默认 1440 分钟 = 24h**，2026-11-11 拍板改定，原 5/30 分钟过激；env `PI_PROJECT_SWITCHER_TAB_IDLE_MINUTES` > tab 项目目录 `.pi/tab-idle.json` `{"idleTimeoutMinutes": N}`）。

邮箱目录/轮询间隔可用 env `PI_PROJECT_SWITCHER_MAILBOX` / `PI_PROJECT_SWITCHER_MAILBOX_INTERVAL_MS` 整体覆盖（场地隔离/测试用）。

## watchdog（P9：tab 异常看门狗，扩展常驻）

非派遣会话（origin 侧）启动即常驻扫描台账（board）+ 状态快照，确定性判定**纯异常五信号**（2026-11-11 收缩）：err-burst（连续工具失败）、provider-error（供应商报错）、tool-void-burst（同工具连续空转）、out-stuck（下行堆积未消费）、turn-hung（回合挂死）。状态提醒类（轮次/运行龄/ctx 水位/未答提问/overdue/silent-idle/投递债/回执挂账）已移入看板信息层，**永不告警**（它们就在看板行上）。告警经 mailbox 以 `[watchdog]` followUp 唤醒对应 origin（零 LLM，只陈述事实不处置）。

扫描集身份过滤（2026-11-08 噪声修复）：只有「registry 内派遣中 ∧ 对应相位」的 tab 进扫描——silent-idle/overdue 只在台账 running 相位判；已回执/已自退/自发会话根本不进扫描集（也不打「no dispatch breadcrumb」行）；origin 地址由 registry 直接供出，不再逐会话文件反查面包屑。台账相位由邮箱回执/自退即时强同步（不等 ticker 下一轮）。

节流：per-signal 冷却（默认 60min）+ 全局最小唤醒间隔（5min）+ `~/.pi/agent/pi-project-switcher/watchdog.json` `{"enabled": false}` 一键关（tick 即时生效）。阈值优先级：env `PI_PPS_WD_*` > watchdog.json > 默认。

阈值反馈闭环：每次告警落 `watchdog/events.json`（邮件行内带 event id）；用 `watchdog_events` 工具把每条标注为 `real`（真问题）或 `false-alarm`（虚惊），攒阈值校准数据。取舍：pi 未运行时 watchdog 不工作（知情接受，下个会话首扫补报）。

## 内部诊断（不打扰用户）

扩展运行在用户 TUI 里，内部分诊断**默认静默**：骨架审计违规、GC/reconcile/watchdog 过程行、
env 配置告警等一律走 `debug.ts`（`PI_PPS_DEBUG=1` 才输出到 stderr）；真需要用户知晓的异常
走既有通知/投递注入通道，不裸奔 stderr（2026-11-11 拍板：诊断噪音不得进用户窗口）。

## 注意

- pi 必须运行在 tmux 内，否则 tab 功能不可用（会明确报错，无降级）
- **升级本扩展后必须重载 pi**（`/reload` 或重启窗口）：watchdog 跑在每个 origin pi **进程内**，重载只影响被重载的进程；其它还活着的旧进程会继续用旧代码。新版已加自保：进程加载版本与磁盘版本不一致时，watchdog **拒绝发告警并自停 ticker**，同时提示「代码已更新，请重载」
- **`pi-web-sessiond` 也是长期宿主**：网页端会话由它（`~/.pi-web/sessiond-owner.json` 里的 pid）承载，其 ESM 模块缓存在进程生命周期内不会刷新——升级扩展后**它承载的旧会话仍按旧代码跑**（实测症状：只写旧台账、不写 deliver 事件，看板吞账）。需要时 `systemctl --user restart pi-web-sessiond`（会断开网页会话，用户可感知，自选时机）
- watchdog 不需要额外守护进程；`systemctl --user` 的 `pi-pps-watchdog.timer` 默认**停用**（只是外部调度备用入口，启用会与进程内 ticker 形成两个写者）。运维排查见 `docs/BOARD-EVENTS-UNIFY.md` §P8
- 一个会话文件同时只能被一个 tab 打开（重复派遣会被拒绝并提示聚焦已有 tab）
- 依赖：tmux、全局安装 pi；tab 内 pi 需能读到本扩展（上面的用户级安装即满足）

## 补录工具速查（2026-11-11 收录；详见枢纽 docs/BOARD-EVENTS-UNIFY.md 与 COMM-ARCH-V2.md 补录）

| 工具/命令 | 作用 |
|---|---|
| `tab_reopen {sessionId, path}` | 把既有会话在新后台 tab 重开，**零消息注入**（浏览/续聊由用户自定；带任务续会话用 tab_spawn adopt） |
| `tab_note {windowId, note}` | 每 tab 一条覆盖写自由笔记（空串清除）；仅看板 --detail 显示，无机械语义 |
| `tab_ack {deliveryId? \| windowId? \| label? \| sessionId?, outcome, note?}` | 投递处置台账（补录十七 §6）：待处置/已交付/有欠账/需追问/已放弃；零 LLM、不回 tab、幂等留史。**活窗与离线都可用**（2026-11-11 方案 D）：四标识任选其一，`deliveryId` 优先且一次一条；已退/已关 tab 的遗留投递直接 `tab_ack {deliveryId}` 处置。`label`/`sessionId` 命中多条时显式报错列候选（**不批量**）。死信（voided）不可 ack，作废走 `/tab-board --void-stale` |
| `tab_board {label?, status?, q?, debt?}` | 筛选参数（补录二十二）：label 前缀/status/q 语料 AND 组合，零命中一句明示 |
| `tab_history {label\|sessionId}` | 去 tmux 硬门禁（补录二十二）：tmux 不可达时按 label/sessionId 文件回退定位，终态回执 = summary 视图自然覆盖 |
| `/tab-board --void-stale [--confirm]` | 死信卫生：处置∈{待处置,需追问} ∧ 接收方已终态 → 事件 void（无 24h 护栏，2026-11-11 起）；默认 dry-run |
| `/tab-board --gc-blobs / --gc-snapshots / --prune-legacy [--confirm]` | blob 引用计数 GC / 无主快照入 trash / legacy 台账消亡标记；均 dry-run 默认 |
