/**
 * pi-session-follow —— 只读跟随（读会话 + 渲染 + 经 pi-mailbox 发言）的公共入口。
 *
 * 分层：
 *   lib/read.js     纯读取/解析（无 pi 依赖）
 *   lib/mailbox.js  pi-mailbox 文件协议（名册只读 + inbox 写入）
 *   lib/overlay.js  pi-tui 文本浮层（依赖 @earendil-works/pi-tui）
 *   lib/target.js   会话目标解析（SessionManager 由调用方注入）
 *
 * 消费方按需深路径引入，避免把 pi-tui 拖进纯读取场景（例如 pi-sub-view 只需要 read）。
 */
export * from "./read.js";
export * from "./mailbox.js";
export * from "./target.js";
export { createFollowOverlay } from "./overlay.js";
