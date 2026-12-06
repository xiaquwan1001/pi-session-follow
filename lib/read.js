/**
 * 只读跟随的读取面（纯函数，不依赖 pi）：增量解析会话 JSONL → 当前分支 → 逻辑行。
 *
 * 为什么这样读：会话文件是 append-only，但 compaction 会用 truncate 原地重写
 *（上游 #8300 的写坏风险也来自这里）⇒ 必须按 (ino,size) + 首 4 KiB 指纹判重扫；
 * 按 64 KiB 分块读（重写 200 MB 时不一次分配 200 MB）；entries 只留末 N 条，
 * 另存 id→parentId 索引以免丢链；只吃完整行，末尾半截留到下一轮；只还原最后一条的
 * parentId 链（不渲染旁支）。
 *
 * 本文件**只读**：不写会话文件、不 spawn 进程。发言走 lib/mailbox.js。
 */
import fs from "node:fs";
import { createHash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";

/** 单次 readSync 的字节上限：增量再大也只有这么大的一次分配。 */
const CHUNK_BYTES = 64 * 1024;
/** 头部指纹取多少字节：等大/变大的原地重写靠它识别。 */
const HEAD_BYTES = 4 * 1024;
/** entries 常驻窗口（渲染的 maxEntries 是另一件事，这里限的是内存）。 */
const DEFAULT_MAX_ENTRIES = 2000;
/** 被窗口裁掉、只能从索引认出来的祖先，在 activeBranch 里用这个 type 占位。 */
const EVICTED_TYPE = "__evicted__";

/** 读取失败/文件不在时的「原状态」返回（fail-open：跟随不能因此停摆）。 */
function carriedState(prev, ino, mtimeMs) {
  return {
    entries: prev?.entries ?? [],
    size: prev?.size ?? 0,
    ino: prev?.ino ?? ino,
    mtimeMs: mtimeMs ?? 0,
    reset: false,
    headHash: prev?.headHash,
    headLen: prev?.headLen,
    index: prev?.index instanceof Map ? prev.index : new Map(),
  };
}

/** 前 length 字节的 sha256（hex）。 */
function sha256(buf, length) {
  return createHash("sha256").update(buf.subarray(0, length)).digest("hex");
}

/**
 * 增量读取会话文件。
 * @param {string} sessionFile
 * @param {null | {ino?:number,size?:number,entries?:any[],headHash?:string,headLen?:number,index?:Map<string,string|null>}} prev
 *   上次返回的状态，原样传回即可（index 由本函数原地维护，调用方不要改它）
 * @param {{maxEntries?:number, chunkBytes?:number, headBytes?:number}} [opts]
 *   maxEntries = entries 窗口（默认 2000）
 * @returns {{entries:any[], size:number, ino:number, mtimeMs:number, reset:boolean,
 *   headHash:string, headLen:number, index:Map<string,string|null>}}
 */
export function readSessionDelta(sessionFile, prev = null, opts = {}) {
  const chunkBytes = Math.max(1024, opts.chunkBytes ?? CHUNK_BYTES);
  const headBytes = Math.max(64, opts.headBytes ?? HEAD_BYTES);
  const maxEntries = Math.max(1, opts.maxEntries ?? DEFAULT_MAX_ENTRIES);

  let stat;
  try {
    stat = fs.statSync(sessionFile);
  } catch {
    return carriedState(prev, 0, 0);
  }
  const ino = Number(stat.ino);
  const headLen = Math.min(headBytes, stat.size);

  let fd = null;
  let headBuf = null;
  let headHash;
  try {
    fd = fs.openSync(sessionFile, "r");
    // 头部指纹：内容一样 = 还是同一个会话（append），变了 = 原地重写（compaction）。
    headBuf = Buffer.allocUnsafe(Math.max(1, headLen));
    const headRead = headLen > 0 ? fs.readSync(fd, headBuf, 0, headLen, 0) : 0;
    headHash = sha256(headBuf, headRead);
  } catch {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* 关不掉也只能算了 */
      }
    }
    return carriedState(prev, ino, stat.mtimeMs);
  }

  // 头部指纹按「上一轮哈希了多少字节」对齐比较：小文件长过 4 KiB 是追加不是重写，
  // 而等长/变长但头部被改写必须判成 reset。headHash 缺失的旧状态只按 (ino,size) 判。
  const prevHeadLen = Number.isFinite(prev?.headLen) ? prev.headLen : headLen;
  const headIntact =
    !prev ||
    typeof prev.headHash !== "string" ||
    prevHeadLen > stat.size ||
    sha256(headBuf, prevHeadLen) === prev.headHash;

  // ino 换了 / 变小了 / 头部指纹变了 ⇒ 上一轮的 entries 全部作废重扫。
  const reset = !prev || prev.ino !== ino || stat.size < (prev.size ?? 0) || !headIntact;
  const from = reset ? 0 : prev.size ?? 0;

  if (!reset && stat.size === from) {
    try {
      fs.closeSync(fd);
    } catch {
      /* ignore */
    }
    return {
      entries: prev.entries ?? [],
      size: from,
      ino,
      mtimeMs: stat.mtimeMs,
      reset: false,
      headHash,
      headLen,
      index: prev.index instanceof Map ? prev.index : new Map(),
    };
  }

  const entries = reset ? [] : [...(prev.entries ?? [])];
  const index = reset || !(prev.index instanceof Map) ? new Map() : prev.index;
  // committed = 已完整消费（含换行）的字节数；pending = 还没等到换行的那截（< 一行）。
  let committed = 0;
  let pending = "";
  const takeLines = (block) => {
    for (const line of block.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let entry;
      try {
        entry = JSON.parse(trimmed);
      } catch {
        continue; /* 半截/损坏的行直接跳过：跟随不能因为一条坏行停摆 */
      }
      entries.push(entry);
      if (entry && typeof entry.id === "string") {
        index.set(entry.id, typeof entry.parentId === "string" ? entry.parentId : null);
      }
    }
  };

  try {
    const decoder = new StringDecoder("utf8");
    let pos = from;
    while (pos < stat.size) {
      const want = Math.min(chunkBytes, stat.size - pos);
      const buf = Buffer.allocUnsafe(want);
      const read = fs.readSync(fd, buf, 0, want, pos);
      if (read <= 0) break;
      pos += read;
      // 分块边界可能切断多字节字符 / 一行 ⇒ decoder + pending 拼起来再切行。
      const text = pending + decoder.write(buf.subarray(0, read));
      const lastNewline = text.lastIndexOf("\n");
      if (lastNewline === -1) {
        pending = text;
        continue;
      }
      const complete = text.slice(0, lastNewline + 1);
      pending = text.slice(lastNewline + 1);
      committed += Buffer.byteLength(complete, "utf8");
      takeLines(complete);
    }
  } catch {
    /* 读到一半失败：保留已解析的部分，下一轮从 committed 处续读（fail-open） */
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      /* ignore */
    }
  }

  return {
    entries: entries.length > maxEntries ? entries.slice(entries.length - maxEntries) : entries,
    size: from + committed,
    ino,
    mtimeMs: stat.mtimeMs,
    reset,
    headHash,
    headLen,
    index,
  };
}

/**
 * 当前分支：最后一条条目的 parentId 链（文件是 append-only，最后一条就是当前 leaf）。
 * 头部的 session 行没有 id，不参与。
 *
 * entries 被窗口裁短后，链会走到窗口边缘；传上 readSessionDelta 返回的 index
 * （id→parentId），就能用轻量占位（`evicted: true`，transcriptLines 会忽略）继续回溯到根。
 * @param {any[]} entries
 * @param {Map<string,string|null>} [index]
 */
export function activeBranch(entries, index = null) {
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
    const parentId = typeof leaf.parentId === "string" && leaf.parentId ? leaf.parentId : null;
    if (!parentId) break;
    const known = byId.get(parentId);
    if (known) {
      leaf = known;
      continue;
    }
    if (!(index instanceof Map) || !index.has(parentId)) break;
    leaf = { id: parentId, parentId: index.get(parentId) ?? null, type: EVICTED_TYPE, evicted: true };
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
