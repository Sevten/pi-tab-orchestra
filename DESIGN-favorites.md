# 收藏项目一键启动（favorites）

> 基于 DESIGN-v2 tab 形态的增量功能：用户配置常用项目目录，一键在该目录启动 pi；
> 已有该目录的 pi 窗口则直接复用聚焦，没有则新建 tmux 窗口进入**新会话**（裸切换）。
> 状态：**未实现**，本文为设计文档。

## 1. 目标与非目标

### 目标

- 用户维护一份常用项目目录清单（收藏），每项一个短名
- `/fav <name>` 一键去该项目：tmux 里已有该目录的 pi 窗口 → 复用聚焦；没有 → 新建窗口开新会话，落地等待用户输入
- `/fav` 无参数 = picker：列出收藏项并标注 running / new，回车执行
- 用户手动启动的 pi（unmanaged 窗口）同样能被识别复用

### 非目标

- Agent 工具（模型侧不感知 favorites，派遣类任务走既有 `switch_project`）——远期若有需求（如"帮我打开 api 项目"）再补一个读 favorites 转发的薄工具
- 收藏项绑定会话：新建分支固定 clean 新会话，不做 adopt/carry 选择
- 收藏项额外启动参数（如自动注入消息）——favorites 永远是裸操作

## 2. 存储

`~/.pi/agent/pi-project-switcher/favorites.json`（与 `tabs.json`、mailbox 同一状态目录）：

```json
[
  { "name": "api", "path": "/opt/workspace/coding/api", "createdAt": "..." }
]
```

- `name` 唯一，缺省取目录 basename；仅用于命令寻址与展示，匹配**只看 path**
- 允许直接编辑文件；命令侧提供增删

## 3. 目录→存活 pi 的匹配

分两层，全部复用现有数据源，路径经 realpath 归一后比较：

1. **管理中的 tab**：ownership 注册表 `project` 字段比对
2. **unmanaged pi 窗口**：`listWindows()` 已含 `paneCurrentPath`；新增纯函数按路径过滤（沿用 `unmanagedPiWindows` 的 pi/node 命令判定）

边界：同目录多个存活 pi → 不猜，弹 picker 让用户选（与 `/tabs` 交互哲学一致）。

## 4. 命令语义

| 用法 | 行为 |
|---|---|
| `/fav <name>` | 一键执行（见 §5） |
| `/fav` | picker：收藏项列表，每项标注 **running（有存活 pi，复用）/ new（将新建）** |
| `/fav add [name]` | 将**当前项目目录**加入收藏（name 缺省 = 目录 basename；重名报错） |
| `/fav remove <name>` | 移除收藏 |

## 5. 执行流程

```
/fav <name>
  ① 查 favorites.json 得 path（无此 name → 报错并列出可用收藏）
  ② 匹配存活 pi（§3）：
       命中 1 个  → tmux select-window 聚焦，结束
       命中多个   → picker 选一个后聚焦
       未命中     → ③
  ③ 新建分支 = /switch-project <path> 现有裸切换管道：
       guards 校验 → spawnTab（带 PI_PROJECT_SWITCHER_TAB env 标记，
       与现有手动新建一致）→ 不注入任何消息 → 面包屑照常
       （落地即等待用户输入；trust 未决时 tab 内原生弹窗，用户自行处理；
       无 waitForPiReady/注入门需求）
```

## 6. 与 /switch-project 的关系

共享新建管道，语义不同：

- `/switch-project <path>`：「去这个路径开新 tab」，每次都新建
- `/fav <name>`：「去这个项目工作」，复用优先，未命中才新建

独立命令而非加 reuse 参数：行为差异会让单一命令产生歧义，picker 交互也完全不同。

## 7. 实现

- 新文件 `favorites.ts`：读写 + 匹配纯函数（可单测）
- `index.ts`：注册 `/fav` 命令 + picker（复用现有 picker 风格）
- `tabs.ts` / `guards.ts` 基本不动；可能补一个按 `paneCurrentPath` 过滤的小纯函数

## 8. 远期 / 未实现事项备忘

| 项 | 状态 |
|---|---|
| `/fav` 命令族 + favorites.json + 路径匹配 | 本文已设计，待实现 |
| DESIGN-v2 §10.5 全回路 e2e（kickoff → tab 自主工作 → return_project → origin 收报，需真实模型调用） | 留待实际使用首验 |
| Agent 感知 favorites 的薄工具（仅当出现真实调用场景时） | 明确缓议 |
