import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChromiumCdp } from '../cli/cdp-client.mjs';
import { startSurveillanceTestServer } from './e2e-server.mjs';
import { sha256Hex } from '../src/core/receipt-builder.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distExtDir = path.join(rootDir, 'dist', 'extension');

async function evalInSession(cdp, sessionId, expression, awaitPromise = true) {
  const res = await cdp.send(
    'Runtime.evaluate',
    {
      expression,
      awaitPromise,
      returnByValue: true
    },
    sessionId
  );
  if (res.exceptionDetails) {
    throw new Error(
      `Browser eval error: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`
    );
  }
  return res.result?.value;
}

async function openExtensionPopupForTab(cdp, extensionId, tabId) {
  const popupUrl = `chrome-extension://${extensionId}/popup.html?tabId=${tabId}`;
  const { targetId } = await cdp.send('Target.createTarget', { url: popupUrl });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 440,
    height: 760,
    deviceScaleFactor: 2,
    mobile: false
  }, sessionId);
  // Wait for popup DOM & script hydration
  await new Promise((r) => setTimeout(r, 350));
  return { targetId, sessionId };
}

test('Real Chrome MV3 Extension E2E: all 8 surveillance pricing scenarios, session safety, popup UI & receipts', async () => {
  assert.ok(fs.existsSync(path.join(distExtDir, 'manifest.json')), 'Run npm run build before E2E test');

  const fixture = await startSurveillanceTestServer();
  const { cdp, cleanup } = await launchChromiumCdp({ enableExtensions: true });

  try {
    // Load the actual built MV3 extension into Chrome 158
    const loaded = await cdp.send('Extensions.loadUnpacked', { path: distExtDir });
    const extensionId = loaded.id;
    assert.ok(extensionId, 'Extension failed to load via CDP');

    // Give service worker a moment to initialize
    await new Promise((r) => setTimeout(r, 400));

    // Create our simulated consumer browser tab
    const { targetId: pageTargetId } = await cdp.send('Target.createTarget', {
      url: `${fixture.baseUrl}/scenario/cookie-markup?utm_source=newsletter&fbclid=track999`
    });
    const { sessionId: pageSessionId } = await cdp.send('Target.attachToTarget', {
      targetId: pageTargetId,
      flatten: true
    });
    await cdp.send('Page.enable', {}, pageSessionId);
    await cdp.send('Network.enable', {}, pageSessionId);

    // Set a real logged-in returning shopper cookie in the user's normal browser context
    await cdp.send(
      'Network.setCookie',
      {
        name: 'member_tier',
        value: 'returning_high_intent',
        url: fixture.baseUrl
      },
      pageSessionId
    );

    async function navigateConsumerTab(urlPath) {
      const done = cdp.waitForEvent('Page.loadEventFired', pageSessionId, 15_000);
      await cdp.send('Page.navigate', { url: `${fixture.baseUrl}${urlPath}` }, pageSessionId);
      await done;
      await new Promise((r) => setTimeout(r, 150));
    }

    // Open a dedicated extension controller page to get Chrome tabId and drive popup/background cleanly
    const { targetId: ctrlTargetId } = await cdp.send('Target.createTarget', {
      url: `chrome-extension://${extensionId}/popup.html`
    });
    const { sessionId: ctrlSessionId } = await cdp.send('Target.attachToTarget', {
      targetId: ctrlTargetId,
      flatten: true
    });
    await cdp.send('Runtime.enable', {}, ctrlSessionId);
    await new Promise((r) => setTimeout(r, 300));

    async function findConsumerChromeTabId() {
      return evalInSession(
        cdp,
        ctrlSessionId,
        `(async () => {
          const tabs = await chrome.tabs.query({ url: '${fixture.baseUrl}/*' });
          return tabs[0]?.id || null;
        })()`
      );
    }

    async function runExtensionDiff(tabId, options = {}) {
      return evalInSession(
        cdp,
        ctrlSessionId,
        `(async () => {
          return await chrome.runtime.sendMessage({
            type: 'RUN_DIFF',
            tabId: ${tabId},
            options: ${JSON.stringify({ settleMs: 180, ...options })}
          });
        })()`
      );
    }

    // --- Scenario 1: Cookie/Account Surveillance Markup + Session Cookie Safety ---
    await navigateConsumerTab('/scenario/cookie-markup?utm_source=newsletter&fbclid=track999');
    fixture.clearLog();
    const consumerTabId = await findConsumerChromeTabId();
    assert.ok(consumerTabId, 'Could not find consumer Chrome tabId');

    const s1 = await runExtensionDiff(consumerTabId);
    assert.equal(s1.ok, true, s1.error);
    assert.equal(s1.result.analysis.verdict, 'surveillance_pricing_detected');
    assert.equal(s1.result.analysis.baselineTotal, 249);
    assert.equal(s1.result.analysis.lowestTotal, 189);
    assert.equal(s1.result.analysis.maxSavings, 60);
    assert.equal(s1.result.analysis.primaryFactor, 'cookies_or_account');
    assert.equal(s1.result.analysis.noiseControl.evaluated, true);
    assert.equal(s1.result.analysis.noiseControl.consistent, true);

    // Verify real server request logs: zero Cookie leaked on clean probes, swapped UA & Referer received
    assert.equal(fixture.requestLog.length, 4, `Expected 4 probe requests, got ${fixture.requestLog.length}`);
    for (const req of fixture.requestLog) {
      assert.equal(req.cookie, '', `Clean probe leaked Cookie header: ${req.cookie}`);
    }
    assert.ok(fixture.requestLog.some((r) => r.isMobileUa), 'Expected device_swap probe with mobile UA');
    assert.ok(fixture.requestLog.some((r) => r.isComparisonReferrer), 'Expected referrer_swap probe with Google Shopping referer');

    // Verify CRITICAL safety invariant: user's real logged-in cookie was NOT overwritten by server's Set-Cookie!
    const userCookiesAfter = await evalInSession(cdp, pageSessionId, 'document.cookie');
    assert.match(userCookiesAfter, /member_tier=returning_high_intent/, 'User session cookie was polluted or overwritten!');

    // Verify real captured screenshots exist
    const shotsPresent = s1.result.analysis.probes.filter((p) =>
      typeof p.screenshotDataUrl === 'string' && p.screenshotDataUrl.startsWith('data:image/jpeg;base64,')
    );
    assert.ok(shotsPresent.length >= 4, `Expected >=4 real JPEG screenshots, got ${shotsPresent.length}`);

    // Verify real Popup UI renders this result cleanly without JS errors or horizontal overflow
    const popup = await openExtensionPopupForTab(cdp, extensionId, consumerTabId);
    const consoleErrors = [];
    cdp.on('Runtime.exceptionThrown', (e) => consoleErrors.push(e.exceptionDetails?.text || 'exception'), popup.sessionId);
    const uiState = await evalInSession(
      cdp,
      popup.sessionId,
      `({
        headline: document.getElementById('verdictHeadline')?.textContent,
        tag: document.getElementById('verdictTag')?.textContent,
        rowCount: document.querySelectorAll('#probeRows tr').length,
        hasWinBtn: !document.getElementById('actionRow')?.classList.contains('hidden'),
        winBtnText: document.getElementById('openCheaperBtn')?.textContent,
        overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth
      })`
    );
    assert.equal(consoleErrors.length, 0, `Popup JS errors: ${consoleErrors.join('; ')}`);
    assert.equal(uiState.tag, 'MARKUP DETECTED');
    assert.match(uiState.headline, /60\.00/);
    assert.equal(uiState.rowCount, 5);
    assert.equal(uiState.hasWinBtn, true);
    assert.equal(uiState.overflowX, false, 'Popup UI has horizontal overflow');

    // Save popup screenshot if PRICELENS_SAVE_POPUP_SHOT is set so we can inspect rendered UI
    if (process.env.PRICELENS_SAVE_POPUP_SHOT) {
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, popup.sessionId);
      fs.mkdirSync(path.dirname(process.env.PRICELENS_SAVE_POPUP_SHOT), { recursive: true });
      fs.writeFileSync(process.env.PRICELENS_SAVE_POPUP_SHOT, Buffer.from(shot.data, 'base64'));
    }

    // Verify PII-scrubbed Evidence Receipt generation & SHA-256 verification
    const receiptResp = await evalInSession(
      cdp,
      ctrlSessionId,
      `(async () => await chrome.runtime.sendMessage({ type: 'BUILD_RECEIPT', tabId: ${consumerTabId} }))()`
    );
    assert.equal(receiptResp.ok, true);
    assert.ok(!receiptResp.receipt.json.includes('fbclid'), 'Tracking param fbclid leaked into receipt');
    assert.ok(!receiptResp.receipt.json.includes('utm_source'), 'Tracking param utm_source leaked into receipt');
    assert.ok(!receiptResp.receipt.json.includes('returning_high_intent'), 'User cookie leaked into receipt');
    const parsedReceipt = JSON.parse(receiptResp.receipt.json);
    const recomputedHash = await sha256Hex(JSON.stringify(parsedReceipt.payload, null, 2));
    assert.equal(parsedReceipt.integrity.payloadSha256, recomputedHash);

    // Verify "Open Lower-Price Context" actually opens a clean window
    const openWinResp = await evalInSession(
      cdp,
      ctrlSessionId,
      `(async () => await chrome.runtime.sendMessage({
        type: 'OPEN_WINNING_CONTEXT',
        url: ${JSON.stringify(s1.result.url)},
        profileId: ${JSON.stringify(s1.result.analysis.winningProfileId)}
      }))()`
    );
    assert.equal(openWinResp.ok, true);
    assert.equal(openWinResp.info.opened, true);
    assert.ok(!openWinResp.info.cleanTargetUrl.includes('fbclid'));
    if (openWinResp.info.tabId) {
      await evalInSession(cdp, ctrlSessionId, `(async () => await chrome.tabs.remove(${openWinResp.info.tabId}).catch(() => {}))()`);
    }
    await cdp.send('Target.closeTarget', { targetId: popup.targetId }).catch(() => {});

    // --- Scenario 2: Device/OS "Apple Tax" (pure DOM heuristic extraction) ---
    await navigateConsumerTab('/scenario/apple-device-tax');
    const s2 = await runExtensionDiff(consumerTabId);
    assert.equal(s2.ok, true);
    assert.equal(s2.result.analysis.verdict, 'surveillance_pricing_detected');
    assert.equal(s2.result.analysis.baselineTotal, 319);
    assert.equal(s2.result.analysis.lowestTotal, 269);
    assert.equal(s2.result.analysis.primaryFactor, 'device_or_os');
    assert.equal(s2.result.analysis.winningProfileId, 'device_swap');
    assert.equal(s2.result.analysis.probes[0].extraction.extractionSource, 'dom-heuristic');

    // --- Scenario 3: Comparison-Referrer Stealth Discount (JSON-LD extraction) ---
    await navigateConsumerTab('/scenario/referrer-discount');
    const s3 = await runExtensionDiff(consumerTabId);
    assert.equal(s3.ok, true);
    assert.equal(s3.result.analysis.verdict, 'surveillance_pricing_detected');
    assert.equal(s3.result.analysis.baselineTotal, 199);
    assert.equal(s3.result.analysis.lowestTotal, 159);
    assert.equal(s3.result.analysis.primaryFactor, 'referrer_channel');
    assert.equal(s3.result.analysis.winningProfileId, 'referrer_swap');
    assert.equal(s3.result.analysis.probes[0].extraction.extractionSource, 'json-ld');

    // --- Scenario 4: Hidden-Fee / Drip-Pricing Markup ---
    await navigateConsumerTab('/scenario/hidden-fees');
    const s4 = await runExtensionDiff(consumerTabId);
    assert.equal(s4.ok, true);
    assert.equal(s4.result.analysis.verdict, 'surveillance_pricing_detected');
    assert.equal(s4.result.analysis.baselineTotal, 187);
    assert.equal(s4.result.analysis.lowestTotal, 149);
    assert.equal(s4.result.analysis.primaryFactor, 'hidden_fees');

    // --- Scenario 5: Random A/B Test / Live Inventory Jitter (Anti-False-Positive Guard) ---
    await navigateConsumerTab('/scenario/ab-noise');
    fixture.clearLog();
    const s5 = await runExtensionDiff(consumerTabId);
    assert.equal(s5.ok, true);
    assert.equal(s5.result.analysis.verdict, 'inconclusive_noise');
    assert.equal(s5.result.analysis.noiseControl.consistent, false);
    assert.equal(s5.result.analysis.noiseControl.spread, 29);

    // --- Scenario 6: Anti-Bot CAPTCHA Gate Honesty (never bypasses) ---
    await navigateConsumerTab('/scenario/captcha-gate');
    const s6 = await runExtensionDiff(consumerTabId);
    assert.equal(s6.ok, true);
    assert.equal(s6.result.analysis.verdict, 'challenge_required');

    // --- Scenario 7: Fair Identical Pricing ---
    await navigateConsumerTab('/scenario/fair-price');
    const s7 = await runExtensionDiff(consumerTabId);
    assert.equal(s7.ok, true);
    assert.equal(s7.result.analysis.verdict, 'fair_pricing');
    assert.equal(s7.result.analysis.baselineTotal, 129);

    // --- Scenario 8: Legitimate Loyalty Discount (user session is cheaper) ---
    await navigateConsumerTab('/scenario/loyalty-discount');
    const s8 = await runExtensionDiff(consumerTabId);
    assert.equal(s8.ok, true);
    assert.equal(s8.result.analysis.verdict, 'loyalty_discount_detected');
    assert.equal(s8.result.analysis.winningProfileId, 'baseline');
  } finally {
    await cleanup();
    await fixture.close();
  }
});
