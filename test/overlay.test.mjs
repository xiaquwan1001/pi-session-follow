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
const done = () => {};
const component = await factory(fakeTui, theme, {}, done);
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

// —— 退出路径回归：Esc / Ctrl+C / /quit 都必须 done() 一次、onClose 一次，且不抛异常 ——
// 只读跟随浮层的工厂签名是 pi 的 (tui, theme, keybindings, done)；漏接 done 会在真机上变成
// uncaughtException: ReferenceError: done is not defined。
const openExitProbe = async (closeSpy, doneSpy) => {
  const probe = createFollowOverlay({
    tuiKit: loaded.tuiKit,
    sessionFile,
    title: "s.jsonl",
    ownerProvider: () => ({ pid: 4242, label: "在线但空闲" }),
    intervalMs: 60_000,
    onSubmit: () => ({ ok: true, reason: "已投递" }),
    onClose: closeSpy,
  });
  return probe(fakeTui, theme, {}, doneSpy);
};

const exits = [
  { name: "Esc", press: (c) => c.handleInput("\u001b") },
  {
    name: "Ctrl+C",
    press: (c) => c.handleInput("\u0003"),
  },
  {
    name: "/quit",
    press: (c) => {
      for (const ch of "/quit") c.handleInput(ch);
      c.handleInput("\r");
    },
  },
];
for (const exit of exits) {
  let closes = 0;
  let dones = 0;
  const overlay = await openExitProbe(
    () => {
      closes += 1;
    },
    () => {
      dones += 1;
    },
  );
  assert.doesNotThrow(() => exit.press(overlay), `退出方式 ${exit.name} 不应抛异常`);
  assert.equal(dones, 1, `退出方式 ${exit.name}：done() 应恰好调用一次`);
  assert.equal(closes, 1, `退出方式 ${exit.name}：onClose() 应恰好调用一次`);
  // 关掉之后再按键（Esc 再来一次）不能重复回调。
  overlay.handleInput("\u001b");
  assert.equal(dones, 1, `退出方式 ${exit.name}：重复退出不应再调 done()`);
  assert.equal(closes, 1, `退出方式 ${exit.name}：重复退出不应再调 onClose()`);
}

// done 自身抛出的异常必须冒泡，不能被退出路径吞掉。
{
  const overlay = await openExitProbe(
    () => {},
    () => {
      throw new Error("done boom");
    },
  );
  assert.throws(() => overlay.handleInput("\u001b"), /done boom/);
}

fs.rmSync(root, { recursive: true, force: true });
console.log("OVERLAY: OK");
