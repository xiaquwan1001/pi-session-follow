#!/usr/bin/env node
// pi-session-follow 自测：增量解析（截断/半截行）、分支还原、渲染、折叠、mailbox 投递/名册查找。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { activeBranch, collapseToolRuns, readSessionDelta, transcriptLines } from "../lib/read.js";
import { findPresenceBySession, mailboxRoot, readPresence, sendToMailbox } from "../lib/mailbox.js";

let failures = 0;
const test = (name, fn) => {
  try {
    fn();
    console.log(`PASS ${name}`);
  } catch (err) {
    failures++;
    console.log(`FAIL ${name} — ${err.message}`);
  }
};

const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-follow-test-"));
const sessionFile = path.join(root, "s.jsonl");

const header = { type: "session", version: 3, id: "sess-1", timestamp: "2026-12-05T00:00:00.000Z", cwd: root };
const entry = (id, parentId, message, timestamp = "2026-12-05T00:00:01.000Z") => ({
  type: "message",
  id,
  parentId,
  timestamp,
  message,
});
const user = (text, ts) => ({ role: "user", content: text, timestamp: Date.now() });
const assistant = (blocks, extra = {}) => ({ role: "assistant", content: blocks, timestamp: Date.now(), ...extra });

const lines = [
  header,
  entry("a1", null, user("你好，帮我看下这个 bug")),
  entry("a2", "a1", assistant([{ type: "text", text: "先看看日志。" }, { type: "toolCall", name: "read", arguments: { path: "src/a.ts" } }])),
  // 旁支：从 a2 长出一条（后面又回到主分支，所以它不是 leaf）
  entry("b1", "a2", user("另一个分支的消息")),
  entry("a3", "a2", { role: "toolResult", toolName: "read", content: [{ type: "text", text: "line1\nline2" }], isError: false, timestamp: Date.now() }),
  entry("a4", "a3", assistant([{ type: "text", text: "已经定位到问题。" }])),
];
fs.writeFileSync(sessionFile, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);

test("增量读取：全量解析 + 只吃完整行", () => {
  const first = readSessionDelta(sessionFile, null);
  assert.equal(first.reset, true);
  assert.equal(first.entries.length, lines.length);
  assert.equal(first.size, fs.statSync(sessionFile).size);

  // 追加半截行：不能被当成条目，size 也不能越过它
  const extra = JSON.stringify(entry("b2", "b1", user("半截")));
  fs.appendFileSync(sessionFile, extra.slice(0, 20));
  const second = readSessionDelta(sessionFile, first);
  assert.equal(second.entries.length, lines.length, "半截行不该被解析");
  assert.equal(second.size, first.size);

  // 补齐后能读到
  fs.appendFileSync(sessionFile, `${extra.slice(20)}\n`);
  const third = readSessionDelta(sessionFile, second);
  assert.equal(third.entries.length, lines.length + 1);
  assert.equal(third.entries.at(-1).id, "b2");
});

test("截断（compaction 原地重写）触发重扫", () => {
  const before = readSessionDelta(sessionFile, null);
  fs.writeFileSync(sessionFile, `${[header, entry("c1", null, user("重写后的会话"))].map((l) => JSON.stringify(l)).join("\n")}\n`);
  const after = readSessionDelta(sessionFile, before);
  assert.equal(after.reset, true);
  assert.equal(after.entries.length, 2);
  assert.equal(activeBranch(after.entries).at(-1).id, "c1");
  // 恢复成完整样本，供后面的用例使用
  fs.writeFileSync(sessionFile, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
});

test("分支还原：从最后一条回溯 parentId 链（不含旁支）", () => {
  const { entries } = readSessionDelta(sessionFile, null);
  const branch = activeBranch(entries);
  assert.deepEqual(
    branch.map((e) => e.id),
    ["a1", "a2", "a3", "a4"],
  );
});

test("渲染：用户/助手/工具调用可见，工具输出默认隐藏", () => {
  const { entries } = readSessionDelta(sessionFile, null);
  const items = transcriptLines(activeBranch(entries));
  const text = items.map((i) => i.text).join("\n");
  assert.match(text, /你好，帮我看下这个 bug/);
  assert.match(text, /先看看日志/);
  assert.match(text, /⏵ read\(/);
  assert.match(text, /已经定位到问题/);
  assert.ok(!text.includes("line2"), "toolResult 默认不展开");
  assert.ok(!text.includes("另一个分支的消息"), "旁支不渲染");
  assert.equal(items.filter((i) => i.style === "user").length, 1);
});

test("渲染：toolResults=true 时展开工具输出首行", () => {
  const { entries } = readSessionDelta(sessionFile, null);
  const items = transcriptLines(activeBranch(entries), { toolResults: true });
  const results = items.filter((i) => i.style === "result");
  assert.equal(results.length, 1);
  assert.match(results[0].text, /read: line1/);
  assert.ok(!results[0].text.includes("line2"));
});

test("渲染：compaction / branch_summary 有可见行", () => {
  const branch = [
    { type: "compaction", id: "z1", parentId: null, summary: "之前聊了很多\n细节", timestamp: "" },
    { type: "branch_summary", id: "z2", parentId: "z1", summary: "换了个方向", timestamp: "" },
  ];
  const items = transcriptLines(activeBranch(branch));
  assert.match(items[0].text, /上下文已压缩：之前聊了很多/);
  assert.match(items[1].text, /分支摘要：换了个方向/);
});

test("折叠：一段连续工具调用超过上限时留首/末条 + 摘要（不把整页占满）", () => {
  const mk = (n) => Array.from({ length: n }, (_, i) => ({ style: "tool", text: `⏵ bash({"command":"cmd-${i + 1}"})` }));
  const items = [
    { style: "user", text: "帮我改这个 bug" },
    ...mk(10),
    { style: "assistant", text: "改完了" },
  ];
  const collapsed = collapseToolRuns(items, { limit: 4 });
  assert.equal(collapsed.length, 5, "用户行 + 首条 + 摘要 + 末条 + 助手行");
  assert.equal(collapsed[0].style, "user");
  assert.match(collapsed[1].text, /cmd-1\b/);
  assert.equal(collapsed[2].style, "meta");
  assert.match(collapsed[2].text, /省略 8 条工具调用（bash×10）/);
  assert.match(collapsed[3].text, /cmd-10/);
  assert.equal(collapsed.at(-1).style, "assistant");

  // 阴性控制：没超上限就一条不折
  const short = collapseToolRuns([...mk(4), { style: "assistant", text: "完" }], { limit: 4 });
  assert.equal(short.length, 5);
  assert.ok(!short.some((i) => i.style === "meta"));

  // 名字统计按次数降序、去括号参数
  const mixed = collapseToolRuns(
    [
      ...Array.from({ length: 3 }, () => ({ style: "tool", text: "⏵ read({\"path\":\"a\"})" })),
      ...Array.from({ length: 6 }, () => ({ style: "tool", text: "⏵ bash({\"command\":\"x\"})" })),
    ],
    { limit: 2 },
  );
  assert.match(mixed[1].text, /bash×6 read×3/);
});

test("mailbox：没有名册时拒绝投递", () => {
  const mailboxDir = path.join(root, "mailbox");
  const res = sendToMailbox({ pid: process.pid, text: "hi", mailboxDir });
  assert.equal(res.ok, false);
  assert.match(res.reason, /没有 mailbox 名册/);
});

test("mailbox：心跳新则写入 inbox，文件名带时间戳", () => {
  const mailboxDir = path.join(root, "mailbox");
  fs.mkdirSync(path.join(mailboxDir, "presence"), { recursive: true });
  fs.writeFileSync(
    path.join(mailboxDir, "presence", `${process.pid}.json`),
    JSON.stringify({ pid: process.pid, heartbeatAt: new Date().toISOString(), busy: false }),
  );
  assert.equal(readPresence(process.pid, mailboxDir)?.pid, process.pid);
  const res = sendToMailbox({ pid: process.pid, text: "  转一句话  ", from: "test", mailboxDir });
  assert.equal(res.ok, true, res.reason);
  const files = fs.readdirSync(path.join(mailboxDir, "inbox", String(process.pid)));
  assert.equal(files.length, 1);
  const payload = JSON.parse(fs.readFileSync(path.join(mailboxDir, "inbox", String(process.pid), files[0]), "utf8"));
  assert.equal(payload.text, "转一句话");
  assert.equal(payload.from, "test");
  assert.ok(payload.expiresAt, "默认带有效期");
});

test("mailbox：心跳过期/pid 已死时拒绝", () => {
  const mailboxDir = path.join(root, "mailbox2");
  fs.mkdirSync(path.join(mailboxDir, "presence"), { recursive: true });
  fs.writeFileSync(
    path.join(mailboxDir, "presence", `${process.pid}.json`),
    JSON.stringify({ pid: process.pid, heartbeatAt: new Date(Date.now() - 10 * 60_000).toISOString() }),
  );
  const stale = sendToMailbox({ pid: process.pid, text: "x", mailboxDir });
  assert.equal(stale.ok, false);
  assert.match(stale.reason, /心跳已过期/);

  fs.writeFileSync(
    path.join(mailboxDir, "presence", "999999.json"),
    JSON.stringify({ pid: 999999, heartbeatAt: new Date().toISOString() }),
  );
  const dead = sendToMailbox({ pid: 999999, text: "x", mailboxDir });
  assert.equal(dead.ok, false);
  assert.match(dead.reason, /已经不在/);
});


// 契约 D1：sendToMailbox 的目录根与 pi-mailbox 同式（PI_MAILBOX_DIR > 旧别名 > home）。
// 之前这里只认 PI_MAILBOX_DIR，旧别名（pi-auto / wechat 的覆盖名）被静默忽略 ⇒ 投到没人轮询的目录。
const withMailboxEnv = (patch, fn) => {
  const keys = ["PI_MAILBOX_DIR", "PI_AUTO_MAILBOX_DIR", "PI_WECHAT_MAILBOX"];
  const saved = new Map(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  Object.assign(process.env, patch);
  try {
    return fn();
  } finally {
    for (const k of keys) {
      const v = saved.get(k);
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
};

test("mailbox：没传 mailboxDir 时环境变量决定根（旧别名也算，PI_MAILBOX_DIR 优先）", () => {
  const dir = path.join(root, "mailbox-env");
  fs.mkdirSync(path.join(dir, "presence"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "presence", `${process.pid}.json`),
    JSON.stringify({ pid: process.pid, heartbeatAt: new Date().toISOString(), busy: false }),
  );
  const viaAlias = withMailboxEnv({ PI_WECHAT_MAILBOX: dir }, () => sendToMailbox({ pid: process.pid, text: "走别名" }));
  assert.equal(viaAlias.ok, true, viaAlias.reason);
  assert.ok(viaAlias.file.startsWith(path.join(dir, "inbox", String(process.pid))), viaAlias.file);

  // 正式名设成空目录 ⇒ 别名不再被读（负向控制）
  const empty = path.join(root, "mailbox-empty");
  fs.mkdirSync(empty, { recursive: true });
  const shadowed = withMailboxEnv({ PI_MAILBOX_DIR: empty, PI_WECHAT_MAILBOX: dir }, () =>
    sendToMailbox({ pid: process.pid, text: "x" }),
  );
  assert.equal(shadowed.ok, false);
  assert.match(shadowed.reason, /没有 mailbox 名册/);
});

test("名册按会话文件找持有者（相对路径也认，过期心跳不算）", () => {
  const mailboxDir = path.join(root, "mailbox-lookup");
  const sess = path.join(root, "lookup.jsonl");
  fs.writeFileSync(sess, "");
  fs.mkdirSync(path.join(mailboxDir, "presence"), { recursive: true });
  fs.writeFileSync(
    path.join(mailboxDir, "presence", `${process.pid}.json`),
    JSON.stringify({ pid: process.pid, sessionFile: sess, heartbeatAt: new Date().toISOString() }),
  );
  assert.equal(findPresenceBySession(sess, { mailboxDir })?.pid, process.pid);
  assert.equal(findPresenceBySession(path.join(root, "other.jsonl"), { mailboxDir }), null);
  fs.writeFileSync(
    path.join(mailboxDir, "presence", `${process.pid}.json`),
    JSON.stringify({ pid: process.pid, sessionFile: sess, heartbeatAt: new Date(Date.now() - 600_000).toISOString() }),
  );
  assert.equal(findPresenceBySession(sess, { mailboxDir }), null, "过期心跳不算持有者");
});

test("mailboxRoot：PI_MAILBOX_DIR 优先、~ 展开；默认 home", () => {
  const old = process.env.PI_MAILBOX_DIR;
  try {
    process.env.PI_MAILBOX_DIR = "~/mbox";
    assert.equal(mailboxRoot(), path.join(os.homedir(), "mbox"));
    delete process.env.PI_MAILBOX_DIR;
    assert.equal(mailboxRoot(), path.join(os.homedir(), ".pi", "agent", "mailbox"));
  } finally {
    if (old === undefined) delete process.env.PI_MAILBOX_DIR;
    else process.env.PI_MAILBOX_DIR = old;
  }
});

// —— §2.3 ① 分块读：一次 readSync 不超过 64 KiB（大文件不再一次吃掉整个增量）——
// 计数包装：调用期间记录每次 fs.readSync 的 (length, position)。
const withReadSyncSpy = (fn) => {
  const real = fs.readSync;
  const calls = [];
  fs.readSync = function spy(fd, buffer, offset, length, position) {
    calls.push({ length, position });
    return real.call(this, fd, buffer, offset, length, position);
  };
  try {
    return { calls, result: fn() };
  } finally {
    fs.readSync = real;
  }
};

test("增量读分块：大文件单次 readSync ≤ 64 KiB，小追加只读那点增量", () => {
  const bigFile = path.join(root, "big.jsonl");
  const total = 3000;
  const rows = [JSON.stringify(header)];
  for (let i = 1; i <= total; i += 1) {
    rows.push(JSON.stringify(entry(`g${i}`, i === 1 ? null : `g${i - 1}`, user("x".repeat(80)))));
  }
  fs.writeFileSync(bigFile, `${rows.join("\n")}\n`);
  assert.ok(fs.statSync(bigFile).size > 4 * 65536, "样本要够大（> 4 个分块）");

  const opts = { maxEntries: total + 1 }; // 本用例只看分块，不撞 entries 窗口
  const first = withReadSyncSpy(() => readSessionDelta(bigFile, null, opts));
  assert.equal(first.result.entries.length, total + 1);
  assert.ok(first.calls.length >= 4, `应分多块读，实际 ${first.calls.length} 次`);
  const maxRead = Math.max(...first.calls.map((c) => c.length));
  assert.ok(maxRead <= 64 * 1024, `单次读 ${maxRead} 字节 > 64 KiB`);
  assert.equal(activeBranch(first.result.entries).at(-1).id, `g${total}`);

  // 阴性控制：只追加一行 ⇒ 只读那一行的字节数（不是把整个文件再读一遍）
  const tail = `${JSON.stringify(entry(`g${total + 1}`, `g${total}`, user("尾巴")))}\n`;
  fs.appendFileSync(bigFile, tail);
  const second = withReadSyncSpy(() => readSessionDelta(bigFile, first.result, opts));
  assert.equal(second.result.reset, false, "纯追加不该 reset");
  assert.equal(second.result.entries.at(-1).id, `g${total + 1}`);
  const body = second.calls.filter((c) => c.position !== 0); // position=0 是 4 KiB 头部指纹
  assert.deepEqual(body, [{ length: Buffer.byteLength(tail), position: first.result.size }]);
});

test("半行跨块/跨轮：超过一个分块的单行，等到换行才被消费", () => {
  const file = path.join(root, "longline.jsonl");
  fs.writeFileSync(file, `${JSON.stringify(header)}\n`);
  const first = readSessionDelta(file, null);
  const long = JSON.stringify(entry("L1", null, user("长".repeat(70_000))));
  assert.ok(Buffer.byteLength(long) > 3 * 65536, "这一行要横跨多个分块");
  fs.appendFileSync(file, long); // 没有换行 ⇒ 本轮一条都不吃
  const second = readSessionDelta(file, first);
  assert.equal(second.entries.length, 1, "没有换行就不该解析");
  assert.equal(second.size, first.size, "size 不能越过半截行");
  fs.appendFileSync(file, "\n");
  const third = readSessionDelta(file, second);
  assert.equal(third.entries.length, 2);
  assert.equal(third.entries.at(-1).id, "L1");
  assert.equal(third.entries.at(-1).message.content.length, 70_000, "跨块拼回来的行不能缺字节");
  assert.equal(third.size, fs.statSync(file).size);
});

// —— §2.3 ③ 等大原地重写：只看 (ino, size 变小) 抓不住，靠首 4 KiB 指纹 ——
test("等大原地重写：头部指纹变了就 reset（纯追加不 reset）", () => {
  const file = path.join(root, "rewrite.jsonl");
  const one = `${JSON.stringify(header)}\n${JSON.stringify(entry("r1", null, user("原始内容")))}`;
  fs.writeFileSync(file, one);
  const first = readSessionDelta(file, null);
  const ino = fs.statSync(file).ino;

  // 阴性控制：变大且头部不变（追加式重写）⇒ 不 reset
  const appended = `${one}\n${JSON.stringify(entry("r2", "r1", user("追加")))}\n`;
  fs.writeFileSync(file, appended);
  const second = readSessionDelta(file, first);
  assert.equal(second.reset, false);
  assert.deepEqual(
    second.entries.map((e) => e.id),
    ["sess-1", "r1", "r2"],
  );

  // 阳性：同样 ino、同样字节数，但首 4 KiB 被改写 ⇒ 必须 reset
  const rewritten = appended.replace("原始内容", "篡改内容");
  assert.equal(Buffer.byteLength(rewritten), Buffer.byteLength(appended), "重写必须等长");
  fs.writeFileSync(file, rewritten);
  assert.equal(fs.statSync(file).ino, ino, "ino 不变才是原地重写");
  const third = readSessionDelta(file, second);
  assert.equal(third.reset, true, "等大原地重写没被识别");
  assert.match(third.entries[1].message.content, /篡改内容/);
  assert.equal(third.entries.length, 3, "reset 后不能残留上一轮的条目");
});

// —— §2.3 ② entries 有界 + id→parent 索引 ——
test("entries 有界：只留末 N 条，带索引仍能回溯整条分支", () => {
  const file = path.join(root, "bounded.jsonl");
  const total = 2100;
  const rows = [JSON.stringify(header)];
  for (let i = 1; i <= total; i += 1) {
    rows.push(JSON.stringify(entry(`n${i}`, i === 1 ? null : `n${i - 1}`, user(`第 ${i} 条`))));
  }
  fs.writeFileSync(file, `${rows.join("\n")}\n`);

  const state = readSessionDelta(file, null);
  assert.equal(state.entries.length, 2000, "默认只留末 2000 条");
  assert.equal(state.entries[0].id, "n101");
  assert.equal(state.entries.at(-1).id, "n2100");
  assert.ok(state.index instanceof Map, "要带 id→parentId 索引");

  // 阳性：带索引回溯 ⇒ 整条链完整（被裁掉的祖先用 evicted 占位）
  const branch = activeBranch(state.entries, state.index);
  assert.equal(branch.length, total);
  assert.equal(branch[0].id, "n1");
  assert.equal(branch[0].parentId, null);
  assert.equal(branch.at(-1).id, "n2100");
  assert.equal(branch.filter((e) => e.evicted).length, 100);
  assert.equal(transcriptLines(branch).length, 400, "占位不进渲染（只剩渲染窗口里的 400 条）");

  // 阴性控制：不给索引就只能在窗口边缘停下（这正是索引要防的丢链）
  const naive = activeBranch(state.entries);
  assert.equal(naive.length, 2000);
  assert.equal(naive[0].id, "n101");

  // maxEntries 可经 opts 覆盖
  const small = readSessionDelta(file, null, { maxEntries: 50 });
  assert.equal(small.entries.length, 50);
  assert.equal(small.entries[0].id, "n2051");
  assert.equal(activeBranch(small.entries, small.index).length, total);

  // 跨轮：追加后窗口仍 2000 条，索引沿用 ⇒ 链仍到根
  let prev = state;
  for (let i = total + 1; i <= total + 5; i += 1) {
    fs.appendFileSync(file, `${JSON.stringify(entry(`n${i}`, `n${i - 1}`, user(`第 ${i} 条`)))}\n`);
    prev = readSessionDelta(file, prev);
  }
  assert.equal(prev.entries.length, 2000, "增量后仍受 N 限制");
  assert.equal(activeBranch(prev.entries, prev.index).length, total + 5);
  assert.equal(activeBranch(prev.entries, prev.index).at(-1).id, `n${total + 5}`);
});

fs.rmSync(root, { recursive: true, force: true });
console.log(failures === 0 ? "FOLLOW: OK" : `FOLLOW: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
