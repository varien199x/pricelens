import { matchSiteRule } from './core/rulepack.mjs';
import { collectDomPriceSnapshot, resolveFinalExtraction } from './core/price-extractor.mjs';
import { PROBE_PROFILES, analyzePriceDiff } from './core/diff-analyzer.mjs';
import { buildEvidenceReceipt, scrubUrl } from './core/receipt-builder.mjs';

const ALL_RESOURCE_TYPES = [
  'main_frame',
  'sub_frame',
  'stylesheet',
  'script',
  'image',
  'font',
  'object',
  'xmlhttprequest',
  'ping',
  'media',
  'websocket',
  'other'
];

let nextRuleId = 10_000;
const winningTabRules = new Map();

function allocateRuleId() {
  nextRuleId = (nextRuleId + 1) % 900_000;
  if (nextRuleId < 10_000) nextRuleId = 10_000;
  return nextRuleId;
}

// Injected into probe tab MAIN world right on navigation commit so JS-level checks
// (document.cookie, localStorage, navigator.userAgent, document.referrer) stay isolated
// and never leak or overwrite the user's real browser storage.
function applyProbeRuntimeShim(profile) {
  try {
    if (profile.stripCookies) {
      let memCookies = '';
      Object.defineProperty(document, 'cookie', {
        configurable: true,
        get() {
          return memCookies;
        },
        set(val) {
          const pair = String(val || '').split(';')[0];
          if (pair) memCookies = memCookies ? `${memCookies}; ${pair}` : pair;
        }
      });

      const makeMemStorage = () => {
        const store = new Map();
        return {
          get length() {
            return store.size;
          },
          key(i) {
            return Array.from(store.keys())[i] ?? null;
          },
          getItem(k) {
            return store.has(String(k)) ? store.get(String(k)) : null;
          },
          setItem(k, v) {
            store.set(String(k), String(v));
          },
          removeItem(k) {
            store.delete(String(k));
          },
          clear() {
            store.clear();
          }
        };
      };

      const memLocal = makeMemStorage();
      const memSession = makeMemStorage();
      Object.defineProperty(window, 'localStorage', { configurable: true, get: () => memLocal });
      Object.defineProperty(window, 'sessionStorage', { configurable: true, get: () => memSession });
    }

    if (profile.userAgent) {
      Object.defineProperty(navigator, 'userAgent', {
        configurable: true,
        get: () => profile.userAgent
      });
    }
    if (profile.platform) {
      Object.defineProperty(navigator, 'platform', {
        configurable: true,
        get: () => profile.platform
      });
    }
    if (profile.referrer) {
      Object.defineProperty(document, 'referrer', {
        configurable: true,
        get: () => profile.referrer
      });
    }
  } catch {
    // Best-effort runtime shim; network-layer DNR rules remain authoritative.
  }
}

function buildDnrRuleForProbe(ruleId, tabId, profile) {
  const requestHeaders = [];
  const responseHeaders = [];

  if (profile.stripCookies) {
    requestHeaders.push({ header: 'cookie', operation: 'remove' });
    // Crucial safety invariant: never allow a clean probe to overwrite the user's real logged-in cookies.
    responseHeaders.push({ header: 'set-cookie', operation: 'remove' });
  }

  if (profile.userAgent) {
    requestHeaders.push({ header: 'user-agent', operation: 'set', value: profile.userAgent });
    requestHeaders.push({
      header: 'sec-ch-ua-mobile',
      operation: 'set',
      value: profile.isMobile ? '?1' : '?0'
    });
    requestHeaders.push({
      header: 'sec-ch-ua-platform',
      operation: 'set',
      value: profile.isMobile ? '"Android"' : '"Windows"'
    });
  }

  if (profile.referrer) {
    requestHeaders.push({ header: 'referer', operation: 'set', value: profile.referrer });
  }

  if (requestHeaders.length === 0 && responseHeaders.length === 0) {
    return null;
  }

  const action = { type: 'modifyHeaders' };
  if (requestHeaders.length > 0) action.requestHeaders = requestHeaders;
  if (responseHeaders.length > 0) action.responseHeaders = responseHeaders;

  return {
    id: ruleId,
    priority: 100,
    action,
    condition: {
      tabIds: [tabId],
      resourceTypes: ALL_RESOURCE_TYPES
    }
  };
}

function serializeRuleConfig(rule) {
  if (!rule) return null;
  return {
    id: rule.id,
    baseSelectors: rule.baseSelectors || [],
    feeSelectors: rule.feeSelectors || [],
    shippingSelectors: rule.shippingSelectors || [],
    totalSelectors: rule.totalSelectors || [],
    ctaSelectors: rule.ctaSelectors || []
  };
}

function waitForTabComplete(tabId, timeoutMs = 18_000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ timedOut: true });
    }, timeoutMs);

    const onUpdated = (updatedTabId, info) => {
      if (updatedTabId !== tabId) return;
      if (info.status === 'complete') {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ timedOut: false });
      }
    };

    const onRemoved = (removedTabId) => {
      if (removedTabId !== tabId || settled) return;
      settled = true;
      cleanup();
      reject(new Error('Probe tab closed before completion'));
    };

    const cleanup = () => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
    };

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
  });
}

// Chrome enforces MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND = 2.
// Price extraction still runs 100% simultaneously; screenshot capture is paced
// cleanly through a serialized queue so every probe produces a real capture.
let captureQueue = Promise.resolve();
let lastCaptureMs = 0;

function captureWindowScreenshot(windowId) {
  const run = async () => {
    const waitMs = Math.max(0, 560 - (Date.now() - lastCaptureMs));
    if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        lastCaptureMs = Date.now();
        return await chrome.tabs.captureVisibleTab(windowId, { format: 'jpeg', quality: 72 });
      } catch (err) {
        if (attempt === 0 && /MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND|quota/i.test(String(err))) {
          await new Promise((r) => setTimeout(r, 650));
          continue;
        }
        return null;
      }
    }
    return null;
  };
  const next = captureQueue.then(run, run);
  captureQueue = next.catch(() => {});
  return next;
}

async function extractFromTab(tabId, serializedRule) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: collectDomPriceSnapshot,
    args: [serializedRule]
  });
  const snapshot = results?.[0]?.result;
  if (!snapshot) {
    return {
      status: 'no_price_found',
      challengeReason: null,
      title: '',
      url: '',
      currency: null,
      basePrice: null,
      fees: 0,
      shipping: 0,
      totalPrice: null,
      extractionSource: 'none',
      feeBreakdown: [],
      priceRect: null,
      confidence: 'low'
    };
  }
  return resolveFinalExtraction(snapshot);
}

async function runSingleProbe(targetUrl, profile, serializedRule, options = {}) {
  const startTime = Date.now();
  const settleMs = options.settleMs ?? 350;
  const timeoutMs = options.timeoutMs ?? 18_000;
  const ruleId = allocateRuleId();

  let probeWindowId = null;
  let probeTabId = null;
  let dnrRuleAdded = false;
  let onCommittedListener = null;

  try {
    // Open at about:blank first so the per-tab DNR rule is guaranteed active
    // BEFORE the very first network packet leaves the browser.
    const width = profile.viewport?.width || 1280;
    const height = profile.viewport?.height || 840;
    const win = await chrome.windows.create({
      url: 'about:blank',
      focused: false,
      type: 'popup',
      width,
      height
    });
    probeWindowId = win.id;
    probeTabId = win.tabs?.[0]?.id;
    if (!probeTabId) {
      throw new Error('Failed to create probe tab');
    }

    const dnrRule = buildDnrRuleForProbe(ruleId, probeTabId, profile);
    if (dnrRule) {
      await chrome.declarativeNetRequest.updateSessionRules({
        addRules: [dnrRule]
      });
      dnrRuleAdded = true;
    }

    onCommittedListener = (details) => {
      if (details.tabId !== probeTabId || details.frameId !== 0) return;
      chrome.scripting
        .executeScript({
          target: { tabId: probeTabId },
          world: 'MAIN',
          injectImmediately: true,
          func: applyProbeRuntimeShim,
          args: [
            {
              stripCookies: Boolean(profile.stripCookies),
              userAgent: profile.userAgent || null,
              platform: profile.platform || null,
              referrer: profile.referrer || null
            }
          ]
        })
        .catch(() => {});
    };
    chrome.webNavigation.onCommitted.addListener(onCommittedListener);

    const loadDone = waitForTabComplete(probeTabId, timeoutMs);
    await chrome.tabs.update(probeTabId, { url: targetUrl });
    await loadDone;

    if (settleMs > 0) {
      await new Promise((r) => setTimeout(r, settleMs));
    }

    const extraction = await extractFromTab(probeTabId, serializedRule);
    const screenshotDataUrl = options.captureScreenshots !== false ? await captureWindowScreenshot(probeWindowId) : null;

    return {
      profileId: profile.id,
      label: profile.label,
      shortLabel: profile.shortLabel,
      factor: profile.factor,
      context: {
        stripCookies: Boolean(profile.stripCookies),
        isMobile: Boolean(profile.isMobile),
        referrer: profile.referrer || null,
        viewport: { width, height }
      },
      extraction,
      screenshotDataUrl,
      durationMs: Date.now() - startTime
    };
  } catch (err) {
    return {
      profileId: profile.id,
      label: profile.label,
      shortLabel: profile.shortLabel,
      factor: profile.factor,
      context: {
        stripCookies: Boolean(profile.stripCookies),
        isMobile: Boolean(profile.isMobile),
        referrer: profile.referrer || null,
        viewport: profile.viewport || null
      },
      extraction: {
        status: 'error',
        challengeReason: err?.message || String(err),
        title: '',
        url: targetUrl,
        currency: null,
        basePrice: null,
        fees: 0,
        shipping: 0,
        totalPrice: null,
        extractionSource: 'none',
        feeBreakdown: []
      },
      screenshotDataUrl: null,
      durationMs: Date.now() - startTime
    };
  } finally {
    if (onCommittedListener) {
      chrome.webNavigation.onCommitted.removeListener(onCommittedListener);
    }
    if (dnrRuleAdded) {
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] }).catch(() => {});
    }
    if (probeWindowId !== null) {
      await chrome.windows.remove(probeWindowId).catch(() => {});
    }
  }
}

export async function runPriceDiffForTab(tabId, options = {}) {
  const tab = await chrome.tabs.get(tabId);
  if (!tab?.url || !/^https?:\/\//i.test(tab.url)) {
    throw new Error('Open an http:// or https:// product, hotel, or flight page first.');
  }

  const targetUrl = tab.url;
  const siteRule = matchSiteRule(targetUrl);
  const serializedRule = serializeRuleConfig(siteRule);

  // Build selected comparison profiles
  const selectedProfiles = [PROBE_PROFILES.clean_1];
  if (options.includeControlPair !== false) {
    selectedProfiles.push(PROBE_PROFILES.clean_2);
  }
  if (options.includeDeviceSwap !== false) {
    selectedProfiles.push(PROBE_PROFILES.device_swap);
  }
  if (options.includeReferrerSwap !== false) {
    selectedProfiles.push(PROBE_PROFILES.referrer_swap);
  }

  // Run baseline capture + all clean/varied probes simultaneously to minimize temporal drift
  const baselineStart = Date.now();
  const baselinePromise = (async () => {
    const extraction = await extractFromTab(tab.id, serializedRule);
    const screenshotDataUrl = options.captureScreenshots !== false ? await captureWindowScreenshot(tab.windowId) : null;
    return {
      profileId: PROBE_PROFILES.baseline.id,
      label: PROBE_PROFILES.baseline.label,
      shortLabel: PROBE_PROFILES.baseline.shortLabel,
      factor: PROBE_PROFILES.baseline.factor,
      context: {
        stripCookies: false,
        isMobile: false,
        referrer: null,
        viewport: null
      },
      extraction,
      screenshotDataUrl,
      durationMs: Date.now() - baselineStart
    };
  })();

  const probePromises = selectedProfiles.map((profile) =>
    runSingleProbe(targetUrl, profile, serializedRule, options)
  );

  const [baselineProbe, ...comparisonProbes] = await Promise.all([baselinePromise, ...probePromises]);
  const allProbes = [baselineProbe, ...comparisonProbes];
  const analysis = analyzePriceDiff(allProbes);

  const result = {
    runId: `pl-${Date.now()}`,
    capturedAtUtc: new Date().toISOString(),
    url: targetUrl,
    cleanUrl: scrubUrl(targetUrl).cleanUrl,
    title: tab.title || baselineProbe.extraction?.title || '',
    tabId: tab.id,
    analysis
  };

  // Store strictly in session (in-memory) storage — wiped automatically when browser closes.
  if (chrome.storage?.session) {
    await chrome.storage.session.set({ lastResult: result, [`tab:${tab.id}`]: result }).catch(() => {});
  }

  return result;
}

async function openWinningContextWindow(url, profileId) {
  const profile = PROBE_PROFILES[profileId] || PROBE_PROFILES.clean_1;
  const cleanTargetUrl = scrubUrl(url).cleanUrl;
  const incognitoAllowed = await chrome.extension.isAllowedIncognitoAccess().catch(() => false);

  const width = profile.viewport?.width || 1280;
  const height = profile.viewport?.height || 860;

  if (incognitoAllowed) {
    const win = await chrome.windows.create({
      url: 'about:blank',
      incognito: true,
      focused: true,
      width,
      height
    });
    const tabId = win.tabs?.[0]?.id;
    if (tabId && (profile.userAgent || profile.referrer)) {
      const ruleId = allocateRuleId();
      const dnrRule = buildDnrRuleForProbe(ruleId, tabId, {
        ...profile,
        stripCookies: false // Incognito already has a fresh isolated cookie jar so checkout works!
      });
      if (dnrRule) {
        await chrome.declarativeNetRequest.updateSessionRules({ addRules: [dnrRule] });
        winningTabRules.set(tabId, ruleId);
      }
    }
    if (tabId) {
      await chrome.tabs.update(tabId, { url: cleanTargetUrl });
    }
    return { opened: true, mode: 'incognito', tabId, cleanTargetUrl };
  }

  // Fallback when user hasn't toggled "Allow in Incognito": open clean cookie-stripped window.
  const win = await chrome.windows.create({
    url: 'about:blank',
    focused: true,
    type: 'normal',
    width,
    height
  });
  const tabId = win.tabs?.[0]?.id;
  if (tabId) {
    const ruleId = allocateRuleId();
    const dnrRule = buildDnrRuleForProbe(ruleId, tabId, profile);
    if (dnrRule) {
      await chrome.declarativeNetRequest.updateSessionRules({ addRules: [dnrRule] });
      winningTabRules.set(tabId, ruleId);
    }
    await chrome.tabs.update(tabId, { url: cleanTargetUrl });
  }
  return {
    opened: true,
    mode: 'cookie_stripped_tab',
    tabId,
    cleanTargetUrl,
    note: 'Enable "Allow in Incognito" in extension settings for full guest checkout cookies.'
  };
}

chrome.tabs.onRemoved.addListener((tabId) => {
  const ruleId = winningTabRules.get(tabId);
  if (ruleId !== undefined) {
    winningTabRules.delete(tabId);
    chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] }).catch(() => {});
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    try {
      if (message?.type === 'RUN_DIFF') {
        let targetTabId = message.tabId;
        if (!targetTabId) {
          const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
          targetTabId = active?.id;
        }
        if (!targetTabId) {
          throw new Error('No active browser tab found.');
        }
        const result = await runPriceDiffForTab(targetTabId, message.options || {});
        sendResponse({ ok: true, result });
        return;
      }

      if (message?.type === 'GET_LAST_RESULT') {
        const key = message.tabId ? `tab:${message.tabId}` : 'lastResult';
        const data = await chrome.storage.session.get([key, 'lastResult']);
        sendResponse({ ok: true, result: data[key] || data.lastResult || null });
        return;
      }

      if (message?.type === 'OPEN_WINNING_CONTEXT') {
        const info = await openWinningContextWindow(message.url, message.profileId);
        sendResponse({ ok: true, info });
        return;
      }

      if (message?.type === 'BUILD_RECEIPT') {
        const key = message.tabId ? `tab:${message.tabId}` : 'lastResult';
        const data = await chrome.storage.session.get([key, 'lastResult']);
        const res = message.result || data[key] || data.lastResult;
        if (!res) throw new Error('No scan result available to export.');
        const receipt = await buildEvidenceReceipt(res.analysis, {
          url: res.url,
          title: res.title,
          timestampUtc: res.capturedAtUtc
        });
        sendResponse({ ok: true, receipt });
        return;
      }

      sendResponse({ ok: false, error: 'Unknown message type' });
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || String(err) });
    }
  })();
  return true;
});
