/**
 * 通用「只读跟随」浮层（pi-tui）：左侧渲染某个会话文件的当前分支，底部一行输入。
 *
 * 参数化点（调用方决定）：
 *   - ownerProvider()  当前持有者（pid + 活动标签）或 null；每 tick 重新取；
 *   - makeItems(branch) 把分支转成逻辑行（默认 read.js 的 transcriptLines + 折叠）；
 *   - onSubmit(text, owner)  输入提交给谁（默认由调用方决定，例如写 pi-mailbox）。
 *
 * 只读不变量：本文件不写会话文件。唯一副作用是调用方在 onSubmit 里做的事。
 */
import { activeBranch, collapseToolRuns, readSessionDelta, transcriptLines } from "./read.js";

const STYLE = {
  user: { color: "accent", prefix: "❯ " },
  assistant: { color: "text", prefix: "  " },
  tool: { color: "muted", prefix: "  " },
  result: { color: "dim", prefix: "  " },
  meta: { color: "warning", prefix: "  " },
  system: { color: "muted", prefix: "  " },
};

function clock() {
  const now = new Date();
  return `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}:${String(now.getSeconds()).padStart(2, "0")}`;
}

/**
 * @param {object} opts
 * @param {object} opts.tuiKit  pi-tui 组件/工具注入：{ Editor, Key, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi }
 * @param {string} opts.sessionFile
 * @param {string} opts.title            顶部标题（一般是会话文件名）
 * @param {() => ({pid:number|null, label:string}|null)} [opts.ownerProvider]
 * @param {(branch:any[]) => {style:string,text:string}[]} [opts.makeItems]
 * @param {(text:string, owner:{pid:number|null,label:string}|null) => ({ok:boolean,reason:string})} [opts.onSubmit]
 * @param {number} [opts.intervalMs=1000]
 * @param {number} [opts.bodyMargin=9]
 * @param {number} [opts.fixedLines=0]    硬钉正文行数（测试/截图）
 * @param {number} [opts.toolRunLimit=4]  连续工具调用折叠阈值（0 = 不折叠）
 * @param {(owner:any) => string} [opts.hint]      覆盖底部提示
 * @param {(owner:any) => string} [opts.status]    覆盖状态行
 * @param {() => void} [opts.onClose]
 */
export function createFollowOverlay(opts) {
  const {
    tuiKit,
    sessionFile,
    title,
    ownerProvider = () => null,
    makeItems = defaultItems(opts.toolRunLimit ?? 4),
    onSubmit = () => ({ ok: false, reason: "只读跟随：未配置输入通道" }),
    intervalMs = 1000,
    bodyMargin = 9,
    fixedLines = 0,
    hint,
    status: statusOf,
    onClose,
  } = opts;
  if (!tuiKit?.Editor) throw new Error("createFollowOverlay: 缺少 tuiKit（pi-tui 组件）");
  const { Editor, Key, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } = tuiKit;

  return async (tui, theme, _keybindings, done) => {
    const editorTheme = {
      borderColor: (s) => theme.fg("accent", s),
      selectList: {
        selectedPrefix: (t) => theme.fg("accent", t),
        selectedText: (t) => theme.fg("accent", t),
        description: (t) => theme.fg("muted", t),
        scrollInfo: (t) => theme.fg("dim", t),
        noMatch: (t) => theme.fg("warning", t),
      },
    };
    const editor = new Editor(tui, editorTheme);

    let stream = { entries: [], size: 0, ino: 0, mtimeMs: 0, reset: true };
    try {
      stream = readSessionDelta(sessionFile, stream);
    } catch {
      /* 读不到就先空着 */
    }

    let owner = ownerProvider();
    let branch = activeBranch(stream.entries, stream.index);
    let scrollBack = 0;
    let expandTools = false;
    let status = defaultStatus(owner, statusOf);
    let cached = null;
    let revision = 0;
    let closed = false;
    let finished = false;

    const invalidate = () => {
      cached = null;
    };
    const refresh = () => {
      const previousSize = stream.size;
      const next = readSessionDelta(sessionFile, stream);
      stream = next;
      if (next.reset || next.size !== previousSize) {
        branch = activeBranch(next.entries, next.index);
        revision += 1;
        invalidate();
        tui.requestRender();
      }
      const now = ownerProvider();
      if ((now?.pid ?? null) !== (owner?.pid ?? null)) {
        owner = now;
        status = defaultStatus(owner, statusOf);
        invalidate();
        tui.requestRender();
      } else {
        owner = now;
      }
    };
    const ticker = setInterval(refresh, intervalMs);
    ticker.unref?.();
    const stop = () => {
      if (closed) return;
      closed = true;
      clearInterval(ticker);
      onClose?.();
    };
    const finish = () => {
      // 两条退出路径（Esc/Ctrl+C 与 /quit|/q|!q）共用：done() 只交还一次控制权，
      // 重复按键不再回调；done 自身的异常照常冒泡，不吞。
      if (finished) return;
      finished = true;
      stop();
      done();
    };

    editor.onSubmit = (value) => {
      const text = value.trim();
      editor.setText("");
      invalidate();
      if (!text) {
        tui.requestRender();
        return;
      }
      if (text === "/quit" || text === "/q" || text === "!q") {
        finish();
        return;
      }
      if (owner?.pid == null) {
        status = "✗ 没有持有者：不能转输（本窗口只读）";
      } else {
        const sent = onSubmit(text, owner);
        status = sent.ok ? `✓ ${clock()} ${sent.reason ?? "已发送"}` : `✗ ${sent.reason}`;
      }
      invalidate();
      tui.requestRender();
    };

    /** 正文可见行数：优先 opts.fixedLines，否则按终端高度算（至少 6 行）。 */
    const bodyLines = () => {
      if (fixedLines >= 6) return Math.floor(fixedLines);
      let rows = 30;
      try {
        rows = tui.terminal?.rows ?? 30;
      } catch {
        /* 拿不到行数就用默认 */
      }
      return Math.max(6, Math.floor(rows) - bodyMargin);
    };

    const transcript = (width) => {
      if (cached && cached.width === width && cached.revision === revision) return cached.lines;
      const out = [];
      const items = makeItems(branch, { expandTools });
      for (const item of items) {
        const { color, prefix } = STYLE[item.style] ?? STYLE.system;
        const prefixWidth = visibleWidth(prefix);
        const bodyWidth = Math.max(1, width - prefixWidth);
        // 工具调用行不折行：一条调用固定占一行（参数已在 read.js 里截到 100 字符）。
        if (item.style === "tool") {
          const single = item.text.split("\n")[0] ?? "";
          out.push(truncateToWidth(`${prefix}${theme.fg(color, truncateToWidth(single, bodyWidth))}`, width));
          continue;
        }
        item.text.split("\n").forEach((raw, index) => {
          const wrapped = wrapTextWithAnsi(raw, bodyWidth);
          wrapped.forEach((line, wrappedIndex) => {
            const lead = index === 0 && wrappedIndex === 0 ? prefix : " ".repeat(prefixWidth);
            out.push(truncateToWidth(`${lead}${theme.fg(color, line)}`, width));
          });
        });
      }
      cached = { width, revision, lines: out };
      return out;
    };

    const render = (width) => {
      const w = Math.max(1, width);
      const lines = [];
      lines.push(theme.fg("accent", "─".repeat(w)));
      lines.push(
        truncateToWidth(
          `${theme.fg("accent", theme.bold("🔭 只读跟随"))} ${theme.fg("text", title)} ${theme.fg("dim", "· 不持锁 / 不写盘")}`,
          w,
        ),
      );
      lines.push(truncateToWidth(theme.fg("muted", status), w));
      lines.push(theme.fg("dim", "─".repeat(w)));

      const body = transcript(w);
      const visible = bodyLines();
      const total = body.length;
      const maxScroll = Math.max(0, total - visible);
      if (scrollBack > maxScroll) scrollBack = maxScroll;
      const end = Math.max(0, total - scrollBack);
      const start = Math.max(0, end - visible);
      const view = body.slice(start, end);
      for (let i = view.length; i < visible; i += 1) lines.push("");
      lines.push(...view);

      lines.push(theme.fg("dim", "─".repeat(w)));
      const inputLines = editor.render(Math.max(1, w - 2));
      for (const line of inputLines) lines.push(` ${line}`);
      const footer = hint
        ? hint(owner)
        : owner?.pid
          ? "Enter 转发给对方 • PgUp/PgDn 翻看 • Ctrl+T 展开/折叠工具调用 • Esc 退出（只读，不写对方会话）"
          : "当前无人持有：只能看 • PgUp/PgDn 翻看 • Ctrl+T 展开/折叠工具调用 • Esc 退出";
      lines.push(truncateToWidth(theme.fg("dim", footer), w));
      return lines;
    };

    const handleInput = (data) => {
      if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
        finish();
        return;
      }
      if (matchesKey(data, Key.ctrl("t"))) {
        expandTools = !expandTools;
        scrollBack = 0;
        invalidate();
        tui.requestRender();
        return;
      }
      if (matchesKey(data, Key.pageUp)) {
        scrollBack += Math.max(1, Math.floor(bodyLines() / 2));
        invalidate();
        tui.requestRender();
        return;
      }
      if (matchesKey(data, Key.pageDown)) {
        scrollBack = Math.max(0, scrollBack - Math.max(1, Math.floor(bodyLines() / 2)));
        invalidate();
        tui.requestRender();
        return;
      }
      if (matchesKey(data, Key.end)) {
        scrollBack = 0;
        invalidate();
        tui.requestRender();
        return;
      }
      editor.handleInput(data);
      invalidate();
      tui.requestRender();
    };

    return { render, handleInput, invalidate };
  };
}

function defaultItems(toolRunLimit) {
  return (branch, { expandTools = false } = {}) =>
    toolRunLimit > 0 && !expandTools
      ? collapseToolRuns(transcriptLines(branch, { maxEntries: 300 }), { limit: toolRunLimit })
      : transcriptLines(branch, { maxEntries: 300 });
}

function defaultStatus(owner, statusOf) {
  if (statusOf) return statusOf(owner);
  return owner?.pid
    ? `跟随 pid ${owner.pid}（${owner.label ?? "?"}）`
    : "当前没有活进程持锁（可能已关闭）";
}
