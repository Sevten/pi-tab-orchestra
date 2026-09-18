# pi-project-switcher 设计文档 v2 —— tab 形态（当前设计）

pi 扩展：在一个窗口内自由管理多个 pi 进程（多项目、多任务），Agent 可自主派遣任务到后台 tab 并自动收回汇报。

**相对 v1（DESIGN.md，已实现并存档）的定位变化**：v1 的核心是"进程内会话替换"（`switchSession` 接力）。v2 确立 tab（独立 pi 进程 / tmux 窗口）为唯一形态，**v1 中可被 tab 取代的机制全部废弃，不再保留**（清单见 §0）。契约、面包屑、汇报骨架格式两版一致。

## 0. 相对 v1 的废弃清单

| v1 机制 | 废弃理由 | v2 替代 |
|---|---|---|
| 进程内会话替换管道（`switchSession` + followUp 排队 + `waitForIdle` + veto + stale-ctx 防呆） | 换项目 = 开/切 tab，pi 进程自身永不替换会话；v1 §9.1 的踩坑大多随管道消失 | tab 编排（§4） |
| takeover 形态与降级逻辑 | 不保留第二形态；无 tmux 环境即无 tab 功能（§2 非目标） | — |
| 冷却确认 + 持久化切换历史（history.ts） | 它防的是切换的 cache 成本；焦点切换零成本，往返自由 | 无（删除） |
| 单回合单派遣限制 | tab 化后"同回合并行派遣多个任务"是合法能力， runaway 由 tab 上限兜底 | tab 数量上限（§7） |
| 链式回溯的栈式 `switchSession` 弹跳 | 回程 = 邮箱直达 origin 会话，路由只依赖面包屑 | 邮箱（§4.2） |
| #4/#5 本项目切换作为独立场景 | 同项目多任务 = 同目录多 tab；tab 内会话管理用 pi 原生 `/resume`/`-r`/`-c`，扩展不包装 | 普通 tab |
| carry/adopt 作为独立管道 | 降级为一个参数：新 tab 打开哪个会话文件（§4.1 ③） | 会话准备三式 |
| §8 cache 成本的大部分分析 | 缓存跟会话内容走，不跟进程走；tab-adopt/carry 的请求与 takeover 一字不差 | 仅保留"派遣消息是冷请求"事实 |
| 交互式命令的 briefing/kickoff 输入框（v1.1 已删） | 手动命令是裸操作：创建/切换 tab，落地即等待用户输入 | 裸切换语义（§3） |
| `return_project` 的 switchSession 回程 | 会把 origin 会话文件劫持进错误进程（双进程同写冲突） | 邮箱回程（§4.2） |

**保留的 v1 资产**：契约模板（return/stay）、汇报骨架、面包屑格式（enter/leave 两条 CustomEntry）、briefing 自包含规范、路径护栏纯函数、`list_sessions` 工具。这些与形态无关，逐字沿用。

## 1. 可行性验证（2026-09-18 本机实测）

扩展运行在 pi 进程内，直接 `node:child_process` 调 tmux CLI。所需原语全部验证通过：

| 能力 | tmux 命令 | 验证结果 |
|---|---|---|
| 创建进程（指定 cwd） | `new-window -c <dir> -n <label> '<env> pi --session <file>'`（命令必须是最后一个参数，`-P -F` 等旗标在前） | ✓ cwd 正确 |
| 自由切换焦点 | `select-window` | ✓ 来回切换，运行中进程不受影响 |
| 交换前后台位置 | `swap-window -s <当前> -t <目标>` | ✓ 原生命令，语义见 §6 |
| 销毁进程 | `kill-window`；优雅退出 `send-keys "/quit" Enter` | ✓（`/quit` 见官方 usage.md） |
| 就地顶替 | `respawn-pane -k -c <dir> 'pi -c'` | ✓ 原生命令，销毁式，需确认 |
| 注入首条消息 | `set-buffer -- <text>` + `paste-buffer -t <win>`（bracketed paste，多行安全）+ `send-keys Enter` 提交 | ✓ 实测 pi 编辑器正确收到多行文本 |
| 探测死活/命令/cwd | `list-windows -F '#{pane_dead} #{pane_current_command} #{pane_current_path}'` | ✓ |
| 读取进程输出 | `capture-pane -p` | ✓ |
| tab 形态标记 | 窗口命令内联 `PI_PROJECT_SWITCHER_TAB=<json> pi -c`（不依赖 tmux ≥3.4 的 `-e`） | ✓ env 可见 |

前提：**用户 pi 运行在 tmux 内**（`TMUX` 环境变量存在）。这是完整体验的条件而非负担——"自由切换全屏交互程序"必须由终端复用器完成，pi 官方原生支持 tmux（docs/tmux.md）。不在 tmux 内时本扩展的 tab 功能不可用并明确提示（不做降级形态）。

## 2. 目标与非目标

### 目标

- 用户在一个窗口内自由创建/切换/交换/关闭多个 pi 进程（跨项目、跨任务），切换瞬间完成且不打断任何进程的流式输出
- Agent 通过工具自主派遣：briefing/契约随 tab 启动注入，任务在后台自治运行，终态自动汇报回派遣方会话
- 会话连续性：adopt/clean/carry 三式决定 tab 打开哪个会话文件；tab 内用户随时可接管、追问（完整 TUI）
- 手动命令裸切换：不注入任何消息，落地即等待用户输入
- 同回合并行派遣多个 tab 是合法能力

### 非目标

- 单进程内并行流式（一个进程一个 agent loop，物理约束）
- 无 tmux 环境的支持与降级形态
- 多 tmux server / 自定义 socket / 嵌套 tmux（只操作 `$TMUX` 指向的当前 server）
- 在 pi 进程内包装/替代原生会话管理（tab 内 `/resume` 等原生能力直接用）

## 3. 概念模型

- **tab** = tmux 窗口 = 独立 pi 进程 = 独立项目上下文 + 一个会话文件。没有"主进程"概念，所有 tab 平权，焦点所在即前台
- **tab 形态自知**：spawn 时内联 `PI_PROJECT_SWITCHER_TAB` 环境变量（JSON：origin 会话信息、邮箱路径、tab 元数据）。tab 内扩展启动钩子读取标记：写 enter 面包屑、令 `return_project` 走邮箱。无标记 = 非扩展创建的普通 pi，不参与回程
- **手动 = 裸操作**：用户在场，切换/创建后下一步本就是用户输入，不携带 briefing/kickoff/契约（Agent 派遣才需要，因为对方没有你的对话上下文且需要触发消息）

## 4. 核心管道（唯一管道）

### 4.1 派遣（switch_project，创建 tab）

```
模型调用 switch_project({ mode, path, sessionId?, briefing/kickoff, onComplete, … })
  ① 护栏校验（§7）
  ② ownership 检查：目标会话未被任何存活 tab 持有（§6）
  ③ 会话准备（mode 的全部含义，公开 API）：
       clean → SessionManager.create(path) + flush 强制落盘
               （create 惰性持久化，`pi --session` 需要磁盘上有带目标 cwd 的 header——v1 §9.1-2 经验仍适用）
       adopt → 使用目标会话文件（touch mtime 维持 /resume 排序合理，非必需）
       carry → SessionManager.forkFrom(当前会话文件, path)
  ④ spawn tab：
       tmux new-window -c <目标项目> -n <label> -P -F '#{window_id}\t#{pane_id}' \
         'PI_PROJECT_SWITCHER_TAB=<json> exec pi --session <file>'
       `pi --session <file>` 直接指定会话文件，确定性命中，无"最近会话"竞态
  ⑤ 就绪探测（waitForPiReady，注入前的强制门）：
       轮询 pane_current_command 离开 shell（bash/zsh→node）且 pane 存活，
       capture-pane 无 "Project trust" 弹窗字样，再静置 ~1.2s 等 TUI 画完；
       超时（60s）或 pane 死亡 → 判定失败，如实报错且**不注入消息**
       （向选择器弹窗粘贴文本可能误触选项，这是注入前必须过弹窗检查的原因）
  ⑥ 注入首条消息 = briefing/kickoff + 完成契约（模板见 §8）：
       set-buffer（argv 传参不经 shell）→ paste-buffer（bracketed paste，
       pi 编辑器把多行粘贴当字面文本而非提交）→ send-keys Enter 提交，
       这条消息同时是 tab 内 agent 的首个触发
  ⑦ 面包屑：origin 会话写 leave；enter 由 tab 内扩展的 session_start 钩子
     读取 env 标记写入（幂等：已有 enter 则跳过，/reload 安全）
  ⑧ 工具立即返回："tab 已启动（id/label）"——派遣方零打扰，可继续手头工作甚至同回合再派
```

### 4.2 回程（return_project，tab 内）

```
tab 内模型调 return_project(report)
  ① 读本会话 enter 面包屑 → origin（cwd, sessionId, file）
  ② 本会话写 leave 面包屑（→ origin）
  ③ 写邮箱：~/.pi/agent/pi-project-switcher/mailbox/<originSessionId>-<ts>-<rand>.json
     内容 = report 全文 + 元数据（from tab id/label, at, 唯一 id）
  ④ tab 自身处置：契约默认 stay（窗口保留，用户可接管）；
     /return-project --close 或配置 autoClose 时 send-keys "/quit"
```

### 4.3 收报（origin 侧邮箱轮询）

```
每个 pi 进程的扩展常驻 setInterval（默认 3s，unref）扫描 mailbox 目录
  → 发现本会话 ID 的邮件 → 校验/去重（唯一 id，处理即删）
  → pi.sendUserMessage(report, { deliverAs: "followUp" })
     followUp 排队到当前回合结束后注入，不打断正在进行的流式输出
  → 状态栏提示 "report from <tab label>"
```

链式派遣（A→B→C）无需专门机制：C 的 enter 面包屑指向 B 的会话，邮箱按 sessionId 送达 B 侧进程，逐级整合后逐级回报。

## 5. 工具与命令

### 工具（LLM 调用）

```
switch_project({
  path: string,              // 目标项目绝对路径，必须已存在且像项目
  mode: "adopt" | "clean" | "carry",   // 决定 tab 打开哪个会话文件
  sessionId?: string,        // adopt 必填（来自 list_sessions）
  briefing?: string,         // clean 必填；自包含任务书
  kickoff?: string,          // adopt 必填；注入目标会话的首条消息
  onComplete?: "return" | "stay",      // 契约策略，缺省按 mode（沿用 v1 默认表）
  name?: string,             // tab 标签 / 会话显示名
  reason?: string,           // 派遣原因，写入面包屑
})

list_tabs()                  // 只读：本扩展管理的存活 tab（id/label/project/activeAt）
list_sessions(project)       // 沿用 v1：adopt 选目标用

return_project({             // 仅 tab 形态会话内有效（有 enter 面包屑）
  report: string,            // 骨架见 §8
  --close 语义由命令提供，工具不含（模型不关窗口）
})
```

模型无销毁 tab 的工具——close 只给用户命令，防误杀正在工作的进程。

### 命令（用户手动，裸操作）

- `/tabs`：picker 列出存活 tabs（label + 项目 + 活跃时间）+ close 子项 + 新建入口
- `/switch-project <path> [name]`：校验后创建 tab（clean）；无参数 = picker（tabs 分区 + 本项目会话 adopt + 其他项目 clean），全部裸切换
- `/return-project [--close]`：弹输入框可选填汇报（留空 = 不注入、仅记录），tab 内走邮箱
- `/quit`：pi 原生命令，退出即释放本 tab

## 6. tab 注册表与 ownership

**真源是 tmux server**（窗口列表 + pane 状态），注册表只是簿记：

- 内存映射 `{ windowId → { label, project, sessionId, file } }`，持久化 `~/.pi/agent/pi-project-switcher/tabs.json`（pi 重启后可认领自己开的窗口）
- 每次操作前 `list-windows` 核对存活；`pane_dead=1` 自动清册
- **ownership 规则**：一个会话文件同时只被一个 tab 持有；冲突时拒绝并提示聚焦已有 tab
- 标签 `window_name = <project>-<短会话id>`，用户可 rename——**面包屑是身份真源，label 仅展示**

**切换的三种语义**（`/tabs` 可选，默认 focus）：

| 模式 | 命令 | 语义 |
|---|---|---|
| focus（默认） | `select-window` | 焦点跳转，位置不动 |
| swap | `swap-window` | 目标进当前槽位，当前的退后台（双活） |
| replace | `respawn-pane -k` + 创建 | 销毁当前任务原地开新任务（需确认） |

## 7. 护栏

1. **禁止 mkdir**：目标必须已存在
2. **项目标记**：`.git` / `AGENTS.md` / `CLAUDE.md` / `package.json` / `.pi` 之一
3. **绝对路径强制**
4. **tab 数量上限**（默认 8）：超限拒绝，防失控增殖
5. **ownership 冲突拒绝**（§6）
6. **spawn 失败检测**：pane dead/超时 → 清理并报错，不注入消息
7. **注入保护**：send-keys 前确认 pane 存活且 `pane_current_command` 为 pi，避免打进 shell
8. **邮箱幂等**：唯一 id，注入即删
9. **trust 不绕过**：tab 内 pi 是完整 TUI，未信任项目原生弹窗，扩展不碰
10. **工具结果如实回报**：spawn/注入/邮箱任一环节失败都如实告知模型，不允许"假想已派遣"

## 8. 契约与汇报模板（沿用 v1 §7.2，逐字）

语言策略：骨架英文，内容随用户语言。

**契约（return）**，拼接在 briefing/kickoff 末尾：

> ---- Dispatch contract: This task was dispatched from a session in project "{originProject}". Completion criteria: {criteria, default "task goal achieved and results committed or verified"}. On completion, call return_project with a report; if blocked on a user decision, likewise return and state the blocker. If you lack information, ask the user in this session first — do not return just to retrieve information. The report must include: outcome, changed files, commit hash, open items.

**契约（stay）**：

> ---- Dispatch contract: This task runs in this session. When finished, stay in this session and wait for user instructions; do not call return_project. If a report is needed, output it directly in this session.

**汇报骨架**（return_project 的 report 引导）：

```
[RETURN REPORT | complete | blocked | needs-decision | cancelled | deviation]
Outcome: <one line>
Changes: <file list, commit hash>
Open items: <"none" if empty>
(deviation only) Reason for deviating: <why the default policy was overridden>
```

**场景速查**（v1 §7.2 实例在 tab 形态下的对应，文本模板不变）：

| 场景 | 操作 |
|---|---|
| 派遣-汇报（adopt+return） | adopt 开 tab，契约 return，完成邮箱回报 |
| 派遣-新任务（clean+stay） | clean 开 tab，契约 stay，完成后窗口保留等接管 |
| 并行多任务 | 同回合多次派遣（受 tab 上限约束） |
| 研究→实施迁移 | carry 开 tab（全量历史 fork），用户随时切过去接管 |
| 任务撤销 | B 内用户说"别做了" → 按契约 deviation 回报 |
| 用户接管 | 任何时刻切到该 tab，直接对话；接管后即普通会话 |

## 9. 代码结构

```
pi-project-switcher/
├── index.ts            # 工具/命令注册（switch_project / list_tabs / list_sessions / return_project；/tabs /switch-project /return-project）
├── dispatch.ts         # 派遣编排：校验 → 会话准备 → spawn → 注入 → 面包屑
├── tabs.ts             # tmux 封装：new/select/swap/replace/kill/list/send-keys（命令构造为纯函数）
├── ownership.ts        # 注册表：持久化、存活核对、会话持有判定
├── mailbox.ts          # 邮箱：写（tab 侧）/ 轮询注入（origin 侧）
├── discovery.ts        # list_sessions（v1 原样）
├── guards.ts           # 路径/标记/上限/ownership 纯函数（v1 基础上删冷却）
├── breadcrumbs.ts      # 面包屑读写（v1 格式，删栈式回溯——邮箱按 sessionId 直达）
├── templates.ts        # 契约/汇报/工具文案常量（v1 沿用）
├── DESIGN.md           # v1 存档（已实现形态的历史记录）
├── DESIGN-v2.md        # 本文档
├── test/               # 纯函数单测（node --test）
└── scripts/
    ├── e2e-tabs.ts     # 手动 e2e：真 tmux + 真 pi，验证 spawn/就绪/粘贴（无模型调用）
    └── e2e-marker.ts   # 手动 e2e：env 标记 → tab 内扩展写入 enter 面包屑（无模型调用）
```

删除：`switch.ts`（会话替换管道）、`history.ts`（冷却历史）。测试：纯函数单测（tmux 命令构造、ownership、邮箱解析）+ 本机 tmux 真机 e2e。

## 10. 实施状态

1. ✓ **tabs.ts + ownership.ts + `/tabs`**：tmux 封装、注册表、focus/swap/close/新建
2. ✓ **switch_project 派遣**（clean/adopt/carry 全模式）：spawn + 就绪探测 + 契约注入
3. ✓ **邮箱回程**：tab 内 return_project（面包屑/env 标记 → 邮箱）+ origin 轮询 followUp 注入
4. ✓ **单测 43 项全过；两类无模型 e2e 通过**（spawn/就绪/粘贴、enter 面包屑接线）
5. ⏳ **全回路 e2e**（kickoff 触发 → tab 自主工作 → return_project → origin 收报）需真实模型调用，留待实际使用首验

## 11. 风险与未决

| 风险 | 处理 |
|---|---|
| 注入落在弹窗/未就绪 UI 上（trust、config 选择器） | waitForPiReady 强制门：command 离开 shell + 无 "Project trust" 字样 + 静置；超时不注入、如实报错 |
| 用户手动 rename/kill 窗口 | 面包屑与 tabs.json 为真源；死窗口自动清册 |
| 邮箱堆积（tab 被强杀未删邮件） | 邮件 TTL（默认 7 天）清理；注入幂等 |
| tab 内 pi 未装本扩展（用户级安装缺失） | 无 enter 面包屑 → 回程报错提示安装；派遣前可检测目标项目能否运行扩展（观察项） |
| tmux extended-keys 配置 | 注入只用纯文本+Enter，不受影响 |
| 派遣时目标项目 trust 未决 | tab 内完整 TUI 原生弹窗，无需扩展处理 |
