// Pure currency & price parser + anti-bot challenge detector + DOM extraction script generator.
// Designed to run identically in Node.js (unit tests / CLI) and inside browser tabs.

const CURRENCY_SYMBOL_MAP = new Map([
  ['$', 'USD'],
  ['US$', 'USD'],
  ['CA$', 'CAD'],
  ['C$', 'CAD'],
  ['A$', 'AUD'],
  ['AU$', 'AUD'],
  ['€', 'EUR'],
  ['£', 'GBP'],
  ['¥', 'JPY'],
  ['JP¥', 'JPY'],
  ['₹', 'INR'],
  ['CHF', 'CHF'],
  ['USD', 'USD'],
  ['EUR', 'EUR'],
  ['GBP', 'GBP'],
  ['CAD', 'CAD'],
  ['AUD', 'AUD'],
  ['JPY', 'JPY']
]);

const PRICE_REGEX = /(US\$|CA\$|AU\$|JP¥|C\$|A\$|[$€£¥₹]|(?:USD|EUR|GBP|CAD|AUD|JPY|CHF)\s?)\s*(\d{1,3}(?:[.,\s]\d{3})*(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)(?:\s?(USD|EUR|GBP|CAD|AUD|JPY|CHF))?/gi;

const CHALLENGE_PATTERNS = [
  /verify\s+you\s+are\s+human/i,
  /confirm\s+you\s+are\s+a\s+human/i,
  /checking\s+your\s+browser/i,
  /just\s+a\s+moment\.{0,3}/i,
  /captcha/i,
  /robot\s+check/i,
  /unusual\s+traffic\s+from\s+your\s+computer/i,
  /access\s+to\s+this\s+page\s+has\s+been\s+denied/i,
  /please\s+complete\s+the\s+security\s+check/i,
  /cloudflare\s+turnstile/i,
  /press\s+&\s+hold/i
];

export function normalizeNumericAmount(rawNumber) {
  const cleaned = String(rawNumber).trim().replace(/\s+/g, '');
  if (!cleaned) return null;

  const lastDot = cleaned.lastIndexOf('.');
  const lastComma = cleaned.lastIndexOf(',');

  let normalized = cleaned;
  if (lastDot !== -1 && lastComma !== -1) {
    // Both separators present: whichever appears last is the decimal mark.
    if (lastComma > lastDot) {
      normalized = cleaned.replace(/\./g, '').replace(',', '.');
    } else {
      normalized = cleaned.replace(/,/g, '');
    }
  } else if (lastComma !== -1) {
    const afterComma = cleaned.slice(lastComma + 1);
    if (afterComma.length === 2 || afterComma.length === 1) {
      normalized = cleaned.replace(',', '.');
    } else {
      normalized = cleaned.replace(/,/g, '');
    }
  }

  const value = Number.parseFloat(normalized);
  if (!Number.isFinite(value) || value < 0 || value > 1_000_000) return null;
  return Math.round(value * 100) / 100;
}

export function parsePricesFromText(text, fallbackCurrency = null) {
  if (!text || typeof text !== 'string') return [];
  const results = [];
  PRICE_REGEX.lastIndex = 0;
  let match;
  while ((match = PRICE_REGEX.exec(text)) !== null) {
    const prefix = (match[1] || '').trim().toUpperCase();
    const numStr = match[2];
    const suffix = (match[3] || '').trim().toUpperCase();
    const amount = normalizeNumericAmount(numStr);
    if (amount === null) continue;
    const currency =
      CURRENCY_SYMBOL_MAP.get(suffix) ||
      CURRENCY_SYMBOL_MAP.get(prefix) ||
      fallbackCurrency ||
      'USD';
    results.push({
      amount,
      currency,
      raw: match[0].trim(),
      index: match.index
    });
  }
  return results;
}

export function parseFirstPrice(text, fallbackCurrency = null) {
  const all = parsePricesFromText(text, fallbackCurrency);
  return all.length > 0 ? all[0] : null;
}

export function detectChallenge({ title = '', bodyText = '', statusCode = 200, hasCaptchaIframe = false }) {
  if (statusCode === 403 || statusCode === 429 || statusCode === 503) {
    return {
      isChallenge: true,
      reason: `HTTP ${statusCode} rate-limit or bot-protection response`
    };
  }
  if (hasCaptchaIframe) {
    return {
      isChallenge: true,
      reason: 'Embedded CAPTCHA / human-verification frame detected'
    };
  }
  const combined = `${title}\n${bodyText.slice(0, 4000)}`;
  for (const pattern of CHALLENGE_PATTERNS) {
    const hit = combined.match(pattern);
    if (hit) {
      // Avoid false triggers on long real product pages that only mention "captcha" in a footer script.
      if (bodyText.length < 3500 || /verify\s+you\s+are\s+human|robot\s+check|press\s+&\s+hold|cloudflare\s+turnstile/i.test(hit[0])) {
        return {
          isChallenge: true,
          reason: `Human verification gate detected ("${hit[0].trim()}")`
        };
      }
    }
  }
  return { isChallenge: false, reason: null };
}

export function extractStructuredJsonLd(jsonLdStrings) {
  const offers = [];
  for (const raw of jsonLdStrings || []) {
    try {
      const parsed = JSON.parse(raw);
      const stack = Array.isArray(parsed) ? [...parsed] : [parsed];
      while (stack.length > 0) {
        const node = stack.pop();
        if (!node || typeof node !== 'object') continue;
        if (Array.isArray(node['@graph'])) {
          stack.push(...node['@graph']);
        }
        const typeVal = Array.isArray(node['@type']) ? node['@type'].join(' ') : String(node['@type'] || '');
        if (/Offer|AggregateOffer|Product|Hotel|Flight|LodgingBusiness/i.test(typeVal)) {
          const directPrice = node.price ?? node.lowPrice;
          if (directPrice !== undefined && directPrice !== null && String(directPrice).trim() !== '') {
            const amount = normalizeNumericAmount(String(directPrice));
            if (amount !== null) {
              offers.push({
                amount,
                currency: String(node.priceCurrency || 'USD').toUpperCase(),
                source: 'json-ld',
                label: node.name || null
              });
            }
          }
          if (node.offers) {
            if (Array.isArray(node.offers)) stack.push(...node.offers);
            else stack.push(node.offers);
          }
        }
      }
    } catch {
      // Malformed JSON-LD block; ignore and continue.
    }
  }
  return offers;
}

export function resolveFinalExtraction(rawSnapshot) {
  const challenge = detectChallenge({
    title: rawSnapshot.title || '',
    bodyText: rawSnapshot.bodyTextSample || '',
    statusCode: rawSnapshot.statusCode || 200,
    hasCaptchaIframe: Boolean(rawSnapshot.hasCaptchaIframe)
  });

  if (challenge.isChallenge) {
    return {
      status: 'challenge_required',
      challengeReason: challenge.reason,
      title: rawSnapshot.title || '',
      url: rawSnapshot.url || '',
      currency: null,
      basePrice: null,
      fees: 0,
      shipping: 0,
      totalPrice: null,
      extractionSource: 'challenge_detector',
      feeBreakdown: [],
      priceRect: null,
      confidence: 'high'
    };
  }

  let basePrice = null;
  let currency = null;
  let extractionSource = 'none';
  let confidence = 'low';
  let priceRect = rawSnapshot.priceRect || null;

  // Priority 1: Explicit site rulepack base price
  if (rawSnapshot.rulepack?.baseText) {
    const parsed = parseFirstPrice(rawSnapshot.rulepack.baseText);
    if (parsed) {
      basePrice = parsed.amount;
      currency = parsed.currency;
      extractionSource = `rulepack:${rawSnapshot.rulepack.ruleId}`;
      confidence = 'high';
      if (rawSnapshot.rulepack.baseRect) priceRect = rawSnapshot.rulepack.baseRect;
    }
  }

  // Priority 2: JSON-LD structured Offer
  if (basePrice === null && Array.isArray(rawSnapshot.jsonLd)) {
    const offers = extractStructuredJsonLd(rawSnapshot.jsonLd);
    if (offers.length > 0) {
      basePrice = offers[0].amount;
      currency = offers[0].currency;
      extractionSource = 'json-ld';
      confidence = 'high';
    }
  }

  // Priority 3: OpenGraph / Microdata meta price
  if (basePrice === null && rawSnapshot.metaPrice?.amount) {
    const amount = normalizeNumericAmount(rawSnapshot.metaPrice.amount);
    if (amount !== null) {
      basePrice = amount;
      currency = (rawSnapshot.metaPrice.currency || 'USD').toUpperCase();
      extractionSource = 'meta-tags';
      confidence = 'high';
    }
  }

  // Priority 4: Site-agnostic scored DOM visual heuristic
  if (basePrice === null && Array.isArray(rawSnapshot.heuristicCandidates) && rawSnapshot.heuristicCandidates.length > 0) {
    const scored = [];
    for (const cand of rawSnapshot.heuristicCandidates) {
      if (cand.isStrikethrough) continue;
      const parsed = parseFirstPrice(cand.text);
      if (!parsed || parsed.amount <= 0) continue;
      let score = cand.fontSize || 14;
      if (cand.nearCta) score += 25;
      if (cand.inMainViewport) score += 15;
      if (/per\s*month|\/mo\b|monthly|save\s+\$|off\b|was\s+\$/i.test(cand.contextText || cand.text)) {
        score -= 30;
      }
      if (/total|price|subtotal|fare|nightly|rate/i.test(cand.contextText || '')) {
        score += 10;
      }
      scored.push({ cand, parsed, score });
    }
    scored.sort((a, b) => b.score - a.score);
    if (scored.length > 0) {
      basePrice = scored[0].parsed.amount;
      currency = scored[0].parsed.currency;
      extractionSource = 'dom-heuristic';
      confidence = scored[0].score >= 35 ? 'medium' : 'low';
      priceRect = scored[0].cand.rect || priceRect;
    }
  }

  // Fees & shipping extraction (crucial for catching drip-pricing discrimination)
  const feeBreakdown = [];
  let fees = 0;
  let shipping = 0;
  let explicitTotal = null;

  if (rawSnapshot.rulepack?.feeTexts?.length) {
    for (const item of rawSnapshot.rulepack.feeTexts) {
      const parsed = parseFirstPrice(item.text, currency);
      if (parsed && parsed.amount > 0) {
        fees = Math.round((fees + parsed.amount) * 100) / 100;
        feeBreakdown.push({ label: item.label || 'Fees & taxes', amount: parsed.amount, currency: parsed.currency });
      }
    }
  } else if (Array.isArray(rawSnapshot.feeCandidates)) {
    for (const fc of rawSnapshot.feeCandidates) {
      if (/free\s+shipping|no\s+fees|\$0/i.test(fc.text)) continue;
      const parsed = parseFirstPrice(fc.text, currency);
      if (parsed && parsed.amount > 0 && (basePrice === null || parsed.amount < basePrice * 1.5)) {
        const isShip = /shipping|delivery/i.test(fc.text);
        if (isShip) {
          shipping = Math.round((shipping + parsed.amount) * 100) / 100;
        } else {
          fees = Math.round((fees + parsed.amount) * 100) / 100;
        }
        feeBreakdown.push({
          label: isShip ? 'Shipping' : 'Taxes & fees',
          amount: parsed.amount,
          currency: parsed.currency
        });
      }
    }
  }

  if (rawSnapshot.rulepack?.shippingTexts?.length) {
    for (const item of rawSnapshot.rulepack.shippingTexts) {
      if (/free/i.test(item.text)) continue;
      const parsed = parseFirstPrice(item.text, currency);
      if (parsed && parsed.amount > 0) {
        shipping = Math.round((shipping + parsed.amount) * 100) / 100;
        feeBreakdown.push({ label: item.label || 'Shipping', amount: parsed.amount, currency: parsed.currency });
      }
    }
  }

  if (rawSnapshot.rulepack?.totalText) {
    const parsedTotal = parseFirstPrice(rawSnapshot.rulepack.totalText, currency);
    if (parsedTotal) {
      explicitTotal = parsedTotal.amount;
      if (!currency) currency = parsedTotal.currency;
    }
  }

  if (basePrice === null && explicitTotal !== null) {
    basePrice = explicitTotal;
    extractionSource = `rulepack-total:${rawSnapshot.rulepack.ruleId}`;
    confidence = 'high';
  }

  if (basePrice === null) {
    return {
      status: 'no_price_found',
      challengeReason: null,
      title: rawSnapshot.title || '',
      url: rawSnapshot.url || '',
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

  const computedTotal = Math.round((basePrice + fees + shipping) * 100) / 100;
  const totalPrice = explicitTotal !== null && explicitTotal >= basePrice ? explicitTotal : computedTotal;

  // If explicit total is higher than base + parsed fees, capture the residual hidden fee delta.
  if (explicitTotal !== null && explicitTotal > computedTotal + 0.01) {
    const residual = Math.round((explicitTotal - computedTotal) * 100) / 100;
    fees = Math.round((fees + residual) * 100) / 100;
    feeBreakdown.push({ label: 'Additional checkout fees', amount: residual, currency });
  }

  return {
    status: 'ok',
    challengeReason: null,
    title: rawSnapshot.title || '',
    url: rawSnapshot.url || '',
    currency: currency || 'USD',
    basePrice,
    fees,
    shipping,
    totalPrice,
    extractionSource,
    feeBreakdown,
    priceRect,
    confidence
  };
}

// Returns a self-contained function suitable for chrome.scripting.executeScript({ func, args })
// or CDP Runtime.evaluate inside any live page.
export function collectDomPriceSnapshot(ruleConfig) {
  const isVisible = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const style = window.getComputedStyle(el);
    if (!style || style.display === 'none' || style.visibility === 'hidden' || Number.parseFloat(style.opacity) === 0) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };

  const getRect = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      x: Math.max(0, Math.round(r.left)),
      y: Math.max(0, Math.round(r.top)),
      width: Math.round(r.width),
      height: Math.round(r.height)
    };
  };

  const hasCaptchaIframe = Boolean(
    document.querySelector(
      'iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="turnstile"], iframe[src*="challenges.cloudflare"], [data-pl-challenge="true"], .cf-turnstile, #px-captcha'
    )
  );

  // Rulepack extraction
  let rulepack = null;
  if (ruleConfig) {
    const findFirstVisible = (selectors) => {
      for (const sel of selectors || []) {
        try {
          const el = document.querySelector(sel);
          if (el && (isVisible(el) || sel.includes('a-offscreen'))) {
            const text = (el.textContent || '').trim();
            if (text) return { el, text };
          }
        } catch {}
      }
      return null;
    };
    const findAllVisible = (selectors) => {
      const items = [];
      for (const sel of selectors || []) {
        try {
          for (const el of document.querySelectorAll(sel)) {
            if (isVisible(el)) {
              const text = (el.textContent || '').trim();
              if (text) {
                items.push({
                  text,
                  label: el.getAttribute('data-pl-label') || el.getAttribute('aria-label') || null
                });
              }
            }
          }
        } catch {}
      }
      return items;
    };
    const baseHit = findFirstVisible(ruleConfig.baseSelectors);
    const totalHit = findFirstVisible(ruleConfig.totalSelectors);
    const feeTexts = findAllVisible(ruleConfig.feeSelectors);
    const shippingTexts = findAllVisible(ruleConfig.shippingSelectors);
    if (baseHit || totalHit || feeTexts.length > 0) {
      rulepack = {
        ruleId: ruleConfig.id,
        baseText: baseHit?.text || null,
        baseRect: baseHit ? getRect(baseHit.el) : null,
        totalText: totalHit?.text || null,
        feeTexts,
        shippingTexts
      };
    }
  }

  // JSON-LD scripts
  const jsonLd = Array.from(document.querySelectorAll('script[type="application/ld+json"]'))
    .map((s) => s.textContent || '')
    .filter(Boolean);

  // Meta / OpenGraph / Microdata price
  const metaAmountEl =
    document.querySelector('meta[property="product:price:amount"], meta[property="og:price:amount"], [itemprop="price"]');
  const metaCurrEl =
    document.querySelector('meta[property="product:price:currency"], meta[property="og:price:currency"], [itemprop="priceCurrency"]');
  const metaPrice = metaAmountEl
    ? {
        amount: metaAmountEl.getAttribute('content') || metaAmountEl.textContent || '',
        currency: metaCurrEl ? (metaCurrEl.getAttribute('content') || metaCurrEl.textContent || 'USD') : 'USD'
      }
    : null;

  // Locate primary CTA rects to boost nearby price candidates
  const ctaRects = [];
  const ctaButtons = document.querySelectorAll('button, a[role="button"], input[type="submit"], [data-pl-cta]');
  for (const btn of ctaButtons) {
    if (!isVisible(btn)) continue;
    const label = (btn.textContent || btn.getAttribute('value') || btn.getAttribute('aria-label') || '').trim();
    if (/add\s+to\s+cart|buy\s+now|book|reserve|select|checkout|continue|purchase/i.test(label) || btn.hasAttribute('data-pl-cta')) {
      ctaRects.push(btn.getBoundingClientRect());
    }
  }

  const currencyHintRe = /([$€£¥₹]|USD|EUR|GBP|CAD|AUD)\s?\d/;
  const feeHintRe = /(tax|taxes|fee|fees|resort|service\s+fee|cleaning\s+fee|shipping|delivery|surcharge)/i;
  const heuristicCandidates = [];
  const feeCandidates = [];

  const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_ELEMENT);
  let node;
  let scanned = 0;
  while ((node = walker.nextNode()) && scanned < 2500) {
    scanned++;
    if (node.tagName === 'SCRIPT' || node.tagName === 'STYLE' || node.tagName === 'NOSCRIPT') continue;
    if (!isVisible(node)) continue;
    // Prefer leaf-ish nodes to avoid grabbing entire page text
    if (node.children.length > 4) continue;
    const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
    if (!text || text.length > 140 || !currencyHintRe.test(text)) continue;

    const style = window.getComputedStyle(node);
    const rect = node.getBoundingClientRect();
    const isStrikethrough =
      node.tagName === 'S' ||
      node.tagName === 'DEL' ||
      (style.textDecorationLine || style.textDecoration || '').includes('line-through');

    const parentText = (node.parentElement?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 180);

    if (feeHintRe.test(text) || (feeHintRe.test(parentText) && node.children.length <= 2 && text.length < 80)) {
      if (!/total\s+with\s+taxes|including\s+taxes/i.test(text)) {
        feeCandidates.push({ text, contextText: parentText });
        continue;
      }
    }

    const nearCta = ctaRects.some((c) => {
      const dx = Math.abs(c.left - rect.left);
      const dy = Math.abs(c.top - rect.top);
      return dx < 450 && dy < 450;
    });

    heuristicCandidates.push({
      text,
      contextText: parentText,
      fontSize: Number.parseFloat(style.fontSize) || 14,
      isStrikethrough,
      nearCta,
      inMainViewport: rect.top >= 0 && rect.top < window.innerHeight * 1.1,
      rect: getRect(node)
    });
  }

  return {
    url: window.location.href,
    title: document.title || '',
    bodyTextSample: (document.body?.innerText || '').slice(0, 5000),
    hasCaptchaIframe,
    rulepack,
    jsonLd,
    metaPrice,
    heuristicCandidates: heuristicCandidates.slice(0, 60),
    feeCandidates: feeCandidates.slice(0, 20),
    observedRuntime: {
      userAgent: navigator.userAgent,
      platform: navigator.platform,
      referrer: document.referrer,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      cookieCount: document.cookie ? document.cookie.split(';').filter(Boolean).length : 0
    }
  };
}
