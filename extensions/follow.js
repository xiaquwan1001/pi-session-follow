/**
 * 独立插件：`/follow <session-id|session-file>` 打开只读跟随浮层。
 *
 * 不持锁、不写被跟随的会话；底部输入经 pi-mailbox 转给持有者（名册里有该会话的 pid）。
 * 需要会话锁的「冲突时跟随」语义时，由 pi-session-lock 引入本包的库自行组合。
 */
import fs from "node:fs";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Editor, Key, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { createFollowOverlay } from "../lib/overlay.js";
import { findPresenceBySession, sendToMailbox } from "../lib/mailbox.js";
import { resolveFollowTarget } from "../lib/target.js";

const INTERVAL_MS = Number(process.env.PI_SESSION_FOLLOW_INTERVAL_MS ?? 1000);
const FOLLOW_LINES = Number(process.env.PI_SESSION_FOLLOW_LINES ?? 0);
const TOOL_RUN = Number(process.env.PI_SESSION_FOLLOW_TOOL_RUN ?? 4);

/** @param {any} pi */
export default function follow(pi) {
  pi.registerCommand("follow", {
    description: "只读跟随另一个进程在用的会话（不持锁、不写盘；输入经 pi-mailbox 转给对方）",
    handler: async (args, ctx) => {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("🔭 只读跟随需要 TUI 模式（rpc/print 下没有自定义界面）。", "error");
        return;
      }
      const target = await resolveFollowTarget(args.trim(), {
        cwd: ctx.cwd,
        currentSessionFile: ctx.sessionManager.getSessionFile() ?? null,
        SessionManager,
      });
      if (!target) {
        ctx.ui.notify(`🔭 找不到要跟随的会话：${args.trim() || "(当前会话)"}`, "error");
        return;
      }
      if (!fs.existsSync(target)) {
        ctx.ui.notify(`🔭 会话文件不存在：${target}`, "error");
        return;
      }
      const ownerProvider = () => {
        const hit = findPresenceBySession(target);
        if (!hit) return null;
        const beat = Date.parse(hit.presence.heartbeatAt ?? "");
        const fresh = Number.isFinite(beat) && Date.now() - beat < 90_000;
        const busy = Boolean(hit.presence.busy);
        return {
          pid: hit.pid,
          label: fresh ? (busy ? "在线且正在跑" : "在线但空闲") : "名册心跳已过期",
        };
      };
      try {
        await ctx.ui.custom(
          createFollowOverlay({
            tuiKit: { Editor, Key, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi },
            sessionFile: target,
            title: path.basename(target),
            ownerProvider,
            intervalMs: INTERVAL_MS,
            fixedLines: FOLLOW_LINES,
            toolRunLimit: TOOL_RUN,
            onSubmit: (text, owner) => {
              const sent = sendToMailbox({ pid: owner.pid, text, from: "follow" });
              return sent.ok ? { ok: true, reason: `已转给 pid ${owner.pid}` } : sent;
            },
          }),
        );
      } catch (error) {
        ctx.ui.notify(`🔭 跟随窗口打开失败：${String(error)}`, "error");
      }
    },
  });
}
