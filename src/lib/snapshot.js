// Renders normalized Discord API messages into sequential Discord-Dark PNG chat snapshots.
//
// Features:
// - Authentic Discord Dark (#313338) chat layout: date dividers, avatars, role/clan/APP badges,
//   replies, system welcome messages ("Wave to say hi!"), markdown, custom & jumbo emojis,
//   stickers, attachments, rich embeds, forwarded messages, polls, and reactions.
// - Pre-fetches and converts all referenced images into local data:image/png URIs (with
//   crisp initials-avatar and placeholder fallbacks) so rasterization is 100% self-contained
//   and never taints the HTML5 canvas.
// - Slices cleanly between message boundaries so no text or embed image is ever cut in half,
//   and promotes continuation messages at the top of a new slice to show full author headers.
import { classifyAttachment } from "./attachments.js";
import { escapeHtml, isJumboable, renderMarkdown, safeUrl, toPlainText } from "./markdown.js";
import {
  avatarUrl,
  buildRenderContext,
  describeSystemMessage,
  displayName,
  initials,
  isSystemMessage,
} from "./normalize.js";
import { abortError, colorToHex, emojiUrl, formatDateTime, pad2, sleep } from "./util.js";

const GROUP_WINDOW_MS = 7 * 60 * 1000;
const DEFAULT_WIDTH = 800;
const DEFAULT_MAX_SLICE_HEIGHT = 560;
const DEFAULT_SCALE = 2;
const CHUNK_MESSAGES = 60;

// Discord's 13 authentic system welcome templates, selected via timestamp % 13.
const WELCOME_TEMPLATES = [
  "{user} just joined the server - glhf!",
  "{user} just joined. Everyone, look busy!",
  "{user} just joined. Can I get a heal?",
  "{user} joined your party.",
  "{user} joined. You must construct additional pylons.",
  "Ermagherd. {user} is here.",
  "Welcome, {user}. Stay awhile and listen.",
  "Welcome, {user}. We were expecting you ( ͡° ͜ʖ ͡°)",
  "Welcome, {user}. We hope you brought pizza.",
  "Welcome {user}. Leave your weapons by the door.",
  "A wild {user} appeared.",
  "{user} just slid into the server.",
  "Good to see you, {user}.",
];

/** Strip XML 1.0 illegal control characters and unpaired UTF-16 surrogates. */
export function sanitizeXmlText(value) {
  let s = String(value == null ? "" : value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "");
  if (typeof s.toWellFormed === "function") s = s.toWellFormed();
  return s;
}

const cleanEsc = (v) => escapeHtml(sanitizeXmlText(v));

function formatSnapshotTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${d.getFullYear()}, ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function formatDayDivider(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });
}

function formatSize(bytes) {
  if (!Number.isFinite(bytes)) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(2)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

// ---------------------------------------------------------------------------
// Pure slice planning (shared with unit tests)
// ---------------------------------------------------------------------------

/**
 * Group measured chat items (`divider` and `message`) into vertical slices without splitting
 * messages, without leaving an orphaned date divider at the bottom of a slice, and promoting
 * any slice-leading continuation message to a full `group-start` header.
 *
 * @param {Array<{kind: "divider"|"message", index: number, height: number, heightAsGroupStart?: number, isContinuation?: boolean}>} items
 * @param {number} [maxSliceHeight]
 * @returns {Array<Array<{kind: "divider"|"message", index: number, promoteToGroupStart: boolean}>>}
 */
export function planMessageSlices(items, maxSliceHeight = DEFAULT_MAX_SLICE_HEIGHT) {
  const slices = [];
  let current = [];
  let currentHeight = 0;
  let hasMessageInCurrent = false;

  const flush = () => {
    if (current.length) {
      slices.push(current);
      current = [];
      currentHeight = 0;
      hasMessageInCurrent = false;
    }
  };

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.kind === "divider") {
      const next = items[i + 1];
      const nextNeeded = next
        ? (next.isContinuation ? next.heightAsGroupStart || next.height : next.height)
        : 0;
      if (hasMessageInCurrent && currentHeight + item.height + nextNeeded > maxSliceHeight) {
        flush();
      }
      current.push({ kind: "divider", index: item.index, promoteToGroupStart: false });
      currentHeight += item.height;
      continue;
    }

    const promote = Boolean(item.isContinuation && !hasMessageInCurrent);
    const effectiveHeight = promote ? item.heightAsGroupStart || item.height : item.height;

    if (hasMessageInCurrent && currentHeight + effectiveHeight > maxSliceHeight) {
      flush();
      const promotedOnNewSlice = Boolean(item.isContinuation);
      const newHeight = promotedOnNewSlice ? item.heightAsGroupStart || item.height : item.height;
      current.push({ kind: "message", index: item.index, promoteToGroupStart: promotedOnNewSlice });
      currentHeight += newHeight;
      hasMessageInCurrent = true;
    } else {
      current.push({ kind: "message", index: item.index, promoteToGroupStart: promote });
      currentHeight += effectiveHeight;
      hasMessageInCurrent = true;
    }
  }

  flush();
  return slices;
}

// ---------------------------------------------------------------------------
// Discord Dark CSS & HTML builder
// ---------------------------------------------------------------------------

const SNAPSHOT_CSS = `
.dme-snap-slice {
  box-sizing: border-box;
  width: 100%;
  background: #313338;
  color: #dbdee1;
  font: 15px/1.375 "gg sans", "Noto Sans", "Inter", "Segoe UI", "Helvetica Neue", Arial, sans-serif;
  padding: 10px 0 12px;
  overflow: hidden;
  -webkit-font-smoothing: antialiased;
}
.dme-snap-slice *, .dme-snap-slice *::before, .dme-snap-slice *::after {
  box-sizing: border-box;
}
.dme-snap-slice a { color: #00a8fc; text-decoration: none; }
.dme-snap-slice .muted { color: #949ba4; }

.snap-divider {
  display: flex;
  align-items: center;
  margin: 14px 16px 6px;
  color: #949ba4;
  font-size: 12px;
  font-weight: 600;
}
.snap-divider::before, .snap-divider::after {
  content: "";
  flex: 1;
  height: 1px;
  background: #3f4147;
}
.snap-divider span {
  padding: 0 8px;
}

.snap-msg {
  position: relative;
  padding: 2px 24px 2px 72px;
  min-height: 22px;
}
.snap-msg.group-start {
  margin-top: 14px;
  min-height: 44px;
}
.snap-msg.first-in-slice {
  margin-top: 2px;
}
.snap-divider + .snap-msg {
  margin-top: 6px;
}
.snap-main {
  position: relative;
  min-width: 0;
}
.snap-avatar {
  position: absolute;
  left: -56px;
  top: 2px;
  width: 40px;
  height: 40px;
  border-radius: 50%;
  object-fit: cover;
  background: #2b2d31;
}
.snap-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  line-height: 1.3;
}
.snap-author {
  font-weight: 600;
  color: #f2f3f5;
  font-size: 15px;
}
.snap-clan {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 18px;
  padding: 0 5px;
  border-radius: 4px;
  background: #2b2d31;
  border: 1px solid #3f4147;
  color: #dbdee1;
  font-size: 11px;
  font-weight: 700;
  line-height: 1;
}
.snap-clan-icon {
  width: 12px;
  height: 12px;
  object-fit: contain;
}
.snap-bot {
  display: inline-flex;
  align-items: center;
  height: 16px;
  padding: 0 5px;
  border-radius: 4px;
  background: #5865f2;
  color: #ffffff;
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.02em;
}
.snap-time {
  font-size: 12px;
  color: #949ba4;
  margin-left: 2px;
  font-variant-numeric: tabular-nums;
}
.edited {
  font-size: 10px;
  color: #949ba4;
  margin-left: 3px;
}

/* Reply bar */
.snap-reply {
  position: relative;
  display: flex;
  align-items: center;
  gap: 5px;
  margin-bottom: 4px;
  font-size: 13px;
  line-height: 18px;
  color: #b5bac1;
  min-width: 0;
}
.snap-reply::before {
  content: "";
  position: absolute;
  left: -38px;
  top: 8px;
  width: 32px;
  height: 12px;
  border-left: 2px solid #4e5058;
  border-top: 2px solid #4e5058;
  border-top-left-radius: 6px;
}
.snap-reply-avatar {
  width: 16px;
  height: 16px;
  border-radius: 50%;
  flex: none;
  object-fit: cover;
}
.snap-reply-author {
  font-weight: 600;
  color: #f2f3f5;
  opacity: 0.9;
  flex: none;
}
.snap-reply-text {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  color: #b5bac1;
  min-width: 0;
}

/* Rich markdown content */
.content {
  overflow-wrap: anywhere;
  color: #dbdee1;
}
.content.jumbo {
  font-size: 42px;
  line-height: 1.2;
}
.emoji {
  width: 22px;
  height: 22px;
  vertical-align: bottom;
  object-fit: contain;
}
.jumbo .emoji {
  width: 48px;
  height: 48px;
}
.content h1, .content h2, .content h3, .embed-description h1, .embed-description h2, .embed-description h3 {
  margin: 6px 0 4px;
  color: #f2f3f5;
  line-height: 1.3;
  font-weight: 700;
}
.content h1 { font-size: 22px; }
.content h2 { font-size: 18px; }
.content h3 { font-size: 16px; }
.subtext { display: block; font-size: 12px; color: #949ba4; }
.content ul, .content ol, .embed-description ul, .embed-description ol {
  margin: 4px 0 0 16px;
  padding: 0 0 0 8px;
}
blockquote {
  position: relative;
  margin: 2px 0;
  padding: 0 8px 0 12px;
}
blockquote::before {
  content: "";
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 4px;
  border-radius: 4px;
  background: #4e5058;
}
code.inline {
  font-family: "gg mono", "JetBrains Mono", Consolas, Menlo, monospace;
  font-size: 85%;
  background: #2b2d31;
  border-radius: 4px;
  padding: 1px 4px;
  white-space: pre-wrap;
}
pre.codeblock {
  margin: 6px 0 0;
  max-width: 94%;
  background: #2b2d31;
  border: 1px solid #1e1f22;
  border-radius: 6px;
  padding: 10px 12px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font: 13px/1.45 "gg mono", "JetBrains Mono", Consolas, Menlo, monospace;
  color: #dbdee1;
}
.mention {
  background: rgba(88, 101, 242, 0.3);
  color: #c9cdfb;
  border-radius: 3px;
  padding: 0 3px;
  font-weight: 500;
}
.timestamp {
  background: rgba(78, 80, 88, 0.48);
  border-radius: 3px;
  padding: 0 4px;
}
.spoiler-box {
  display: inline-block;
  background: #1e1f22;
  color: transparent;
  border-radius: 3px;
  padding: 0 3px;
  user-select: none;
}

/* Attachments, stickers, embeds */
.snap-attachments, .snap-embeds {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
  margin-top: 4px;
}
.snap-img {
  display: block;
  max-width: 500px;
  max-height: 340px;
  width: auto;
  height: auto;
  border-radius: 8px;
  margin-top: 2px;
  background: #2b2d31;
  object-fit: contain;
}
.snap-spoiler-img {
  position: relative;
  display: inline-block;
  border-radius: 8px;
  overflow: hidden;
  margin-top: 2px;
  background: #1e1f22;
}
.snap-spoiler-img img {
  filter: blur(36px);
  transform: scale(1.06);
}
.snap-spoiler-pill {
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  background: rgba(0, 0, 0, 0.72);
  color: #f2f3f5;
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.06em;
  padding: 6px 14px;
  border-radius: 999px;
}
.snap-file {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 14px;
  background: #2b2d31;
  border: 1px solid #232428;
  border-radius: 8px;
  width: 400px;
  max-width: 100%;
}
.snap-file-icon {
  font-size: 24px;
  line-height: 1;
}
.snap-file-meta {
  min-width: 0;
  flex: 1;
}
.snap-file-name {
  color: #00a8fc;
  font-size: 14px;
  font-weight: 500;
  overflow-wrap: anywhere;
}
.snap-file-size {
  font-size: 12px;
  color: #949ba4;
}
.snap-sticker {
  display: block;
  width: 160px;
  height: 160px;
  object-fit: contain;
  margin-top: 4px;
}
.snap-sticker-missing {
  display: inline-block;
  margin-top: 4px;
  padding: 8px 12px;
  background: #2b2d31;
  border: 1px solid #3f4147;
  border-radius: 8px;
  color: #949ba4;
  font-size: 13px;
}
.snap-video-poster {
  position: relative;
  display: inline-block;
  margin-top: 4px;
}
.snap-play {
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  width: 46px;
  height: 46px;
  border-radius: 50%;
  background: rgba(0, 0, 0, 0.68);
  color: #ffffff;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 18px;
}

.snap-embed {
  max-width: 516px;
  background: #2b2d31;
  border-left: 4px solid #1e1f22;
  border-radius: 4px;
  padding: 8px 16px 14px 12px;
  margin-top: 4px;
}
.snap-embed-body {
  display: flex;
  gap: 16px;
}
.snap-embed-main {
  flex: 1;
  min-width: 0;
}
.embed-provider { margin-top: 4px; font-size: 12px; color: #949ba4; }
.embed-author { display: flex; align-items: center; gap: 8px; margin-top: 6px; font-size: 13.5px; font-weight: 600; color: #f2f3f5; }
.embed-author-icon { width: 22px; height: 22px; border-radius: 50%; object-fit: cover; }
.embed-title { margin-top: 6px; font-size: 15px; font-weight: 700; color: #f2f3f5; }
.embed-title.linked { color: #00a8fc; }
.embed-description { margin-top: 6px; font-size: 14px; line-height: 1.35; color: #dbdee1; overflow-wrap: anywhere; }
.embed-fields { display: grid; grid-template-columns: repeat(12, minmax(0, 1fr)); gap: 8px; margin-top: 8px; }
.embed-field { min-width: 0; font-size: 13.5px; line-height: 1.32; }
.embed-field-name { font-weight: 700; color: #f2f3f5; margin-bottom: 2px; }
.embed-thumbnail { display: block; width: 80px; height: 80px; border-radius: 4px; margin-top: 6px; object-fit: cover; flex: none; }
.embed-image { display: block; max-width: 100%; max-height: 290px; border-radius: 4px; margin-top: 12px; object-fit: contain; }
.embed-footer { display: flex; align-items: center; gap: 8px; margin-top: 8px; font-size: 12px; color: #949ba4; }
.embed-footer-icon { width: 18px; height: 18px; border-radius: 50%; object-fit: cover; }

.snap-forward {
  margin-top: 4px;
  padding-left: 12px;
  border-left: 4px solid #4e5058;
  border-radius: 2px;
}
.snap-forward-label { font-size: 12.5px; color: #949ba4; margin-bottom: 2px; }
.snap-forward-time { font-size: 11.5px; color: #949ba4; margin-top: 3px; }

.snap-reactions {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 6px;
}
.snap-reaction {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  background: #2b2d31;
  border: 1px solid transparent;
  border-radius: 8px;
  padding: 2px 8px;
  font-size: 13.5px;
}
.snap-reaction .emoji { width: 16px; height: 16px; }
.snap-reaction-count { font-size: 13px; font-weight: 600; color: #b5bac1; font-variant-numeric: tabular-nums; }

.snap-poll {
  width: 420px;
  max-width: 100%;
  background: #2b2d31;
  border: 1px solid #232428;
  border-radius: 10px;
  padding: 12px 14px;
  margin-top: 4px;
}
.snap-poll-q { font-weight: 700; color: #f2f3f5; }
.snap-poll-sub { font-size: 12px; color: #949ba4; margin: 3px 0 8px; }
.snap-poll-ans {
  position: relative;
  display: flex;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 11px;
  margin-bottom: 6px;
  border-radius: 8px;
  background: #1e1f22;
  overflow: hidden;
}
.snap-poll-bar {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  background: rgba(88, 101, 242, 0.35);
}
.snap-poll-ans.winner .snap-poll-bar {
  background: rgba(35, 165, 90, 0.38);
}
.snap-poll-txt, .snap-poll-cnt { position: relative; }
.snap-poll-cnt { font-size: 12.5px; color: #b5bac1; white-space: nowrap; }

.snap-thread {
  display: inline-block;
  margin-top: 4px;
  padding: 6px 12px;
  background: #2b2d31;
  border-radius: 8px;
  font-size: 13.5px;
}

/* System messages (join + Wave to say hi!, boost, pin, etc.) */
.snap-msg.system {
  color: #949ba4;
  min-height: 24px;
}
.snap-sys-icon {
  position: absolute;
  left: 28px;
  top: 2px;
  width: 20px;
  text-align: center;
  font-size: 15px;
  font-weight: 700;
}
.snap-sys-icon.green { color: #23a55a; }
.snap-sys-icon.red { color: #f23f43; }
.snap-sys-icon.pink { color: #f47fff; }
.snap-sys-text .snap-author { color: #f2f3f5; font-size: 14.5px; }
.snap-wave-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-top: 6px;
  padding: 5px 12px;
  border-radius: 4px;
  background: #4e5058;
  color: #f2f3f5;
  font-size: 13px;
  font-weight: 500;
}
`;

function sanitizeRenderedMarkdown(html, resolveImg) {
  // Replace checkbox spoilers with clean static dark spoiler boxes (no <input> void tags)
  // and swap custom emoji CDN URLs for pre-fetched data: URIs.
  return sanitizeXmlText(html)
    .replace(
      /<label class="spoiler"><input type="checkbox"><span class="spoiler-text">([\s\S]*?)<\/span><\/label>/g,
      '<span class="spoiler-box">$1</span>'
    )
    .replace(/<img class="emoji" src="([^"]+)"([^>]*)>/g, (_, rawSrc, rest) => {
      const unescaped = rawSrc.replace(/&amp;/g, "&");
      const dataSrc = resolveImg(unescaped, "emoji");
      if (!dataSrc) return "";
      const cleanRest = rest.replace(/\s*loading="lazy"/g, "").replace(/\s*\/$/, "");
      return `<img class="emoji" src="${cleanEsc(dataSrc)}"${cleanRest} />`;
    })
    .replace(/<br>/g, "<br />");
}

function fieldColumns(fields) {
  const cols = new Array(fields.length);
  let group = [];
  const flush = () => {
    const span = 12 / group.length;
    group.forEach((idx, k) => (cols[idx] = `${1 + k * span} / ${1 + (k + 1) * span}`));
    group = [];
  };
  fields.forEach((f, i) => {
    if (f.inline) {
      group.push(i);
      if (group.length === 3) flush();
    } else {
      if (group.length) flush();
      cols[i] = "1 / 13";
    }
  });
  if (group.length) flush();
  return cols;
}

const mediaUrl = (m) => (m ? m.proxy_url || m.url : null);

function contentIsJustMediaLink(content, embeds) {
  const c = String(content || "").trim();
  return /^https?:\/\/\S+$/.test(c) && (embeds || []).some((e) => (e.type === "image" || e.type === "gifv") && e.url === c);
}

function renderSnapMarkdown(text, rc, resolveImg, options) {
  return sanitizeRenderedMarkdown(renderMarkdown(sanitizeXmlText(text), rc, options), resolveImg);
}

function renderSnapContent(content, embeds, editedTs, rc, resolveImg) {
  const editHtml = editedTs ? `<span class="edited">(edited)</span>` : "";
  if (!content || contentIsJustMediaLink(content, embeds)) {
    return editHtml ? `<div class="content">${editHtml}</div>` : "";
  }
  const jumbo = isJumboable(content) ? " jumbo" : "";
  return `<div class="content${jumbo}">${renderSnapMarkdown(content, rc, resolveImg)}${editHtml}</div>`;
}

function renderSnapAttachment(a, resolveImg) {
  const kind = classifyAttachment(a);
  const url = a.proxy_url || a.url;
  const label = cleanEsc(a.filename || "attachment");
  const size = formatSize(a.size);

  if (kind === "image") {
    const dataSrc = resolveImg(url, "image", label);
    if (!dataSrc) {
      return `<div class="snap-file"><span class="snap-file-icon">🖼️</span><div class="snap-file-meta"><div class="snap-file-name">${label}</div><div class="snap-file-size">${cleanEsc(size || "Image unavailable")}</div></div></div>`;
    }
    const imgTag = `<img class="snap-img" src="${cleanEsc(dataSrc)}" alt="${label}" />`;
    return a.spoiler
      ? `<div class="snap-spoiler-img">${imgTag}<span class="snap-spoiler-pill">SPOILER</span></div>`
      : imgTag;
  }

  const icon = kind === "video" ? "🎬" : kind === "audio" ? "🎵" : "📄";
  return (
    `<div class="snap-file"><span class="snap-file-icon">${icon}</span>` +
    `<div class="snap-file-meta"><div class="snap-file-name">${label}</div>` +
    `${size ? `<div class="snap-file-size">${cleanEsc(size)}</div>` : ""}</div></div>`
  );
}

function renderSnapAttachments(list, resolveImg) {
  if (!list || !list.length) return "";
  return `<div class="snap-attachments">${list.map((a) => renderSnapAttachment(a, resolveImg)).join("")}</div>`;
}

function renderSnapStickers(list, resolveImg) {
  if (!list || !list.length) return "";
  return list
    .map((s) => {
      const dataSrc = s.url ? resolveImg(s.url, "sticker", s.name) : null;
      return dataSrc
        ? `<img class="snap-sticker" src="${cleanEsc(dataSrc)}" alt="${cleanEsc(s.name)}" />`
        : `<div class="snap-sticker-missing">[Sticker: ${cleanEsc(s.name)}]</div>`;
    })
    .join("");
}

function renderSnapEmbed(e, rc, resolveImg) {
  const imageOnly = !e.title && !e.description && !e.author && !(e.fields && e.fields.length) && !e.footer;

  if (e.type === "gifv" && (e.thumbnail || e.image)) {
    const poster = resolveImg(mediaUrl(e.thumbnail || e.image), "image", "GIF");
    if (poster) return `<img class="snap-img" src="${cleanEsc(poster)}" alt="GIF" />`;
  }
  if ((e.type === "image" || (e.type === "rich" && imageOnly)) && (e.image || e.thumbnail) && imageOnly) {
    const dataSrc = resolveImg(mediaUrl(e.image) || mediaUrl(e.thumbnail), "image", "embed");
    if (dataSrc) return `<img class="snap-img" src="${cleanEsc(dataSrc)}" alt="" />`;
  }

  const color = colorToHex(e.color);
  const style = color ? ` style="border-left-color:${color}"` : "";
  const main = [];

  if (e.provider && e.provider.name) {
    main.push(`<div class="embed-provider">${cleanEsc(e.provider.name)}</div>`);
  }
  if (e.author && e.author.name) {
    const iconSrc = e.author.icon_url ? resolveImg(e.author.icon_url, "icon") : null;
    const icon = iconSrc ? `<img class="embed-author-icon" src="${cleanEsc(iconSrc)}" alt="" />` : "";
    main.push(`<div class="embed-author">${icon}<span>${cleanEsc(e.author.name)}</span></div>`);
  }
  if (e.title) {
    const linked = e.url && safeUrl(e.url) !== "#" ? " linked" : "";
    main.push(`<div class="embed-title${linked}">${renderSnapMarkdown(e.title, rc, resolveImg, { inline: true })}</div>`);
  }
  if (e.description) {
    main.push(`<div class="embed-description">${renderSnapMarkdown(e.description, rc, resolveImg)}</div>`);
  }
  if (e.fields && e.fields.length) {
    const cols = fieldColumns(e.fields);
    main.push(
      `<div class="embed-fields">${e.fields
        .map(
          (f, i) =>
            `<div class="embed-field" style="grid-column:${cols[i]}">` +
            `<div class="embed-field-name">${renderSnapMarkdown(f.name, rc, resolveImg, { inline: true })}</div>` +
            `<div class="embed-field-value">${renderSnapMarkdown(f.value, rc, resolveImg)}</div></div>`
        )
        .join("")}</div>`
    );
  }

  const isVideo = e.type === "video" && (e.thumbnail || e.video);
  const thumbSrc = !isVideo && e.thumbnail && !e.image ? resolveImg(mediaUrl(e.thumbnail), "image") : null;
  const thumb = thumbSrc ? `<img class="embed-thumbnail" src="${cleanEsc(thumbSrc)}" alt="" />` : "";

  let media = "";
  if (e.image) {
    const imgSrc = resolveImg(mediaUrl(e.image), "image");
    if (imgSrc) media = `<img class="embed-image" src="${cleanEsc(imgSrc)}" alt="" />`;
  } else if (isVideo && e.thumbnail) {
    const posterSrc = resolveImg(mediaUrl(e.thumbnail), "image");
    if (posterSrc) {
      media = `<div class="snap-video-poster"><img class="embed-image" src="${cleanEsc(posterSrc)}" alt="" /><span class="snap-play">▶</span></div>`;
    }
  }

  let footer = "";
  if (e.footer || e.timestamp) {
    const fIconSrc = e.footer && e.footer.icon_url ? resolveImg(e.footer.icon_url, "icon") : null;
    const fIcon = fIconSrc ? `<img class="embed-footer-icon" src="${cleanEsc(fIconSrc)}" alt="" />` : "";
    const text = e.footer ? cleanEsc(e.footer.text) : "";
    const ts = e.timestamp ? cleanEsc(formatSnapshotTime(e.timestamp)) : "";
    footer = `<div class="embed-footer">${fIcon}<span>${text}${text && ts ? " • " : ""}${ts}</span></div>`;
  }

  if (!main.length && !thumb && !media && !footer) return "";
  return (
    `<div class="snap-embed"${style}><div class="snap-embed-body"><div class="snap-embed-main">${main.join("")}</div>${thumb}</div>` +
    `${media}${footer}</div>`
  );
}

function renderSnapEmbeds(list, rc, resolveImg) {
  if (!list || !list.length) return "";
  const rendered = list.map((e) => renderSnapEmbed(e, rc, resolveImg)).filter(Boolean);
  return rendered.length ? `<div class="snap-embeds">${rendered.join("")}</div>` : "";
}

function renderSnapEmoji(e, resolveImg) {
  if (!e) return "";
  if (e.id) {
    const url = emojiUrl(e.id, e.animated, 48);
    const dataSrc = resolveImg(url, "emoji");
    return dataSrc ? `<img class="emoji" src="${cleanEsc(dataSrc)}" alt=":${cleanEsc(e.name)}:" />` : `:${cleanEsc(e.name)}:`;
  }
  return cleanEsc(e.name || "");
}

function renderSnapReactions(list, resolveImg) {
  if (!list || !list.length) return "";
  const items = list.map((r) => {
    const icon = r.emoji_id
      ? renderSnapEmoji({ id: r.emoji_id, name: (r.emoji || "").replace(/^:|:$/g, ""), animated: r.animated }, resolveImg)
      : cleanEsc(r.emoji);
    return `<span class="snap-reaction">${icon}<span class="snap-reaction-count">${cleanEsc(r.count)}</span></span>`;
  });
  return `<div class="snap-reactions">${items.join("")}</div>`;
}

function renderSnapPoll(p, rc, resolveImg) {
  if (!p) return "";
  const total = p.answers.reduce((sum, a) => sum + a.count, 0);
  const max = Math.max(0, ...p.answers.map((a) => a.count));
  const answers = p.answers
    .map((a) => {
      const pct = total ? Math.round((a.count * 100) / total) : 0;
      const win = p.finalized && max > 0 && a.count === max ? " winner" : "";
      return (
        `<div class="snap-poll-ans${win}"><div class="snap-poll-bar" style="width:${pct}%"></div>` +
        `<span class="snap-poll-txt">${renderSnapEmoji(a.emoji, resolveImg)} ${cleanEsc(a.text)}</span>` +
        `<span class="snap-poll-cnt">${a.count} · ${pct}%</span></div>`
      );
    })
    .join("");
  const status = p.finalized ? "Poll closed" : p.expiry ? `Ends ${cleanEsc(formatSnapshotTime(p.expiry))}` : "";
  return (
    `<div class="snap-poll"><div class="snap-poll-q">${renderSnapMarkdown(p.question, rc, resolveImg, { inline: true })}</div>` +
    `<div class="snap-poll-sub">${p.allow_multiselect ? "Select one or more answers" : "Select one answer"}</div>` +
    `${answers}<div class="snap-poll-sub">${total} ${total === 1 ? "vote" : "votes"}${status ? " · " + status : ""}</div></div>`
  );
}

function renderSnapForwarded(f, rc, resolveImg) {
  if (!f) return "";
  return (
    `<div class="snap-forward"><div class="snap-forward-label">↱ <em>Forwarded</em></div>` +
    renderSnapContent(f.content, f.embeds, f.edited_timestamp, rc, resolveImg) +
    renderSnapAttachments(f.attachments, resolveImg) +
    renderSnapEmbeds(f.embeds, rc, resolveImg) +
    renderSnapStickers(f.stickers, resolveImg) +
    (f.timestamp ? `<div class="snap-forward-time">${cleanEsc(formatSnapshotTime(f.timestamp))}</div>` : "") +
    `</div>`
  );
}

function renderSnapBody(m, rc, resolveImg) {
  return [
    renderSnapContent(m.content, m.embeds, m.edited_timestamp, rc, resolveImg),
    renderSnapForwarded(m.forwarded, rc, resolveImg),
    renderSnapAttachments(m.attachments, resolveImg),
    renderSnapEmbeds(m.embeds, rc, resolveImg),
    renderSnapStickers(m.stickers, resolveImg),
    renderSnapPoll(m.poll, rc, resolveImg),
    m.thread
      ? `<div class="snap-thread">🧵 <strong>${cleanEsc(m.thread.name)}</strong> <span class="muted">${cleanEsc(m.thread.message_count)} messages</span></div>`
      : "",
    renderSnapReactions(m.reactions, resolveImg),
  ].join("");
}

function renderSnapReplyBar(m, rc, byId, resolveImg) {
  if (m.interaction) {
    const u = m.interaction.user;
    const avSrc = u ? resolveImg(avatarUrl(u), "avatar", displayName(u)) : null;
    const av = avSrc ? `<img class="snap-reply-avatar" src="${cleanEsc(avSrc)}" alt="" />` : "";
    const cmd = m.interaction.name
      ? ` used <span class="mention">/${cleanEsc(m.interaction.name)}</span>`
      : " used a command";
    return `<div class="snap-reply">${av}<span class="snap-reply-author">${cleanEsc(u ? displayName(u) : "Someone")}</span><span class="snap-reply-text">${cmd}</span></div>`;
  }
  if (!m.reply_to) return "";

  let ref = m.referenced;
  const local = byId.get(m.reply_to);
  if (!ref && local) {
    ref = {
      id: local.id,
      author: local.author,
      content: local.content,
      has_attachments: local.attachments.length > 0 || local.embeds.length > 0 || local.stickers.length > 0,
    };
  }
  if (!ref) {
    return `<div class="snap-reply"><span class="snap-reply-text muted"><em>Original message was deleted</em></span></div>`;
  }

  let preview = sanitizeXmlText(toPlainText(ref.content, rc)).replace(/\s+/g, " ").trim();
  if (preview.length > 140) preview = preview.slice(0, 140) + "…";
  const previewHtml = preview ? cleanEsc(preview) : ref.has_attachments ? "<em>Click to see attachment</em>" : "";
  const avSrc = resolveImg(avatarUrl(ref.author), "avatar", displayName(ref.author));
  const av = avSrc ? `<img class="snap-reply-avatar" src="${cleanEsc(avSrc)}" alt="" />` : "";
  return `<div class="snap-reply">${av}<span class="snap-reply-author">${cleanEsc(displayName(ref.author))}</span><span class="snap-reply-text">${previewHtml}</span></div>`;
}

const SNAP_SYS_FORMAT = {
  user: (n) => `<span class="snap-author">${cleanEsc(n)}</span>`,
  strong: (s) => `<strong>${cleanEsc(s)}</strong>`,
  text: (s) => cleanEsc(s),
};

const SYSTEM_ICONS = {
  1: ["→", "green"],
  2: ["←", "red"],
  3: ["📞", ""],
  4: ["✎", ""],
  5: ["✎", ""],
  6: ["📌", ""],
  7: ["→", "green"],
  8: ["◆", "pink"],
  9: ["◆", "pink"],
  10: ["◆", "pink"],
  11: ["◆", "pink"],
  18: ["#", ""],
  24: ["⛨", ""],
  46: ["📊", ""],
};

function renderWelcomeText(m) {
  const authorName = m.author ? displayName(m.author) : "Unknown";
  const ms = Date.parse(m.timestamp);
  const idx = Number.isFinite(ms) && ms >= 0 ? ms % WELCOME_TEMPLATES.length : 12;
  const tpl = WELCOME_TEMPLATES[idx];
  const [before, after] = tpl.split("{user}");
  return `${cleanEsc(before)}<span class="snap-author">${cleanEsc(authorName)}</span>${cleanEsc(after || "")}`;
}

/**
 * Build valid XHTML markup for a single Discord Dark message (or system event).
 * Exported so Node.js unit tests can verify rendering without a DOM.
 */
export function buildDiscordDarkMessageHtml(m, { grouped = false, firstInSlice = false, rc, byId, resolveImg } = {}) {
  const resolver = resolveImg || ((u) => u);
  const lookupMap = byId || new Map();
  const time = formatSnapshotTime(m.timestamp);
  const firstCls = firstInSlice ? " first-in-slice" : "";

  if (isSystemMessage(m)) {
    const [icon, cls] = SYSTEM_ICONS[m.type] || ["•", ""];
    const text = m.type === 7 ? renderWelcomeText(m) : describeSystemMessage(m, SNAP_SYS_FORMAT);
    const waveBtn =
      m.type === 7 ? `<div><span class="snap-wave-btn"><span>👋</span><span>Wave to say hi!</span></span></div>` : "";
    return (
      `<div class="snap-msg system group-start${firstCls}">` +
      `<span class="snap-sys-icon ${cls}">${icon}</span>` +
      `<div class="snap-main"><span class="snap-sys-text">${text}</span>` +
      `<span class="snap-time">${cleanEsc(time)}</span>${waveBtn}</div></div>`
    );
  }

  if (grouped) {
    return `<div class="snap-msg cont${firstCls}"><div class="snap-main">${renderSnapBody(m, rc, resolver)}</div></div>`;
  }

  const name = m.author ? displayName(m.author) : "Unknown";
  const avSrc = resolver(avatarUrl(m.author), "avatar", name);
  const avHtml = avSrc ? `<img class="snap-avatar" src="${cleanEsc(avSrc)}" alt="" />` : "";
  const botHtml = m.author && m.author.bot ? `<span class="snap-bot">APP</span>` : "";

  let clanHtml = "";
  if (m.author && m.author.clan_tag) {
    const badgeSrc = m.author.clan_badge_url ? resolver(m.author.clan_badge_url, "icon") : null;
    const badgeImg = badgeSrc ? `<img class="snap-clan-icon" src="${cleanEsc(badgeSrc)}" alt="" />` : "";
    clanHtml = `<span class="snap-clan">${badgeImg}<span>${cleanEsc(m.author.clan_tag)}</span></span>`;
  }

  return (
    `<div class="snap-msg group-start${firstCls}">` +
    renderSnapReplyBar(m, rc, lookupMap, resolver) +
    `<div class="snap-main">${avHtml}` +
    `<div class="snap-meta"><span class="snap-author">${cleanEsc(name)}</span>${clanHtml}${botHtml}` +
    `<span class="snap-time">${cleanEsc(time)}</span></div>` +
    `${renderSnapBody(m, rc, resolver)}</div></div>`
  );
}

export function buildDiscordDarkDividerHtml(iso) {
  return `<div class="snap-divider"><span>${cleanEsc(formatDayDivider(iso))}</span></div>`;
}

// ---------------------------------------------------------------------------
// Image pre-fetching & data: URI conversion (Browser)
// ---------------------------------------------------------------------------

const AVATAR_COLORS = ["#5865f2", "#23a55a", "#f0b232", "#f23f43", "#eb459e", "#00a8fc"];

function generateAvatarFallbackDataUrl(name) {
  const label = initials(name || "?");
  let hash = 0;
  for (const ch of String(name || "")) hash = (hash * 31 + ch.charCodeAt(0)) | 0;
  const bg = AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length];

  const c = document.createElement("canvas");
  c.width = 80;
  c.height = 80;
  const ctx = c.getContext("2d");
  ctx.fillStyle = bg;
  ctx.beginPath();
  ctx.arc(40, 40, 40, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#ffffff";
  ctx.font = '700 30px "Inter", "Segoe UI", Arial, sans-serif';
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(label, 40, 42);
  return c.toDataURL("image/png");
}

function collectMessageImageTasks(messages) {
  const tasks = new Map(); // url -> maxPixelSize
  const add = (url, maxDim) => {
    if (!url || typeof url !== "string") return;
    const safe = safeUrl(url);
    if (safe === "#") return;
    const prev = tasks.get(safe) || 0;
    if (maxDim > prev) tasks.set(safe, maxDim);
  };

  const scanEmojiText = (text) => {
    if (!text) return;
    const re = /<(a?):\w{2,32}:(\d{15,25})>/g;
    let match;
    while ((match = re.exec(text))) {
      add(emojiUrl(match[2], match[1] === "a", 48), 96);
    }
  };

  const scanEmbeds = (embeds) => {
    for (const e of embeds || []) {
      if (e.author && e.author.icon_url) add(e.author.icon_url, 64);
      if (e.footer && e.footer.icon_url) add(e.footer.icon_url, 64);
      if (e.image) add(mediaUrl(e.image), 1000);
      if (e.thumbnail) add(mediaUrl(e.thumbnail), e.type === "video" || e.type === "gifv" ? 1000 : 240);
      scanEmojiText(e.title);
      scanEmojiText(e.description);
      for (const f of e.fields || []) {
        scanEmojiText(f.name);
        scanEmojiText(f.value);
      }
    }
  };

  for (const m of messages) {
    if (m.author) {
      add(avatarUrl(m.author), 80);
      if (m.author.clan_badge_url) add(m.author.clan_badge_url, 48);
    }
    if (m.referenced && m.referenced.author) add(avatarUrl(m.referenced.author), 48);
    if (m.interaction && m.interaction.user) add(avatarUrl(m.interaction.user), 48);

    scanEmojiText(m.content);
    for (const a of m.attachments || []) {
      if (classifyAttachment(a) === "image") add(a.proxy_url || a.url, 1000);
    }
    for (const s of m.stickers || []) {
      if (s.url) add(s.url, 320);
    }
    scanEmbeds(m.embeds);

    if (m.forwarded) {
      scanEmojiText(m.forwarded.content);
      for (const a of m.forwarded.attachments || []) {
        if (classifyAttachment(a) === "image") add(a.proxy_url || a.url, 1000);
      }
      for (const s of m.forwarded.stickers || []) {
        if (s.url) add(s.url, 320);
      }
      scanEmbeds(m.forwarded.embeds);
    }

    if (m.poll) {
      scanEmojiText(m.poll.question);
      for (const ans of m.poll.answers || []) {
        if (ans.emoji && ans.emoji.id) add(emojiUrl(ans.emoji.id, ans.emoji.animated, 48), 64);
      }
    }
    for (const r of m.reactions || []) {
      if (r.emoji_id) add(emojiUrl(r.emoji_id, r.animated, 48), 48);
    }
  }

  return tasks;
}

async function decodeBlobForCanvas(blob) {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(blob);
      return {
        source: bitmap,
        width: bitmap.width || 64,
        height: bitmap.height || 64,
        close: () => bitmap.close(),
      };
    } catch {
      /* fall through to HTMLImageElement for Safari format edge cases */
    }
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = await loadImage(url);
    return {
      source: img,
      width: img.naturalWidth || img.width || 64,
      height: img.naturalHeight || img.height || 64,
      close: () => URL.revokeObjectURL(url),
    };
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}

async function blobToScaledDataUrl(blob, maxDim) {
  const decoded = await decodeBlobForCanvas(blob);
  try {
    let w = decoded.width;
    let h = decoded.height;
    if (w > maxDim || h > maxDim) {
      const ratio = Math.min(maxDim / w, maxDim / h);
      w = Math.max(1, Math.round(w * ratio));
      h = Math.max(1, Math.round(h * ratio));
    }
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(decoded.source, 0, 0, w, h);
    return canvas.toDataURL("image/png");
  } finally {
    decoded.close();
  }
}

async function prefetchDataUrls(tasks, { blobCache, dataUrlCache, signal, waitWhilePaused, onAssetProgress }) {
  const entries = [...tasks.entries()].filter(([url]) => !dataUrlCache.has(url));
  if (!entries.length) return;

  let cursor = 0;
  let done = 0;

  async function worker() {
    while (true) {
      if (waitWhilePaused) {
        const p = waitWhilePaused();
        if (p) await p;
      }
      if (signal && signal.aborted) throw abortError();
      const idx = cursor++;
      if (idx >= entries.length) return;
      const [url, maxDim] = entries[idx];

      try {
        let blob = blobCache ? blobCache.get(url) : null;
        if (!blob) {
          const res = await fetch(url, { credentials: "omit", signal });
          if (res.status === 429) {
            const retry = parseFloat(res.headers.get("retry-after") || "1");
            await sleep((Number.isFinite(retry) ? retry : 1) * 1000 + 150, signal);
            const retryRes = await fetch(url, { credentials: "omit", signal });
            if (retryRes.ok) blob = await retryRes.blob();
          } else if (res.ok) {
            blob = await res.blob();
          }
          if (blob && blobCache && blob.size <= 20 * 1024 * 1024) blobCache.set(url, blob);
        }
        if (blob) {
          const dataUrl = await blobToScaledDataUrl(blob, maxDim);
          dataUrlCache.set(url, dataUrl);
        } else {
          dataUrlCache.set(url, null);
        }
      } catch (err) {
        if (err && err.name === "AbortError") throw err;
        dataUrlCache.set(url, null);
      } finally {
        done++;
        if (onAssetProgress) onAssetProgress(done, entries.length);
      }
    }
  }

  const workers = Array.from({ length: Math.min(5, entries.length) }, () => worker());
  await Promise.all(workers);
}

// ---------------------------------------------------------------------------
// Rasterization: SVG <foreignObject> primary + Canvas 2D coordinate fallback
// ---------------------------------------------------------------------------

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = "sync";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Failed to decode SVG slice image."));
    img.src = src;
  });
}

function canvasToPngBlob(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("Canvas PNG encoding returned null."));
    }, "image/png");
  });
}

function cleanNodeForXml(node) {
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
  const toRemove = [];
  let current = walker.currentNode;
  while (current) {
    if (current.nodeType === Node.TEXT_NODE) {
      current.nodeValue = sanitizeXmlText(current.nodeValue);
    } else if (current.nodeType === Node.ELEMENT_NODE) {
      const tag = current.tagName.toLowerCase();
      if (tag === "script" || tag === "video" || tag === "audio" || tag === "iframe") {
        toRemove.push(current);
      } else if (tag === "img") {
        const s = current.getAttribute("src") || "";
        if (!s.startsWith("data:image/")) toRemove.push(current);
      }
    }
    current = walker.nextNode();
  }
  for (const el of toRemove) el.remove();
}

async function rasterizeSliceSvg(sliceEl, width, height, scale) {
  const clone = sliceEl.cloneNode(true);
  clone.setAttribute("xmlns", "http://www.w3.org/1999/xhtml");
  cleanNodeForXml(clone);

  const styleEl = document.createElementNS("http://www.w3.org/1999/xhtml", "style");
  styleEl.textContent = SNAPSHOT_CSS;
  clone.prepend(styleEl);

  const serialized = new XMLSerializer().serializeToString(clone);
  const outW = Math.round(width * scale);
  const outH = Math.round(height * scale);
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${outW}" height="${outH}" viewBox="0 0 ${width} ${height}">` +
    `<foreignObject x="0" y="0" width="${width}" height="${height}">${serialized}</foreignObject>` +
    `</svg>`;

  const parsed = new DOMParser().parseFromString(svg, "image/svg+xml");
  if (parsed.querySelector("parsererror")) {
    throw new Error("SVG XML validation failed.");
  }

  const dataUri = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  const img = await loadImage(dataUri);

  const canvas = document.createElement("canvas");
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#313338";
  ctx.fillRect(0, 0, outW, outH);
  ctx.drawImage(img, 0, 0, outW, outH);

  return {
    blob: await canvasToPngBlob(canvas),
    width: outW,
    height: outH,
  };
}

let svgForeignObjectSupported = true;

function fillRoundedRect(ctx, x, y, w, h, r) {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  if (typeof ctx.roundRect === "function") {
    ctx.roundRect(x, y, w, h, radius);
  } else {
    ctx.rect(x, y, w, h);
  }
  ctx.fill();
}

async function rasterizeSliceCanvasFallback(sliceEl, width, height, scale) {
  const outW = Math.round(width * scale);
  const outH = Math.round(height * scale);
  const canvas = document.createElement("canvas");
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext("2d");
  ctx.scale(scale, scale);

  const rootRect = sliceEl.getBoundingClientRect();
  ctx.fillStyle = "#313338";
  ctx.fillRect(0, 0, width, height);

  // 1. Date divider horizontal lines
  for (const div of sliceEl.querySelectorAll(".snap-divider")) {
    const dr = div.getBoundingClientRect();
    const span = div.querySelector("span");
    const sr = span ? span.getBoundingClientRect() : dr;
    const midY = dr.top - rootRect.top + dr.height / 2;
    ctx.fillStyle = "#3f4147";
    const leftW = Math.max(0, sr.left - dr.left);
    const rightX = sr.right - rootRect.left;
    const rightW = Math.max(0, dr.right - sr.right);
    if (leftW > 2) ctx.fillRect(dr.left - rootRect.left, midY, leftW, 1);
    if (rightW > 2) ctx.fillRect(rightX, midY, rightW, 1);
  }

  // 2. Reply L-connector spines
  for (const rep of sliceEl.querySelectorAll(".snap-reply")) {
    const rr = rep.getBoundingClientRect();
    const rx = rr.left - rootRect.left - 38;
    const ry = rr.top - rootRect.top + 8;
    ctx.strokeStyle = "#4e5058";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(rx, ry + 12);
    ctx.lineTo(rx, ry + 4);
    ctx.quadraticCurveTo(rx, ry, rx + 4, ry);
    ctx.lineTo(rx + 32, ry);
    ctx.stroke();
  }

  // 3. Blockquotes & forwarded left vertical accent bars
  for (const bq of sliceEl.querySelectorAll("blockquote, .snap-forward")) {
    const br = bq.getBoundingClientRect();
    ctx.fillStyle = "#4e5058";
    fillRoundedRect(ctx, br.left - rootRect.left, br.top - rootRect.top, 4, br.height, 2);
  }

  // 4. Cards, pills, inline code, mentions, embeds, poll bars, spoilers
  const boxSelector = [
    ".snap-embed",
    ".snap-file",
    ".snap-poll",
    ".snap-poll-ans",
    ".snap-poll-bar",
    ".snap-reaction",
    ".snap-wave-btn",
    ".snap-clan",
    ".snap-bot",
    ".snap-thread",
    ".snap-sticker-missing",
    "pre.codeblock",
    "code.inline",
    ".mention",
    ".timestamp",
    ".spoiler-box",
  ].join(", ");

  for (const el of sliceEl.querySelectorAll(boxSelector)) {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    const cs = getComputedStyle(el);
    const x = r.left - rootRect.left;
    const y = r.top - rootRect.top;
    const radius = parseFloat(cs.borderTopLeftRadius || "4") || 4;
    ctx.fillStyle = cs.backgroundColor || "#2b2d31";
    fillRoundedRect(ctx, x, y, r.width, r.height, radius);

    if (el.classList.contains("snap-embed")) {
      ctx.fillStyle = cs.borderLeftColor || "#1e1f22";
      fillRoundedRect(ctx, x, y, 4, r.height, 2);
    }
  }

  // 5. Images (circular avatars, rounded attachments/embeds, stickers, emojis, blurred spoilers)
  for (const imgEl of sliceEl.querySelectorAll("img")) {
    const s = imgEl.getAttribute("src") || "";
    if (!s.startsWith("data:image/")) continue;
    try {
      const img = await loadImage(s);
      const r = imgEl.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      const x = r.left - rootRect.left;
      const y = r.top - rootRect.top;
      const cs = getComputedStyle(imgEl);
      const isRound = cs.borderRadius === "50%";
      const isSpoiler = Boolean(imgEl.closest(".snap-spoiler-img"));
      const radius = isRound ? Math.min(r.width, r.height) / 2 : parseFloat(cs.borderTopLeftRadius || "0") || 0;

      ctx.save();
      if (radius > 0) {
        ctx.beginPath();
        if (isRound) {
          ctx.arc(x + r.width / 2, y + r.height / 2, radius, 0, Math.PI * 2);
        } else if (typeof ctx.roundRect === "function") {
          ctx.roundRect(x, y, r.width, r.height, radius);
        } else {
          ctx.rect(x, y, r.width, r.height);
        }
        ctx.clip();
      }
      if (isSpoiler && "filter" in ctx) ctx.filter = "blur(28px)";
      ctx.drawImage(img, x, y, r.width, r.height);
      ctx.restore();
    } catch {
      /* ignore individual image decode errors */
    }
  }

  // 6. Spoiler overlay pills & video play badges on top of images
  for (const pill of sliceEl.querySelectorAll(".snap-spoiler-pill, .snap-play")) {
    const r = pill.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    const cs = getComputedStyle(pill);
    ctx.fillStyle = cs.backgroundColor || "rgba(0,0,0,0.72)";
    fillRoundedRect(ctx, r.left - rootRect.left, r.top - rootRect.top, r.width, r.height, r.height / 2);
  }

  // 7. Text nodes at exact browser-shaped Range client rects (skipping hidden spoiler text)
  const walker = document.createTreeWalker(sliceEl, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node) {
    const txt = node.nodeValue.trim();
    if (txt && node.parentElement && !node.parentElement.closest(".spoiler-box")) {
      const range = document.createRange();
      range.selectNodeContents(node);
      const rects = range.getClientRects();
      const cs = getComputedStyle(node.parentElement);
      ctx.fillStyle = cs.color || "#dbdee1";
      ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
      ctx.textBaseline = "top";
      if (rects.length === 1) {
        ctx.fillText(node.nodeValue.replace(/\s+/g, " "), rects[0].left - rootRect.left, rects[0].top - rootRect.top);
      } else if (rects.length > 1) {
        const words = node.nodeValue.split(/(\s+)/);
        let charPos = 0;
        for (const word of words) {
          if (word.trim()) {
            const wr = document.createRange();
            wr.setStart(node, charPos);
            wr.setEnd(node, charPos + word.length);
            const r = wr.getBoundingClientRect();
            ctx.fillText(word, r.left - rootRect.left, r.top - rootRect.top);
          }
          charPos += word.length;
        }
      }
    }
    node = walker.nextNode();
  }

  return {
    blob: await canvasToPngBlob(canvas),
    width: outW,
    height: outH,
  };
}

// ---------------------------------------------------------------------------
// Public API: Render chronological messages into PNG snapshot frames
// ---------------------------------------------------------------------------

/**
 * Render chronological normalized messages into sequential Discord-Dark PNG snapshot slices.
 *
 * @param {object[]} messages Chronological messages (oldest first)
 * @param {object} ctx Export context (guild, channel, roles, channels, exportedAt)
 * @param {{
 *   width?: number,
 *   maxSliceHeight?: number,
 *   scale?: number,
 *   blobCache?: Map<string, Blob>,
 *   signal?: AbortSignal,
 *   waitWhilePaused?: () => Promise<void>|null,
 *   onProgress?: (p: {phase: string, done: number, total: number, frames: number, bytes: number}) => void
 * }} [options]
 */
export async function renderApiSnapshots(
  messages,
  ctx,
  {
    width = DEFAULT_WIDTH,
    maxSliceHeight = DEFAULT_MAX_SLICE_HEIGHT,
    scale = DEFAULT_SCALE,
    blobCache = new Map(),
    signal,
    waitWhilePaused,
    onProgress,
  } = {}
) {
  if (!messages || !messages.length) return { frames: [], bytes: 0, aborted: false };

  const rc = buildRenderContext(messages, ctx);
  const byId = new Map(messages.map((m) => [m.id, m]));
  const dataUrlCache = new Map();
  const avatarFallbackCache = new Map();

  const resolveImg = (rawUrl, kind, label = "") => {
    const url = safeUrl(rawUrl);
    if (url !== "#" && dataUrlCache.has(url)) {
      const hit = dataUrlCache.get(url);
      if (hit) return hit;
    }
    if (kind === "avatar") {
      const key = label || "?";
      if (!avatarFallbackCache.has(key)) {
        avatarFallbackCache.set(key, generateAvatarFallbackDataUrl(key));
      }
      return avatarFallbackCache.get(key);
    }
    return null;
  };

  // Build flat stream of logical items (dividers + messages) first so grouping is globally exact
  const stream = [];
  let prevMsg = null;
  let prevDay = null;

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    const day = formatDayDivider(m.timestamp);
    if (day && day !== prevDay) {
      stream.push({ kind: "divider", timestamp: m.timestamp });
      prevDay = day;
      prevMsg = null;
    }
    const grouped = Boolean(
      !isSystemMessage(m) &&
        prevMsg &&
        prevMsg.author &&
        m.author &&
        prevMsg.author.id === m.author.id &&
        !m.reply_to &&
        !m.interaction &&
        new Date(m.timestamp) - new Date(prevMsg.timestamp) < GROUP_WINDOW_MS
    );
    stream.push({ kind: "message", message: m, grouped });
    prevMsg = isSystemMessage(m) ? null : m;
  }

  // Offscreen measurement host
  const host = document.createElement("div");
  host.style.cssText = `position:fixed;left:-99999px;top:0;width:${width}px;visibility:hidden;pointer-events:none;z-index:-1;`;
  const styleTag = document.createElement("style");
  styleTag.textContent = SNAPSHOT_CSS;
  const measureBox = document.createElement("div");
  measureBox.className = "dme-snap-slice";
  host.append(styleTag, measureBox);
  document.body.appendChild(host);

  const frames = [];
  let totalBytes = 0;
  let aborted = false;
  let processedMessages = 0;

  try {
    // Process stream in chunks to keep DOM tiny while preserving clean slice packing across chunk boundaries
    let carryItems = [];

    for (let start = 0; start < stream.length; start += CHUNK_MESSAGES) {
      if (waitWhilePaused) {
        const p = waitWhilePaused();
        if (p) await p;
      }
      if (signal && signal.aborted) {
        aborted = true;
        break;
      }

      const chunk = [...carryItems, ...stream.slice(start, start + CHUNK_MESSAGES)];
      carryItems = [];
      const isLastChunk = start + CHUNK_MESSAGES >= stream.length;

      // Pre-fetch all images needed for messages in this chunk
      const chunkMsgs = chunk.filter((x) => x.kind === "message").map((x) => x.message);
      const imgTasks = collectMessageImageTasks(chunkMsgs);
      await prefetchDataUrls(imgTasks, {
        blobCache,
        dataUrlCache,
        signal,
        waitWhilePaused,
        onAssetProgress: () => {
          if (onProgress) {
            onProgress({
              phase: "assets",
              done: processedMessages,
              total: messages.length,
              frames: frames.length,
              bytes: totalBytes,
            });
          }
        },
      });

      // Measure each item's exact height in the Discord Dark layout
      measureBox.innerHTML = "";
      const measured = [];
      const domNormal = [];
      const domPromoted = [];

      for (let i = 0; i < chunk.length; i++) {
        const entry = chunk[i];
        if (entry.kind === "divider") {
          const wrapper = document.createElement("div");
          wrapper.innerHTML = buildDiscordDarkDividerHtml(entry.timestamp);
          const el = wrapper.firstElementChild;
          measureBox.appendChild(el);
          domNormal.push(el);
          domPromoted.push(null);
        } else {
          const wrapper = document.createElement("div");
          wrapper.innerHTML = buildDiscordDarkMessageHtml(entry.message, {
            grouped: entry.grouped,
            rc,
            byId,
            resolveImg,
          });
          const el = wrapper.firstElementChild;
          measureBox.appendChild(el);
          domNormal.push(el);

          if (entry.grouped) {
            const pWrap = document.createElement("div");
            pWrap.innerHTML = buildDiscordDarkMessageHtml(entry.message, {
              grouped: false,
              firstInSlice: true,
              rc,
              byId,
              resolveImg,
            });
            const pEl = pWrap.firstElementChild;
            measureBox.appendChild(pEl);
            domPromoted.push(pEl);
          } else {
            domPromoted.push(null);
          }
        }
      }

      // Read layout heights in a single synchronous batch (no layout thrashing)
      for (let i = 0; i < chunk.length; i++) {
        const entry = chunk[i];
        const el = domNormal[i];
        const cs = getComputedStyle(el);
        const h = Math.ceil(el.getBoundingClientRect().height + parseFloat(cs.marginTop || "0") + parseFloat(cs.marginBottom || "0"));
        let hGroup = h;
        if (domPromoted[i]) {
          const pEl = domPromoted[i];
          const pcs = getComputedStyle(pEl);
          hGroup = Math.ceil(pEl.getBoundingClientRect().height + parseFloat(pcs.marginTop || "0") + parseFloat(pcs.marginBottom || "0"));
        }
        measured.push({
          kind: entry.kind,
          index: i,
          height: h,
          heightAsGroupStart: hGroup,
          isContinuation: Boolean(entry.kind === "message" && entry.grouped),
        });
      }

      const plannedSlices = planMessageSlices(measured, maxSliceHeight);
      // Keep the trailing partial slice for the next chunk so slices stay evenly filled
      const slicesToRender = !isLastChunk && plannedSlices.length > 1 ? plannedSlices.slice(0, -1) : plannedSlices;
      if (!isLastChunk && plannedSlices.length > 1) {
        const lastSlice = plannedSlices[plannedSlices.length - 1];
        carryItems = lastSlice.map((s) => chunk[s.index]);
      }

      for (const slicePlan of slicesToRender) {
        if (waitWhilePaused) {
          const p = waitWhilePaused();
          if (p) await p;
        }
        if (signal && signal.aborted) {
          aborted = true;
          break;
        }

        measureBox.innerHTML = "";
        const sliceMsgs = [];

        for (let k = 0; k < slicePlan.length; k++) {
          const step = slicePlan[k];
          const entry = chunk[step.index];
          const html =
            entry.kind === "divider"
              ? buildDiscordDarkDividerHtml(entry.timestamp)
              : buildDiscordDarkMessageHtml(entry.message, {
                  grouped: step.promoteToGroupStart ? false : entry.grouped,
                  firstInSlice: k === 0,
                  rc,
                  byId,
                  resolveImg,
                });
          const temp = document.createElement("div");
          temp.innerHTML = html;
          measureBox.appendChild(temp.firstElementChild);
          if (entry.kind === "message") sliceMsgs.push(entry.message);
        }

        if (!sliceMsgs.length) continue;

        const sliceRect = measureBox.getBoundingClientRect();
        const sliceHeight = Math.max(48, Math.ceil(sliceRect.height));

        let rendered;
        if (svgForeignObjectSupported) {
          try {
            rendered = await rasterizeSliceSvg(measureBox, width, sliceHeight, scale);
          } catch {
            // Safari WebKit taints <canvas> on SVG <foreignObject>; remember & use fast Canvas 2D renderer
            svgForeignObjectSupported = false;
            rendered = await rasterizeSliceCanvasFallback(measureBox, width, sliceHeight, scale);
          }
        } else {
          rendered = await rasterizeSliceCanvasFallback(measureBox, width, sliceHeight, scale);
        }

        totalBytes += rendered.blob.size;
        processedMessages += sliceMsgs.length;
        frames.push({
          blob: rendered.blob,
          width: rendered.width,
          height: rendered.height,
          messageCount: sliceMsgs.length,
          firstTimestamp: sliceMsgs[0].timestamp || null,
          lastTimestamp: sliceMsgs[sliceMsgs.length - 1].timestamp || null,
        });

        if (onProgress) {
          onProgress({
            phase: "render",
            done: processedMessages,
            total: messages.length,
            frames: frames.length,
            bytes: totalBytes,
          });
        }

        // Yield to UI event loop so progress bar and Stop button stay snappy
        await sleep(0);
      }

      if (aborted) break;
    }
  } catch (err) {
    if (err && err.name === "AbortError") {
      aborted = true;
    } else {
      throw err;
    }
  } finally {
    host.remove();
  }

  return { frames, bytes: totalBytes, aborted };
}
