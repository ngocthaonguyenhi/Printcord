// Coordinates 100% pixel-identical live screen capture of the open Discord tab
// across Chromium (Chrome/Edge/Brave), Firefox, and Safari.
import { ext } from "./ext.js";
import { abortError, parseChannelUrl, sleep } from "./util.js";

const MIN_CAPTURE_INTERVAL_MS = 620; // Chrome enforces MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND = 2

async function captureWindowPng(windowId, signal) {
  for (let attempt = 0; attempt < 4; attempt++) {
    if (signal && signal.aborted) throw abortError();
    try {
      return await ext.tabs.captureVisibleTab(windowId, { format: "png" });
    } catch (err) {
      const msg = String((err && err.message) || err || "");
      if (msg.includes("MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND") || msg.includes("quota")) {
        await sleep(700 * (attempt + 1), signal);
        continue;
      }
      if (msg.includes("activeTab") || msg.includes("<all_urls>") || msg.includes("Missing host permission")) {
        throw new Error(
          "Screen-capture permission is needed for the Discord tab. Click the extension button on the Discord tab (or click Google Docs / Snapshots again to grant tab capture permission)."
        );
      }
      throw err;
    }
  }
  throw new Error("Screen capture quota exceeded - please try again.");
}

async function decodeImageSource(blob) {
  if (typeof createImageBitmap === "function") {
    try {
      const bmp = await createImageBitmap(blob);
      return { source: bmp, width: bmp.width, height: bmp.height, close: () => bmp.close() };
    } catch {
      /* fall through to HTMLImageElement for Safari format edge cases */
    }
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Failed to decode captured screenshot."));
      el.src = url;
    });
    return {
      source: img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      close: () => URL.revokeObjectURL(url),
    };
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}

async function cropDataUrlToPngBlob(dataUrl, crop) {
  const res = await fetch(dataUrl);
  const fullBlob = await res.blob();
  const decoded = await decodeImageSource(fullBlob);
  try {
    const scaleX = crop.viewportWidth > 0 ? decoded.width / crop.viewportWidth : 1;
    const scaleY = crop.viewportHeight > 0 ? decoded.height / crop.viewportHeight : 1;

    const sx = Math.max(0, Math.min(decoded.width - 1, Math.round(crop.x * scaleX)));
    const sy = Math.max(0, Math.min(decoded.height - 1, Math.round(crop.y * scaleY)));
    const sw = Math.max(1, Math.min(decoded.width - sx, Math.round(crop.width * scaleX)));
    const sh = Math.max(1, Math.min(decoded.height - sy, Math.round(crop.height * scaleY)));

    const canvas = document.createElement("canvas");
    canvas.width = sw;
    canvas.height = sh;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(decoded.source, sx, sy, sw, sh, 0, 0, sw, sh);

    const croppedBlob = await new Promise((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Failed to encode cropped PNG."))), "image/png");
    });
    return { blob: croppedBlob, width: sw, height: sh };
  } finally {
    decoded.close();
  }
}

/**
 * Run live screen capture on `tabId` and return chronological PNG snapshot frames.
 */
export async function captureLiveDiscordSnapshots({
  tabId,
  expectedChannelId = null,
  direction = "up",
  afterMs = null,
  beforeMs = null,
  limit = 0,
  maxFrames = 0,
  signal,
  waitWhilePaused,
  onProgress,
}) {
  let selfTab = null;
  try {
    selfTab = await ext.tabs.getCurrent();
  } catch {
    /* ignore */
  }

  let discordTab;
  try {
    discordTab = await ext.tabs.get(tabId);
  } catch {
    throw new Error("The Discord tab was closed. Open the channel in Discord and start again.");
  }

  if (expectedChannelId && discordTab.url) {
    const loc = parseChannelUrl(discordTab.url);
    if (loc && loc.channelId !== expectedChannelId) {
      throw new Error("The Discord tab navigated to a different channel. Switch back to the target channel and retry.");
    }
  }

  const initRes = await ext.tabs.sendMessage(tabId, {
    type: "dme:capture-init",
    direction,
    afterMs,
    beforeMs,
    limit,
    maxFrames,
  });
  if (!initRes || !initRes.ok) {
    throw new Error((initRes && initRes.error) || "Could not initialize screen capture on the Discord tab.");
  }

  const rawFrames = [];
  let totalMessages = 0;
  let totalBytes = 0;
  let aborted = false;
  let lastCaptureAt = 0;

  try {
    await ext.tabs.update(tabId, { active: true });
    if (typeof discordTab.windowId === "number") {
      try {
        await ext.windows.update(discordTab.windowId, { focused: true });
      } catch {
        /* ignore window focus issues */
      }
    }
    await sleep(300, signal);

    while (true) {
      if (waitWhilePaused) {
        const p = waitWhilePaused();
        if (p) await p;
      }
      if (signal && signal.aborted) {
        aborted = true;
        break;
      }

      const currentTab = await ext.tabs.get(tabId);
      if (!currentTab.active) {
        await ext.tabs.update(tabId, { active: true });
        await sleep(220, signal);
      }

      const measure = await ext.tabs.sendMessage(tabId, { type: "dme:capture-measure" });
      if (!measure) throw new Error("Lost connection to the Discord tab during capture.");
      if (measure.status === "error") throw new Error(measure.error || "Live capture measurement failed.");
      if (measure.status === "done") {
        if (measure.reason === "stopped") aborted = true;
        break;
      }

      if (measure.status === "capture" && measure.crop) {
        const waitQuota = MIN_CAPTURE_INTERVAL_MS - (Date.now() - lastCaptureAt);
        if (waitQuota > 0) await sleep(waitQuota, signal);

        const dataUrl = await captureWindowPng(currentTab.windowId, signal);
        lastCaptureAt = Date.now();

        const cropped = await cropDataUrlToPngBlob(dataUrl, measure.crop);
        totalBytes += cropped.blob.size;
        totalMessages += measure.messageCount || 0;
        rawFrames.push({
          blob: cropped.blob,
          width: cropped.width,
          height: cropped.height,
          messageCount: measure.messageCount || 0,
          firstTimestamp: measure.firstTimestamp || null,
          lastTimestamp: measure.lastTimestamp || null,
        });

        const stepRes = await ext.tabs.sendMessage(tabId, { type: "dme:capture-step" });
        if (onProgress) {
          onProgress({
            frames: rawFrames.length,
            messages: totalMessages,
            bytes: totalBytes,
          });
        }
        if (stepRes && stepRes.stopClicked) {
          aborted = true;
          break;
        }
      } else {
        await sleep(150, signal);
      }
    }
  } catch (err) {
    if (err && err.name === "AbortError") {
      aborted = true;
    } else {
      throw err;
    }
  } finally {
    try {
      await ext.tabs.sendMessage(tabId, { type: "dme:capture-cleanup" });
    } catch {
      /* tab may have been closed */
    }
    if (selfTab && typeof selfTab.id === "number") {
      try {
        await ext.tabs.update(selfTab.id, { active: true });
      } catch {
        /* ignore */
      }
    }
  }

  const frames = direction === "up" ? rawFrames.slice().reverse() : rawFrames;
  return { frames, messages: totalMessages, bytes: totalBytes, aborted };
}
