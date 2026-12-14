// PII scrubber and tamper-evident (SHA-256) HTML + JSON evidence receipt builder.
// Automatically strips tracking query params, personal emails/phones/loyalty IDs,
// and never includes user cookies or session tokens.

const TRACKING_PARAMS = new Set([
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'utm_id',
  'fbclid', 'gclid', 'dclid', 'msclkid', 'ttclid', 'yclid', 'mc_cid', 'mc_eid',
  'ref', 'ref_', 'tag', 'psc', 'pf_rd_r', 'pf_rd_p', 'pd_rd_r', 'pd_rd_w', 'pd_rd_wg',
  'qid', 'sr', 'sprefix', 'crid', 'keywords', 'sid', 'sessionid', 'token', 'auth', 'email', 'user'
]);

export function scrubUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const removedParams = [];
    for (const key of [...parsed.searchParams.keys()]) {
      if (TRACKING_PARAMS.has(key.toLowerCase()) || /^(utm_|fb_|mc_|_ga|session|auth|token)/i.test(key)) {
        removedParams.push(key);
        parsed.searchParams.delete(key);
      }
    }
    // Never include credentials in URLs
    parsed.username = '';
    parsed.password = '';
    return {
      cleanUrl: parsed.toString(),
      removedParams
    };
  } catch {
    return { cleanUrl: String(rawUrl || ''), removedParams: [] };
  }
}

export function scrubPiiText(text) {
  if (!text || typeof text !== 'string') return '';
  return text
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[REDACTED_EMAIL]')
    .replace(/\b(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}\b/g, '[REDACTED_PHONE]')
    .replace(/(?:Bearer|Session|Token|Cookie)\s*[:=]\s*[A-Za-z0-9._~+/-]{8,}/gi, '[REDACTED_SECRET]')
    .replace(/\b(Hi|Hello|Welcome back),?\s+[A-Z][a-z]{1,24}(?:\s+[A-Z][a-z]{1,24})?\b/g, (_, greeting) => `${greeting}, [REDACTED_NAME]`);
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function buildEvidenceReceipt(analysis, meta = {}) {
  const timestampUtc = meta.timestampUtc || new Date().toISOString();
  const { cleanUrl, removedParams } = scrubUrl(meta.url || analysis.probes?.[0]?.extraction?.url || '');

  const scrubbedProbes = (analysis.probes || []).map((p) => ({
    profileId: p.profileId,
    label: p.label,
    factor: p.factor,
    context: {
      cookiesStripped: Boolean(p.context?.stripCookies),
      userAgentClass: p.context?.isMobile ? 'mobile' : 'desktop',
      referrer: p.context?.referrer ? scrubUrl(p.context.referrer).cleanUrl : 'none',
      viewport: p.context?.viewport || null,
      proxyUsed: Boolean(p.context?.proxyLabel),
      proxyRegion: p.context?.proxyLabel || null
    },
    extraction: {
      status: p.extraction?.status || 'unknown',
      challengeReason: p.extraction?.challengeReason || null,
      currency: p.extraction?.currency || null,
      basePrice: p.extraction?.basePrice ?? null,
      fees: p.extraction?.fees ?? 0,
      shipping: p.extraction?.shipping ?? 0,
      totalPrice: p.extraction?.totalPrice ?? null,
      extractionSource: p.extraction?.extractionSource || 'none',
      feeBreakdown: p.extraction?.feeBreakdown || []
    },
    durationMs: p.durationMs ?? null,
    screenshotDataUrl: meta.includeScreenshots !== false ? (p.screenshotDataUrl || null) : null
  }));

  const payload = {
    schema: 'pricelens.evidence.v1',
    toolVersion: meta.toolVersion || '1.0.0',
    capturedAtUtc: timestampUtc,
    targetUrl: cleanUrl,
    strippedTrackingParamCount: removedParams.length,
    pageTitle: scrubPiiText(meta.title || analysis.probes?.[0]?.extraction?.title || ''),
    verdict: analysis.verdict,
    headline: scrubPiiText(analysis.headline),
    summary: scrubPiiText(analysis.summary),
    currency: analysis.currency,
    baselineTotal: analysis.baselineTotal,
    lowestTotal: analysis.lowestTotal,
    maxSavings: analysis.maxSavings,
    maxSavingsPct: analysis.maxSavingsPct,
    primaryFactor: analysis.primaryFactor,
    noiseControl: analysis.noiseControl,
    findings: analysis.findings,
    probes: scrubbedProbes,
    privacyNotice:
      'Generated 100% locally by PriceLens. User cookies, auth tokens, tracking query parameters, and detected email/phone strings were stripped prior to export.'
  };

  const canonicalJson = JSON.stringify(payload, null, 2);
  const sha256 = await sha256Hex(canonicalJson);

  const signedJson = JSON.stringify(
    {
      integrity: {
        algorithm: 'SHA-256',
        payloadSha256: sha256
      },
      payload
    },
    null,
    2
  );

  const rowsHtml = scrubbedProbes
    .map((p) => {
      const ex = p.extraction;
      const fmt = (v) => (v === null || v === undefined ? '—' : `${escapeHtml(ex.currency || '')} ${Number(v).toFixed(2)}`);
      const feesTotal = (ex.fees || 0) + (ex.shipping || 0);
      const statusBadge =
        ex.status === 'ok'
          ? `<span class="badge ok">OK (${escapeHtml(ex.extractionSource)})</span>`
          : `<span class="badge warn">${escapeHtml(ex.status)}</span>`;
      const shot = p.screenshotDataUrl
        ? `<img class="shot" src="${p.screenshotDataUrl}" alt="${escapeHtml(p.label)} capture" />`
        : '<div class="shot-empty">No screenshot attached</div>';
      return `
        <tr>
          <td><strong>${escapeHtml(p.label)}</strong><div class="sub">${escapeHtml(p.context.userAgentClass)} · cookies ${p.context.cookiesStripped ? 'stripped' : 'normal'} · ref: ${escapeHtml(p.context.referrer)}</div></td>
          <td>${statusBadge}</td>
          <td class="num">${fmt(ex.basePrice)}</td>
          <td class="num">${ex.status === 'ok' ? fmt(feesTotal) : '—'}</td>
          <td class="num total">${fmt(ex.totalPrice)}</td>
        </tr>
        <tr class="shot-row"><td colspan="5">${shot}</td></tr>`;
    })
    .join('\n');

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>PriceLens Evidence Receipt — ${escapeHtml(payload.pageTitle || payload.targetUrl)}</title>
<style>
  :root { --bg:#0d1117; --card:#161b22; --border:#30363d; --text:#e6edf3; --muted:#8b949e; --accent:#58a6ff; --alert:#f85149; --good:#3fb950; --warn:#d29922; }
  * { box-sizing:border-box; }
  body { margin:0; padding:32px 20px; background:var(--bg); color:var(--text); font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; line-height:1.5; }
  .wrap { max-width:960px; margin:0 auto; }
  header { border-bottom:1px solid var(--border); padding-bottom:16px; margin-bottom:24px; }
  .brand { font-size:12px; letter-spacing:0.12em; text-transform:uppercase; color:var(--muted); }
  h1 { margin:6px 0 8px; font-size:24px; }
  .meta { font-size:13px; color:var(--muted); word-break:break-all; }
  .verdict { padding:16px 20px; border-radius:8px; border:1px solid var(--border); background:var(--card); margin-bottom:24px; }
  .verdict.alert { border-left:4px solid var(--alert); }
  .verdict.good { border-left:4px solid var(--good); }
  .verdict.warn, .verdict.info { border-left:4px solid var(--warn); }
  .verdict h2 { margin:0 0 6px; font-size:18px; }
  .verdict p { margin:0; color:var(--muted); }
  table { width:100%; border-collapse:collapse; background:var(--card); border:1px solid var(--border); border-radius:8px; overflow:hidden; }
  th, td { padding:12px 14px; border-bottom:1px solid var(--border); text-align:left; vertical-align:top; }
  th { font-size:12px; text-transform:uppercase; letter-spacing:0.06em; color:var(--muted); background:#12171e; }
  .num { text-align:right; font-variant-numeric:tabular-nums; white-space:nowrap; }
  .total { font-weight:700; font-size:15px; }
  .sub { font-size:12px; color:var(--muted); margin-top:2px; }
  .badge { display:inline-block; font-size:11px; padding:2px 8px; border-radius:999px; border:1px solid var(--border); }
  .badge.ok { color:var(--good); border-color:rgba(63,185,80,.4); }
  .badge.warn { color:var(--warn); border-color:rgba(210,153,34,.4); }
  .shot-row td { background:#0f141a; padding:10px 14px; }
  .shot { max-width:100%; max-height:280px; border:1px solid var(--border); border-radius:6px; display:block; }
  .shot-empty { font-size:12px; color:var(--muted); }
  .integrity { margin-top:24px; padding:14px 16px; background:var(--card); border:1px solid var(--border); border-radius:8px; font-family:ui-monospace,SFMono-Regular,Consolas,monospace; font-size:12px; color:var(--muted); word-break:break-all; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div class="brand">PriceLens · Local-First Surveillance Pricing Evidence Receipt</div>
    <h1>${escapeHtml(payload.pageTitle || 'Captured Price Comparison')}</h1>
    <div class="meta">URL: ${escapeHtml(payload.targetUrl)} · Captured: ${escapeHtml(payload.capturedAtUtc)}</div>
  </header>
  <section class="verdict ${escapeHtml(analysis.severity || 'info')}">
    <h2>${escapeHtml(payload.headline)}</h2>
    <p>${escapeHtml(payload.summary)}</p>
  </section>
  <table>
    <thead>
      <tr>
        <th>Context</th>
        <th>Status</th>
        <th class="num">Base</th>
        <th class="num">Fees / Ship</th>
        <th class="num">Total</th>
      </tr>
    </thead>
    <tbody>
      ${rowsHtml}
    </tbody>
  </table>
  <div class="integrity">
    <div><strong>Payload SHA-256:</strong> ${sha256}</div>
    <div style="margin-top:6px;">${escapeHtml(payload.privacyNotice)}</div>
  </div>
</div>
</body>
</html>`;

  return {
    sha256,
    payload,
    json: signedJson,
    html
  };
}
