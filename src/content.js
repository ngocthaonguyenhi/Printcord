// Isolated-world content script.
//
// 1. Receives the session token from src/inject.js and keeps it in memory only,
//    handing it out exclusively to this extension's own pages (popup/export).
// 2. Coordinates message-aligned scrolling and crop measurement on the live
//    Discord tab when the user runs 100% Live Screen Snapshot capture.
(() => {
  "use strict";

  const DISCORD_EPOCH = 1420070400000n;
  const hasBrowserApi =
    typeof browser !== "undefined" && browser && browser.runtime && typeof browser.runtime.onMessage === "object";
  const runtime = hasBrowserApi ? browser.runtime : chrome.runtime;

  let token = null;
  let mainWorldConfirmed = false;

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== "dme-inject") return;
    if (data.type === "pong") {
      mainWorldConfirmed = true;
    } else if (data.type === "token" && typeof data.token === "string") {
      mainWorldConfirmed = true;
      token = data.token;
    }
  });

  // Verify MAIN world script is active; inject fallback script tag for older Safari/Firefox if needed.
  window.postMessage({ source: "dme-content", type: "ping" }, window.location.origin);
  setTimeout(() => {
    if (mainWorldConfirmed) return;
    try {
      const root = document.documentElement || document.head;
      if (!root || !runtime || typeof runtime.getURL !== "function") return;
      const script = document.createElement("script");
      script.src = runtime.getURL("src/inject.js");
      script.onload = () => {
        script.remove();
        window.postMessage({ source: "dme-content", type: "request-token" }, window.location.origin);
      };
      script.onerror = () => script.remove();
      root.appendChild(script);
    } catch (_) {
      /* ignore */
    }
  }, 40);

  // -------------------------------------------------------------------------
  // Live Screen Capture driver (scrolls & measures message-aligned crop rects)
  // -------------------------------------------------------------------------

  let session = null;

  const delay = (ms) => new Promise((r) => setTimeout(r, ms));
  const nextFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

  function snowflakeToMs(id) {
    try {
      return Number((BigInt(id) >> 22n) + DISCORD_EPOCH);
    } catch {
      return null;
    }
  }

  function extractMessageId(el) {
    const m = String(el.id || "").match(/(\d{15,25})$/);
    return m ? m[1] : null;
  }

  function findChatScroller() {
    const list =
      document.querySelector('ol[data-list-id="chat-messages"]') ||
      document.querySelector('[data-list-id="chat-messages"]') ||
      document.querySelector('main ol[class*="scrollerInner"]');
    if (list) {
      let p = list.parentElement;
      while (p && p !== document.body) {
        const oy = getComputedStyle(p).overflowY;
        if (oy === "scroll" || oy === "auto") return { scroller: p, list };
        p = p.parentElement;
      }
    }
    const main = document.querySelector("main") || document.body;
    for (const el of main.querySelectorAll("div")) {
      const oy = getComputedStyle(el).overflowY;
      if ((oy === "scroll" || oy === "auto") && el.querySelector('[id^="chat-messages-"]')) {
        return { scroller: el, list: el.querySelector("ol") || el };
      }
    }
    return null;
  }

  function installCaptureOverlay() {
    removeCaptureOverlay();

    const style = document.createElement("style");
    style.id = "dme-capture-clean";
    style.textContent = `
      [class*="jumpToPresentBar"],
      [class*="newMessagesBar"],
      [class*="messagesErrorBar"],
      #---new-messages-bar {
        visibility: hidden !important;
        pointer-events: none !important;
      }
      [data-list-id="chat-messages"],
      [data-list-id="chat-messages"] * {
        pointer-events: none !important;
      }
      #dme-capture-hud {
        position: fixed;
        left: 12px;
        bottom: 12px;
        z-index: 2147483647;
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 8px 12px;
        border-radius: 999px;
        background: #111318;
        border: 1px solid #2dd4bf;
        color: #f6f7fb;
        font: 600 12.5px/1 "Inter", "Segoe UI", system-ui, sans-serif;
        box-shadow: 0 10px 28px rgba(0, 0, 0, 0.55);
        user-select: none;
      }
      #dme-capture-hud .dme-dot {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        background: #2dd4bf;
      }
      #dme-capture-hud button {
        border: 0;
        border-radius: 999px;
        padding: 5px 10px;
        background: rgba(248, 113, 113, 0.2);
        color: #fca5a5;
        font: 700 11.5px/1 inherit;
        cursor: pointer;
      }
      #dme-capture-hud button:hover {
        background: rgba(248, 113, 113, 0.35);
      }
    `;
    document.documentElement.appendChild(style);

    const hud = document.createElement("div");
    hud.id = "dme-capture-hud";
    const dot = document.createElement("span");
    dot.className = "dme-dot";
    const label = document.createElement("span");
    label.id = "dme-capture-label";
    label.textContent = "Preparing snapshot capture…";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = "Stop & Save";
    btn.addEventListener("click", () => {
      if (session) {
        session.stopClicked = true;
        btn.disabled = true;
        label.textContent = "Stopping…";
      }
    });
    hud.append(dot, label, btn);
    document.body.appendChild(hud);
  }

  function setHudVisible(visible, text) {
    const hud = document.getElementById("dme-capture-hud");
    if (!hud) return;
    if (typeof text === "string") {
      const lbl = document.getElementById("dme-capture-label");
      if (lbl) lbl.textContent = text;
    }
    hud.style.opacity = visible ? "1" : "0";
  }

  function removeCaptureOverlay() {
    const style = document.getElementById("dme-capture-clean");
    if (style) style.remove();
    const hud = document.getElementById("dme-capture-hud");
    if (hud) hud.remove();
  }

  async function waitForVisibleImages(scroller, viewTop, viewBottom, timeoutMs = 1100) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const imgs = scroller.querySelectorAll("img");
      let pending = false;
      for (const img of imgs) {
        const r = img.getBoundingClientRect();
        if (r.bottom < viewTop - 20 || r.top > viewBottom + 20 || r.width === 0) continue;
        if (!img.complete) {
          pending = true;
          break;
        }
      }
      if (!pending) break;
      await delay(70);
    }
    await nextFrame();
  }

  function queryMessages(list) {
    const els = [...list.querySelectorAll('[id^="chat-messages-"]')];
    const items = [];
    for (const el of els) {
      const rect = el.getBoundingClientRect();
      if (rect.height <= 0 || rect.width <= 0) continue;
      const msgId = extractMessageId(el);
      const tsMs = msgId ? snowflakeToMs(msgId) : null;
      items.push({
        el,
        domId: el.id,
        msgId,
        tsMs,
        iso: tsMs ? new Date(tsMs).toISOString() : null,
        rect,
      });
    }
    return items;
  }

  function precedingDividerTop(msgEl, minTop, maxBottom) {
    const prev = msgEl.previousElementSibling;
    if (prev && prev.getAttribute("role") === "separator" && prev.id !== "---new-messages-bar") {
      const dr = prev.getBoundingClientRect();
      if (dr.height > 0 && dr.top >= minTop - 2 && dr.bottom <= maxBottom + 4) {
        return dr.top;
      }
    }
    return null;
  }

  async function waitForMoreHistory(list, direction, knownEdgeDomId, timeoutMs = 1700) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await delay(140);
      const items = queryMessages(list);
      if (!items.length) continue;
      const edge = direction === "up" ? items[0].domId : items[items.length - 1].domId;
      if (edge !== knownEdgeDomId) return true;
    }
    return false;
  }

  async function measureAndFrame() {
    if (!session) return { status: "error", error: "Capture session not initialized." };
    if (session.stopClicked) return { status: "done", reason: "stopped" };

    const found = findChatScroller();
    if (!found) return { status: "error", error: "Could not locate Discord chat message list in this tab." };
    const { scroller, list } = found;

    if (session.limit > 0 && session.capturedMessages >= session.limit) {
      return { status: "done", reason: "limit" };
    }
    if (session.maxFrames > 0 && session.capturedFrames >= session.maxFrames) {
      return { status: "done", reason: "max_frames" };
    }

    // Up to 5 alignment/history-load adjustments before returning a capture frame
    for (let attempt = 0; attempt < 6; attempt++) {
      if (session.stopClicked) return { status: "done", reason: "stopped" };

      const sRect = scroller.getBoundingClientRect();
      const viewTop = Math.max(0, Math.round(sRect.top));
      const viewBottom = Math.min(window.innerHeight, Math.round(sRect.top + scroller.clientHeight));
      const viewHeight = viewBottom - viewTop;
      const cropX = Math.max(0, Math.round(sRect.left));
      const cropWidth = Math.max(100, Math.min(Math.round(scroller.clientWidth), window.innerWidth - cropX));

      if (viewHeight < 80) {
        return { status: "error", error: "Discord window is too short to capture chat messages." };
      }

      await waitForVisibleImages(scroller, viewTop, viewBottom);
      const items = queryMessages(list);
      if (!items.length) return { status: "done", reason: "empty" };

      if (session.direction === "down") {
        // Skip anything earlier than afterMs
        for (const it of items) {
          if (session.afterMs && it.tsMs && it.tsMs < session.afterMs) {
            session.capturedIds.add(it.domId);
          }
        }

        const firstIdx = items.findIndex((it) => !session.capturedIds.has(it.domId));
        if (firstIdx === -1) {
          const edgeId = items[items.length - 1].domId;
          if (scroller.scrollTop + scroller.clientHeight < scroller.scrollHeight - 4) {
            scroller.scrollTop += Math.round(viewHeight * 0.85);
            await delay(180);
            continue;
          }
          const loaded = await waitForMoreHistory(list, "down", edgeId);
          if (loaded) continue;
          return { status: "done", reason: "end_of_channel" };
        }

        const first = items[firstIdx];
        if (session.beforeMs && first.tsMs && first.tsMs > session.beforeMs) {
          return { status: "done", reason: "before_cutoff" };
        }

        // Continuing a single message taller than the viewport
        if (session.tallDomId === first.domId) {
          const topY = Math.max(viewTop, Math.floor(first.rect.top));
          const botY = Math.min(viewBottom, Math.ceil(first.rect.bottom + 4));
          const finishesTall = first.rect.bottom <= viewBottom + 2;
          session.pendingStep = finishesTall
            ? { finishIds: [first.domId], clearTall: true, count: 1 }
            : { finishIds: [], scrollDelta: Math.max(60, botY - topY - 12), count: 0 };
          setHudVisible(false);
          await nextFrame();
          return {
            status: "capture",
            crop: {
              x: cropX,
              y: topY,
              width: cropWidth,
              height: Math.max(24, botY - topY),
              viewportWidth: window.innerWidth,
              viewportHeight: window.innerHeight,
            },
            messageCount: finishesTall ? 1 : 0,
            firstTimestamp: first.iso,
            lastTimestamp: first.iso,
          };
        }

        // Check if we should align `first` (and any preceding date divider) near the top of the viewport
        const prevDiv = first.el.previousElementSibling;
        const desiredEl =
          prevDiv && prevDiv.getAttribute("role") === "separator" && prevDiv.id !== "---new-messages-bar"
            ? prevDiv
            : first.el;
        const desiredRect = desiredEl.getBoundingClientRect();
        const canScrollDown = scroller.scrollTop + scroller.clientHeight < scroller.scrollHeight - 2;
        const canScrollUp = scroller.scrollTop > 2;

        if (
          (desiredRect.top < viewTop - 2 && canScrollUp) ||
          (session.capturedFrames > 0 && desiredRect.top > viewTop + 36 && canScrollDown)
        ) {
          const prevScroll = scroller.scrollTop;
          scroller.scrollTop += Math.round(desiredRect.top - viewTop - 8);
          if (Math.abs(scroller.scrollTop - prevScroll) > 1) {
            await delay(140);
            continue;
          }
        }

        // Single message taller than the entire viewport
        if (first.rect.bottom > viewBottom + 2 && first.rect.top <= viewTop + 48) {
          session.tallDomId = first.domId;
          const divTop = precedingDividerTop(first.el, viewTop, first.rect.top);
          const topY = Math.max(viewTop, Math.floor((divTop !== null ? divTop : first.rect.top) - 4));
          session.pendingStep = { finishIds: [], scrollDelta: Math.max(60, viewBottom - topY - 12), count: 0 };
          setHudVisible(false);
          await nextFrame();
          return {
            status: "capture",
            crop: {
              x: cropX,
              y: topY,
              width: cropWidth,
              height: Math.max(24, viewBottom - topY),
              viewportWidth: window.innerWidth,
              viewportHeight: window.innerHeight,
            },
            messageCount: 0,
            firstTimestamp: first.iso,
            lastTimestamp: first.iso,
          };
        }

        // If `first` starts midway down and extends past bottom, scroll it to the top first
        if (first.rect.bottom > viewBottom + 2 && canScrollDown) {
          scroller.scrollTop += Math.round(desiredRect.top - viewTop - 8);
          await delay(140);
          continue;
        }

        // Pack all consecutive complete messages that fit inside viewBottom
        const frameMsgs = [first];
        for (let i = firstIdx + 1; i < items.length; i++) {
          const cand = items[i];
          if (session.capturedIds.has(cand.domId)) continue;
          if (cand.rect.bottom > viewBottom - 2) break;
          if (session.beforeMs && cand.tsMs && cand.tsMs > session.beforeMs) break;
          if (session.limit > 0 && session.capturedMessages + frameMsgs.length >= session.limit) break;
          frameMsgs.push(cand);
        }

        const last = frameMsgs[frameMsgs.length - 1];
        const divTop = precedingDividerTop(first.el, viewTop, first.rect.top);
        const cropTop = Math.max(viewTop, Math.floor((divTop !== null ? divTop : first.rect.top) - 4));
        const cropBottom = Math.min(viewBottom, Math.ceil(last.rect.bottom + 6));

        session.pendingStep = {
          finishIds: frameMsgs.map((m) => m.domId),
          clearTall: true,
          count: frameMsgs.length,
          scrollDelta: Math.max(0, Math.round(last.rect.bottom - viewTop - 4)),
        };
        setHudVisible(false);
        await nextFrame();
        return {
          status: "capture",
          crop: {
            x: cropX,
            y: cropTop,
            width: cropWidth,
            height: Math.max(24, cropBottom - cropTop),
            viewportWidth: window.innerWidth,
            viewportHeight: window.innerHeight,
          },
          messageCount: frameMsgs.length,
          firstTimestamp: first.iso,
          lastTimestamp: last.iso,
        };
      } else {
        // Direction "up": capture newest -> older, later reversed into chronological order
        for (const it of items) {
          if (session.beforeMs && it.tsMs && it.tsMs > session.beforeMs) {
            session.capturedIds.add(it.domId);
          }
        }

        let lastIdx = -1;
        for (let i = items.length - 1; i >= 0; i--) {
          if (!session.capturedIds.has(items[i].domId)) {
            lastIdx = i;
            break;
          }
        }

        if (lastIdx === -1) {
          const edgeId = items[0].domId;
          if (scroller.scrollTop > 2) {
            scroller.scrollTop = Math.max(0, scroller.scrollTop - Math.round(viewHeight * 0.85));
            await delay(180);
            continue;
          }
          const loaded = await waitForMoreHistory(list, "up", edgeId);
          if (loaded) continue;
          return { status: "done", reason: "start_of_channel" };
        }

        const last = items[lastIdx];
        if (session.afterMs && last.tsMs && last.tsMs < session.afterMs) {
          return { status: "done", reason: "after_cutoff" };
        }

        const canScrollUp = scroller.scrollTop > 2;
        const canScrollDown = scroller.scrollTop + scroller.clientHeight < scroller.scrollHeight - 2;

        // Continuing a single message taller than the viewport (upwards)
        if (session.tallDomId === last.domId) {
          const finishesTall = last.rect.top >= viewTop - 2 || !canScrollUp;
          const divTop = finishesTall ? precedingDividerTop(last.el, viewTop, last.rect.top) : null;
          const topY = Math.max(viewTop, Math.floor((divTop !== null ? divTop : last.rect.top) - 4));
          const botY = viewBottom;
          session.pendingStep = finishesTall
            ? {
                finishIds: [last.domId],
                clearTall: true,
                count: 1,
                scrollDelta: -Math.max(0, Math.round(viewBottom - topY - 8)),
              }
            : {
                finishIds: [],
                scrollDelta: -Math.max(60, botY - topY - 12),
                count: 0,
              };
          setHudVisible(false);
          await nextFrame();
          return {
            status: "capture",
            crop: {
              x: cropX,
              y: topY,
              width: cropWidth,
              height: Math.max(24, botY - topY),
              viewportWidth: window.innerWidth,
              viewportHeight: window.innerHeight,
            },
            messageCount: finishesTall ? 1 : 0,
            firstTimestamp: last.iso,
            lastTimestamp: last.iso,
          };
        }

        // Align `last.rect.bottom` cleanly near viewBottom
        if (
          (last.rect.bottom > viewBottom + 2 && canScrollDown) ||
          (session.capturedFrames > 0 && last.rect.bottom < viewBottom - 36 && canScrollUp)
        ) {
          const prevScroll = scroller.scrollTop;
          scroller.scrollTop += Math.round(last.rect.bottom - (viewBottom - 8));
          if (Math.abs(scroller.scrollTop - prevScroll) > 1) {
            await delay(140);
            continue;
          }
        }

        // Single tall message taller than viewport while walking upwards
        if (last.rect.top < viewTop - 2 && last.rect.bottom >= viewBottom - 48) {
          if (canScrollUp) {
            session.tallDomId = last.domId;
            const topY = viewTop;
            const botY = Math.min(viewBottom, Math.ceil(last.rect.bottom + 4));
            session.pendingStep = {
              finishIds: [],
              scrollDelta: -Math.max(60, botY - topY - 12),
              count: 0,
            };
            setHudVisible(false);
            await nextFrame();
            return {
              status: "capture",
              crop: {
                x: cropX,
                y: topY,
                width: cropWidth,
                height: Math.max(24, botY - topY),
                viewportWidth: window.innerWidth,
                viewportHeight: window.innerHeight,
              },
              messageCount: 0,
              firstTimestamp: last.iso,
              lastTimestamp: last.iso,
            };
          }
        }

        if (last.rect.top < viewTop - 2 && canScrollUp) {
          scroller.scrollTop += Math.round(last.rect.bottom - (viewBottom - 8));
          await delay(140);
          continue;
        }

        const frameMsgs = [last];
        for (let i = lastIdx - 1; i >= 0; i--) {
          const cand = items[i];
          if (session.capturedIds.has(cand.domId)) continue;
          if (cand.rect.top < viewTop + 2) break;
          if (session.afterMs && cand.tsMs && cand.tsMs < session.afterMs) break;
          if (session.limit > 0 && session.capturedMessages + frameMsgs.length >= session.limit) break;
          frameMsgs.unshift(cand);
        }

        const first = frameMsgs[0];
        const divTop = precedingDividerTop(first.el, viewTop, first.rect.top);
        const cropTop = Math.max(viewTop, Math.floor((divTop !== null ? divTop : first.rect.top) - 4));
        const cropBottom = Math.min(viewBottom, Math.ceil(last.rect.bottom + 6));

        session.pendingStep = {
          finishIds: frameMsgs.map((m) => m.domId),
          clearTall: true,
          count: frameMsgs.length,
          scrollDelta: -Math.max(0, Math.round(viewBottom - cropTop - 8)),
        };
        setHudVisible(false);
        await nextFrame();
        return {
          status: "capture",
          crop: {
            x: cropX,
            y: cropTop,
            width: cropWidth,
            height: Math.max(24, cropBottom - cropTop),
            viewportWidth: window.innerWidth,
            viewportHeight: window.innerHeight,
          },
          messageCount: frameMsgs.length,
          firstTimestamp: first.iso,
          lastTimestamp: last.iso,
        };
      }
    }

    return { status: "done", reason: "settled" };
  }

  async function commitStep() {
    if (!session) return { ok: false };
    const found = findChatScroller();
    const step = session.pendingStep;
    session.pendingStep = null;

    if (step) {
      for (const id of step.finishIds || []) session.capturedIds.add(id);
      if (step.clearTall) session.tallDomId = null;
      session.capturedMessages += step.count || 0;
      session.capturedFrames += 1;

      if (found && step.scrollDelta) {
        found.scroller.scrollTop += step.scrollDelta;
      }
    }

    setHudVisible(
      true,
      `Snapshot #${session.capturedFrames} · ${session.capturedMessages.toLocaleString()} msgs`
    );
    await delay(120);
    return {
      ok: true,
      capturedFrames: session.capturedFrames,
      capturedMessages: session.capturedMessages,
      stopClicked: session.stopClicked,
    };
  }

  async function handleMessage(message) {
    if (message.type === "dme:get-token") {
      return { token };
    }

    if (message.type === "dme:capture-init") {
      const found = findChatScroller();
      if (!found) {
        return {
          ok: false,
          error: "Discord chat message list not found on this page. Make sure a text channel or DM is open.",
        };
      }
      session = {
        direction: message.direction === "down" ? "down" : "up",
        afterMs: message.afterMs || null,
        beforeMs: message.beforeMs || null,
        limit: Number(message.limit) || 0,
        maxFrames: Number(message.maxFrames) || 0,
        capturedIds: new Set(),
        tallDomId: null,
        pendingStep: null,
        capturedFrames: 0,
        capturedMessages: 0,
        stopClicked: false,
      };
      installCaptureOverlay();
      return { ok: true };
    }

    if (message.type === "dme:capture-measure") {
      try {
        return await measureAndFrame();
      } catch (err) {
        return { status: "error", error: String(err && err.message ? err.message : err) };
      }
    }

    if (message.type === "dme:capture-step") {
      try {
        return await commitStep();
      } catch (err) {
        return { ok: false, error: String(err && err.message ? err.message : err) };
      }
    }

    if (message.type === "dme:capture-cleanup") {
      session = null;
      removeCaptureOverlay();
      return { ok: true };
    }

    return undefined;
  }

  function isTrustedSender(sender) {
    if (!sender) return false;
    if (sender.id && runtime && runtime.id && sender.id !== runtime.id) return false;
    return true;
  }

  // Firefox & Safari `browser.runtime.onMessage` expects a returned Promise;
  // Chromium `chrome.runtime.onMessage` expects `sendResponse(...)` + `return true`.
  if (hasBrowserApi) {
    browser.runtime.onMessage.addListener((message, sender) => {
      if (!isTrustedSender(sender) || !message) return undefined;
      return handleMessage(message);
    });
  } else {
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      if (!isTrustedSender(sender) || !message) return false;
      handleMessage(message).then((res) => {
        if (res !== undefined) sendResponse(res);
      });
      return true;
    });
  }
})();
