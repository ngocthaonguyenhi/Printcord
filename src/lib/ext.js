// Cross-browser WebExtension API wrapper for Chromium (Chrome/Edge/Brave), Firefox, and Safari.
//
// Normalizes Promise vs callback APIs (`browser.*` and `chrome.*`) and handles
// Safari/Firefox quirks such as `tabs.captureVisibleTab` optional windowId and
// runtime permission requests.

const rawBrowser = typeof globalThis.browser !== "undefined" && globalThis.browser && globalThis.browser.runtime
  ? globalThis.browser
  : null;
const rawChrome = typeof globalThis.chrome !== "undefined" && globalThis.chrome && globalThis.chrome.runtime
  ? globalThis.chrome
  : null;
const api = rawBrowser || rawChrome;

function callAsync(target, method, ...args) {
  if (!target || typeof target[method] !== "function") {
    return Promise.reject(new Error(`WebExtension API ${method} is unavailable.`));
  }
  // Native `browser.*` in Firefox & Safari always returns a Promise.
  if (rawBrowser && target === getNamespace(rawBrowser, target)) {
    return target[method](...args);
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (val, err) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(val);
    };
    try {
      const maybePromise = target[method](...args, (res) => {
        const lastErr = rawChrome && rawChrome.runtime && rawChrome.runtime.lastError;
        if (lastErr) finish(undefined, new Error(lastErr.message || String(lastErr)));
        else finish(res, null);
      });
      if (maybePromise && typeof maybePromise.then === "function") {
        maybePromise.then(
          (v) => finish(v, null),
          (e) => finish(undefined, e)
        );
      }
    } catch (err) {
      finish(undefined, err);
    }
  });
}

function getNamespace(root, candidate) {
  for (const key of ["tabs", "windows", "runtime", "permissions"]) {
    if (root && root[key] === candidate) return root[key];
  }
  if (root && root.storage && root.storage.local === candidate) return root.storage.local;
  return null;
}

export const ext = {
  isFirefox: typeof navigator !== "undefined" && /Firefox\//i.test(navigator.userAgent || ""),
  isSafari:
    typeof navigator !== "undefined" &&
    /Safari\//i.test(navigator.userAgent || "") &&
    !/Chrom(e|ium)|Edg|OPR|Firefox/i.test(navigator.userAgent || ""),

  runtime: {
    get id() {
      return api && api.runtime ? api.runtime.id : undefined;
    },
    getManifest() {
      return api && api.runtime && typeof api.runtime.getManifest === "function" ? api.runtime.getManifest() : { version: "0.0.0" };
    },
    getURL(path) {
      return api && api.runtime && typeof api.runtime.getURL === "function" ? api.runtime.getURL(path) : path;
    },
  },

  storage: {
    local: {
      get(keys) {
        return callAsync(api && api.storage && api.storage.local, "get", keys);
      },
      set(items) {
        return callAsync(api && api.storage && api.storage.local, "set", items);
      },
    },
  },

  tabs: {
    query(queryInfo) {
      return callAsync(api && api.tabs, "query", queryInfo);
    },
    get(tabId) {
      return callAsync(api && api.tabs, "get", tabId);
    },
    async getCurrent() {
      if (!api || !api.tabs || typeof api.tabs.getCurrent !== "function") return null;
      return callAsync(api.tabs, "getCurrent");
    },
    create(createProperties) {
      return callAsync(api && api.tabs, "create", createProperties);
    },
    update(tabId, updateProperties) {
      return callAsync(api && api.tabs, "update", tabId, updateProperties);
    },
    reload(tabId) {
      return callAsync(api && api.tabs, "reload", tabId);
    },
    sendMessage(tabId, message) {
      return callAsync(api && api.tabs, "sendMessage", tabId, message);
    },
    async captureVisibleTab(windowId, options = { format: "png" }) {
      if (!api || !api.tabs || typeof api.tabs.captureVisibleTab !== "function") {
        throw new Error("tabs.captureVisibleTab is not supported in this browser.");
      }
      if (typeof windowId === "number") {
        try {
          return await callAsync(api.tabs, "captureVisibleTab", windowId, options);
        } catch (err) {
          // Safari sometimes prefers omitting windowId for the current active window
          const msg = String((err && err.message) || err || "");
          if (!msg.includes("window") && !msg.includes("Invalid")) throw err;
        }
      }
      return callAsync(api.tabs, "captureVisibleTab", options);
    },
  },

  windows: {
    async update(windowId, updateInfo) {
      if (!api || !api.windows || typeof api.windows.update !== "function") return null;
      return callAsync(api.windows, "update", windowId, updateInfo);
    },
  },

  permissions: {
    async request(perms) {
      if (!api || !api.permissions || typeof api.permissions.request !== "function") return false;
      try {
        return Boolean(await callAsync(api.permissions, "request", perms));
      } catch {
        return false;
      }
    },
  },
};
