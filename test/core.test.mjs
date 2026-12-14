import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeNumericAmount,
  parsePricesFromText,
  detectChallenge,
  extractStructuredJsonLd,
  resolveFinalExtraction
} from '../src/core/price-extractor.mjs';
import { analyzePriceDiff, PROBE_PROFILES } from '../src/core/diff-analyzer.mjs';
import { scrubUrl, scrubPiiText, buildEvidenceReceipt, sha256Hex } from '../src/core/receipt-builder.mjs';

test('currency and numeric normalization handles US, EU, GBP, and mixed formatting', () => {
  assert.equal(normalizeNumericAmount('189.00'), 189);
  assert.equal(normalizeNumericAmount('1,249.50'), 1249.5);
  assert.equal(normalizeNumericAmount('1.249,50'), 1249.5);
  assert.equal(normalizeNumericAmount('95,99'), 95.99);

  const parsed = parsePricesFromText('Now €1.249,50 (was €1.499,00)');
  assert.equal(parsed.length, 2);
  assert.deepEqual({ amount: parsed[0].amount, currency: parsed[0].currency }, { amount: 1249.5, currency: 'EUR' });

  const cad = parsePricesFromText('Total CA$ 312.40');
  assert.equal(cad[0].currency, 'CAD');
  assert.equal(cad[0].amount, 312.4);
});

test('structured JSON-LD extraction finds nested Offer prices', () => {
  const offers = extractStructuredJsonLd([
    JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'Product',
      name: 'Direct Flight NYC-LAX',
      offers: { '@type': 'Offer', price: '284.50', priceCurrency: 'USD' }
    })
  ]);
  assert.equal(offers.length, 1);
  assert.equal(offers[0].amount, 284.5);
  assert.equal(offers[0].currency, 'USD');
});

test('DOM heuristic skips strikethrough prices, penalizes monthly installments, and adds fees', () => {
  const res = resolveFinalExtraction({
    title: 'Grand Hotel Suite',
    url: 'https://example-hotel.test/room/1',
    bodyTextSample: 'Grand Hotel Suite $199 per night plus $34 resort fee',
    heuristicCandidates: [
      { text: '$299.00', contextText: 'Was $299.00', fontSize: 28, isStrikethrough: true, nearCta: true, inMainViewport: true },
      { text: '$25/mo', contextText: 'Or $25/mo with financing', fontSize: 18, isStrikethrough: false, nearCta: true, inMainViewport: true },
      { text: '$199.00', contextText: 'Nightly rate $199.00', fontSize: 26, isStrikethrough: false, nearCta: true, inMainViewport: true }
    ],
    feeCandidates: [{ text: 'Resort fee: $34.00', contextText: 'Resort fee: $34.00' }]
  });

  assert.equal(res.status, 'ok');
  assert.equal(res.basePrice, 199);
  assert.equal(res.fees, 34);
  assert.equal(res.totalPrice, 233);
  assert.equal(res.extractionSource, 'dom-heuristic');
});

test('challenge detector flags CAPTCHA gates without false-triggering normal product pages', () => {
  const gate = detectChallenge({
    title: 'Just a moment...',
    bodyText: 'Verify you are human before continuing.',
    statusCode: 200
  });
  assert.equal(gate.isChallenge, true);

  const normal = detectChallenge({
    title: 'Noise Cancelling Headphones',
    bodyText: 'Great sound quality. '.repeat(250) + 'Protected by captcha on account signup.',
    statusCode: 200
  });
  assert.equal(normal.isChallenge, false);
});

function mkProbe(profileKey, basePrice, fees = 0, currency = 'USD', status = 'ok') {
  const profile = PROBE_PROFILES[profileKey];
  return {
    profileId: profile.id,
    label: profile.label,
    factor: profile.factor,
    context: { stripCookies: Boolean(profile.stripCookies), isMobile: Boolean(profile.isMobile), referrer: profile.referrer || null },
    extraction:
      status === 'ok'
        ? {
            status: 'ok',
            currency,
            basePrice,
            fees,
            shipping: 0,
            totalPrice: basePrice + fees,
            extractionSource: 'rulepack:test'
          }
        : { status, challengeReason: 'Verify you are human', currency: null, basePrice: null, fees: 0, shipping: 0, totalPrice: null }
  };
}

test('diff analyzer detects cookie surveillance pricing when paired clean controls agree', () => {
  const analysis = analyzePriceDiff([
    mkProbe('baseline', 249),
    mkProbe('clean_1', 189),
    mkProbe('clean_2', 189),
    mkProbe('device_swap', 189),
    mkProbe('referrer_swap', 189)
  ]);
  assert.equal(analysis.verdict, 'surveillance_pricing_detected');
  assert.equal(analysis.maxSavings, 60);
  assert.equal(analysis.primaryFactor, 'cookies_or_account');
  assert.equal(analysis.winningProfileId, 'clean_1');
  assert.equal(analysis.noiseControl.consistent, true);
});

test('diff analyzer flags inconclusive_noise when Clean #1 and Clean #2 disagree (A/B guard)', () => {
  const analysis = analyzePriceDiff([
    mkProbe('baseline', 249),
    mkProbe('clean_1', 185),
    mkProbe('clean_2', 214),
    mkProbe('device_swap', 190)
  ]);
  assert.equal(analysis.verdict, 'inconclusive_noise');
  assert.equal(analysis.noiseControl.evaluated, true);
  assert.equal(analysis.noiseControl.consistent, false);
  assert.equal(analysis.noiseControl.spread, 29);
});

test('diff analyzer catches hidden-fee drip pricing when headline base prices are equal', () => {
  const analysis = analyzePriceDiff([
    mkProbe('baseline', 149, 38),
    mkProbe('clean_1', 149, 0),
    mkProbe('clean_2', 149, 0)
  ]);
  assert.equal(analysis.verdict, 'surveillance_pricing_detected');
  assert.equal(analysis.primaryFactor, 'hidden_fees');
  assert.equal(analysis.maxSavings, 38);
});

test('diff analyzer detects device/OS markup, referrer discounts, loyalty discounts, currency switch, and fair pricing', () => {
  const device = analyzePriceDiff([
    mkProbe('baseline', 319),
    mkProbe('clean_1', 319),
    mkProbe('clean_2', 319),
    mkProbe('device_swap', 269)
  ]);
  assert.equal(device.verdict, 'surveillance_pricing_detected');
  assert.equal(device.primaryFactor, 'device_or_os');
  assert.equal(device.winningProfileId, 'device_swap');

  const ref = analyzePriceDiff([
    mkProbe('baseline', 199),
    mkProbe('clean_1', 199),
    mkProbe('clean_2', 199),
    mkProbe('referrer_swap', 159)
  ]);
  assert.equal(ref.verdict, 'surveillance_pricing_detected');
  assert.equal(ref.primaryFactor, 'referrer_channel');
  assert.equal(ref.winningProfileId, 'referrer_swap');

  const loyalty = analyzePriceDiff([
    mkProbe('baseline', 160),
    mkProbe('clean_1', 195),
    mkProbe('clean_2', 195)
  ]);
  assert.equal(loyalty.verdict, 'loyalty_discount_detected');
  assert.equal(loyalty.winningProfileId, 'baseline');

  const curr = analyzePriceDiff([
    mkProbe('baseline', 199, 0, 'USD'),
    mkProbe('clean_1', 180, 0, 'EUR')
  ]);
  assert.equal(curr.verdict, 'currency_changed');

  const fair = analyzePriceDiff([
    mkProbe('baseline', 129),
    mkProbe('clean_1', 129),
    mkProbe('clean_2', 129),
    mkProbe('device_swap', 129),
    mkProbe('referrer_swap', 129)
  ]);
  assert.equal(fair.verdict, 'fair_pricing');
});

test('PII scrubber and receipt builder redact trackers, emails, names, and verify SHA-256 integrity', async () => {
  const { cleanUrl, removedParams } = scrubUrl(
    'https://shop.example/hotel/42?nights=2&utm_source=email&fbclid=secret99&token=abc123456'
  );
  assert.equal(cleanUrl, 'https://shop.example/hotel/42?nights=2');
  assert.deepEqual(removedParams.sort(), ['fbclid', 'token', 'utm_source']);

  const scrubbed = scrubPiiText('Welcome back, Jane Doe! Contact jane.doe@example.com or 555-234-5678.');
  assert.ok(!scrubbed.includes('Jane Doe'));
  assert.ok(!scrubbed.includes('jane.doe@example.com'));
  assert.ok(!scrubbed.includes('555-234-5678'));
  assert.ok(scrubbed.includes('[REDACTED_NAME]'));
  assert.ok(scrubbed.includes('[REDACTED_EMAIL]'));
  assert.ok(scrubbed.includes('[REDACTED_PHONE]'));

  const analysis = analyzePriceDiff([
    mkProbe('baseline', 249),
    mkProbe('clean_1', 189),
    mkProbe('clean_2', 189)
  ]);
  const receipt = await buildEvidenceReceipt(analysis, {
    url: 'https://shop.example/room?utm_source=tracker&room=king',
    title: 'Welcome back, Jane Doe — King Room (jane@example.com)'
  });

  assert.ok(!receipt.json.includes('utm_source'));
  assert.ok(!receipt.json.includes('jane@example.com'));
  assert.ok(!receipt.html.includes('Jane Doe'));

  const parsed = JSON.parse(receipt.json);
  const recomputed = await sha256Hex(JSON.stringify(parsed.payload, null, 2));
  assert.equal(parsed.integrity.payloadSha256, receipt.sha256);
  assert.equal(recomputed, receipt.sha256);
});
