/**
 * 只读跟随的读取面（纯函数，不依赖 pi）：增量解析会话 JSONL → 当前分支 → 逻辑行。
 *
 * 为什么这样读：会话文件是 append-only，但 compaction 会用 truncate 原地重写
 *（上游 #8300 的写坏风险也来自这里）⇒ 必须按 (ino,size) 判重扫；只吃完整行，
 * 末尾半截留到下一轮；只还原最后一条的 parentId 链（不渲染旁支）。
 *
 * 本文件**只读**：不写会话文件、不 spawn 进程。发言走 lib/mailbox.js。
 */
import fs from "node:fs";

/**
 * 增量读取会话文件。
 * @param {string} sessionFile
 * @param {{ino?:number,size?:number,entries?:any[]}|null} prev 上次读到的状态
 * @returns {{entries:any[], size:number, ino:number, mtimeMs:number, reset:boolean}}
 */
export function readSessionDelta(sessionFile, prev = null) {
  let stat;
  try {
    stat = fs.statSync(sessionFile);
  } catch {
    return { entries: prev?.entries ?? [], size: prev?.size ?? 0, ino: prev?.ino ?? 0, mtimeMs: 0, reset: false };
  }
  const ino = Number(stat.ino);
  const reset = !prev || prev.ino !== ino || stat.size < (prev.size ?? 0);
  const from = reset ? 0 : prev.size ?? 0;
  if (!reset && stat.size === from) {
    return { entries: prev.entries ?? [], size: from, ino, mtimeMs: stat.mtimeMs, reset: false };
  }

  let chunk = "";
  try {
    const fd = fs.openSync(sessionFile, "r");
    try {
      const length = stat.size - from;
      const buf = Buffer.alloc(length);
      const read = fs.readSync(fd, buf, 0, length, from);
      chunk = buf.subarray(0, read).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { entries: prev?.entries ?? [], size: prev?.size ?? 0, ino, mtimeMs: stat.mtimeMs, reset: false };
  }

  // 只吃完整行；末尾没有换行的那截留到下一轮（从它的起点继续读）。
  const lastNewline = chunk.lastIndexOf("\n");
  const complete = lastNewline === -1 ? "" : chunk.slice(0, lastNewline + 1);
  const consumed = Buffer.byteLength(complete, "utf8");
  const parsed = reset ? [] : [...(prev.entries ?? [])];
  for (const line of complete.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      parsed.push(JSON.parse(trimmed));
    } catch {
      /* 半截/损坏的行直接跳过：跟随不能因为一条坏行停摆 */
    }
  }
  return { entries: parsed, size: from + consumed, ino, mtimeMs: stat.mtimeMs, reset };
}

/**
 * 当前分支：最后一条条目的 parentId 链（文件是 append-only，最后一条就是当前 leaf）。
 * 头部的 session 行没有 id，不参与。
 */
export function activeBranch(entries) {
  const byId = new Map();
  for (const entry of entries) {
    if (entry && typeof entry.id === "string") byId.set(entry.id, entry);
  }
  let leaf = null;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry && typeof entry.id === "string" && entry.type !== "session") {
      leaf = entry;
      break;
    }
  }
  const chain = [];
  const seen = new Set();
  while (leaf && !seen.has(leaf.id)) {
    seen.add(leaf.id);
    chain.push(leaf);
    leaf = leaf.parentId ? byId.get(leaf.parentId) ?? null : null;
  }
  return chain.reverse();
}

function contentToText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text") parts.push(String(block.text ?? ""));
    else if (block.type === "image") parts.push("[image]");
  }
  return parts.join("\n");
}

function compactArgs(args) {
  if (args === undefined || args === null) return "";
  let text;
  try {
    text = typeof args === "string" ? args : JSON.stringify(args);
  } catch {
    text = String(args);
  }
  text = text.replace(/\s+/g, " ").trim();
  return text.length > 100 ? `${text.slice(0, 97)}…` : text;
}

function firstLine(text) {
  const line = String(text ?? "").trim().split("\n")[0] ?? "";
  return line.length > 160 ? `${line.slice(0, 157)}…` : line;
}

/**
 * 把分支渲染成逻辑行（不按宽度折行，也不带 ANSI；折行/上色由 UI 层做）。
 * @param {any[]} branch
 * @param {{maxEntries?:number, toolResults?:boolean, maxCharsPerEntry?:number}} [opts]
 * @returns {{style:"user"|"assistant"|"tool"|"result"|"meta"|"system", text:string}[]}
 */
export function transcriptLines(branch, opts = {}) {
  const maxEntries = opts.maxEntries ?? 400;
  const toolResults = opts.toolResults ?? false;
  const maxChars = opts.maxCharsPerEntry ?? 4000;
  const slice = branch.slice(-maxEntries);
  const out = [];

  const push = (style, text) => {
    let body = String(text ?? "").trimEnd();
    if (!body) return;
    if (body.length > maxChars) body = `${body.slice(0, maxChars)}\n…（截断，共 ${body.length} 字符）`;
    out.push({ style, text: body });
  };

  for (const entry of slice) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "compaction") {
      push("meta", `⟳ 上下文已压缩：${firstLine(entry.summary)}`);
      continue;
    }
    if (entry.type === "branch_summary") {
      push("meta", `↩ 分支摘要：${firstLine(entry.summary)}`);
      continue;
    }
    if (entry.type === "custom_message") {
      if (entry.display === false) continue;
      push("system", contentToText(entry.content));
      continue;
    }
    if (entry.type !== "message" || !entry.message) continue;
    const message = entry.message;
    const role = message.role;

    if (role === "user") {
      push("user", contentToText(message.content));
      continue;
    }
    if (role === "assistant") {
      const blocks = Array.isArray(message.content) ? message.content : [];
      const texts = [];
      for (const block of blocks) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "text") texts.push(String(block.text ?? ""));
        else if (block.type === "toolCall") {
          if (texts.length) {
            push("assistant", texts.join("\n"));
            texts.length = 0;
          }
          push("tool", `⏵ ${block.name}(${compactArgs(block.arguments)})`);
        }
      }
      if (texts.length) push("assistant", texts.join("\n"));
      if (message.stopReason === "error") push("meta", `⚠ 上一轮以错误结束：${message.errorMessage ?? "unknown"}`);
      continue;
    }
    if (role === "toolResult") {
      if (!toolResults) continue;
      const text = contentToText(message.content) || (message.isError ? "（工具报错）" : "（无输出）");
      push("result", `⎿ ${message.toolName ?? "tool"}: ${firstLine(text)}`);
      continue;
    }
    if (role === "bashExecution") {
      if (!toolResults) continue;
      push("tool", `$ ${message.command ?? ""}`);
      push("result", firstLine(message.output ?? ""));
      continue;
    }
    if (role === "custom") {
      if (message.display === false) continue;
      push("system", contentToText(message.content));
      continue;
    }
    if (role === "branchSummary") {
      push("meta", `↩ 分支摘要：${firstLine(message.summary)}`);
      continue;
    }
    if (role === "compactionSummary") {
      push("meta", `⟳ 上下文已压缩：${firstLine(message.summary)}`);
      continue;
    }
    if (role === "system") continue; // 系统提示不给人看
    // 未知自定义角色：尽力而为，别把窗口搞挂
    const fallback = contentToText(message.content);
    if (fallback) push("system", fallback);
  }
  return out;
}

/**
 * 折叠「连续工具调用」段：一段连续的 tool 行超过 limit 条时，只留首条 + 一行摘要 + 末条。
 *
 * 为什么：一条助手回合常常连着十几个工具调用（每个占 2–3 行折行），跟随窗口只有正文那么多行，
 * 结果整页都是 `⏵ bash({…})`，人和正文全被挤出去（2026-12-05 实测）。
 * @param {{style:string,text:string}[]} items transcriptLines 的输出
 * @param {{limit?:number}} [opts] limit = 一段最多留多少条（默认 4）
 */
export function collapseToolRuns(items, opts = {}) {
  const limit = Math.max(1, opts.limit ?? 4);
  const out = [];
  let i = 0;
  while (i < items.length) {
    if (items[i]?.style !== "tool") {
      out.push(items[i]);
      i += 1;
      continue;
    }
    let end = i;
    while (end < items.length && items[end].style === "tool") end += 1;
    const run = items.slice(i, end);
    if (run.length <= limit) {
      out.push(...run);
    } else {
      const counts = new Map();
      for (const item of run) {
        const name = /^⏵\s*([^\s(]+)/.exec(item.text)?.[1] ?? "tool";
        counts.set(name, (counts.get(name) ?? 0) + 1);
      }
      const hist = [...counts.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([name, n]) => `${name}×${n}`)
        .join(" ");
      out.push(run[0], { style: "meta", text: `… 省略 ${run.length - 2} 条工具调用（${hist}）` }, run[run.length - 1]);
    }
    i = end;
  }
  return out;
}
