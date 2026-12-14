// Paired-control algorithmic price-discrimination analyzer.
// Separates real surveillance pricing from A/B noise, hidden-fee drip pricing,
// currency mismatches, and legitimate loyalty discounts.

export const PROBE_PROFILES = {
  baseline: {
    id: 'baseline',
    label: 'Your Live Session',
    shortLabel: 'Yours',
    description: 'Your normal browser tab with existing cookies, device, and referrer.',
    factor: 'baseline'
  },
  clean_1: {
    id: 'clean_1',
    label: 'Clean Guest #1',
    shortLabel: 'Clean #1',
    description: 'Isolated zero-cookie session on the same device class.',
    factor: 'cookies_or_account',
    stripCookies: true
  },
  clean_2: {
    id: 'clean_2',
    label: 'Clean Guest #2 (Control)',
    shortLabel: 'Clean #2',
    description: 'Second independent clean session to detect random A/B tests or live inventory jitter.',
    factor: 'noise_control',
    stripCookies: true
  },
  device_swap: {
    id: 'device_swap',
    label: 'Alt Device / Mobile',
    shortLabel: 'Mobile/Alt OS',
    description: 'Clean session presenting an alternate OS & mobile viewport (catches desktop/Apple markups).',
    factor: 'device_or_os',
    stripCookies: true,
    userAgent:
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
    platform: 'Linux armv81',
    isMobile: true,
    viewport: { width: 412, height: 915 }
  },
  referrer_swap: {
    id: 'referrer_swap',
    label: 'Comparison Referrer',
    shortLabel: 'Via Shopping',
    description: 'Clean session arriving from a price-comparison referrer (catches direct-visit markups).',
    factor: 'referrer_channel',
    stripCookies: true,
    referrer: 'https://www.google.com/shopping'
  },
  geo_proxy: {
    id: 'geo_proxy',
    label: 'Alternate Network / Geo',
    shortLabel: 'Alt Geo',
    description: 'Clean session routed through a user-configured proxy exit.',
    factor: 'geo_location',
    stripCookies: true
  }
};

function round2(n) {
  return Math.round(n * 100) / 100;
}

function withinTolerance(a, b, absTol = 0.05, pctTol = 0.002) {
  const diff = Math.abs(a - b);
  const maxVal = Math.max(Math.abs(a), Math.abs(b), 1);
  return diff <= Math.max(absTol, maxVal * pctTol);
}

export function analyzePriceDiff(probes, options = {}) {
  const absTolerance = options.absTolerance ?? 0.05;
  const pctTolerance = options.pctTolerance ?? 0.002;

  const byId = new Map();
  for (const p of probes) {
    byId.set(p.profileId, p);
  }

  const baseline = byId.get('baseline');
  const clean1 = byId.get('clean_1');
  const clean2 = byId.get('clean_2');

  const okProbes = probes.filter((p) => p.extraction?.status === 'ok');
  const challengeProbes = probes.filter((p) => p.extraction?.status === 'challenge_required');

  if (!baseline || baseline.extraction?.status !== 'ok') {
    if (baseline?.extraction?.status === 'challenge_required') {
      return {
        verdict: 'challenge_required',
        severity: 'info',
        headline: 'Human verification gate on active page',
        summary: baseline.extraction.challengeReason || 'Complete verification on the page before running PriceLens.',
        currency: null,
        baselineTotal: null,
        lowestTotal: null,
        maxSavings: 0,
        maxSavingsPct: 0,
        winningProfileId: null,
        primaryFactor: null,
        noiseControl: { evaluated: false, consistent: null, spread: null },
        findings: [],
        probes
      };
    }
    return {
      verdict: 'no_price_found',
      severity: 'info',
      headline: 'No primary price detected on this page',
      summary: 'Open a specific product, room, or flight offer page showing a price, then run PriceLens again.',
      currency: null,
      baselineTotal: null,
      lowestTotal: null,
      maxSavings: 0,
      maxSavingsPct: 0,
      winningProfileId: null,
      primaryFactor: null,
      noiseControl: { evaluated: false, consistent: null, spread: null },
      findings: [],
      probes
    };
  }

  const baseCurr = baseline.extraction.currency || 'USD';
  const baseTotal = baseline.extraction.totalPrice;
  const baseHeadline = baseline.extraction.basePrice;
  const baseFees = round2((baseline.extraction.fees || 0) + (baseline.extraction.shipping || 0));

  const comparisonProbes = probes.filter((p) => p.profileId !== 'baseline');
  const okComparisons = comparisonProbes.filter((p) => p.extraction?.status === 'ok');

  if (okComparisons.length === 0) {
    const isChallenge = challengeProbes.length > 0;
    return {
      verdict: isChallenge ? 'challenge_required' : 'probe_failed',
      severity: 'warn',
      headline: isChallenge
        ? 'Site presented a human-verification gate on clean probes'
        : 'Clean probes could not extract a comparable price',
      summary: isChallenge
        ? 'PriceLens never bypasses CAPTCHAs or anti-bot checks. You can open a clean window manually to verify.'
        : 'The site may require interactive step selection before showing a price.',
      currency: baseCurr,
      baselineTotal: baseTotal,
      lowestTotal: baseTotal,
      maxSavings: 0,
      maxSavingsPct: 0,
      winningProfileId: null,
      primaryFactor: null,
      noiseControl: { evaluated: false, consistent: null, spread: null },
      findings: [],
      probes
    };
  }

  // Check currency consistency across comparable probes
  const sameCurrencyComparisons = okComparisons.filter((p) => (p.extraction.currency || 'USD') === baseCurr);
  const currencyMismatches = okComparisons.filter((p) => (p.extraction.currency || 'USD') !== baseCurr);

  // Noise / A/B control check between clean_1 and clean_2
  const noiseControl = {
    evaluated: false,
    consistent: null,
    spread: null
  };

  if (
    clean1?.extraction?.status === 'ok' &&
    clean2?.extraction?.status === 'ok' &&
    clean1.extraction.currency === clean2.extraction.currency
  ) {
    noiseControl.evaluated = true;
    noiseControl.spread = round2(Math.abs(clean1.extraction.totalPrice - clean2.extraction.totalPrice));
    noiseControl.consistent = withinTolerance(
      clean1.extraction.totalPrice,
      clean2.extraction.totalPrice,
      absTolerance,
      pctTolerance
    );
  }

  if (noiseControl.evaluated && !noiseControl.consistent) {
    return {
      verdict: 'inconclusive_noise',
      severity: 'warn',
      headline: 'Inconclusive: live A/B test or inventory jitter detected',
      summary: `Two identical clean guest sessions returned different prices (${baseCurr} ${clean1.extraction.totalPrice.toFixed(2)} vs ${baseCurr} ${clean2.extraction.totalPrice.toFixed(2)}, spread ${baseCurr} ${noiseControl.spread.toFixed(2)}). Cannot attribute the difference to surveillance profiling.`,
      currency: baseCurr,
      baselineTotal: baseTotal,
      lowestTotal: Math.min(...sameCurrencyComparisons.map((p) => p.extraction.totalPrice), baseTotal),
      maxSavings: 0,
      maxSavingsPct: 0,
      winningProfileId: null,
      primaryFactor: 'ab_or_inventory_noise',
      noiseControl,
      findings: [
        {
          type: 'noise_detected',
          message: `Clean control pair disagreed by ${baseCurr} ${noiseControl.spread.toFixed(2)}.`
        }
      ],
      probes
    };
  }

  if (sameCurrencyComparisons.length === 0 && currencyMismatches.length > 0) {
    return {
      verdict: 'currency_changed',
      severity: 'info',
      headline: 'Clean probe switched currency',
      summary: `Your session showed ${baseCurr}, while clean probes returned ${currencyMismatches.map((p) => p.extraction.currency).join(', ')}. Direct subtraction skipped to avoid FX distortion.`,
      currency: baseCurr,
      baselineTotal: baseTotal,
      lowestTotal: baseTotal,
      maxSavings: 0,
      maxSavingsPct: 0,
      winningProfileId: null,
      primaryFactor: 'currency_switch',
      noiseControl,
      findings: [],
      probes
    };
  }

  // Evaluate each same-currency comparison probe against baseline
  const findings = [];
  let cheapestProbe = baseline;

  for (const probe of sameCurrencyComparisons) {
    const total = probe.extraction.totalPrice;
    const headline = probe.extraction.basePrice;
    const fees = round2((probe.extraction.fees || 0) + (probe.extraction.shipping || 0));
    const delta = round2(baseTotal - total); // Positive means user is being overcharged
    const pct = baseTotal > 0 ? round2((delta / baseTotal) * 100) : 0;

    if (total < cheapestProbe.extraction.totalPrice) {
      cheapestProbe = probe;
    }

    if (!withinTolerance(baseTotal, total, absTolerance, pctTolerance)) {
      const hiddenFeeOnly =
        withinTolerance(baseHeadline, headline, absTolerance, pctTolerance) &&
        !withinTolerance(baseFees, fees, absTolerance, pctTolerance);

      findings.push({
        profileId: probe.profileId,
        label: probe.label,
        factor: hiddenFeeOnly ? 'hidden_fees' : probe.factor,
        delta,
        pct,
        hiddenFeeOnly,
        baselineTotal: baseTotal,
        probeTotal: total,
        baselineFees: baseFees,
        probeFees: fees,
        direction: delta > 0 ? 'overcharged' : 'cheaper_for_user'
      });
    }
  }

  const lowestTotal = cheapestProbe.extraction.totalPrice;
  const maxSavings = round2(Math.max(0, baseTotal - lowestTotal));
  const maxSavingsPct = baseTotal > 0 ? round2((maxSavings / baseTotal) * 100) : 0;

  if (maxSavings > absTolerance && !withinTolerance(baseTotal, lowestTotal, absTolerance, pctTolerance)) {
    // Identify cleanest root cause: prefer clean_1/clean_2 if they already captured the full savings,
    // otherwise attribute to the specific signal (device_swap, referrer_swap, geo_proxy) that unlocked the lowest price.
    const overchargeFindings = findings.filter((f) => f.direction === 'overcharged');
    const cleanOvercharge = overchargeFindings.find(
      (f) => (f.profileId === 'clean_1' || f.profileId === 'clean_2') && withinTolerance(f.probeTotal, lowestTotal, absTolerance, pctTolerance)
    );
    const winningFinding =
      cleanOvercharge ||
      overchargeFindings.find((f) => f.profileId === cheapestProbe.profileId) ||
      overchargeFindings[0];

    const factorLabels = {
      cookies_or_account: 'cookies / logged-in session',
      noise_control: 'cookies / logged-in session',
      device_or_os: 'device / OS profile',
      referrer_channel: 'direct visit vs. comparison referrer',
      hidden_fees: 'targeted hidden fees / drip pricing',
      geo_location: 'network / geographic location'
    };

    const factorText = factorLabels[winningFinding.factor] || winningFinding.factor;
    const controlNote = noiseControl.evaluated
      ? ' Verified across 2 independent clean sessions.'
      : '';

    const headline = winningFinding.hiddenFeeOnly
      ? `Hidden fee markup detected: +${baseCurr} ${maxSavings.toFixed(2)} (+${maxSavingsPct}%)`
      : `Surveillance pricing detected: +${baseCurr} ${maxSavings.toFixed(2)} (+${maxSavingsPct}%)`;

    return {
      verdict: 'surveillance_pricing_detected',
      severity: 'alert',
      headline,
      summary: `Your session is ${baseCurr} ${maxSavings.toFixed(2)} higher than ${cheapestProbe.label} (${baseCurr} ${lowestTotal.toFixed(2)} vs ${baseCurr} ${baseTotal.toFixed(2)}), driven by ${factorText}.${controlNote}`,
      currency: baseCurr,
      baselineTotal: baseTotal,
      lowestTotal,
      maxSavings,
      maxSavingsPct,
      winningProfileId: cleanOvercharge ? 'clean_1' : cheapestProbe.profileId,
      primaryFactor: winningFinding.factor,
      noiseControl,
      findings,
      challengeProbesCount: challengeProbes.length,
      probes
    };
  }

  // Check if user's own session is actually getting a real loyalty/member discount
  const userCheaperFindings = findings.filter((f) => f.direction === 'cheaper_for_user');
  if (userCheaperFindings.length > 0) {
    const cleanRef =
      userCheaperFindings.find((f) => f.profileId === 'clean_1') || userCheaperFindings[0];
    const discount = round2(Math.abs(cleanRef.delta));
    const discountPct = cleanRef.probeTotal > 0 ? round2((discount / cleanRef.probeTotal) * 100) : 0;
    return {
      verdict: 'loyalty_discount_detected',
      severity: 'good',
      headline: `Your session is cheaper by ${baseCurr} ${discount.toFixed(2)} (-${discountPct}%)`,
      summary: `Your current session (${baseCurr} ${baseTotal.toFixed(2)}) beat ${cleanRef.label} (${baseCurr} ${cleanRef.probeTotal.toFixed(2)}). Keep your current session for checkout.`,
      currency: baseCurr,
      baselineTotal: baseTotal,
      lowestTotal: baseTotal,
      maxSavings: 0,
      maxSavingsPct: 0,
      winningProfileId: 'baseline',
      primaryFactor: 'loyalty_discount',
      noiseControl,
      findings,
      challengeProbesCount: challengeProbes.length,
      probes
    };
  }

  return {
    verdict: 'fair_pricing',
    severity: 'good',
    headline: `Consistent price across all contexts (${baseCurr} ${baseTotal.toFixed(2)})`,
    summary: `No price discrimination detected across ${sameCurrencyComparisons.length} clean & varied browser contexts.${challengeProbes.length > 0 ? ` (${challengeProbes.length} probe hit a verification gate.)` : ''}`,
    currency: baseCurr,
    baselineTotal: baseTotal,
    lowestTotal: baseTotal,
    maxSavings: 0,
    maxSavingsPct: 0,
    winningProfileId: 'baseline',
    primaryFactor: 'none',
    noiseControl,
    findings,
    challengeProbesCount: challengeProbes.length,
    probes
  };
}
