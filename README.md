# pi-project-switcher

在一个 tmux 窗口集里管理多个 pi 进程（tab）：手动开/切/关，或让 Agent 把任务派遣到后台 tab，完成后自动汇报回来。设计文档正本在项目枢纽 `/opt/workspace/projects/pi-project-switcher/docs/`：现行设计 `DESIGN-v2.md`（tab 形态）；结构化控制通道（状态/中途干预/过程观察，待实现）`DESIGN-v3.md`；收藏项目一键启动（/fav，待实现）`DESIGN-favorites.md`；v1 存档 `DESIGN.md`。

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
| `/tabs` | 列出所有 tab：focus 切换焦点 / swap 交换前后台 / close 关闭 / new 新开。手动启动的 pi 窗口也会列出（标注 unmanaged），可 focus，不可 swap/close |
| `/switch-project <路径>` | 在别的项目开一个新 tab（落地即等待你输入） |
| `/switch-project` | picker：当前项目的旧会话 adopt 成 tab，或去别的项目开新 tab |
| `/switch-here <路径>` | 把当前会话迁到目标项目并**原地切换**：不新开 tab、不退出 pi，保持 tmux 窗口布局 |
| `/return-project [--close]` | （在 tab 里）给派遣来源发一份报告；`--close` 发完退出 |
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

派遣消息末尾会拼一份契约，tab 据此行事：

- **return**（adopt 默认）：完成/受阻/超范围时必须 `return_project`，报告含结果、改动文件、commit、遗留项
- **stay**（clean/carry 默认）：做完留在原地等你来

## 注意

- pi 必须运行在 tmux 内，否则 tab 功能不可用（会明确报错，无降级）
- 一个会话文件同时只能被一个 tab 打开（重复派遣会被拒绝并提示聚焦已有 tab）
- 依赖：tmux、全局安装 pi；tab 内 pi 需能读到本扩展（上面的用户级安装即满足）
