/**
 * 解析 `/follow` 的目标：会话文件路径 / id / id 前缀。
 * 只在交互式 TUI 里有意义；`SessionManager` 延迟 import，纯库消费方不会被迫加载 pi。
 */
import fs from "node:fs";
import path from "node:path";

export async function resolveFollowTarget(arg, opts = {}) {
  const cwd = opts.cwd ?? process.cwd();
  const current = opts.currentSessionFile ?? null;
  if (!arg) return current;
  const looksLikePath = arg.includes("/") || arg.endsWith(".jsonl") || arg.startsWith("~");
  if (looksLikePath) {
    const expanded = arg.startsWith("~") ? path.join(process.env.HOME ?? "", arg.slice(1)) : arg;
    const abs = path.resolve(cwd, expanded);
    try {
      return fs.realpathSync(abs);
    } catch {
      return abs;
    }
  }
  const SessionManager = opts.SessionManager;
  if (!SessionManager) return null;
  try {
    const infos = await SessionManager.listAll();
    const exact = infos.find((info) => info.id === arg);
    if (exact) return exact.path;
    const prefix = infos.filter((info) => info.id.startsWith(arg));
    if (prefix.length === 1) return prefix[0].path;
  } catch {
    /* 列表失败就只认路径 */
  }
  return null;
}
