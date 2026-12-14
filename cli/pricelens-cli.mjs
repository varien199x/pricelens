#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChromiumCdp } from './cdp-client.mjs';
import { matchSiteRule } from '../src/core/rulepack.mjs';
import { collectDomPriceSnapshot, resolveFinalExtraction } from '../src/core/price-extractor.mjs';
import { PROBE_PROFILES, analyzePriceDiff } from '../src/core/diff-analyzer.mjs';
import { buildEvidenceReceipt } from '../src/core/receipt-builder.mjs';

function serializeRule(rule) {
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

async function runContextProbe(cdp, url, profile, serializedRule, options = {}) {
  const start = Date.now();
  const contextParams = { disposeOnDetach: true };
  if (profile.proxyServer) {
    contextParams.proxyServer = profile.proxyServer;
  }

  const { browserContextId } = await cdp.send('Target.createBrowserContext', contextParams);
  let targetId = null;
  try {
    const width = profile.viewport?.width || 1280;
    const height = profile.viewport?.height || 840;
    const created = await cdp.send('Target.createTarget', {
      url: 'about:blank',
      browserContextId,
      width,
      height
    });
    targetId = created.targetId;
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });

    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Network.enable', {}, sessionId);

    if (profile.userAgent) {
      await cdp.send(
        'Emulation.setUserAgentOverride',
        {
          userAgent: profile.userAgent,
          platform: profile.platform || ''
        },
        sessionId
      );
    }

    await cdp.send(
      'Emulation.setDeviceMetricsOverride',
      {
        width,
        height,
        deviceScaleFactor: profile.isMobile ? 2 : 1,
        mobile: Boolean(profile.isMobile)
      },
      sessionId
    );

    if (Array.isArray(profile.cookies) && profile.cookies.length > 0) {
      const origin = new URL(url).origin;
      for (const c of profile.cookies) {
        await cdp.send(
          'Network.setCookie',
          {
            name: c.name,
            value: c.value,
            url: origin
          },
          sessionId
        );
      }
    }

    let mainStatusCode = 200;
    const offResp = cdp.on(
      'Network.responseReceived',
      (params) => {
        if (params.type === 'Document' && params.response?.status) {
          mainStatusCode = params.response.status;
        }
      },
      sessionId
    );

    const loadPromise = cdp.waitForEvent('Page.loadEventFired', sessionId, options.timeoutMs || 20_000);
    await cdp.send(
      'Page.navigate',
      {
        url,
        ...(profile.referrer ? { referrer: profile.referrer } : {})
      },
      sessionId
    );
    await loadPromise;
    offResp();

    const settleMs = options.settleMs ?? 300;
    if (settleMs > 0) await new Promise((r) => setTimeout(r, settleMs));

    const evalExpr = `(${collectDomPriceSnapshot.toString()})(${JSON.stringify(serializedRule)})`;
    const evalRes = await cdp.send(
      'Runtime.evaluate',
      { expression: evalExpr, returnByValue: true },
      sessionId
    );
    const snapshot = evalRes?.result?.value || {};
    snapshot.statusCode = mainStatusCode;
    const extraction = resolveFinalExtraction(snapshot);

    let screenshotDataUrl = null;
    if (options.captureScreenshots !== false) {
      const shot = await cdp
        .send('Page.captureScreenshot', { format: 'jpeg', quality: 72 }, sessionId)
        .catch(() => null);
      if (shot?.data) screenshotDataUrl = `data:image/jpeg;base64,${shot.data}`;
    }

    return {
      profileId: profile.id,
      label: profile.label,
      shortLabel: profile.shortLabel,
      factor: profile.factor,
      context: {
        stripCookies: Boolean(profile.stripCookies),
        isMobile: Boolean(profile.isMobile),
        referrer: profile.referrer || null,
        viewport: { width, height },
        proxyLabel: profile.proxyLabel || null
      },
      extraction,
      screenshotDataUrl,
      durationMs: Date.now() - start
    };
  } finally {
    if (targetId) {
      await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
    }
    await cdp.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
  }
}

export async function runCliPriceDiff(url, options = {}) {
  const siteRule = matchSiteRule(url);
  const serializedRule = serializeRule(siteRule);
  const { cdp, cleanup } = await launchChromiumCdp({ browserPath: options.browserPath });

  try {
    const profiles = [
      {
        ...PROBE_PROFILES.baseline,
        cookies: options.baselineCookies || [],
        userAgent: options.baselineUserAgent || undefined,
        platform: options.baselinePlatform || undefined,
        viewport: options.baselineViewport || { width: 1280, height: 840 }
      },
      PROBE_PROFILES.clean_1
    ];

    if (options.includeControlPair !== false) profiles.push(PROBE_PROFILES.clean_2);
    if (options.includeDeviceSwap !== false) profiles.push(PROBE_PROFILES.device_swap);
    if (options.includeReferrerSwap !== false) profiles.push(PROBE_PROFILES.referrer_swap);
    if (options.proxyServer) {
      profiles.push({
        ...PROBE_PROFILES.geo_proxy,
        proxyServer: options.proxyServer,
        proxyLabel: options.proxyLabel || 'custom-proxy'
      });
    }

    const probes = await Promise.all(
      profiles.map((p) => runContextProbe(cdp, url, p, serializedRule, options))
    );
    const analysis = analyzePriceDiff(probes);
    const receipt = await buildEvidenceReceipt(analysis, {
      url,
      title: probes[0]?.extraction?.title || ''
    });

    return { analysis, receipt };
  } finally {
    await cleanup();
  }
}

function parseArgs(argv) {
  const opts = { baselineCookies: [] };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out-dir') opts.outDir = argv[++i];
    else if (arg === '--proxy') opts.proxyServer = argv[++i];
    else if (arg === '--proxy-label') opts.proxyLabel = argv[++i];
    else if (arg === '--cookie') {
      const raw = argv[++i] || '';
      const eq = raw.indexOf('=');
      if (eq > 0) opts.baselineCookies.push({ name: raw.slice(0, eq), value: raw.slice(eq + 1) });
    } else if (arg === '--baseline-ua') opts.baselineUserAgent = argv[++i];
    else if (arg === '--json-only') opts.jsonOnly = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else positional.push(arg);
  }
  opts.url = positional[0];
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.url) {
    console.log(
      'Usage: node cli/pricelens-cli.mjs <url> [--cookie name=val] [--baseline-ua "..."] [--proxy socks5://host:port] [--out-dir ./receipts]'
    );
    process.exit(args.help ? 0 : 1);
  }

  const { analysis, receipt } = await runCliPriceDiff(args.url, args);

  if (args.outDir) {
    fs.mkdirSync(args.outDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const htmlPath = path.join(args.outDir, `pricelens-receipt-${stamp}.html`);
    const jsonPath = path.join(args.outDir, `pricelens-receipt-${stamp}.json`);
    fs.writeFileSync(htmlPath, receipt.html, 'utf8');
    fs.writeFileSync(jsonPath, receipt.json, 'utf8');
    if (!args.jsonOnly) {
      console.log(`Receipts written:\n  HTML: ${htmlPath}\n  JSON: ${jsonPath}\n  SHA-256: ${receipt.sha256}`);
    }
  }

  if (args.jsonOnly) {
    console.log(receipt.json);
  } else {
    console.log(`\nVerdict:  ${analysis.verdict}`);
    console.log(`Headline: ${analysis.headline}`);
    console.log(`Summary:  ${analysis.summary}\n`);
    for (const p of analysis.probes) {
      const ex = p.extraction;
      const tot = ex.status === 'ok' ? `${ex.currency} ${ex.totalPrice.toFixed(2)}` : ex.status;
      console.log(`  - ${p.label.padEnd(26)} ${tot} (${ex.extractionSource})`);
    }
  }
}
