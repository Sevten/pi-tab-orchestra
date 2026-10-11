# pi-project-switcher 设计文档 v3 —— 结构化控制通道

v2 确立的形态不变：**tab = tmux 窗口 = 独立 pi TUI 进程**，用户随时可切过去接管。v3 在这个形态之上补一条**控制面**：origin 进程与 tab 进程之间用 unix socket 直连的结构化通道，让派遣方的模型获得三类 v2 缺失的能力——

1. **可判别的状态**：tab 是否在流式、是否积压消息、最近在做什么，靠协议回答而不是屏幕文本推断；
2. **中途干预**：向运行中的 tab 注入纠偏消息（排队或打断）、中止当前流；
3. **契约化的过程观察**：按需读取 tab 对话历史的过滤视图（只看结论 / 消息级 / 含工具调用），而不是只有 return_project 的总结。

原理：**扩展跑在 pi 进程内，拿到的就是 AgentSession 同源的内核能力**（`pi.sendUserMessage`、`ctx.isIdle()/abort()`、agent 事件、sessionManager）。tab 侧装一个"桥"（本扩展内的服务端模块），把内核能力以 JSON 协议暴露到 socket；origin 侧的扩展作为客户端把它包装成模型工具。TUI 不受任何影响，注入消息与真人输入在 pi 事件里有天然区分（`source: "extension"` vs `"interactive"`）。

## 0. 相对 v2 的关系（增量，不推翻）

| v2 机制 | v3 处置 |
|---|---|
| tab 形态、ownership、面包屑、契约/汇报模板、路径护栏、tab 上限 | **原样保留**（DESIGN-v2 §6/§7/§8 不变） |
| kickoff 注入：`waitForPiReady` 屏幕探测 + `paste-buffer` | **升级**：socket 注入为主，"可连接"即就绪信号；探测+粘贴整体降级为 fallback（tab 未装新版本扩展时走 v2 老路） |
| 邮箱回程（return_project → followUp 注入） | **原样保留**。职责正交：邮箱管"终态汇报的持久送达"（origin 进程死了也能在恢复时收到）；socket 管"过程控制与即时状态"。return_project 不改走 socket |
| `switch_project` / `list_tabs` / `list_sessions` / `return_project` 工具 | 参数与语义不变，仅内部注入路径升级 |
| 无 | **新增**：tab 侧 ctl-server（socket 服务 + 状态快照文件）；origin 侧 ctl-client、tabview（session 文件观察）；工具 `tab_status` / `tab_send` / `tab_abort` / `tab_history` |

## 1. 动机与路线定位

v2 的控制面是"一次性注入 + 摘要级回报"：派遣后 origin 只能等邮件，中途想纠偏只能人工切过去打字；想看过程得自己解析 session 文件（内部格式，无兼容承诺）或 `capture-pane` 抓屏（启发式）。这些在纯自动派遣场景下是短板。

为什么不换路线（本设计讨论过的替代方案）：

| 方案 | 结论 |
|---|---|
| AgentSession（SDK 进程内子会话） | 控制面完美但失去独立进程与 TUI，人工接管不可用；作为"轻量子任务"路线留待未来，不替代 tab |
| `pi --mode rpc` 无头子进程 | 结构化协议可参考，但无头即无 TUI；协议设计直接借鉴 rpc.md，形态不采纳 |
| 裸 `send-keys` 模拟键盘 | 按键级、无判别，只配做降级路径 |
| **本方案：TUI 进程 + 进程内桥扩展** | 兼得：结构化控制 + 独立进程 + 原生 TUI 接管 |

一句话定位：**矛盾不在"TUI 进程"与"API 控制"之间，只在"裸 TUI 无扩展"**。桥扩展就是把 pi 内核已有的 API 面延伸到进程边界的薄层。

## 2. 目标与非目标

### 目标

- origin 的模型可在任意回合：查询任一 tab 的实时状态；向运行中的 tab 发消息（默认排队不打断，显式 steer 打断）；中止 tab 当前流；读取 tab 历史的过滤视图
- spawn 注入从"屏幕探测 + 键盘粘贴"升级为协议调用，失败语义更精确
- 注入的来源可区分：tab 内模型知道消息来自派遣方还是本会话用户
- 所有新能力对旧 tab（未装 v3 扩展的进程）优雅降级到 v2 行为

### 非目标

- 向模型提供实时事件流订阅（模型是回合制的，无常驻消费者；推送落点改为状态快照文件）
- 用 socket 替代邮箱（持久送达职责不动）
- 模型销毁 tab（维持 v2 原则：close 只给用户命令；`tab_abort` 只中止当前流）
- 跨主机 / 多 tmux server（同 v2：只操作 `$TMUX` 指向的当前 server，socket 限本机）

## 3. 概念模型

### 3.1 一个扩展，两种角色

扩展已用户级安装在所有 pi 进程里（v2 前提）。角色由上下文决定，无需分发两个包：

- **tab 角色**：`session_start` 时发现 `PI_PROJECT_SWITCHER_TAB` 标记（或 registry 认领）→ 启动 ctl-server；
- **origin 角色**：任何装了扩展的进程都可作客户端（用户手动开的窗口、链式派遣的中间 tab 同样能查/控它派出的 tab）。

协议无状态、命令幂等，天然支持多个客户端（见 §7 并发条目）。

### 3.2 控制通道（CTL/1）

- **传输**：unix domain socket，JSONL，一问一答（`id` 关联）。借鉴 rpc.md 的框架约定（LF 分隔、`type: "response"`、请求带 `id`），只实现小子集。
- **路径派生**：`~/.pi/agent/pi-project-switcher/ctl/<sessionId>.sock`，`sessionId` = tab 会话文件名去后缀。registry 本来就记录 `sessionFile` → origin 无需额外发现机制，路径可推导。
- **生命周期**（扩展文档硬性要求）：socket **只能在 `session_start` 里启动**（不能在工厂函数里），**`session_shutdown` 里幂等关闭**；`/resume`/`/new` 切换会话时旧 socket 关、新 socket 开——路径跟着新 sessionId 走。
- **就绪语义**：桥在 `session_start` 才监听，而项目 trust 在会话启动前解决 → **"可连接 + hello 成功" ≈ 已过 trust 弹窗 + 会话已建立**。这从根上替代了 v2 对 "Project trust" 字样的屏幕嗅探。（时序若实测不符，见 §10 风险表。）

### 3.3 拉取式协议的理由

不给 socket 做事件推送订阅：唯一程序化消费者是 origin 的模型，而模型只在回合中被调用——它要的是"问一次、拿快照"。桥侧的事件（`agent_start` / `agent_end` / `agent_settled` / 每条消息）落到**状态快照文件**：

```
~/.pi/agent/pi-project-switcher/ctl/<sessionId>.status.json
{
  "v": 1, "sessionId": "…", "label": "…",
  "phase": "idle" | "streaming" | "settling",
  "turnCount": 12,
  "lastEventAt": "…", "lastAgentEndAt": "…",
  "lastTools": [ { "tool": "bash", "summary": "npm test (ok)", "at": "…" }, … 最近 3 条 ],
  "lastUserMessageAt": "…", "sources": { "interactive": 3, "extension": 2 },
  "usage": { "turns": 12, "inputTokens": 812k, "outputTokens": 34k, "costUsd": 0.87, "contextLevel": 0.62 }
}
```

`tab_status` 的读法：socket 活着 → 实时命令应答；连不上 → 读快照文件（标注 `stale: true` + mtime，用于判断 tab 死亡/挂起的大致时间）。快照文件也是 spawn 接线的确认信号之一。

`usage` 字段由 `message_end` 事件的 `event.message.usage` 累计（token/cost），`contextLevel` 从 session 条目量估算当前上下文水位——多 tab 并行时的成本仪表与预算判断都从这里来（工具契约见 §6，排期 P2）。写入仍遵守事件粒度限流（§10 写放大条目）。

## 4. 协议 CTL/1

请求（origin → tab，socket 一行 JSON）与响应（tab → origin）：

| 命令 | 请求字段 | 响应 | 说明 |
|---|---|---|---|
| `hello` | — | `{v, sessionId, label, marker?, ready}` | 版本协商 + 桥自证。`v` 不匹配 → 客户端降级 |
| `status` | — | 同 §3.3 快照结构 | 实时快照；桥内存即真源 |
| `send` | `{message, deliverAs: "auto"\|"followUp"\|"steer"}` | `{accepted: true, queued: bool}` | 映射 `pi.sendUserMessage`。**`auto`（默认）**：idle 立即发起新回合；streaming 时转 `followUp` 排队。`steer` 显式打断。消息体前缀 `[steer from dispatcher <originProject>]`，让 tab 内模型知道消息来源 |
| `abort` | `{reason?}` | `{accepted: true}` | 映射 `ctx.abort()`：中止当前流与积压，进程与窗口不动 |

错误响应：`{type:"response", id, ok:false, error:{code, message}}`。错误码：`E_BUSY`（send 在 streaming 且要求立即投递的边缘态）、`E_NOT_READY`（会话尚未 idle 可写）、`E_INTERNAL`。客户端对一切 IO 错误（ECONNREFUSED / ENOENT / 超时 2s）统一处理：判 tab 不在控制面 → 走降级或如实报错。

协议不含：任意求值、文件读写、TUI 操作。白名单就这四条。

## 5. 核心管道

### 5.1 派遣（switch_project，升级 v2 §4.1 的 ⑤⑥）

```
① 护栏校验、② ownership、③ 会话准备、④ spawn（env 标记）      —— v2 不变
⑤' 就绪探测（协议版）：
     轮询 connect <ctl socket> + hello（周期 250ms，超时 45s）
     成功 → 控制面就绪（含 trust 已过的推断，§3.2）
     超时 → 降级：v2 waitForPiReady 屏幕探测；探到就绪且待注入非空
             → paste-buffer 注入，registry 标记 tab.ctl = "legacy"
             （旧扩展 tab 的唯一路径；也是本机扩展异常时的兜底）
     两种探测都超时/pane 死 → v2 语义：如实报错，不注入
⑥' 注入首条消息（briefing/kickoff + 契约）：
     socket `send`，初始必为 idle，deliverAs 无歧义
     桥侧 sendUserMessage 成功即返回 accepted —— 注入成功与否是协议事实，
     不再依赖"Enter 按下去了"的按键推断
⑦ 面包屑、registry upsert（新增字段 ctl: "v3" | "legacy"）
⑧ 工具立即返回：windowId、label、socket 状态、（若降级）降级原因
```

### 5.2 控制（tab_send / tab_abort）

```
模型调用 tab_send({windowId, message, mode})
  → registry 查 sessionFile → 派生 socket 路径 → connect + send（超时 2s）
  → ECONNREFUSED → 如实报错："tab 控制面不可达（已退出或为 legacy tab）；
     用 /tabs 切过去人工干预，或 tab_history 看最近进展"
```

`tab_abort` 同路径。abort 后建议模型紧接着 `tab_status` 确认 idle，再决定 steer 补充指令还是放弃任务。

### 5.3 观察（tab_history）

纯 origin 侧实现，不经 socket：**tab 的 session 文件是 append-only，外部读安全**（v2 已把它记进 registry）。

```
tab_history({windowId, view: "summary" | "messages" | "full", tail?: number})
  summary  → 最近 1 条 assistant 消息 + 状态快照（结论级，省 token 默认）
  messages → user/assistant 文本消息，剥离工具调用与结果（对话级）
  full     → 再含工具调用名与参数摘要（过程级）
  tail     → 只取最近 N 条（默认 20），超长截断并标注
```

解析规则：JSONL 逐行；识别失败的行为原样附带并计数——session 格式是 pi 内部格式**无兼容承诺**，解析器必须把格式变化当作输入退化而不是崩溃（护栏 §7-13）。此模块独立成文件，格式耦合集中一处。

### 5.4 回程（不变，v2 §4.2/§4.3）

return_project 仍走邮箱 + followUp 注入。桥在 `agent_settled` 时更新快照文件，仅作 `tab_status` 的佐证，不产生额外注入——避免"完成"事件和 return 邮件双通道重复打扰 origin。

### 5.5 派遣级工具策略（硬约束）

v2 的信任边界是契约文本（子 agent 自觉）；`tool_call` 事件可以 **block 工具调用、改写参数**（文档确认），据此把策略升级为硬约束：

```
switch_project 新增 toolPolicy?:
  { readonly?: boolean,            // true = 只放行 read/grep/find/ls（研究型派遣）
    allow?: string[],              // 工具白名单（显式）
    denyRules?: { tool: string,    // 命中即 block，reason 回给 tab 内模型
                  pattern: string }[] }

marker 携带 policy → tab 侧桥在 tool_call 事件里执行：
  readonly/allow → 不在白名单：{ block: true, reason: "dispatched read-only" }
  denyRules    → 参数匹配 pattern：block（如 bash 命令含 rm -rf）
```

被 block 的调用以 reason 回给 tab 内模型，它能自行换路或按契约 return 受阻；策略与面包屑同存 session（appendEntry），/reload 后仍生效。用户切进 tab 接管时，策略依然在场——想解限只能关掉该 tab 重派，这是有意的：派遣方声明的边界不应被静默绕过。

## 6. 工具与命令

新增工具（LLM 调用；`windowId` 均来自 switch_project/list_tabs 的结果）：

```
tab_status({windowId?})     // 无参 = 全部 tab 状态一览；含 stale 标注
tab_send({windowId, message, mode?: "auto"|"steer"|"followUp"})
tab_abort({windowId, reason?})
tab_history({windowId, view?: "summary"|"messages"|"full", tail?})
```

面向模型的工具描述要点（契约文案）：`tab_send` 用于向已派遣 tab 追加指示/纠偏；默认排队不打断；steer 模式会打断当前流，慎用；发之前先 `tab_status` 看是否积压。`tab_history` 三档视图对应"要结论/要对话/要过程"。`tab_abort` 只停流不关窗口。`tab_status` 含 usage 成本与 contextLevel 水位，多 tab 并行时用它做预算与压缩判断。

命令：无新增用户命令。`/tabs` 列表项追加控制面状态列（`v3` / `legacy` / `gone`）。

## 7. 护栏（v2 §7 追加，原 1–10 条继续有效）

11. **socket 权限**：`ctl/` 目录 0700，socket 文件随进程属主，本机同用户可见即边界（与 mailbox 一致）
12. **协议白名单**：仅 hello/status/send/abort 四命令；不暴露任意代码执行
13. **session 格式容错**：tabview 解析失败降级为原文行，绝不抛错中断工具
14. **降级诚实**：一切降级（legacy 注入 / stale 快照 / 控制面不可达）在工具结果里如实说明，不伪装成 v3 成功
15. **并发客户端**：协议无状态；桥对 send 依 socket 接收顺序串行投递，两个 origin 同时 steer 由 pi 消息队列语义天然仲裁（`deliverAs` 要求已在文档层面保证）
16. **abort ≠ close**：模型仍无销毁窗口的任何工具
17. **注入来源标注**：桥注入的消息带 `[steer from dispatcher …]` 前缀 + pi 事件 `source: "extension"`，tab 内模型与用户都可区分机器指令与人工输入
18. **命令频率**：不设硬限制，但 `tab_status` 返回 pendingMessages 积压数，引导模型自察

## 8. 代码结构增量

```
├── ctl-server.ts      # tab 侧桥：socket 监听/命令分发/快照文件维护（session_start 开，session_shutdown 关）
├── ctl-client.ts      # origin 侧：connect/hello/send/超时/降级判定（协议编解码纯函数，可单测）
├── tabview.ts         # origin 侧 session 文件观察：view 过滤/tail 截断（纯函数）
├── dispatch.ts        # ⑤⑥ 升级为协议路径 + legacy 降级；registry 增 ctl 字段
├── index.ts           # 注册 4 个新工具；tab 角色接线 ctl-server
├── templates.ts       # 新工具描述与 [steer from dispatcher] 模板
└── scripts/e2e-ctl.ts # 手动 e2e：真 tmux + 真 pi（无模型）：spawn → hello → send →
                       #   断言 session 文件出现注入消息；kill tab → 断言降级/清册
```

单测重点：协议帧编解码、socket 路径派生、tabview 过滤（正常/混合/畸形行）、降级判定矩阵。`waitForPiReady` 与 `sendText` 保留为 legacy 路径，测试不删。

## 9. 依据、验证与分期

**依据状态**（写设计时已核对 pi 文档 extensions.md / usage.md / rpc.md）：

| 依赖 | 状态 |
|---|---|
| `pi.sendUserMessage(content, {deliverAs: "steer"\|"followUp"})`，streaming 时必须指定 deliverAs | 文档确认 |
| `ctx.isIdle() / ctx.abort() / ctx.hasPendingMessages()` | 文档确认 |
| 事件 `agent_start / agent_end / agent_settled`（settled = 不会自动继续） | 文档确认 |
| 扩展生命周期约束（socket 不得在工厂启动，session_shutdown 幂等清理） | 文档确认 |
| `session_start` 晚于项目 trust 解决（§3.2 就绪语义的前提） | **待实测**，e2e 验证；不成立则改用"首次 isIdle 后监听"并保留屏幕探测兜底 |
| session 文件 append-only，外部并发读安全 | v2 已实测 |

分期：

1. **P1 通道**：ctl-server/client + hello/status/send + spawn 接线与 legacy 降级 + e2e-ctl
2. **P2 工具**：tab_status / tab_send + 快照文件 + /tabs 状态列
3. **P3 观察与中止**：tab_history（tabview）+ tab_abort + 全回路 e2e（含链式派遣 A→B→C 中 B 对 C 的控制）
4. **P4 硬约束**：switch_project 增 toolPolicy 参数，tab 侧 tool_call 执行策略；e2e 断言 readonly 派遣中 write/bash 被 block 且模型收到 reason

## 10. 风险与未决

| 风险 | 处理 |
|---|---|
| `session_start` 时序假设不成立（trust 弹窗后才算就绪） | §9 待实测项；备选"首次 idle 后监听"；两种情况都保留 waitForPiReady 兜底，最坏回到 v2 语义 |
| 旧版扩展的 tab（用户级安装滞后） | hello 无响应/版本不符 → 自动 legacy 降级，能力退回 v2，工具结果注明 |
| socket 残留（tab 被强杀） | connect 失败即暴露；tmux reconcile 清册时顺带清 `.sock`/`.status.json`；快照文件保留供死亡时间推断 |
| `/resume` 换会话后旧 socket 失效 | 路径含 sessionId，换会话即换 socket；客户端每次现连现断，无长连接陈旧引用 |
| pi 扩展 API 变更（sendUserMessage/abort 签名） | 调用集中在 ctl-server 一个模块；升级 pi 时单测先行暴露 |
| 模型滥用 steer 打断子任务 | 契约文案明示慎用；status 暴露积压；不做硬限制（与 v2 对 runaway 的态度一致：上限兜底 + 审计） |
| 快照文件写放大（每事件一写） | 事件粒度限 start/end/settled/消息级，工具调用只记最近 3 条；写入异步合并 |
| toolPolicy 误伤（策略过严导致 tab 内模型无法完成任务） | block 的 reason 说明了策略来源与边界，模型可按契约 return 受阻；用户接管后也可看到策略再决策重派 |

## 11. Backlog（有依据、暂不排期）

以下能力均有实现路径（AgentSession / 扩展 API 已确认），等实际使用中长出需求再排期：

| 能力 | 实现路径 | 暂缓理由 |
|---|---|---|
| 远程 compact（长任务上下文管理） | socket 增 `compact` 命令；`session_before_compact` 可注入"保留派遣目标相关信息"的自定义压缩指令；触发信号就是 tab_status 的 contextLevel | 需先有真实长任务 tab 积累体感；协议/快照已预留水位字段 |
| origin 侧 tab 面板（人用） | `ctx.ui.setWidget` 常驻面板：各 tab 的 phase/耗时/成本，轮询快照文件即可，不经 socket | 纯 UI 锦上添花；等 P2 快照稳定后价值才成立 |
| tab fork 变体（同任务多方案并行） | `ctx.navigateTree` / forkFrom + spawn：从某 tab 当前会话 fork 出新 tab 跑变体 | 编排复杂度高（变体归并、成本×N），无真实场景前不上 |
| 运行中 setModel / setThinkingLevel | socket 增命令，`pi.setThinkingLevel()` 等已确认存在 | 派遣时 `piArgs` 加 `--model` 已覆盖主场景；运行中切换心智负担高 |
| socket send 附带图片 | sendUserMessage 支持 images | 场景罕见 |

明确不做：实时事件流订阅（§2 非目标）、跨主机控制（同 v2）。
