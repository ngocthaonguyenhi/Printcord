import { DiscordClient } from "../src/lib/api.js";
import { ext } from "../src/lib/ext.js";
import {
  buildAttachmentsZip,
  buildOfflineArchiveZip,
  collectAttachments,
  downloadAttachments,
  MEDIA_CATEGORIES,
  summarizeAttachments,
} from "../src/lib/attachments.js";
import { buildSnapshotsDocx, buildSnapshotsZip } from "../src/lib/docx.js";
import { FORMATS, normalizeChannel, normalizeMessage } from "../src/lib/formatters.js";
import { channelUrl, toHTML } from "../src/lib/html.js";
import { captureLiveDiscordSnapshots } from "../src/lib/live_capture.js";
import { guildIconUrl, isSystemMessage } from "../src/lib/normalize.js";
import { renderApiSnapshots } from "../src/lib/snapshot.js";
import { formatDateTime, isSnowflake, pad2, sanitizeFilename, sleep, snowflakeToMs } from "../src/lib/util.js";
import { formatBytes, formatDuration, setIcon } from "../src/ui/dom.js";

const $ = (id) => document.getElementById(id);
const PREVIEW_LIMIT = 200;
const PREVIEW_INTERVAL_MS = 1500;
const SNAPSHOT_PREVIEW_LIMIT = 120;

const ICON_PAUSE = '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5v14"/><path d="M15 5v14"/></svg><span>Pause</span>';
const ICON_RESUME = '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5v14l11-7z"/></svg><span>Resume</span>';

const controller = new AbortController();
const state = {
  phase: "starting", // starting | running | paused | done | error
  opts: null,
  ctx: null, // export context (without exportedAt / partial)
  baseName: "export",
  normalized: [], // newest first, as returned by the API
  attachments: 0,
  attachmentBytes: 0,
  authors: new Set(),
  progress: 0,
  partial: false,
  stopRequested: false,
  resume: null,
  startedAt: Date.now(),
  pausedAt: null,
  pausedTotal: 0,
  previewTimer: null,
  previewView: "chat", // "chat" | "snaps"
  files: new Map(), // key -> { li, url }
  blobCache: new Map(), // url -> Blob (reused across ZIP / Bundle / Snapshots)
  mediaController: null,
  mediaBusy: false,
  snapController: null,
  snapBusy: false,
  snapCache: {
    key: null,
    mode: null,
    frames: [],
    bytes: 0,
    partial: false,
  },
  snapPreviewUrls: [],
};

// ---------------------------------------------------------------------------
// Params / token
// ---------------------------------------------------------------------------

function parseParams() {
  const p = new URLSearchParams(location.search);
  const tabId = Number(p.get("tabId"));
  const guildId = p.get("guildId");
  const channelId = p.get("channelId");
  const saveMedia = p.get("media") === "1";
  const rawFormats = p.get("formats");
  const formats = (rawFormats === null ? "html" : rawFormats)
    .split(",")
    .filter((f) => Object.prototype.hasOwnProperty.call(FORMATS, f));
  const snapFormats = (p.get("snaps") || "")
    .split(",")
    .filter((s) => s === "docx" || s === "png");
  const snapMode = p.get("smode") === "capture" ? "capture" : "api";
  const snapDir = p.get("sdir") === "down" ? "down" : "up";
  const rawMtypes = p.get("mtypes");
  const mediaTypes =
    rawMtypes === null ? [...MEDIA_CATEGORIES] : rawMtypes.split(",").filter((c) => MEDIA_CATEGORIES.includes(c));
  const includeEmbeds = p.get("embeds") === "1";
  const num = (key) => {
    const v = Number(p.get(key));
    return Number.isFinite(v) && v > 0 ? v : null;
  };
  if (!Number.isInteger(tabId)) throw new Error("Missing tab id.");
  if (!isSnowflake(channelId)) throw new Error("Invalid channel id.");
  if (guildId !== "@me" && !isSnowflake(guildId)) throw new Error("Invalid server id.");
  if (formats.length === 0 && snapFormats.length === 0 && !saveMedia) {
    throw new Error("No export format selected.");
  }
  return {
    tabId,
    guildId,
    channelId,
    formats,
    snapFormats,
    snapMode,
    snapDir,
    afterMs: num("after"),
    beforeMs: num("before"),
    limit: num("limit") || 0,
    auto: p.get("auto") !== "0",
    saveMedia,
    mediaTypes,
    includeEmbeds,
  };
}

async function getToken(tabId) {
  let res = null;
  try {
    res = await ext.tabs.sendMessage(tabId, { type: "dme:get-token" });
  } catch {
    /* tab closed or content script missing */
  }
  if (!res || !res.token) {
    throw new Error("Could not read your session from the Discord tab. Keep it open, reload it, and try again.");
  }
  return res.token;
}

// ---------------------------------------------------------------------------
// UI state
// ---------------------------------------------------------------------------

function setStatus(text, kind = "") {
  $("status").textContent = text;
  $("status").className = `status-text ${kind || "muted"}`;
}

function setPhase(phase) {
  state.phase = phase;
  const labels = {
    starting: "Starting",
    running: "Running",
    paused: "Paused",
    done: state.partial ? "Stopped" : "Completed",
    error: "Error",
  };
  $("pill").className = `pill ${phase === "starting" ? "" : phase}`;
  $("pill-text").textContent = labels[phase];

  const active = phase === "running" || phase === "paused";
  $("pause").disabled = !active;
  $("stop").disabled = !active;
  $("pause").innerHTML = phase === "paused" ? ICON_RESUME : ICON_PAUSE;
  $("pause").className = `btn ${phase === "paused" ? "btn-primary" : "btn-warn"}`;
  $("pause").hidden = phase === "done" || phase === "error";
  $("stop").hidden = phase === "done" || phase === "error";

  $("bar").classList.toggle("paused", phase === "paused");
  $("bar").classList.toggle("error", phase === "error");
  if (phase === "done" || phase === "error") $("bar").classList.remove("indeterminate");

  if (phase === "paused" && state.pausedAt === null) state.pausedAt = Date.now();
  if (phase !== "paused" && state.pausedAt !== null) {
    state.pausedTotal += Date.now() - state.pausedAt;
    state.pausedAt = null;
  }
  updateTitle();
  updateDownloadButtons();
}

function activeMs() {
  const paused = state.pausedTotal + (state.pausedAt !== null ? Date.now() - state.pausedAt : 0);
  return Date.now() - state.startedAt - paused;
}

function updateTitle() {
  const name = state.ctx ? (state.ctx.guild ? `#${state.ctx.channel.name}` : state.ctx.channel.name) : "channel";
  const pct = Math.round(state.progress * 100);
  const prefix = {
    starting: "Starting",
    running: `${pct}% · Exporting`,
    paused: `Paused ${pct}% ·`,
    done: "Done ·",
    error: "Error ·",
  }[state.phase];
  document.title = `${prefix} ${name} - Message Exporter`;
}

function setProgress(fraction) {
  state.progress = Math.max(0, Math.min(1, fraction));
  const pct = Math.round(state.progress * 100);
  $("bar-fill").style.width = `${pct}%`;
  $("bar").setAttribute("aria-valuenow", String(pct));
  $("percent").textContent = `${pct}%`;
  updateTitle();
}

function updateStats() {
  const count = state.normalized.length;
  $("count").textContent = count.toLocaleString();
  $("attachments").textContent = state.attachments.toLocaleString();
  $("attachments-label").textContent =
    state.attachmentBytes > 0 ? `Attachments · ${formatBytes(state.attachmentBytes)}` : "Attachments";
  $("people").textContent = state.authors.size.toLocaleString();
  const secs = activeMs() / 1000;
  $("speed").textContent = count && secs > 1 ? (count / secs).toFixed(count / secs >= 10 ? 0 : 1) : "—";
}

function tick() {
  if (state.phase === "running" || state.phase === "paused" || state.phase === "starting") {
    $("elapsed").textContent = formatDuration(activeMs());
    if (state.phase === "running") updateStats();
  }
}

function describeRange(opts) {
  const day = (ms) => formatDateTime(new Date(ms).toISOString()).slice(0, 16);
  let text = "All time";
  if (opts.afterMs && opts.beforeMs) text = `${day(opts.afterMs)} → ${day(opts.beforeMs)}`;
  else if (opts.afterMs) text = `Since ${day(opts.afterMs)}`;
  else if (opts.beforeMs) text = `Until ${day(opts.beforeMs)}`;
  if (opts.limit) text += ` · max ${opts.limit.toLocaleString()}`;
  return text;
}

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

function ingest(batch) {
  for (const m of batch) {
    const n = normalizeMessage(m);
    state.normalized.push(n);
    const attList = [...n.attachments, ...(n.forwarded ? n.forwarded.attachments : [])];
    state.attachments += attList.length;
    for (const a of attList) {
      if (Number.isFinite(a.size) && a.size > 0) state.attachmentBytes += a.size;
    }
    if (n.author && !isSystemMessage(n)) state.authors.add(n.author.id);
  }

  const { opts } = state;
  const oldest = Date.parse(batch[batch.length - 1].timestamp);
  const end = opts.beforeMs || Date.now();
  const start = opts.afterMs || snowflakeToMs(opts.channelId);
  let fraction = end > start && Number.isFinite(oldest) ? (end - oldest) / (end - start) : 0;
  if (opts.limit) fraction = Math.max(fraction, state.normalized.length / opts.limit);
  $("bar").classList.remove("indeterminate");
  setProgress(Math.min(fraction, 0.99));

  updateStats();
  setStatus(`Fetched back to ${formatDateTime(batch[batch.length - 1].timestamp)}`);
  updateDownloadButtons();
  schedulePreview();
}

/** Chronological (oldest first) copy of everything fetched so far. */
function chronological() {
  return state.normalized.slice().reverse();
}

function exportContext() {
  return { ...state.ctx, exportedAt: new Date().toISOString(), partial: state.phase !== "done" || state.partial };
}

function timestampForFilename(d = new Date()) {
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}`;
}

// ---------------------------------------------------------------------------
// Downloads & Snapshot controls
// ---------------------------------------------------------------------------

function selectedMediaFilter() {
  const categories = [...document.querySelectorAll('input[name="mtype"]:checked')].map((b) => b.value);
  const includeEmbeds = $("include-embeds").checked;
  return { categories, includeEmbeds };
}

function selectedSnapMode() {
  const checked = document.querySelector('input[name="smode"]:checked');
  return checked ? checked.value : "api";
}

function selectedSnapDirection() {
  const checked = document.querySelector('input[name="sdir"]:checked');
  return checked ? checked.value : "up";
}

function selectedMaxFrames() {
  return Math.max(0, Math.floor(Number($("snap-max-frames").value) || 0));
}

function currentSnapCacheKey(mode) {
  if (mode === "api") {
    return `api:${state.normalized.length}:${state.phase}`;
  }
  return `capture:${selectedSnapDirection()}:${selectedMaxFrames()}`;
}

function syncSnapUi() {
  const mode = selectedSnapMode();
  $("snap-live-opts").hidden = mode !== "capture";
  const hasCachedLive =
    mode === "capture" &&
    state.snapCache.frames.length > 0 &&
    state.snapCache.key === currentSnapCacheKey("capture");
  $("snap-recapture").hidden = !hasCachedLive || state.snapBusy;
  updateDownloadButtons();
}

function updateDownloadButtons() {
  const has = state.normalized.length > 0;
  const busy = state.mediaBusy || state.snapBusy;

  for (const btn of document.querySelectorAll(".dl")) btn.disabled = !has;
  $("dl-links").disabled = !has || state.attachments === 0;
  $("dl-links-label").textContent = state.attachments
    ? `Attachment links (${state.attachments.toLocaleString()}) · .txt`
    : "Attachment links (.txt)";

  // Snapshot buttons: API mode requires fetched messages; Live Screen mode works anytime ctx is loaded
  const snapMode = selectedSnapMode();
  const canSnap = !busy && (snapMode === "capture" ? Boolean(state.ctx) : has);
  $("dl-snap-docx").disabled = !canSnap;
  $("dl-snap-zip").disabled = !canSnap;

  const cachedHit =
    state.snapCache.frames.length > 0 && state.snapCache.key === currentSnapCacheKey(snapMode);
  if (cachedHit) {
    const n = state.snapCache.frames.length.toLocaleString();
    $("snap-summary").textContent = `${n} snapshots cached · ${formatBytes(state.snapCache.bytes)}`;
    $("dl-snap-docx-label").textContent = `Google Docs (${n}) · .docx`;
    $("dl-snap-zip-label").textContent = `Snapshots (${n}) · .zip`;
  } else {
    $("snap-summary").textContent =
      snapMode === "capture" ? "Auto-scrolls Discord tab" : "Discord Dark + embeds";
    $("dl-snap-docx-label").textContent = "Google Docs (.docx)";
    $("dl-snap-zip-label").textContent = "Snapshots (.zip)";
  }
  $("snap-recapture").hidden = !(snapMode === "capture" && cachedHit && !busy);

  if (has) {
    const sum = summarizeAttachments(state.normalized);
    const parts = [];
    if (sum.byCategory.image) parts.push(`${sum.byCategory.image} img`);
    if (sum.byCategory.video) parts.push(`${sum.byCategory.video} vid`);
    if (sum.byCategory.audio) parts.push(`${sum.byCategory.audio} audio`);
    if (sum.byCategory.file) parts.push(`${sum.byCategory.file} file`);
    if (sum.embedsAndStickers) parts.push(`${sum.embedsAndStickers} embed`);
    $("media-summary").textContent = parts.length ? parts.join(" · ") : "No attachments in fetched messages";

    const matching = collectAttachments(chronological(), selectedMediaFilter());
    const knownBytes = matching.reduce((acc, it) => acc + (it.size || 0), 0);
    const countLabel = matching.length ? `${matching.length.toLocaleString()}` : "0";
    const sizeLabel = knownBytes > 0 ? ` · ${formatBytes(knownBytes)}` : "";

    $("dl-media").disabled = busy || matching.length === 0;
    $("dl-bundle").disabled = busy || (matching.length === 0 && (!state.opts || state.opts.formats.length === 0));
    $("dl-media-label").textContent = matching.length ? `Attachments (${countLabel}${sizeLabel})` : "Attachments (.zip)";
    $("dl-bundle-label").textContent = matching.length ? `Offline Bundle (${countLabel})` : "Offline Bundle (.zip)";
  } else {
    $("media-summary").textContent = "Images, videos, audio & files";
    $("dl-media").disabled = true;
    $("dl-bundle").disabled = true;
    $("dl-media-label").textContent = "Attachments (.zip)";
    $("dl-bundle-label").textContent = "Offline Bundle (.zip)";
  }

  let hint = "Available once messages arrive";
  if (has) {
    hint =
      state.phase === "done"
        ? state.partial
          ? "Partial export - everything fetched before stopping"
          : "Export complete"
        : "Snapshot of what's been fetched so far";
  }
  $("downloads-hint").textContent = hint;
}

function saveBlob(key, blob, filename, label) {
  const url = URL.createObjectURL(blob);

  const previous = state.files.get(key);
  if (previous) {
    URL.revokeObjectURL(previous.url);
    previous.li.remove();
  }

  const li = document.createElement("li");
  const ext = document.createElement("span");
  ext.className = "ext";
  ext.textContent = label;
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.textContent = filename;
  a.title = `Download ${filename} again`;
  const size = document.createElement("span");
  size.className = "size";
  size.textContent = formatBytes(blob.size);
  li.append(ext, a, size);
  $("files").prepend(li);
  state.files.set(key, { li, url });
  a.click();
}

function saveFile(key, content, filename, mime, label) {
  saveBlob(key, new Blob([content], { type: mime }), filename, label);
}

function downloadFormat(key) {
  const fmt = FORMATS[key];
  if (!fmt || !state.normalized.length) return;
  const content = fmt.render(chronological(), exportContext());
  saveFile(key, content, `${state.baseName}.${fmt.ext}`, fmt.mime, fmt.ext.toUpperCase());
}

// ---------------------------------------------------------------------------
// Chat Snapshots task (.docx for Google Docs + .zip of PNG strips)
// ---------------------------------------------------------------------------

async function runSnapshotTask(targets, { forceFresh = false } = {}) {
  if (state.snapBusy || state.mediaBusy || !state.ctx) return;
  const requested = Array.isArray(targets) ? targets : [targets];
  if (!requested.length) return;

  const mode = selectedSnapMode();
  if (mode === "api" && !state.normalized.length) return;

  const cacheKey = currentSnapCacheKey(mode);
  const canReuse =
    !forceFresh &&
    state.snapCache.frames.length > 0 &&
    state.snapCache.key === cacheKey;

  state.snapBusy = true;
  state.snapController = new AbortController();
  updateDownloadButtons();

  const box = $("snap-box");
  box.hidden = false;
  $("snap-cancel").disabled = false;
  $("snap-bar").classList.remove("indeterminate");

  try {
    let frames = state.snapCache.frames;
    let totalBytes = state.snapCache.bytes;
    let partialSnap = state.snapCache.partial;

    if (!canReuse) {
      frames = [];
      totalBytes = 0;
      partialSnap = false;
      $("snap-bar-fill").style.width = "0%";
      $("snap-pct").textContent = "0%";

      if (mode === "api") {
        const messages = chronological();
        $("snap-status").textContent = `Loading embedded images & avatars…`;
        const res = await renderApiSnapshots(messages, exportContext(), {
          blobCache: state.blobCache,
          signal: state.snapController.signal,
          waitWhilePaused,
          onProgress: ({ phase, done, total, frames: frameCount, bytes }) => {
            const pct = total ? Math.round((done * 100) / total) : 0;
            $("snap-bar-fill").style.width = `${pct}%`;
            $("snap-pct").textContent = `${pct}%`;
            $("snap-status").textContent =
              phase === "assets"
                ? `Fetching embedded media… (${frameCount} slices · ${formatBytes(bytes)})`
                : `Rendering Discord Dark slice ${frameCount} (${done.toLocaleString()} / ${total.toLocaleString()} msgs · ${formatBytes(bytes)})…`;
          },
        });
        frames = res.frames;
        totalBytes = res.bytes;
        partialSnap = res.aborted;
      } else {
        $("snap-bar").classList.add("indeterminate");
        $("snap-pct").textContent = "LIVE";
        $("snap-status").textContent = "Focusing Discord tab & capturing live chat frames…";
        const res = await captureLiveDiscordSnapshots({
          tabId: state.opts.tabId,
          expectedChannelId: state.opts.channelId,
          direction: selectedSnapDirection(),
          afterMs: state.opts.afterMs,
          beforeMs: state.opts.beforeMs,
          limit: state.opts.limit,
          maxFrames: selectedMaxFrames(),
          signal: state.snapController.signal,
          waitWhilePaused,
          onProgress: ({ frames: frameCount, messages: msgCount, bytes }) => {
            $("snap-pct").textContent = `#${frameCount}`;
            $("snap-status").textContent = `Captured ${frameCount} frames (${msgCount.toLocaleString()} msgs · ${formatBytes(bytes)})…`;
          },
        });
        $("snap-bar").classList.remove("indeterminate");
        frames = res.frames;
        totalBytes = res.bytes;
        partialSnap = res.aborted;
      }

      if (!frames.length) {
        $("snap-status").textContent = partialSnap
          ? "Snapshot capture cancelled."
          : "No messages found to snapshot.";
        return;
      }

      state.snapCache = {
        key: partialSnap ? null : cacheKey,
        mode,
        frames,
        bytes: totalBytes,
        partial: partialSnap,
      };
      renderSnapshotPreview(frames, mode, partialSnap);
    }

    $("snap-cancel").disabled = true;
    $("snap-bar-fill").style.width = "100%";
    $("snap-pct").textContent = "100%";
    $("snap-status").textContent = `Packaging ${frames.length.toLocaleString()} snapshots…`;

    const ctx = {
      ...exportContext(),
      partial: exportContext().partial || partialSnap,
    };
    const modeLabel = mode === "capture" ? "100% Live Screen" : "Discord Dark UI";

    if (requested.includes("docx")) {
      const docxBlob = await buildSnapshotsDocx(frames, ctx, { modeLabel, partial: partialSnap });
      saveBlob("snap-docx", docxBlob, `${state.baseName} - snapshots.docx`, "DOCX");
      if (requested.includes("png")) await sleep(120);
    }
    if (requested.includes("png")) {
      const zipBlob = await buildSnapshotsZip(frames, ctx, { partial: partialSnap });
      saveBlob("snap-zip", zipBlob, `${state.baseName} - snapshots.zip`, "PNGS");
    }

    const notes = [`${frames.length.toLocaleString()} snapshots (${formatBytes(totalBytes)})`];
    if (partialSnap) notes.push("stopped early");
    $("snap-status").textContent = `Saved ${notes.join(" · ")}.`;
  } catch (err) {
    $("snap-bar").classList.remove("indeterminate");
    $("snap-status").textContent = `Snapshot error: ${err && err.message ? err.message : err}`;
  } finally {
    state.snapBusy = false;
    state.snapController = null;
    updateDownloadButtons();
  }
}

// ---------------------------------------------------------------------------
// Attachments task
// ---------------------------------------------------------------------------

async function runMediaTask(mode) {
  if (state.mediaBusy || state.snapBusy || !state.normalized.length) return;
  const messages = chronological();
  const items = collectAttachments(messages, selectedMediaFilter());
  if (mode === "attachments" && items.length === 0) return;

  state.mediaBusy = true;
  state.mediaController = new AbortController();
  updateDownloadButtons();

  const box = $("media-box");
  box.hidden = false;
  $("media-cancel").disabled = false;
  $("media-bar-fill").style.width = "0%";
  $("media-pct").textContent = "0%";
  $("media-status").textContent = items.length ? `Downloading 0 / ${items.length}…` : "Packaging archive…";

  try {
    const result = await downloadAttachments(items, {
      concurrency: 4,
      signal: state.mediaController.signal,
      waitWhilePaused,
      cache: state.blobCache,
      onProgress: ({ done, total, failed, bytes, current }) => {
        const pct = total ? Math.round((done * 100) / total) : 100;
        $("media-bar-fill").style.width = `${pct}%`;
        $("media-pct").textContent = `${pct}%`;
        const failNote = failed ? ` · ${failed} skipped` : "";
        $("media-status").textContent =
          done < total
            ? `Downloading ${done} / ${total} (${formatBytes(bytes)}${failNote}) · ${current}`
            : `Packaging ${done} files (${formatBytes(bytes)}${failNote})…`;
      },
    });

    if (result.aborted && result.downloaded.length === 0) {
      $("media-status").textContent = "Attachment download cancelled.";
      return;
    }

    $("media-cancel").disabled = true;
    const partialMedia = result.aborted || result.skipped.length > 0;
    const ctx = { ...exportContext(), partial: exportContext().partial || result.aborted };

    if (mode === "attachments") {
      const zipBlob = await buildAttachmentsZip(result.downloaded, result.skipped);
      saveBlob("media-zip", zipBlob, `${state.baseName} - attachments.zip`, "MEDIA");
    } else {
      const formats = state.opts && state.opts.formats.length ? state.opts.formats : ["html"];
      const zipBlob = await buildOfflineArchiveZip({
        messages,
        ctx,
        formats,
        formatRegistry: FORMATS,
        baseName: state.baseName,
        downloaded: result.downloaded,
        skipped: result.skipped,
        localAssets: result.localAssets,
      });
      saveBlob("offline-bundle", zipBlob, `${state.baseName} - archive.zip`, "ZIP");
    }

    const summaryNotes = [`${result.downloaded.length.toLocaleString()} files (${formatBytes(result.bytes)})`];
    if (result.skipped.length) summaryNotes.push(`${result.skipped.length} unavailable`);
    if (result.aborted) summaryNotes.push("stopped early");
    $("media-bar-fill").style.width = partialMedia && result.aborted ? $("media-bar-fill").style.width : "100%";
    if (!result.aborted) $("media-pct").textContent = "100%";
    $("media-status").textContent = `Saved ${summaryNotes.join(" · ")}.`;
  } catch (err) {
    $("media-status").textContent = `Attachment error: ${err && err.message ? err.message : err}`;
  } finally {
    state.mediaBusy = false;
    state.mediaController = null;
    updateDownloadButtons();
  }
}

function downloadAttachmentLinks() {
  const lines = [];
  for (const m of chronological()) {
    const list = [...m.attachments, ...(m.forwarded ? m.forwarded.attachments : [])];
    for (const a of list) lines.push(`${formatDateTime(m.timestamp)}\t${a.filename}\t${a.url}`);
  }
  if (!lines.length) return;
  const header = "# Attachment links (Discord CDN links expire after a while)\n# time\tfilename\turl\n";
  saveFile("links", header + lines.join("\n") + "\n", `${state.baseName} - attachments.txt`, "text/plain;charset=utf-8", "LINKS");
}

// ---------------------------------------------------------------------------
// Preview (Chat HTML + Google-Docs-styled stacked Snapshots preview)
// ---------------------------------------------------------------------------

function setPreviewView(view) {
  state.previewView = view === "snaps" ? "snaps" : "chat";
  $("tab-chat").classList.toggle("active", state.previewView === "chat");
  $("tab-snaps").classList.toggle("active", state.previewView === "snaps");

  const hasChat = state.normalized.length > 0;
  const hasSnaps = state.snapPreviewUrls.length > 0;

  if (state.previewView === "snaps" && hasSnaps) {
    $("snap-preview").hidden = false;
    $("preview").hidden = true;
    $("preview-empty").hidden = true;
  } else {
    $("snap-preview").hidden = true;
    $("preview").hidden = !hasChat;
    $("preview-empty").hidden = hasChat;
  }
}

function renderSnapshotPreview(frames, mode, partial) {
  for (const url of state.snapPreviewUrls) URL.revokeObjectURL(url);
  state.snapPreviewUrls = [];

  const pane = $("snap-preview");
  pane.textContent = "";
  if (!frames || !frames.length || !state.ctx) return;

  const sheet = document.createElement("div");
  sheet.className = "snap-doc-sheet";

  const h2 = document.createElement("h2");
  h2.className = "snap-doc-title";
  const channelLabel = state.ctx.guild ? `#${state.ctx.channel.name}` : state.ctx.channel.name;
  h2.textContent = `${state.ctx.guild ? state.ctx.guild.name + " / " : ""}${channelLabel} (snapshot ver.)`;

  const sub = document.createElement("p");
  sub.className = "snap-doc-sub";
  const shown = Math.min(frames.length, SNAPSHOT_PREVIEW_LIMIT);
  const modeText = mode === "capture" ? "100% Live Screen" : "Discord Dark UI";
  sub.textContent =
    frames.length > shown
      ? `Showing first ${shown} of ${frames.length.toLocaleString()} snapshots · ${modeText}${partial ? " · partial" : ""}`
      : `${frames.length.toLocaleString()} snapshot${frames.length === 1 ? "" : "s"} · ${modeText}${partial ? " · partial" : ""}`;

  const rows = document.createElement("div");
  rows.className = "snap-doc-rows";

  for (let i = 0; i < shown; i++) {
    const url = URL.createObjectURL(frames[i].blob);
    state.snapPreviewUrls.push(url);
    const img = document.createElement("img");
    img.src = url;
    img.alt = `Snapshot ${i + 1}`;
    img.loading = "lazy";
    rows.appendChild(img);
  }

  sheet.append(h2, sub, rows);
  pane.appendChild(sheet);

  $("tab-snaps").textContent = `Snapshots (${frames.length.toLocaleString()})`;
  $("preview-tabs").hidden = false;
  setPreviewView("snaps");
}

function schedulePreview() {
  if (state.previewTimer) return;
  state.previewTimer = setTimeout(() => {
    state.previewTimer = null;
    renderPreview();
  }, PREVIEW_INTERVAL_MS);
}

function currentTheme() {
  return document.documentElement.dataset.theme || (matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  $("theme-label").textContent = theme === "light" ? "☀ Light" : "☾ Dark";
  if (state.normalized.length && state.ctx) renderPreview();
}

function renderPreview() {
  if (state.previewTimer) {
    clearTimeout(state.previewTimer);
    state.previewTimer = null;
  }
  const total = state.normalized.length;
  if (!total || !state.ctx) return;
  const slice = state.normalized.slice(-PREVIEW_LIMIT).reverse();
  $("preview").srcdoc = toHTML(slice, exportContext(), { embedded: true, theme: currentTheme() });
  if (state.previewView === "chat") {
    $("preview").hidden = false;
    $("preview-empty").hidden = true;
  }

  const shown = slice.length.toLocaleString();
  const all = total.toLocaleString();
  if (state.phase === "done") {
    $("preview-count").textContent =
      total > PREVIEW_LIMIT ? `First ${shown} of ${all} messages · download HTML for the full log` : `${all} messages`;
  } else {
    $("preview-count").textContent = total > PREVIEW_LIMIT ? `Latest batch · ${shown} of ${all} fetched` : `${all} fetched`;
  }
}

// ---------------------------------------------------------------------------
// Controls
// ---------------------------------------------------------------------------

function waitWhilePaused() {
  if (state.phase !== "paused") return null;
  return new Promise((resolve) => {
    state.resume = resolve;
  });
}

function togglePause() {
  if (state.phase === "running") {
    setPhase("paused");
    setStatus("Paused - no requests are being sent. Resume to continue, or download what you have.");
    renderPreview();
  } else if (state.phase === "paused") {
    setPhase("running");
    setStatus("Resuming…");
    const resume = state.resume;
    state.resume = null;
    if (resume) resume();
  }
}

function stop() {
  if (state.phase !== "running" && state.phase !== "paused") return;
  state.stopRequested = true;
  $("stop").disabled = true;
  $("pause").disabled = true;
  setStatus("Stopping…");
  controller.abort();
  const resume = state.resume;
  state.resume = null;
  if (resume) resume();
}

function bindControls() {
  $("pause").addEventListener("click", togglePause);
  $("stop").addEventListener("click", stop);
  $("theme-btn").addEventListener("click", () => {
    const next = currentTheme() === "dark" ? "light" : "dark";
    applyTheme(next);
    try {
      ext.storage.local.set({ uiTheme: next });
    } catch {
      /* ignore */
    }
  });
  for (const btn of document.querySelectorAll(".dl")) {
    btn.addEventListener("click", () => downloadFormat(btn.dataset.format));
  }
  for (const radio of document.querySelectorAll('input[name="smode"]')) {
    radio.addEventListener("change", syncSnapUi);
  }
  for (const radio of document.querySelectorAll('input[name="sdir"]')) {
    radio.addEventListener("change", updateDownloadButtons);
  }
  $("snap-max-frames").addEventListener("input", updateDownloadButtons);

  const startManualSnap = async (targets, opts) => {
    if (selectedSnapMode() === "capture" && (ext.isFirefox || ext.isSafari)) {
      await ext.permissions.request({ origins: ["<all_urls>"] });
    }
    return runSnapshotTask(targets, opts);
  };
  $("dl-snap-docx").addEventListener("click", () => startManualSnap(["docx"]));
  $("dl-snap-zip").addEventListener("click", () => startManualSnap(["png"]));
  $("snap-recapture").addEventListener("click", () => startManualSnap(["docx"], { forceFresh: true }));
  $("snap-cancel").addEventListener("click", () => {
    if (state.snapController) {
      $("snap-cancel").disabled = true;
      state.snapController.abort();
    }
  });
  $("tab-chat").addEventListener("click", () => setPreviewView("chat"));
  $("tab-snaps").addEventListener("click", () => setPreviewView("snaps"));

  for (const box of document.querySelectorAll('input[name="mtype"]')) {
    box.addEventListener("change", updateDownloadButtons);
  }
  $("include-embeds").addEventListener("change", updateDownloadButtons);
  $("dl-media").addEventListener("click", () => runMediaTask("attachments"));
  $("dl-bundle").addEventListener("click", () => runMediaTask("bundle"));
  $("media-cancel").addEventListener("click", () => {
    if (state.mediaController) {
      $("media-cancel").disabled = true;
      state.mediaController.abort();
    }
  });
  $("dl-links").addEventListener("click", downloadAttachmentLinks);
  window.addEventListener("beforeunload", (event) => {
    if (state.phase === "running" || state.phase === "paused" || state.mediaBusy || state.snapBusy) {
      event.preventDefault();
      event.returnValue = "";
    }
  });
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function loadContext(client, opts) {
  setStatus("Loading channel info…");
  const channel = normalizeChannel(await client.getChannel(opts.channelId));
  let guild = null;
  const roles = {};
  const channels = { [channel.id]: channel.name };
  if (opts.guildId !== "@me") {
    try {
      const g = await client.getGuild(opts.guildId);
      guild = { id: g.id, name: g.name, icon_url: guildIconUrl(g) };
      for (const r of g.roles || []) roles[r.id] = { name: r.name, color: r.color || 0, position: r.position || 0 };
    } catch {
      guild = { id: opts.guildId, name: opts.guildId, icon_url: null };
    }
    try {
      for (const c of await client.getGuildChannels(opts.guildId)) channels[c.id] = c.name;
    } catch {
      /* channel names are optional (used for #mentions) */
    }
  }
  const ctx = {
    guild,
    channel,
    roles,
    channels,
    range: {
      after: opts.afterMs ? new Date(opts.afterMs).toISOString() : null,
      before: opts.beforeMs ? new Date(opts.beforeMs).toISOString() : null,
    },
  };

  $("guild").textContent = guild ? guild.name : "Direct messages";
  $("channel").textContent = guild ? `#${channel.name}` : channel.name;
  if (channel.topic) {
    $("topic").textContent = channel.topic;
    $("topic").hidden = false;
  }
  setIcon($("icon"), (guild && guild.icon_url) || channel.icon_url, guild ? guild.name : channel.name);
  $("link").href = channelUrl(ctx);
  $("link").hidden = false;
  return ctx;
}

async function main() {
  bindControls();
  $("theme-label").textContent = currentTheme() === "light" ? "☀ Light" : "☾ Dark";
  try {
    const { uiTheme } = await ext.storage.local.get("uiTheme");
    if (uiTheme === "light" || uiTheme === "dark") applyTheme(uiTheme);
  } catch {
    /* ignore */
  }
  setInterval(tick, 1000);
  for (const btn of document.querySelectorAll(".dl")) btn.classList.remove("selected");

  const opts = parseParams();
  state.opts = opts;
  for (const key of opts.formats) {
    const btn = document.querySelector(`.dl[data-format="${key}"]`);
    if (btn) btn.classList.add("selected");
  }
  const modeRadio = document.querySelector(`input[name="smode"][value="${opts.snapMode}"]`);
  if (modeRadio) modeRadio.checked = true;
  const dirRadio = document.querySelector(`input[name="sdir"][value="${opts.snapDir}"]`);
  if (dirRadio) dirRadio.checked = true;

  for (const box of document.querySelectorAll('input[name="mtype"]')) {
    box.checked = opts.mediaTypes.includes(box.value);
  }
  $("include-embeds").checked = opts.includeEmbeds;
  syncSnapUi();
  $("range").textContent = describeRange(opts);
  $("bar").classList.add("indeterminate");

  const token = await getToken(opts.tabId);
  const client = new DiscordClient(token, { signal: controller.signal });
  client.onRateLimit = (ms) => setStatus(`Discord asked us to slow down - waiting ${(ms / 1000).toFixed(1)}s…`);

  state.ctx = await loadContext(client, opts);
  state.baseName = sanitizeFilename(
    `${state.ctx.guild ? state.ctx.guild.name + " - " : ""}${state.ctx.channel.name} - ${timestampForFilename()}`
  );
  state.startedAt = Date.now();

  // Fast path: user requested ONLY Live Screen 100% snapshots without API message history
  const needsApiMessages = opts.formats.length > 0 || opts.saveMedia || (opts.snapFormats.length > 0 && opts.snapMode === "api");
  if (!needsApiMessages) {
    setProgress(1);
    setPhase("done");
    $("preview-empty").querySelector(".spinner").classList.add("still");
    $("preview-empty").querySelector("span").textContent = "Live screen snapshots will appear here once captured.";
    if (opts.auto && opts.snapFormats.length > 0) {
      setStatus("Capturing live Discord screen snapshots…", "done");
      await runSnapshotTask(opts.snapFormats);
      setStatus("Done - live screen snapshots exported.", "done");
    } else {
      setStatus("Ready to capture live screen snapshots. Click Google Docs (.docx) or Snapshots (.zip) below.", "done");
    }
    return;
  }

  setPhase("running");
  setStatus("Fetching messages…");

  try {
    for await (const batch of client.iterateMessages(opts.channelId, opts)) {
      ingest(batch);
      if (state.stopRequested) break;
      await waitWhilePaused();
      if (state.stopRequested) break;
    }
  } catch (err) {
    if (err && err.name === "AbortError" && state.stopRequested) {
      /* stopped by the user */
    } else if (state.normalized.length > 0) {
      state.partial = true;
      await finish();
      setStatus(`Stopped early: ${err.message}. You can still download the ${state.normalized.length.toLocaleString()} messages fetched.`, "error");
      return;
    } else {
      throw err;
    }
  }
  if (state.stopRequested) state.partial = true;
  await finish();
}

async function finish() {
  setProgress(state.partial ? state.progress : 1);
  setPhase("done");
  updateStats();
  $("elapsed").textContent = formatDuration(activeMs());
  renderPreview();

  const count = state.normalized.length;
  if (!count) {
    if (state.opts.auto && state.opts.snapFormats.length > 0 && state.opts.snapMode === "capture") {
      setStatus("Capturing live Discord screen snapshots…", "done");
      await runSnapshotTask(state.opts.snapFormats);
      setStatus("Done - live screen snapshots exported.", "done");
      return;
    }
    setStatus("No messages found for this channel and time range.", "done");
    $("preview-empty").hidden = false;
    $("preview-empty").querySelector(".spinner").classList.add("still");
    $("preview-empty").querySelector("span").textContent = "Nothing to preview.";
    $("preview-count").textContent = "0 messages";
    return;
  }

  const what = `${count.toLocaleString()} messages${state.partial ? " (partial)" : ""}`;
  if (state.opts.auto) {
    let handledFormatsInBundle = false;
    if (state.opts.saveMedia) {
      const matching = collectAttachments(chronological(), selectedMediaFilter());
      if (matching.length > 0) {
        setStatus(`Messages fetched (${what}). Archiving ${matching.length.toLocaleString()} attachments…`, "done");
        await runMediaTask(state.opts.formats.length ? "bundle" : "attachments");
        handledFormatsInBundle = state.opts.formats.length > 0;
      }
    }
    if (!handledFormatsInBundle) {
      for (let i = 0; i < state.opts.formats.length; i++) {
        if (i > 0) await sleep(120);
        downloadFormat(state.opts.formats[i]);
      }
    }
    if (state.opts.snapFormats.length > 0) {
      if (state.opts.formats.length > 0 || handledFormatsInBundle) await sleep(120);
      setStatus(`Messages fetched (${what}). Generating chat snapshots…`, "done");
      await runSnapshotTask(state.opts.snapFormats);
    }
  }
  setStatus(
    state.opts.auto
      ? `Done - ${what} exported and downloaded.`
      : `Done - ${what} ready. Pick a format or snapshot option below to download.`,
    "done"
  );
}

main().catch((err) => {
  setPhase("error");
  setProgress(0);
  setStatus(`Error: ${err && err.message ? err.message : err}`, "error");
  $("preview-empty").querySelector(".spinner").classList.add("still");
  $("preview-empty").querySelector("span").textContent = "Nothing to preview.";
});
