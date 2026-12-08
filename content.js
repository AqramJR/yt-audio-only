/*
 * YT Audio Only — extension bridge (isolated world).
 *
 * Owns persistence (chrome.storage.local) and keeps every YouTube tab in sync.
 * The actual player work happens in page.js, inside the page's own JS world.
 */
(() => {
  'use strict';

  const SELF_SRC = 'yao-ext';
  const PAGE_SRC = 'yao';

  let cached = null;
  let pageReady = false;

  const sendState = () => {
    if (cached === null) return;
    try {
      window.postMessage({ source: SELF_SRC, type: 'init', enabled: cached }, location.origin);
    } catch (_) {
      /* ignore */
    }
  };

  /* --- listen before anything else so we never miss page.js's "ready" --- */
  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== PAGE_SRC) return;

    if (data.type === 'ready') {
      pageReady = true;
      sendState();
    } else if (data.type === 'set') {
      cached = Boolean(data.enabled);
      try {
        chrome.storage.local.set({ enabled: cached });
      } catch (_) {
        /* ignore */
      }
    }
  });

  /* --- load the saved state --- */
  const loadState = () => {
    try {
      chrome.storage.local.get({ enabled: false }, (result) => {
        cached = Boolean(result && result.enabled);
        sendState();
      });
    } catch (_) {
      cached = false;
      sendState();
    }
  };

  /* --- keep tabs in sync when the setting changes elsewhere --- */
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes.enabled) return;
      cached = Boolean(changes.enabled.newValue);
      sendState();
    });
  } catch (_) {
    /* ignore */
  }

  /*
   * Fallback for browsers without "world": "MAIN" support in manifests:
   * if page.js never announced itself, inject it the old way.
   */
  const injectFallback = () => {
    if (pageReady) return;
    const script = document.createElement('script');
    script.src = chrome.runtime.getURL('page.js');
    script.async = false;
    script.onload = () => script.remove();
    script.onerror = () => script.remove();
    (document.head || document.documentElement).appendChild(script);
  };

  loadState();
  setTimeout(injectFallback, 800);
})();
