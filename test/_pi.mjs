// 测试用 pi 模块加载器：从本机 pi 安装目录取同一份 @earendil-works 模块。
// 找不到时返回 undefined，调用方打 SKIP（诚实跳过，不假 PASS）。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export function findPiDir() {
  const candidates = [];
  if (process.env.PI_SESSION_FOLLOW_PI_DIR) candidates.push(process.env.PI_SESSION_FOLLOW_PI_DIR);
  const releases = path.join(os.homedir(), ".pi", "agent", "install", "releases");
  let names = [];
  try {
    names = fs.readdirSync(releases);
  } catch {
    names = [];
  }
  for (const name of names.filter((n) => /^\d/.test(n)).sort().reverse()) {
    candidates.push(path.join(releases, name, "node_modules", "@earendil-works", "pi-coding-agent"));
  }
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, "dist", "index.js"))) return candidate;
  }
  return undefined;
}

/** @returns {Promise<{pi:any, tuiKit:any}|undefined>} */
export async function loadPi() {
  const dir = findPiDir();
  if (!dir) return undefined;
  const pi = await import(pathToFileURL(path.join(dir, "dist", "index.js")).href);
  const tuiDir = path.join(dir, "..", "pi-tui", "dist", "index.js");
  const tui = await import(pathToFileURL(tuiDir).href);
  try {
    pi.initTheme?.(process.env.PI_SESSION_FOLLOW_THEME ?? "dark");
  } catch {
    /* 主题名不可用就用默认 */
  }
  return {
    pi,
    tuiKit: {
      Editor: tui.Editor,
      Key: tui.Key,
      matchesKey: tui.matchesKey,
      truncateToWidth: tui.truncateToWidth,
      visibleWidth: tui.visibleWidth,
      wrapTextWithAnsi: tui.wrapTextWithAnsi,
    },
  };
}
