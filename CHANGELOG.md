# Changelog

## 0.1.1 — 2026-12-06

- 修：只读跟随浮层按 Esc / Ctrl+C / 输入 `/quit` 退出时 `done is not defined` 崩溃——工厂签名补回 pi 的
  第 4 个参数 `done`（拆包时漏接），并让 `done()` 只调用一次。回归测试覆盖三种退出方式。

- 测试脚本接受 overlay 用例的 77（缺 pi-tui 时诚实 SKIP），CI 裸机不再因此假红。
- 新增 `.github/workflows/ci.yml`（`npm test`）。

## 0.1.0 — 2026-12-06

从 `pi-session-lock` 0.6.x 拆出「只读跟随」能力（行为不变，包边界变了）：

- `lib/read.js`：`readSessionDelta` / `activeBranch` / `transcriptLines` / `collapseToolRuns`
  （原 `pi-session-lock/follow.mjs`）。
- `lib/mailbox.js`：`mailboxRoot` / `readPresence` / `findPresenceBySession` / `sendToMailbox`。
- `lib/overlay.js`：`createFollowOverlay({ tuiKit, sessionFile, ownerProvider, onSubmit, ... })`
  （原 `extensions/session-lock.ts` 内嵌的浮层；tui 组件改为注入，便于单测）。
- `extensions/follow.js`：独立 `/follow` 命令；`bin/pi-session-follow`。
- `pi-session-lock` 的 `/session-lock-follow` 改为组合本包（命令名保留）。
