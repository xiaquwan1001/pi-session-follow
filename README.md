# pi-session-follow

> **本仓已归档（2026-12-06）**：源码与 git 历史曾并入 monorepo `xiaquwan1001/pi-plugins`（路径 `pi-session-follow/`），**该目录已于 2026-12-07 删除**（monorepo commit `d02eb62`），功能由 **`pi-session-integrity`** 取代（`npm i pi-session-integrity`，会话「一个写者」守卫 + 主人指针 + 只读跟随）。本仓只读保留为历史快照，**不再对应任何在维护的源码**；`pi-session-follow@0.1.2`（2026-12-08 起全部版本已 `deprecated`），新项目请勿再依赖。


**只读跟随另一个进程正在写的 pi 会话**：增量 tail `session.jsonl`、还原当前分支、
用 pi-tui 画一个文本浮层；输入经 `pi-mailbox` 转给持有者，**从不写被跟随的会话**。

从 `pi-session-lock` 0.6.x 的「只读跟随」拆出来，单独成包：

- `pi-session-lock` 只留单写者锁（claim / peek / release / 让锁）；
- 本包提供可复用的读取面 + 浮层，`pi-sub-view` 之类的「旁观者」直接 `import` 读取面。

## 安装

```bash
pi install ~/pi-plugins/pi-session-follow          # 包形态：pi.extensions → extensions/follow.js
# 或作为库被别的插件依赖（package.json dependencies + 本地 node_modules 软链）
```

CLI（可选）：

```bash
ln -s ~/pi-plugins/pi-session-follow/bin/pi-session-follow ~/.local/bin/pi-session-follow
pi-session-follow <session-id|session-file>       # 等价： pi --no-session "/follow <target>"
```

## 用法

```text
/follow <session-id|session-file>   打开只读跟随浮层（TUI）
```

- 转录每 `PI_SESSION_FOLLOW_INTERVAL_MS`（默认 1000ms）增量解析；按 `(ino,size)` 判重扫，
  只吃完整行（半截 JSON 留到下一轮），compaction 原地重写会从头重放。
- 正文高度跟终端走（`rows - 9`，至少 6 行）；`PI_SESSION_FOLLOW_LINES` 可硬钉。
- 连续工具调用超过 `PI_SESSION_FOLLOW_TOOL_RUN`（默认 4，0=不折叠）条时折叠成
  「首条 + 一行摘要 + 末条」；`Ctrl+T` 临时展开/折叠。
- 底部输入 `Enter` → 写 `<mailbox>/inbox/<pid>/`，由持有者的 pi-mailbox
  `sendUserMessage(deliverAs="steer")` 注入。持有者没有名册/心跳过期时只读，界面明说。
- `PgUp/PgDn` 翻看，`End` 回到底部，`Esc` 退出。

持有者怎么认：名册（`<mailbox>/presence/*.json`）里 `sessionFile` 相同且心跳 ≤90s 的那个 pid。

## 库接口（给 pi-session-lock / pi-sub-view 这类插件）

```js
import { readSessionDelta, activeBranch, transcriptLines, collapseToolRuns } from "pi-session-follow/read";
import { mailboxRoot, readPresence, findPresenceBySession, sendToMailbox } from "pi-session-follow/mailbox";
import { createFollowOverlay } from "pi-session-follow/overlay"; // 需要注入 pi-tui 组件
```

- `read` 面零 pi 依赖，纯 Node；`overlay` 需要 `tuiKit`
  （`{ Editor, Key, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi }`，由宿主扩展从
  `@earendil-works/pi-tui` 传入 —— 这样浮层库可以脱离 pi 单测，也不会拖重复模块实例）。
- `pi-session-lock` 用 `createFollowOverlay` 组合自己的 `/session-lock-follow`（带会话锁 owner 文案）；
  `pi-sub-view` 只用 `read` 面的增量解析/分支还原。

## 不变量与边界

- **不写会话文件、不 spawn 进程**；唯一写盘是 pi-mailbox 的 inbox。
- 渲染是简化版（不是对方窗口的滚动缓冲）：不展开工具输出、不还原 compaction 投影、不渲染旁支。
- `compaction` 期间读取可能看到旧/不完整的一条（pi 加载器会跳过坏行）；要完整回放用 `/export`。
- 真正做「一写多读」得改上游：`_rewriteFile` 改用 temp+rename，读者每轮 reopen。

## 测试

```bash
node test/follow.test.mjs     # 增量解析/截断重扫/分支/渲染/折叠/mailbox/名册查找
node test/overlay.test.mjs    # 浮层渲染 + 输入提交（解析不到 pi-tui 时 SKIP 77）
npm test
```

## 相关

- `~/pi-plugins/pi-session-lock` —— 单写者锁；冲突时的「fork / 只读跟随」策略由它组合本包。
- `~/pi-plugins/pi-mailbox` —— inbox/presence 文件协议的所有者。
