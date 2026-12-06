#!/usr/bin/env node
// 浮层冒烟：用本机 pi 的 pi-tui 真组件跑 render/输入路径。
// 解析不到安装目录时诚实 SKIP（77）。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadPi } from "./_pi.mjs";

const loaded = await loadPi();
if (!loaded?.tuiKit?.Editor) {
  console.log("SKIP overlay: 解析不到 @earendil-works/pi-tui（设 PI_SESSION_FOLLOW_PI_DIR 可显式指定）");
  process.exit(77);
}
const { createFollowOverlay } = await import("../lib/overlay.js");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-follow-overlay-"));
const sessionFile = path.join(root, "s.jsonl");
const entry = (id, parentId, message) => ({ type: "message", id, parentId, timestamp: "", message });
fs.writeFileSync(
  sessionFile,
  [
    { type: "session", id: "s", timestamp: "" },
    entry("u1", null, { role: "user", content: "看下这个" }),
    entry("a1", "u1", { role: "assistant", content: [{ type: "text", text: "好的" }] }),
  ]
    .map((l) => JSON.stringify(l))
    .join("\n") + "\n",
);

// 用真组件但最小 theme stub（避免依赖主题单例初始化）。
const theme = { fg: (_c, s) => s, bold: (s) => s };
const fakeTui = { terminal: { rows: 30 }, requestRender() {} };
const submitted = [];
const factory = createFollowOverlay({
  tuiKit: loaded.tuiKit,
  sessionFile,
  title: "s.jsonl",
  ownerProvider: () => ({ pid: 4242, label: "在线但空闲" }),
  intervalMs: 60_000,
  onSubmit: (text, owner) => {
    submitted.push([text, owner.pid]);
    return { ok: true, reason: "已投递" };
  },
});
const component = await factory(fakeTui, theme, {}, () => {});
const strip = (s) => String(s).replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
const frame = strip(component.render(60).join("\n"));
assert.match(frame, /只读跟随/);
assert.match(frame, /看下这个/);
assert.match(frame, /好的/);
assert.match(frame, /pid 4242/);
for (const ch of "hello") component.handleInput(ch);
component.handleInput("\r");
assert.deepEqual(submitted, [["hello", 4242]]);
assert.match(strip(component.render(60).join("\n")), /已投递/);
fs.rmSync(root, { recursive: true, force: true });
console.log("OVERLAY: OK");
