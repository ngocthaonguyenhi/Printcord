// Isolated-world content script.
//
// 1. Receives the session token from src/inject.js and keeps it in memory only,
//    handing it out exclusively to this extension's own pages (popup/export).
// 2. Coordinates strictly monotonic, message-aligned scrolling, blurhash/lazy-image
//    readiness waiting, and composer-safe crop measurement on the live Discord tab.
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
  // Live Screen Capture driver
  // -------------------------------------------------------------------------

  let session = null;

  const delay = (ms) => new Promise((r) => setTimeout(r, ms));
  const nextFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

  function snowflakeToMs(idBig) {
    try {
      return Number((idBig >> 22n) + DISCORD_EPOCH);
    } catch {
      return null;
    }
  }

  function msToSnowflakeBig(ms) {
    const val = BigInt(Math.floor(ms)) - DISCORD_EPOCH;
    return val < 0n ? 0n : val << 22n;
  }

  function extractMessageIdBig(el) {
    const m = String(el.id || "").match(/(\d{15,25})$/);
    if (!m) return null;
    try {
      return BigInt(m[1]);
    } catch {
      return null;
    }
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

  /**
   * Dynamically detect and neutralize all Discord Visual Refresh CSS edge-fading effects
   * (gradient overlay divs, ::before/::after gradient curtains, scroller mask-image fades,
   * and upward composer box-shadows) that dim messages near the bottom message input bar.
   * Re-runs on each frame in case React conditionally mounts gradient nodes during scrolling.
   */
  function suppressScrollerFadeEffects(scroller, list) {
    if (!session) return;
    if (!session.restorations) session.restorations = [];

    const rememberStyle = (el, prop, val, priority = "important") => {
      if (!el || !el.style) return;
      if (!el.hasAttribute("data-dme-saved-" + prop)) {
        el.setAttribute("data-dme-saved-" + prop, "1");
        const prevVal = el.style.getPropertyValue(prop);
        const prevPri = el.style.getPropertyPriority(prop);
        session.restorations.push(() => {
          el.removeAttribute("data-dme-saved-" + prop);
          if (prevVal) el.style.setProperty(prop, prevVal, prevPri);
          else el.style.removeProperty(prop);
        });
      }
      el.style.setProperty(prop, val, priority);
    };

    const rememberAttr = (el, attr) => {
      if (!el || el.hasAttribute(attr)) return;
      el.setAttribute(attr, "1");
      session.restorations.push(() => el.removeAttribute(attr));
    };

    // 1. Strip CSS mask-image / -webkit-mask-image edge fades on list, scroller, and layout ancestors
    let anc = list;
    while (anc && anc !== document.documentElement) {
      const cs = getComputedStyle(anc);
      if (cs.maskImage !== "none" || cs.webkitMaskImage !== "none" || (cs.mask && cs.mask !== "none")) {
        rememberStyle(anc, "mask", "none");
        rememberStyle(anc, "-webkit-mask", "none");
        rememberStyle(anc, "mask-image", "none");
        rememberStyle(anc, "-webkit-mask-image", "none");
      }
      if (getComputedStyle(anc, "::before").backgroundImage.includes("gradient")) {
        rememberAttr(anc, "data-dme-hide-before");
      }
      if (getComputedStyle(anc, "::after").backgroundImage.includes("gradient")) {
        rememberAttr(anc, "data-dme-hide-after");
      }
      if (anc.tagName === "BODY") break;
      anc = anc.parentElement;
    }

    // 2. Scan elements around <main> outside the message list for gradient overlays & upward shadows
    const mainEl = scroller.closest("main");
    const scanRoot = (mainEl && mainEl.parentElement) || scroller.parentElement || document.body;
    const sRect = scroller.getBoundingClientRect();

    for (const el of scanRoot.querySelectorAll("*")) {
      if (el === list || list.contains(el)) continue;

      const bStyle = getComputedStyle(el, "::before");
      if (bStyle.backgroundImage.includes("gradient") || bStyle.backdropFilter !== "none" || bStyle.webkitBackdropFilter !== "none") {
        rememberAttr(el, "data-dme-hide-before");
      }
      const aStyle = getComputedStyle(el, "::after");
      if (aStyle.backgroundImage.includes("gradient") || aStyle.backdropFilter !== "none" || aStyle.webkitBackdropFilter !== "none") {
        rememberAttr(el, "data-dme-hide-after");
      }

      if (el.contains(list)) continue;

      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;

      const cs = getComputedStyle(el);
      const hasInput =
        el.tagName === "FORM" ||
        el.tagName === "TEXTAREA" ||
        el.tagName === "INPUT" ||
        Boolean(el.querySelector('textarea, [role="textbox"], input'));

      // Remove upward shadows/blurs on the composer container itself without hiding the layout anchor
      if (hasInput) {
        if (cs.boxShadow !== "none") rememberStyle(el, "box-shadow", "none");
        continue;
      }

      // Any non-input decorative overlay strip spanning across the scroller with a gradient or blur
      const overlapsHorizontally = r.width >= sRect.width * 0.35 && r.right > sRect.left + 40 && r.left < sRect.right - 40;
      const nearScrollerEdges = r.height <= 200 && r.bottom >= sRect.top - 10 && r.top <= sRect.bottom + 40;
      if (overlapsHorizontally && nearScrollerEdges) {
        const hasGradient = cs.backgroundImage.includes("gradient");
        const hasBlur = cs.backdropFilter !== "none" || cs.webkitBackdropFilter !== "none";
        const isPassThrough = cs.pointerEvents === "none";
        if (hasGradient || (isPassThrough && (hasBlur || cs.boxShadow !== "none"))) {
          rememberStyle(el, "opacity", "0");
          rememberStyle(el, "visibility", "hidden");
          rememberStyle(el, "background", "none");
          rememberStyle(el, "box-shadow", "none");
        }
      }
    }
  }

  /**
   * Compute the unobstructed visible vertical band `[safeTop, safeBottom]` of `scroller`,
   * excluding Discord's bottom message composer (`<form>`) and top channel header bar so
   * bottom messages are never overlapped or sliced in half.
   */
  function computeSafeViewport(scroller) {
    const sRect = scroller.getBoundingClientRect();
    let safeTop = Math.max(0, Math.ceil(sRect.top + 2));
    let safeBottom = Math.min(window.innerHeight, Math.floor(sRect.top + scroller.clientHeight - 2));
    const cropX = Math.max(0, Math.round(sRect.left));
    const cropWidth = Math.max(100, Math.min(Math.round(scroller.clientWidth), window.innerWidth - cropX));
    const midY = (safeTop + safeBottom) / 2;

    // Exclude any top header bar overlapping scroller top
    for (const sel of ['section[class*="title"]', '[class*="upperContainer"]', '[class*="chatHeaderBar"]']) {
      for (const el of document.querySelectorAll(sel)) {
        if (!isElementVisiblyShown(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.right <= sRect.left + 20 || r.left >= sRect.right - 20) continue;
        if (r.height > 0 && r.bottom > safeTop && r.bottom < midY) {
          safeTop = Math.max(safeTop, Math.ceil(r.bottom + 4));
        }
      }
    }

    // Exclude Discord's bottom message input box (<form> / channelTextArea / channelBottomBar)
    for (const sel of [
      "main form",
      "form",
      '[class*="channelTextArea"]',
      '[class*="channelBottomBar"]',
      '[class*="bars__"]',
    ]) {
      for (const el of document.querySelectorAll(sel)) {
        if (!isElementVisiblyShown(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.right <= sRect.left + 20 || r.left >= sRect.right - 20) continue;
        if (r.height > 0 && r.top > midY && r.top < safeBottom + 12) {
          safeBottom = Math.min(safeBottom, Math.floor(r.top - 10));
        }
      }
    }

    return { safeTop, safeBottom, viewHeight: safeBottom - safeTop, cropX, cropWidth };
  }

  function installCaptureOverlay() {
    removeCaptureOverlay();

    const style = document.createElement("style");
    style.id = "dme-capture-clean";
    style.textContent = `
      [class*="jumpToPresentBar"],
      [class*="newMessagesBar"],
      [class*="messagesErrorBar"],
      [class*="typing_"],
      [class*="typingDots"],
      [class*="chatGradient"],
      [class*="scrollerGradient"],
      [class*="bottomGradient"],
      [class*="topGradient"],
      #---new-messages-bar {
        visibility: hidden !important;
        opacity: 0 !important;
        background: none !important;
        box-shadow: none !important;
        pointer-events: none !important;
      }
      main,
      main [class*="chatContent"],
      main [class*="messagesWrapper"],
      main [class*="scroller"],
      [data-list-id="chat-messages"] {
        mask-image: none !important;
        -webkit-mask-image: none !important;
        mask: none !important;
        -webkit-mask: none !important;
      }
      main form,
      main [class*="channelTextArea"],
      main [class*="channelBottomBar"] {
        box-shadow: none !important;
      }
      main form::before,
      main form::after,
      main [class*="channelTextArea"]::before,
      main [class*="channelTextArea"]::after,
      main [class*="messagesWrapper"]::before,
      main [class*="messagesWrapper"]::after,
      [data-dme-hide-before]::before,
      [data-dme-hide-after]::after {
        display: none !important;
        content: none !important;
        opacity: 0 !important;
        background: none !important;
        box-shadow: none !important;
        backdrop-filter: none !important;
        -webkit-backdrop-filter: none !important;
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
    if (session && Array.isArray(session.restorations)) {
      for (const restore of session.restorations) {
        try {
          restore();
        } catch (_) {
          /* ignore */
        }
      }
      session.restorations = [];
    }
    for (const el of document.querySelectorAll("[data-dme-hide-before]")) el.removeAttribute("data-dme-hide-before");
    for (const el of document.querySelectorAll("[data-dme-hide-after]")) el.removeAttribute("data-dme-hide-after");
    const style = document.getElementById("dme-capture-clean");
    if (style) style.remove();
    const hud = document.getElementById("dme-capture-hud");
    if (hud) hud.remove();
  }

  function isElementVisiblyShown(el) {
    const cs = getComputedStyle(el);
    return cs.display !== "none" && cs.visibility !== "hidden" && parseFloat(cs.opacity || "1") > 0.05;
  }

  /**
   * Wait until ALL visible attachments, embeds, stickers, and avatars inside `[viewTop, viewBottom]`
   * have mounted their real `<img>` tag, finished network loading, removed Discord's blurhash
   * placeholder overlay, and completed GPU image decode.
   */
  async function waitForVisibleMediaReady(scroller, viewTop, viewBottom, timeoutMs = 4200) {
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      // Force eager loading on all nearby images so Discord/browser lazy loaders fire immediately
      for (const img of scroller.querySelectorAll("img")) {
        const r = img.getBoundingClientRect();
        if (r.bottom >= viewTop - 240 && r.top <= viewBottom + 240) {
          if (img.loading === "lazy") img.loading = "eager";
        }
      }

      let pending = false;

      // 1. Check all visible <img> elements for network completion & non-zero dimensions
      for (const img of scroller.querySelectorAll("img")) {
        const r = img.getBoundingClientRect();
        if (r.bottom < viewTop + 2 || r.top > viewBottom - 2 || r.width < 4 || r.height < 4) continue;
        if (!img.complete || img.naturalWidth === 0) {
          pending = true;
          break;
        }
      }

      // 2. Check Discord's LazyImage wrappers that show a blurhash placeholder BEFORE mounting <img>
      if (!pending) {
        const wrappers = scroller.querySelectorAll('[class*="imageWrapper"], [class*="lazyImg"]');
        for (const wrap of wrappers) {
          const r = wrap.getBoundingClientRect();
          if (r.bottom < viewTop + 4 || r.top > viewBottom - 4 || r.width < 20 || r.height < 20) continue;
          // Skip hidden spoiler wrappers that intentionally hide media until clicked, video players, or broken-image icons
          if (
            wrap.querySelector("video") ||
            wrap.querySelector('[class*="imageError"]') ||
            wrap.closest('[class*="spoilerWarning"]')
          ) {
            continue;
          }
          const img = wrap.querySelector("img");
          if (!img || !img.complete || img.naturalWidth === 0) {
            pending = true;
            break;
          }
        }
      }

      // 3. Check active Discord placeholder / loading overlays inside the visible band
      if (!pending) {
        const overlays = scroller.querySelectorAll(
          '[class*="imagePlaceholder"], [class*="loadingOverlay"], [role="progressbar"], [class*="spinner"]'
        );
        for (const ov of overlays) {
          const r = ov.getBoundingClientRect();
          if (r.bottom < viewTop + 4 || r.top > viewBottom - 4 || r.width < 6 || r.height < 6) continue;
          if (isElementVisiblyShown(ov)) {
            pending = true;
            break;
          }
        }
      }

      if (!pending) break;
      await delay(90);
    }

    // Explicitly decode all visible images so pixels are ready for captureVisibleTab
    const visibleImgs = [];
    for (const img of scroller.querySelectorAll("img")) {
      const r = img.getBoundingClientRect();
      if (r.bottom >= viewTop && r.top <= viewBottom && img.complete && img.naturalWidth > 0) {
        visibleImgs.push(img);
      }
    }
    if (visibleImgs.length) {
      await Promise.all(
        visibleImgs.map((img) => (typeof img.decode === "function" ? img.decode().catch(() => {}) : Promise.resolve()))
      );
    }
    await nextFrame();
  }

  function queryMessages(list) {
    const els = [...list.querySelectorAll('[id^="chat-messages-"]')];
    const items = [];
    for (const el of els) {
      const idBig = extractMessageIdBig(el);
      if (idBig === null) continue;
      const rect = el.getBoundingClientRect();
      if (rect.height <= 0 || rect.width <= 0) continue;
      const tsMs = snowflakeToMs(idBig);
      items.push({
        el,
        domId: el.id,
        idBig,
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
      if (dr.height > 0 && dr.top >= minTop - 2 && dr.bottom <= maxBottom + 6) {
        return dr.top;
      }
    }
    return null;
  }

  async function waitForMoreHistory(list, direction, prevEdgeBig, timeoutMs = 1900) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await delay(140);
      const items = queryMessages(list);
      if (!items.length) continue;
      if (direction === "up" && items[0].idBig < prevEdgeBig) return true;
      if (direction === "down" && items[items.length - 1].idBig > prevEdgeBig) return true;
    }
    return false;
  }

  /**
   * Initialize strict monotonic cursor bounds from the user's current visible viewport
   * so virtualized offscreen DOM nodes above/below the viewport never hijack scroll direction.
   */
  function ensureCursorInitialized(items, safeTop, safeBottom) {
    if (session.cursorReady) return;
    session.cursorReady = true;

    const visible = items.filter((it) => it.rect.bottom > safeTop + 12 && it.rect.top < safeBottom - 12);
    const pool = visible.length ? visible : items;

    if (session.direction === "down") {
      const startBig =
        session.afterBig !== null ? session.afterBig : pool[0].idBig;
      session.cursorBig = startBig - 1n;
    } else {
      const startBig =
        session.beforeBig !== null ? session.beforeBig : pool[pool.length - 1].idBig;
      session.cursorBig = startBig + 1n;
    }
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

    for (let attempt = 0; attempt < 8; attempt++) {
      if (session.stopClicked) return { status: "done", reason: "stopped" };

      suppressScrollerFadeEffects(scroller, list);
      const vp = computeSafeViewport(scroller);
      if (vp.viewHeight < 80) {
        return { status: "error", error: "Discord chat area is too short to capture messages." };
      }

      let items = queryMessages(list);
      if (!items.length) return { status: "done", reason: "empty" };
      ensureCursorInitialized(items, vp.safeTop, vp.safeBottom);

      if (session.direction === "down") {
        // Strictly monotonic forward filter: idBig > session.cursorBig
        let firstIdx = items.findIndex((it) => it.idBig > session.cursorBig);

        if (firstIdx === -1) {
          const maxDomBig = items[items.length - 1].idBig;
          if (scroller.scrollTop + scroller.clientHeight < scroller.scrollHeight - 3) {
            scroller.scrollTop += Math.round(vp.viewHeight * 0.82);
            await delay(180);
            continue;
          }
          const loaded = await waitForMoreHistory(list, "down", maxDomBig);
          if (loaded) continue;
          return { status: "done", reason: "end_of_channel" };
        }

        let first = items[firstIdx];
        if (session.beforeBig !== null && first.idBig > session.beforeBig) {
          return { status: "done", reason: "before_cutoff" };
        }

        // Scroll `first` (and any preceding date divider) cleanly near `safeTop` BEFORE waiting for media
        if (session.tallIdBig !== first.idBig) {
          const prevDiv = first.el.previousElementSibling;
          const desiredEl =
            prevDiv && prevDiv.getAttribute("role") === "separator" && prevDiv.id !== "---new-messages-bar"
              ? prevDiv
              : first.el;
          const desiredRect = desiredEl.getBoundingClientRect();
          const canScrollDown = scroller.scrollTop + scroller.clientHeight < scroller.scrollHeight - 2;
          const canScrollUp = scroller.scrollTop > 2;

          if (
            (desiredRect.top < vp.safeTop - 2 && canScrollUp) ||
            (desiredRect.top > vp.safeTop + 28 && canScrollDown)
          ) {
            const prevScroll = scroller.scrollTop;
            scroller.scrollTop += Math.round(desiredRect.top - (vp.safeTop + 6));
            if (Math.abs(scroller.scrollTop - prevScroll) > 1) {
              await delay(140);
              continue;
            }
          }
        }

        // Wait for all visible lazy images & blurhash placeholders to finish loading & decoding,
        // then re-measure DOM rects so any image layout shift is accounted for!
        await waitForVisibleMediaReady(scroller, vp.safeTop, vp.safeBottom);
        suppressScrollerFadeEffects(scroller, list);
        const vp2 = computeSafeViewport(scroller);
        items = queryMessages(list);
        firstIdx = items.findIndex((it) => it.idBig > session.cursorBig);
        if (firstIdx === -1) continue;
        first = items[firstIdx];

        // Continuing a single message taller than the entire viewport
        if (session.tallIdBig === first.idBig) {
          const topY = Math.max(vp2.safeTop, Math.floor(first.rect.top));
          const botY = Math.min(vp2.safeBottom, Math.ceil(first.rect.bottom + 4));
          const finishesTall = first.rect.bottom <= vp2.safeBottom + 2;
          session.pendingStep = finishesTall
            ? { newCursorBig: first.idBig, clearTall: true, count: 1, scrollDelta: Math.max(0, Math.round(first.rect.bottom - vp2.safeTop - 4)) }
            : { newCursorBig: null, clearTall: false, count: 0, scrollDelta: Math.max(60, botY - topY - 14) };
          setHudVisible(false);
          await nextFrame();
          return {
            status: "capture",
            crop: {
              x: vp2.cropX,
              y: topY,
              width: vp2.cropWidth,
              height: Math.max(24, botY - topY),
              viewportWidth: window.innerWidth,
              viewportHeight: window.innerHeight,
            },
            messageCount: finishesTall ? 1 : 0,
            firstTimestamp: first.iso,
            lastTimestamp: first.iso,
          };
        }

        // Single message taller than the entire safe viewport
        if (first.rect.bottom > vp2.safeBottom + 2) {
          const canScrollDown = scroller.scrollTop + scroller.clientHeight < scroller.scrollHeight - 2;
          if (first.rect.top > vp2.safeTop + 36 && canScrollDown) {
            scroller.scrollTop += Math.round(first.rect.top - (vp2.safeTop + 6));
            await delay(140);
            continue;
          }
          session.tallIdBig = first.idBig;
          const divTop = precedingDividerTop(first.el, vp2.safeTop, first.rect.top);
          const topY = Math.max(vp2.safeTop, Math.floor((divTop !== null ? divTop : first.rect.top) - 4));
          session.pendingStep = {
            newCursorBig: null,
            clearTall: false,
            count: 0,
            scrollDelta: Math.max(60, vp2.safeBottom - topY - 14),
          };
          setHudVisible(false);
          await nextFrame();
          return {
            status: "capture",
            crop: {
              x: vp2.cropX,
              y: topY,
              width: vp2.cropWidth,
              height: Math.max(24, vp2.safeBottom - topY),
              viewportWidth: window.innerWidth,
              viewportHeight: window.innerHeight,
            },
            messageCount: 0,
            firstTimestamp: first.iso,
            lastTimestamp: first.iso,
          };
        }

        // Pack consecutive complete messages strictly increasing in snowflake ID inside vp2.safeBottom
        const frameMsgs = [first];
        for (let i = firstIdx + 1; i < items.length; i++) {
          const cand = items[i];
          if (cand.idBig <= frameMsgs[frameMsgs.length - 1].idBig) continue;
          if (cand.rect.bottom > vp2.safeBottom - 2) break;
          if (session.beforeBig !== null && cand.idBig > session.beforeBig) break;
          if (session.limit > 0 && session.capturedMessages + frameMsgs.length >= session.limit) break;
          frameMsgs.push(cand);
        }

        const last = frameMsgs[frameMsgs.length - 1];
        const divTop = precedingDividerTop(first.el, vp2.safeTop, first.rect.top);
        const cropTop = Math.max(vp2.safeTop, Math.floor((divTop !== null ? divTop : first.rect.top) - 4));
        const cropBottom = Math.min(vp2.safeBottom, Math.ceil(last.rect.bottom + 4));

        session.pendingStep = {
          newCursorBig: last.idBig,
          clearTall: true,
          count: frameMsgs.length,
          scrollDelta: Math.max(0, Math.round(last.rect.bottom - vp2.safeTop - 4)),
        };
        setHudVisible(false);
        await nextFrame();
        return {
          status: "capture",
          crop: {
            x: vp2.cropX,
            y: cropTop,
            width: vp2.cropWidth,
            height: Math.max(24, cropBottom - cropTop),
            viewportWidth: window.innerWidth,
            viewportHeight: window.innerHeight,
          },
          messageCount: frameMsgs.length,
          firstTimestamp: first.iso,
          lastTimestamp: last.iso,
        };
      } else {
        // Direction "up": strictly monotonic backward filter (`idBig < session.cursorBig`),
        // reversed at completion so output frames 1..N are 100% oldest -> newest.
        let lastIdx = -1;
        for (let i = items.length - 1; i >= 0; i--) {
          if (items[i].idBig < session.cursorBig) {
            lastIdx = i;
            break;
          }
        }

        if (lastIdx === -1) {
          const minDomBig = items[0].idBig;
          if (scroller.scrollTop > 2) {
            scroller.scrollTop = Math.max(0, scroller.scrollTop - Math.round(vp.viewHeight * 0.82));
            await delay(180);
            continue;
          }
          const loaded = await waitForMoreHistory(list, "up", minDomBig);
          if (loaded) continue;
          return { status: "done", reason: "start_of_channel" };
        }

        let last = items[lastIdx];
        if (session.afterBig !== null && last.idBig < session.afterBig) {
          return { status: "done", reason: "after_cutoff" };
        }

        if (session.tallIdBig !== last.idBig) {
          const canScrollUp = scroller.scrollTop > 2;
          const canScrollDown = scroller.scrollTop + scroller.clientHeight < scroller.scrollHeight - 2;
          if (
            (last.rect.bottom > vp.safeBottom + 2 && canScrollDown) ||
            (last.rect.bottom < vp.safeBottom - 28 && canScrollUp)
          ) {
            const prevScroll = scroller.scrollTop;
            scroller.scrollTop += Math.round(last.rect.bottom - (vp.safeBottom - 6));
            if (Math.abs(scroller.scrollTop - prevScroll) > 1) {
              await delay(140);
              continue;
            }
          }
        }

        await waitForVisibleMediaReady(scroller, vp.safeTop, vp.safeBottom);
        suppressScrollerFadeEffects(scroller, list);
        const vp2 = computeSafeViewport(scroller);
        items = queryMessages(list);
        lastIdx = -1;
        for (let i = items.length - 1; i >= 0; i--) {
          if (items[i].idBig < session.cursorBig) {
            lastIdx = i;
            break;
          }
        }
        if (lastIdx === -1) continue;
        last = items[lastIdx];

        const canScrollUp = scroller.scrollTop > 2;

        // Continuing a single message taller than the viewport (upwards)
        if (session.tallIdBig === last.idBig) {
          const finishesTall = last.rect.top >= vp2.safeTop - 2 || !canScrollUp;
          const divTop = finishesTall ? precedingDividerTop(last.el, vp2.safeTop, last.rect.top) : null;
          const topY = Math.max(vp2.safeTop, Math.floor((divTop !== null ? divTop : last.rect.top) - 4));
          const botY = vp2.safeBottom;
          session.pendingStep = finishesTall
            ? {
                newCursorBig: last.idBig,
                clearTall: true,
                count: 1,
                scrollDelta: -Math.max(0, Math.round(vp2.safeBottom - topY - 6)),
              }
            : {
                newCursorBig: null,
                clearTall: false,
                count: 0,
                scrollDelta: -Math.max(60, botY - topY - 14),
              };
          setHudVisible(false);
          await nextFrame();
          return {
            status: "capture",
            crop: {
              x: vp2.cropX,
              y: topY,
              width: vp2.cropWidth,
              height: Math.max(24, botY - topY),
              viewportWidth: window.innerWidth,
              viewportHeight: window.innerHeight,
            },
            messageCount: finishesTall ? 1 : 0,
            firstTimestamp: last.iso,
            lastTimestamp: last.iso,
          };
        }

        if (last.rect.top < vp2.safeTop - 2) {
          if (last.rect.bottom < vp2.safeBottom - 36 && canScrollUp) {
            scroller.scrollTop += Math.round(last.rect.bottom - (vp2.safeBottom - 6));
            await delay(140);
            continue;
          }
          if (canScrollUp) {
            session.tallIdBig = last.idBig;
            const topY = vp2.safeTop;
            const botY = Math.min(vp2.safeBottom, Math.ceil(last.rect.bottom + 4));
            session.pendingStep = {
              newCursorBig: null,
              clearTall: false,
              count: 0,
              scrollDelta: -Math.max(60, botY - topY - 14),
            };
            setHudVisible(false);
            await nextFrame();
            return {
              status: "capture",
              crop: {
                x: vp2.cropX,
                y: topY,
                width: vp2.cropWidth,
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

        const frameMsgs = [last];
        for (let i = lastIdx - 1; i >= 0; i--) {
          const cand = items[i];
          if (cand.idBig >= frameMsgs[0].idBig) continue;
          if (cand.rect.top < vp2.safeTop + 2) break;
          if (session.afterBig !== null && cand.idBig < session.afterBig) break;
          if (session.limit > 0 && session.capturedMessages + frameMsgs.length >= session.limit) break;
          frameMsgs.unshift(cand);
        }

        const first = frameMsgs[0];
        const divTop = precedingDividerTop(first.el, vp2.safeTop, first.rect.top);
        const cropTop = Math.max(vp2.safeTop, Math.floor((divTop !== null ? divTop : first.rect.top) - 4));
        const cropBottom = Math.min(vp2.safeBottom, Math.ceil(last.rect.bottom + 4));

        session.pendingStep = {
          newCursorBig: first.idBig,
          clearTall: true,
          count: frameMsgs.length,
          scrollDelta: -Math.max(0, Math.round(vp2.safeBottom - cropTop - 6)),
        };
        setHudVisible(false);
        await nextFrame();
        return {
          status: "capture",
          crop: {
            x: vp2.cropX,
            y: cropTop,
            width: vp2.cropWidth,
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
      if (step.newCursorBig !== null && step.newCursorBig !== undefined) {
        session.cursorBig = step.newCursorBig;
      }
      if (step.clearTall) session.tallIdBig = null;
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
    await delay(140);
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
        afterBig: message.afterMs ? msToSnowflakeBig(message.afterMs) : null,
        beforeBig: message.beforeMs ? msToSnowflakeBig(message.beforeMs + 999) : null,
        limit: Number(message.limit) || 0,
        maxFrames: Number(message.maxFrames) || 0,
        cursorReady: false,
        cursorBig: 0n,
        tallIdBig: null,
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
      removeCaptureOverlay();
      session = null;
      return { ok: true };
    }

    return undefined;
  }

  function isTrustedSender(sender) {
    if (!sender) return false;
    if (sender.id && runtime && runtime.id && sender.id !== runtime.id) return false;
    return true;
  }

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
