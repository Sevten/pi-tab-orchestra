# pi-project-switcher 设计文档

> 本文是 v1 存档：描述已实现的进程内会话派遣形态（switchSession）。该形态已被 v2 tab 架构取代，现行设计见 DESIGN-v2.md；契约/面包屑/汇报格式两版一致。

pi 扩展：允许 Agent（或用户）在对话中途切换项目/会话，带着合适的上下文继续工作。

## 1. 背景与动机

pi 将 cwd 与会话绑定：启动时按目录加载 AGENTS.md、项目设置、项目级扩展和技能，会话文件按目录归档。中途更换"当前项目"没有原生支持。

现有扩展的取舍：

- `pi-extension-cd`：fork 当前会话到目标目录（真切换，会话堆积）
- `pi-switch-cwd`：迁移会话文件到目标目录（真切换，破坏性 + 复刻 pi 内部格式）
- `pi-cwd`：拦截工具参数伪装 cwd（不换上下文，Agent 在错误规则下工作）

三者都只提供用户命令，Agent 无法自主触发。本扩展的两个增量：

1. **Agent 自主切换**：模型通过工具决定并执行切换，切换后自动继续工作
2. **按场景选择携带策略**：全量历史 / 任务简报 / 承接已有会话，而非单一机制

## 2. 目标与非目标

### 目标

- Agent 通过工具自主切换到目标项目（新会话或已有会话），切换后无需用户干预继续工作
- 用户也可手动触发同一管道（斜杠命令）
- 切换后目标项目的上下文（AGENTS.md、技能、扩展、设置）按原生规则加载
- 保留 pi 的 trust 流程，不绕过
- 全链路优先使用文档化公开 API

### 非目标（v1）

- 子代理/委托（A 保持活跃、并行派生 B 上下文的代理实例）——留作远期
- 将 A 的历史合并进 B 的已有会话——pi 会话是树结构，无嫁接机制，明确不支持
- 绕过或自动化 trust 决策

## 3. 场景模式

三个维度：目的地（本项目/其他项目）× 目标会话（新建/已有）× 携带内容（全量历史/简报/无）。

| 模式 | 目的地 | 目标会话 | 携带 | 说明 |
|---|---|---|---|---|
| **#0 不切换** | — | — | — | 只读/快速/单次操作用绝对路径；切换有 cache 成本，工具指引中引导模型先做此判断 |
| **#1 carry** | B | 新建 | 全量历史 | fork 当前会话到 B；跨项目连续工作（研究→实施） |
| **#2 clean** | B | 新建 | briefing | B 的新任务，与当前对话无关 |
| **#3 adopt** | B | 已有 | kickoff | 继续目标项目的旧任务 |
| **#4 本项目新会话** | A | 新建 | briefing | 原生 fork + briefing 注入，扩展只做工具包装 |
| **#5 本项目已有会话** | A | 已有 | kickoff | 原生 resume + kickoff 注入，同上 |
| **#6 链式切换** | 任意 | 任意 | 按跳 | A→B→C 多跳，靠面包屑簿记保持可回溯 |
| **#7 回程携带** | A（来源） | 已有 | 结果汇报 | B 工作完毕返回 A，kickoff 携带结果简报；实现见 §7.1（return_project + 完成契约） |

不可能模式：全量历史 → 已有会话（无合并机制）。工具 schema 中明确此边界，模型遇到该需求时降级为 adopt + 更充实的 kickoff。

### kickoff / briefing 的信息要求（工具路径）

briefing/kickoff 的必要性来自「切换后谁来触发下一回合」：Agent 自主切换后，目标会话必须收到一条 user 消息才能开回合，且目标会话不知道任务是什么——所以携带信息是工具路径的结构性需求。手动路径不适用本节（用户在场，切换后本就等待用户输入，见 §5 裸切换）。

- **carry**：极简 kickoff（"已切换到 B，请基于以上对话继续"），历史即交接
- **clean**：briefing 必填且必须自包含（结论、文件路径、下一步），由模型在切换前、仍在 A 上下文中时写好
- **adopt**：kickoff = 转述用户指令 + A 上下文中的增量信息（新约束、新决定）
- **回程**：kickoff = 结果汇报（完成了什么、改了什么、需要注意什么）

## 4. 核心管道

全部基于文档化 API，无一步触碰 pi 私有实现：

```
模型调用 switch_project 工具
  ① 校验（护栏，见 §6）
  ② pi.sendUserMessage("/project-switch <json参数>", { deliverAs: "followUp" })
  ③ 当前回合结束，followUp 送达 → 命令 handler 执行
  ④ ctx.waitForIdle()（此时天然满足）
  ⑤ 在离开的会话中 appendEntry 面包屑（去向标记）
  ⑥ 会话准备（按模式）：
       carry   → SessionManager.forkFrom(当前会话文件, 目标目录)
       clean   → SessionManager.create(目标目录)（空会话）
       adopt   → 直接使用目标会话文件（无文件操作）
       fork 失败 → 降级 clean 并在结果中注明
  ⑦ ctx.switchSession(目标会话文件, {
       withSession: freshCtx => freshCtx.sendUserMessage(kickoff)
     })
  ⑧ Agent 在新上下文中继续输出（对话"进行中"，无停顿）
```

关键依赖（均为公开 API）：

- `pi.sendUserMessage(content, { deliverAs: "followUp" })`——tool 无法直接调 `switchSession`，官方模式是排队命令；followUp 在回合结束后执行，天然避免与流式输出竞争
- `SessionManager.forkFrom`——pi 自身 `--fork` 使用（`main.ts`）
- `SessionManager.list(cwd)` / `listAll()`——会话发现
- `ctx.switchSession` + `withSession.sendUserMessage`——切换并注入 kickoff 触发新回合
- kick 消息的 `event.source === "extension"`，天然可审计

## 5. 工具与命令

### 工具（LLM 调用）

```
list_sessions(project: string)                    // 只读：目标项目的会话清单
  → [{ sessionId, name, firstMessage(截断), messageCount, modified }]

switch_project({
  path: string,          // 目标项目绝对路径（本项目可省略）
  mode: "auto" | "carry" | "clean" | "adopt",
  sessionId?: string,    // adopt 模式必填（来自 list_sessions）
  briefing?: string,     // clean 必填；新建会话的自包含任务书
  kickoff?: string,      // adopt 必填；注入目标会话的首条消息
  onComplete?: "return" | "stay",   // 回程策略，生成派遣契约；缺省按模式取默认（见 §7.1）
  name?: string,         // 新会话可选显示名（session_info）
  reason?: string,       // 切换原因，写入面包屑，便于审计
})

return_project({
  report: string,        // 结果汇报，作为 kickoff 注入来源会话
  to?: "immediate" | "root",   // 回上一跳（默认）或沿链条回根部
})
```

- `mode: "auto"`：有 sessionId 则 adopt；否则 clean。carry 必须显式指定（成本高，避免模型默认选择）
- 工具返回值引导模型收束当前回合（英文固定文案，如 "Switch queued. End your current turn; do not elaborate further work here."），并**回显最终生效的派遣契约全文**，使 A、B 两侧对契约认知一致（见 §7.1）
- `return_project` 是回程专用薄封装（见 §7.1），内部与 switch_project 共用管道

### 命令（用户手动）

`/switch-project <path>`、`/return-project` 与 `/sessions <path>`——复用同一校验与管道（护栏、冷却、面包屑），但**不携带信息**：

- **手动路径是裸切换**：`/switch-project <path>`（或无参数 picker 选 adopt/clean）只切换目录与会话，不注入 briefing/kickoff/契约，切换后新会话直接等待用户输入——与原生 `/resume` 同一心智。briefing/kickoff/契约是工具路径的结构性需求（Agent 自主切换后无人触发新回合、目标会话缺任务上下文），对在场的用户只是仪式
- 新会话命名：裸切换以目标项目名命名；工具派遣仍为「{来源项目} dispatch」
- `/return-project` 汇报可选：填写则作为 user 消息注入来源会话；留空 = 纯回程，不注入任何消息
- 面包屑仍无条件写入：手动进入的会话改主意后仍可 `/return-project` 回程
- 附带收益：裸切换无需 UI 弹窗，非交互模式下 `/switch-project <path>` 也可用

### 5.1 工具注册文案（英文定稿，即 registerTool 的 description/参数描述）

**list_sessions**

> List persisted sessions of a project directory. Returns sessionId, name (if set), first-message excerpt, message count, and last-modified time. Use this before switch_project with mode "adopt" to find the session that matches the task you were asked to continue.

**switch_project**

> Switch the active session to another project directory (or another session in the current project). The target project's context (AGENTS.md, skills, extensions, settings) is loaded natively, and work continues automatically after the switch.
>
> When NOT to switch: for quick read-only or one-off operations in another directory, use absolute paths with your existing tools instead. Switching rebuilds the project context and makes the first request cache-cold; switch only when the work belongs in the target project's context.
>
> Modes:
> - adopt: resume an existing session in the target project (sessionId required). For continuing that project's previous task.
> - clean: create a new session in the target project (briefing required). For a new task unrelated to the current conversation.
> - carry: fork the full current conversation into a new session in the target project. Expensive; only when explicitly requested or when the current discussion must carry over (e.g. research → implementation).
> - auto: adopt if sessionId is given, otherwise clean.
>
> onComplete:
> - "return" (default for adopt): a dispatch contract is appended. When the task reaches a terminal state — complete, blocked on a user decision, or scope exceeding the mandate — call return_project with a report. Ask the user in-session for missing facts; do not return just to retrieve information.
> - "stay" (default for clean/carry): finish in the target session and wait for the user; report results in place.
> The contract is a default, not a cage: if the newest user instruction or your findings make returning (or staying) wrong, follow the user and state the reason in the report.
>
> kickoff/briefing: relay the user's instruction (in the user's language) plus any context from this conversation that the target session lacks. briefing must be self-contained: goal, constraints, file paths, definition of done.
>
> The switch executes after your current turn ends. Wrap up cleanly; do not elaborate further work in this session.

参数描述：

> path: Absolute path of the target project directory. Omit to switch within the current project. Must already exist and look like a project (e.g. contains .git, AGENTS.md/CLAUDE.md, package.json, or .pi).
> mode: "auto" | "adopt" | "clean" | "carry". Default "auto".
> sessionId: Required for adopt. Pick from list_sessions output.
> briefing: Required for clean. Self-contained task brief for the new session.
> kickoff: Required for adopt. First message injected into the target session: relayed instruction plus context from this conversation.
> onComplete: "return" | "stay". Dispatch policy; defaults per mode.
> name: Optional display name for a newly created session.
> reason: Optional one-line justification, recorded in the audit trail.

**return_project**

> Return from a dispatched session to the session that dispatched this work, injecting a report there as the first message. Only valid in a session entered via switch_project (or a manual /switch-project) — the origin is resolved from the session's breadcrumb.
>
> report must follow the skeleton: [RETURN REPORT | complete | blocked | needs-decision | cancelled | deviation] with fields Outcome / Changes (file list, commit hash) / Open items, plus "Reason for deviating" when returning against the contract's default. Write content in the user's language.
>
> to: "immediate" (default) returns one hop up the dispatch chain; "root" returns to the first session of the chain (use when intermediate hops were only relays).

**命令描述**（简短）：

> /switch-project: Switch session to another project directory or another session (interactive picker when no argument).
> /return-project: Return to the dispatching session with a report.
> /sessions: List persisted sessions of a project directory.

## 6. 护栏（Agent 路径与手动路径共用）

1. **禁止 mkdir**：目标必须为已存在目录（区别于 pi-switch-cwd 的贴心设计；Agent 路径下拼错路径会静默建目录）
2. **项目标记**：目标目录须含 `.git` / `AGENTS.md` / `CLAUDE.md` / `package.json` / `.pi` 之一，防止切到任意目录；可通过设置配置白名单替代/叠加
3. **绝对路径强制**
4. **单回合单切换**：同一回合内第二次 switch_project 调用直接拒绝，防 A→B→A 循环
5. **冷却确认**：N 分钟内往返同一对项目时要求用户确认（设置项，默认开）
6. **trust 不绕过**：切换进入未信任 cwd 时走 pi 原生 project_trust 流程
7. **veto 语义**：`session_before_switch` 被其他扩展否决时原会话不动，工具结果如实报告

## 7. 面包屑簿记（链式切换的支柱）

每次切换写两条 `CustomEntry`（不进 LLM 上下文）：

- **离开标记**（写入离开的会话）：`{ type: "project-switch-leave", to: {cwd, sessionId}, at, reason }`
- **进入标记**（切换后写入进入的会话）：`{ type: "project-switch-enter", from: {cwd, sessionId}, at }`

**面包屑与契约职责分离**：面包屑给扩展用（机械数据），契约给模型用（行为指令）。模型永远不需要读面包屑——回程的语义（何时、汇报什么）由契约在上下文中给出，回程的机制（回到哪、怎么切）由扩展从面包屑解析。`return_project` 的 `to` 参数选择依据是任务结构（对话历史里），不是面包屑内容。

**面包屑无条件记录，与回程策略无关**：`onComplete: "stay"` 时同样写 enter 标记——用户随时可能改主意手动回程，导航与审计价值独立于回程策略。规则：每次切换必写面包屑（机制，无条件）；每次派遣必注契约（机制，无条件）；契约内容由 onComplete 决定（策略）。

由此获得：

- "回到上一个项目"始终可解析（沿最近的 enter 标记回溯；内存状态只是缓存，真源是会话文件，/resume 重开后依然可回）
- `/resume` 列表可识别岔路（谱系）；可选设置 `pruneLineage`：切换成功后删除本扩展先前切换产生的、已无新内容的中间会话
- 审计链完整

### 7.1 回程机制（#7 的实现）

#### 完成契约：把时机判断变成派遣时的定义

回程时机无法在回程时刻判断（模型不知道"该不该回"），但可以在派遣时刻定义（任务边界在 dispatch 时就明确了）。实现为**完成契约**：扩展根据 `onComplete` 参数从模板生成契约文本，拼接在 kickoff 末尾——不依赖派遣方模型的措辞，机制保证契约永远在场。

`onComplete` 缺省时的模式默认值：

| 模式 | 语义 | 默认策略 |
|---|---|---|
| adopt（继续 B 旧任务） | 典型派遣，任务有边界 | `return`：完成/受阻携带汇报回 A |
| clean（B 新任务） | 开辟新战线 | `stay`：留在 B 等用户接管 |
| carry（全量历史迁移） | 阶段性迁移 | `stay`：回程语义上可选但少见 |

模板（`return`，英文，见 §7.2 语言策略）：

> ---- Dispatch contract: This task was dispatched from a session in project "{originProject}". Completion criteria: {criteria}. On completion, call return_project with a report; if blocked on a user decision, likewise return and state the blocker. If you lack information, ask the user in this session first — do not return just to retrieve information. The report must include: outcome, changed files, commit hash, open items.

模板（`stay`）：

> ---- Dispatch contract: This task runs in this session. When finished, stay in this session and wait for user instructions; do not call return_project. If a report is needed, output it directly in this session.

#### 触发时机：终态检测，而非输出触发

B 中每一轮输出都不是触发器。阶段性结果、进展展示、向用户要信息——全是 B 会话内的普通对话。回程只在契约定义的**终态**发生：

1. **完成**：契约完成标准达成（测试过、已提交等）
2. **受阻**：需要用户决策/缺凭据/发现风险——带着问题与已完成部分回来
3. **范围膨胀**：任务比预想大得多（要动架构）——回来提案，不擅自扩大战线
4. **任务被取代**：用户撤销（"算了别修了"）——立即携带当前状态回 A

终态识别由 B 中的模型执行（只有它看得见工作状态），但性质是**契约执行**而非自由裁量：触发条件是派遣时定好的，B 模型做的是"拿契约标准和当前状态比对"，与它平时判断"任务做完了吗"是同一类判断，无新增风险。

**原地问询优先**：缺信息时若答案最用户知道的事实/偏好（"用哪个版本？"），原地问用户，不切换——用户就在同一个 TUI 前。只有答案取决于 A 里的讨论本身（需 A 层面重新决策）才回 A。

**不做自动回程**（idle 检测弹回）：idle ≠ 完成，用户正在 B 查看成果时被切走体验极差；契约 + 手动命令兜底。

#### 决策权威链：意图由用户定，解释由模型做，机制由扩展保证

`onComplete` 虽由模型填写，但模型只有解释权，无独立决策权：

```
用户的原始指令（权威）："去 B 修 X，修完回来继续讨论" → return
  → 派遣方模型把指令解释成参数（解释，不是发明）
  → 扩展从参数生成契约模板并固化进 kickoff（机制，不依赖措辞）
```

可靠性不靠模型自觉：①契约由扩展模板生成；②kickoff 是明文用户消息，切换瞬间用户在 TUI 看到契约全文，解释错了当场纠正；③回程可逆、无破坏性，错了再派一次。

#### 契约优先级：用户最新指令 > 契约默认

契约是派遣时刻对未来行为的预测，允许被现场推翻，双向都允许：

- **stay 契约下 B 主动回程**：结果反噬 A 的讨论（查出的数据推翻 A 的方案）、用户在 B 里的发言指向 A、B 发现前提不成立空转——都应回 A
- **return 契约下 B 决定不回**：任务中途用户开始深度参与 B，现场已变成 B，机械回 A 会把用户从正投入的地方拽走

唯一要求：**偏离契约时在 report 中说明原因**（"原定留在 B，但发现 X 影响 A 的 Y，故返回"）。切换是明文动作、可逆、可纠正，不加确认弹窗。

#### 契约的交付方式

契约以**对话消息**而非系统提示交付（契约是任务级指令，不属于 cwd 绑定的项目上下文）：

- **给 B**：拼接在 kickoff 消息末尾（user 角色、source=extension），进入 B 上下文，随会话持久化，/resume 后仍在历史中；用户在 TUI 明文可见
- **给 A**：工具返回值回显最终生效的契约全文，两侧对同一契约认知一致
- 压缩边界：B 会话极长后 /compact 可能压缩掉契约消息；通常无碍（任务已进行中），必要时可在 before_agent_start 检测"已派遣且未回程"状态附加提醒——v1 不做，观察项

#### 回程管道与栈式回溯

`return_project` 内部与 §4 管道同构：

```
模型在 B 中调用 return_project(report)
  ① 解析来处：读当前会话的 enter 面包屑（from: A 会话 X）
     ——内存状态只是缓存，真源是会话文件里的标记，/resume 重开后依然可回
  ② followUp 排队 /return-project 命令 → waitForIdle
  ③ 在 B 会话写 leave 面包屑（→ 返回 A 会话 X）
  ④ ctx.switchSession(A 的会话文件, { withSession: ctx => ctx.sendUserMessage(report) })
```

面包屑为**栈式**语义：A→B→C 时 C 的 enter 标记指向 B，`return_project` 默认弹一跳回 B，`to: "root"` 沿链回溯到 A（适用于 B 仅是中转跳板的场景；若 B 是上一级派遣者，逐跳 immediate 弹出，每级整合后继续回）。

#### 场景分类

| 场景 | 触发 | 回程携带 |
|---|---|---|
| S1 派遣-汇报 | 完成终态 | 结果 + 文件路径 + commit hash |
| S2 派遣-受阻 | 受阻终态 | 问题 + 已完成部分 |
| S3 派遣-扩权 | 范围膨胀终态 | 提案 |
| S4 中途问询 | 非终态 | 不回程，原地问用户 |
| S5 用户接管 B | clean/stay 契约 | 不回程，完成即停 |
| S6 任务被取代 | 用户撤销 | 当前状态汇报 |
| S7 链式回溯 | 逐级完成 | 逐跳 immediate，每级整合 |
| S8 契约偏离 | B 判断需推翻默认 | 原因说明 + 内容 |

#### 效果与限制

效果：A 会话的对话中追加一条结果汇报（user 角色、source=extension），Agent 基于原 A 上下文继续工作。A 的上下文零污染（只收一条压缩汇报），且 A 旧请求恰为新请求前缀，cache 近乎免费命中（§8 adopt 路径）。

**有损压缩限制**：汇报文本是 A 对 B 工作的全部认知。缓解：契约要求汇报附关键文件路径与 commit hash，A 中需要细节时用绝对路径直接查证（#0 模式闭环）；或再 dispatch 一次。carry 回程（fork B 到 A）机制上可行但污染 A，一般不推荐。

#### 防呆

- 进入被派遣会话后 `ctx.ui.setStatus("dispatched from A — /return-project to report back")`，用户可见、可手动逼回
- 普通会话（无 enter 标记）调 return_project → 报错拒绝
- origin 会话已不存在（被删/谱系清理）→ 留在原地，报告用户决定去向

### 7.2 场景实例全览（模板即实现）

本节的示例文本即 v1 代码中的模板常量，落地时逐字（或近似）移入代码。

**语言策略**：扩展生成的通用文本（契约模板、汇报骨架、工具描述、状态栏、错误消息）一律英文；用户转述性内容（kickoff/briefing 正文、report 正文）跟随用户的语言——用户用中文描述任务时，模型在必要时用中文总结或复述任务要求。即：骨架英文，内容随用户。

#### 通用模板

**契约（return）**，拼接在 kickoff/briefing 末尾：

> ---- Dispatch contract: This task was dispatched from a session in project "{originProject}". Completion criteria: {criteria, default "task goal achieved and results committed or verified"}. On completion, call return_project with a report; if blocked on a user decision, likewise return and state the blocker. If you lack information, ask the user in this session first — do not return just to retrieve information. The report must include: outcome, changed files, commit hash, open items.

**契约（stay）**：

> ---- Dispatch contract: This task runs in this session. When finished, stay in this session and wait for user instructions; do not call return_project. If a report is needed, output it directly in this session.

**回程汇报骨架**（return_project 的 report 参数引导模型按此结构填写；字段名英文，内容随用户语言）：

```
[RETURN REPORT | complete | blocked | needs-decision | cancelled | deviation]
Outcome: <one line>
Changes: <file list, commit hash>
Open items: <"none" if empty>
(deviation only) Reason for deviating: <why the default policy was overridden>
```

#### 场景 1：adopt + return（S1 派遣-汇报，原型场景）

用户在 A（/home/user/webapp，正在讨论架构）："解析器 bug 在 parser-service 那边，去修掉，修完回来我们继续定方案。"

A 中模型调用（可能先调 list_sessions 选中目标会话）：

```json
switch_project({
  "path": "/home/user/parser-service",
  "mode": "adopt",
  "sessionId": "a3f8…",
  "kickoff": "继续修复 token 边界 bug：词法分析器在行尾注释后吞掉下一个 token。补充：用户要求只修 bug，不要扩大到重构。",
  "onComplete": "return",
  "reason": "架构讨论依赖该修复结果"
})
```

B 会话收到的 kickoff = kickoff 正文 + 契约（return）。工具返回值向 A 回显：切换已排队 + 契约全文。

B 中完成后的回程调用：

```json
return_project({
  "report": "[RETURN REPORT | complete]\nOutcome: token 边界 bug 已修复，成因是 lexer 对行尾注释的回溯少退一位。\nChanges: lexer.ts:142 advance() 逻辑修正，新增回归测试 2 例。commit 4f9a2c1。\nOpen items: 注释处理规范文档未更新（不在本任务范围）。"
})
```

A 会话中注入同名消息（user 角色、source=extension），A 中的模型基于原架构讨论上下文继续。

#### 场景 2：clean + stay（B 新任务，用户接管）

用户在 A："帮我在 infra-scripts 里搭个部署脚本骨架，搭完我自己去补细节。"

```json
switch_project({
  "path": "/home/user/infra-scripts",
  "mode": "clean",
  "briefing": "任务：搭建部署脚本骨架。要求：1) deploy.sh 支持 dev/staging 两环境；2) 目录结构按 README 约定；3) 不实现具体部署逻辑，留 TODO。完成后停下等用户。",
  "onComplete": "stay",
  "name": "部署脚本骨架"
})
```

新会话首条消息 = briefing + 契约（stay）。B 完成后原地输出总结，不回程；状态栏挂 `"dispatched from A — /return-project to report back"`，用户改主意随时可逼回。

#### 场景 3：carry（阶段性迁移，全量历史）

用户在 A（研究目录）："方案定了，去 impl-repo 落地。"

```json
switch_project({
  "path": "/home/user/impl-repo",
  "mode": "carry",
  "reason": "研究完成，进入实施阶段"
})
```

kickoff（极简，历史即交接）：

> 已切换至 /home/user/impl-repo。以上对话为研究阶段结论，请继续实施。
> ---- Dispatch contract: This task runs in this session. …（stay 契约全文）

#### 场景 4：S2 受阻回程

B 中发现缺 staging 部署凭据（用户与环境均无）：

> [RETURN REPORT | blocked]\nOutcome: 无法继续，需用户提供 staging 部署凭据。\nChanges: 脚本骨架与 dry-run 逻辑已完成。\nOpen items: 真实部署验证。

#### 场景 5：S3 扩权回程（需决策）

> [RETURN REPORT | needs-decision]\nOutcome: 修复需改动公共接口，影响另外两个服务，超出本任务权限。\nChanges: 定位与影响面分析（未改代码）。\nOpen items: 建议方案 a（加兼容层）/方案 b（同步改三处），待用户决策。

#### 场景 6：S6 任务撤销回程

用户在 B 中说"算了，这个别修了"——B 中模型立即回程（最新指令 > 契约）：

> [RETURN REPORT | cancelled]\nOutcome: 用户已撤销本任务。\nChanges: none。\nOpen items: 已定位根因（lexer.ts:142），未修改代码，A 侧讨论可参考该定位结论。

#### 场景 7：S7 链式派遣（A→B→C）

B 中模型发现需要 C 项目的数据：

```json
switch_project({
  "path": "/home/user/data-service",
  "mode": "clean",
  "briefing": "查询最近 7 天 staging 环境的 API 错误分布，汇总为表格。",
  "onComplete": "return"
})
```

C 完成后 `return_project` 默认 immediate 弹回 B；B 整合数据后继续，最终 return_project 回 A。若 B 仅是中转跳板（无需整合），C 用 `to: "root"` 直达 A。每一跳的 enter 面包屑都指向上一跳，栈完整。

#### 场景 8：S8 契约偏离（stay 契约下主动回程）

场景 2 的后续：骨架搭完后 B 中模型发现 deploy.sh 的设计依赖 webapp 侧的端口约定，留在 B 说等于说给错误上下文听：

> [RETURN REPORT | deviation]\nReason for deviating: deploy.sh 端口配置依赖 webapp 的端口约定，需在 A 的上下文中确认。\nChanges: 骨架已提交（commit 77e0aa2），端口部分留 TODO。\nOpen items: 端口方案待定。

#### 场景 9：#4/#5 本项目切换

- #4（本项目新会话）：`switch_project({ mode: "clean", briefing, onComplete: "stay" })`，path 省略即本项目。无 trust、无跨目录；系统提示不变，首请求与当前会话的前缀公共部分可命中
- #5（本项目已有会话）：`switch_project({ mode: "adopt", sessionId, kickoff })`，等价原生 resume + kickoff 注入，扩展的增量仅是契约与面包屑

## 8. cache 与成本

- 请求序列 = 系统提示（含 cwd/AGENTS.md/技能/工具注入）→ 历史。切换后系统提示变化，**分歧点在最前端**，carry/clean 的切换后首请求预期冷启动
- **adopt 例外**：目标会话的旧请求恰为新请求前缀（kickoff 追加在尾部），provider 缓存在 TTL 内时近乎全额命中——三种模式中成本最低
- 回程 adopt A 的原会话同理，前缀逐字节相同
- 指引（写进工具 description）：长会话 carry 前可先 `/compact`；无关任务切换前可 clean

## 9. 边界情况

| 情况 | 处理 |
|---|---|
| 当前会话为 `--no-session` 临时模式 | `getSessionFile()` 为空 → carry 不可用，降级 clean/adopt |
| forkFrom 抛错 | 降级 clean，结果中注明 |
| 目标会话正被另一 pi 实例写入 | 检测目标文件 mtime 近 N 秒内变化则拒绝切换并提示 |
| 目标 == 当前 | no-op 提示 |
| 目标为文件非目录 | 拒绝 |
| 信任未决 | 由 pi 原生 trust 流程处理（弹确认） |

### 9.1 实现踩坑记录（已固化进代码）

1. **followUp 命令必须 `expandPromptTemplates: true`**：`pi.sendUserMessage("/cmd", { deliverAs: "followUp" })` 默认把命令当普通文本投递，需显式开启 expandPromptTemplates 才会执行为扩展命令
2. **clean 模式必须手动落盘**：`SessionManager.create()` 惰性持久化（首次出现 assistant 消息才写盘），而 `ctx.switchSession` 会立即打开目标文件；文件缺失时运行时会回退用当前进程 cwd 生成 header，导致新会话挂在错误项目下。解法：用公开的 session 格式（session-format.md）自己写 header+条目（`flag: "wx"`）
3. **扩展必须用户级安装**：项目级 `.pi/settings.json` 配置的扩展在切换后不可用（目标项目没配置它），return_project 工具与命令会消失。跨项目使用需将包加入用户级 settings 的 packages
4. **carry 无此问题**：`forkFrom` 同步写盘；adopt 目标文件本就存在
5. **切换后旧 ctx 完全不可用**：`ctx.switchSession` 成功后，命令 handler 的后续代码里访问 ctx 的**任何属性**（包括 `ctx.cwd`）都会抛 stale 错误（由 runner 的 assertActive 实现），错误被 runner 吾掉。因此所有 ctx 数据必须在切换前捕获；成功路径不得再碰 ctx；失败/取消路径（未发生替换）ctx 仍活跃，可用于通知。冷却历史因此也不能存内存闭包——改为 `~/.pi/agent/pi-project-switcher-history.json` 持久化
6. **`ctx.ui.select` 接受字符串数组**（非 {value,label} 对象），返回选中字符串；`SessionInfo` 的文件字段是 `file` 不是 `path`

## 10. 代码结构

```
pi-project-switcher/
├── package.json          # pi 扩展清单：{ "extensions": ["./index.ts"] }
├── index.ts              # 注册工具与命令（switch_project / return_project / list_sessions）；护栏校验；followUp 排队
├── switch.ts             # 管道：waitForIdle → 面包屑 → 会话准备 → switchSession → kickoff
├── discovery.ts          # list_sessions 封装：SessionManager.list + 元数据截断
├── breadcrumbs.ts        # appendEntry 标记读写 + 栈式回溯解析 + 谱系识别
├── templates.ts          # 契约/汇报骨架模板常量（源自 §7.2，逐字落地）
├── guards.ts             # 纯函数：路径校验、项目标记、循环检测（可单测）
├── DESIGN.md
├── README.md
└── test/                 # guards/breadcrumbs 纯函数单测（node:test）
```

测试策略：纯函数（guards、面包屑解析、参数校验）用 node:test 单测，不依赖 pi 运行时；管道行为后续用 tmux + 本机 pi 做 e2e（参考 pi 官方 AGENTS.md 的 tmux 测试方法）。

## 11. 路线图

### v1 已完成（e2e 验证）

- 三种模式（carry/clean/adopt）+ `return_project` + 完成契约 + 面包屑 + 护栏 + `list_sessions` + 手动命令
- 实测通过：clean+stay、clean+return（自动回程闭环）、adopt+return、carry 全量历史；stay 契约对模型的约束力得到验证

### 剩余工作（按建议优先级）

1. ~~手动命令交互~~ **已完成**：`/switch-project` 无参数时 interactive picker（adopt 现有会话或 clean 新会话）；手动路径为裸切换，不再强制输入 briefing/kickoff（见 §5）；`/return-project` 汇报可选，留空 = 裸回程不注入消息
2. ~~veto 通知~~ **已完成**：切换失败/被否决/冷却拒绝时，通过 `pi.sendUserMessage`（全局 API，不 stale）向模型发 FAILED 说明，模型明确知道切换未发生
3. ~~冷却确认实测~~ **已完成**：冷却历史持久化到 `~/.pi/agent/pi-project-switcher-history.json`（内存闭包跨 switchSession 不存活）；TUI 弹窗确认/拒绝均实测；拒绝后模型收到 FAILED 通知
4. ~~链式派遣实测~~ **已完成**：A→B（adopt relay）→C 三层链实测；`/return-project --prune` 回 root 并删除 relay-only 中间会话（保留有实际工作的会话）实测
5. **谱系清理 `pruneLineage`**（v1.x 可选项）：已实现 prune 核心逻辑（relay-only 判定 + 自删除 + 链上中间节点清理）；剩余：模型侧 return_project 工具暂无 prune 参数（刻意保持工具简洁，用户手动 `--prune` 可用）
6. **观察项**（刻意延后）：compact 后契约提醒（`before_agent_start` 附加提醒）；report 自动附 diff 摘要
7. **发布**：npm 包名待定（bare vs scoped）；README 随发版统一整理

## 12. 参考实现致谢

- `@firstpick/pi-extension-cd`：fork + switchSession 骨架（`changeDirectory` / `createTargetSession`）
- `@yceachan/pi-switch-cwd`：waitForIdle/veto 时机、cache 成本分析
- pi 官方文档 extensions.md：followUp 排队命令模式、session 替换生命周期
