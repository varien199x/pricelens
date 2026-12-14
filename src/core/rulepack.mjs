// Community-extensible site selector rulepacks for major travel & retail platforms.
// Each rule is optional: PriceLens always falls back to JSON-LD, OpenGraph, and
// site-agnostic DOM heuristics, and pairs every number with a visual screenshot.

export const SITE_RULEPACK = [
  {
    id: 'amazon',
    hostPattern: /(^|\.)amazon\.[a-z.]+$/i,
    baseSelectors: [
      '#corePriceDisplay_desktop_feature_div .a-price .a-offscreen',
      '#corePrice_feature_div .a-price .a-offscreen',
      '#priceblock_ourprice',
      '#priceblock_dealprice',
      '.apexPriceToPay .a-offscreen'
    ],
    feeSelectors: [
      '#mir-layout-DELIVERY_BLOCK-slot-PRIMARY_DELIVERY_MESSAGE_LARGE',
      '#ourprice_shippingmessage'
    ],
    ctaSelectors: ['#add-to-cart-button', '#buy-now-button'],
    titleSelectors: ['#productTitle']
  },
  {
    id: 'booking',
    hostPattern: /(^|\.)booking\.com$/i,
    baseSelectors: [
      '[data-testid="price-and-discounted-price"]',
      '.prco-valign-middle-helper',
      '.bui-price-display__value'
    ],
    feeSelectors: [
      '[data-testid="taxes-and-charges"]',
      '.prd-taxes-and-fees-under-price'
    ],
    ctaSelectors: ['[data-testid="availability-cta-btn"]', '.js-reservation-button'],
    titleSelectors: ['h2.pp-header__title', 'h1']
  },
  {
    id: 'expedia',
    hostPattern: /(^|\.)(expedia|hotels|vrbo|orbitz|travelocity)\.com$/i,
    baseSelectors: [
      '[data-test-id="price-summary-message-line"]',
      '[data-stid="content-hotel-lead-price"]',
      '[data-test-id="listing-price-dollars"]'
    ],
    feeSelectors: [
      '[data-stid="price-summary-total"]',
      '[data-test-id="price-summary-taxes-fees"]'
    ],
    ctaSelectors: ['[data-stid="submit-hotel-reserve"]', 'button[type="submit"]'],
    titleSelectors: ['h1']
  },
  {
    id: 'airbnb',
    hostPattern: /(^|\.)airbnb\.[a-z.]+$/i,
    baseSelectors: [
      '[data-testid="book-it-default"] span._1y74zjx',
      '[data-testid="book-it-default"] span._tyxjp1',
      'div[data-section-id="BOOK_IT_SIDEBAR"] span'
    ],
    feeSelectors: [
      '[data-testid="book-it-default"] [data-testid="price-item-total"]'
    ],
    ctaSelectors: ['[data-testid="homes-pdp-cta-btn"]'],
    titleSelectors: ['h1']
  },
  {
    id: 'walmart',
    hostPattern: /(^|\.)walmart\.com$/i,
    baseSelectors: ['[itemprop="price"]', '[data-testid="price-wrap"] span'],
    feeSelectors: ['[data-testid="fulfillment-shipping-fee"]'],
    ctaSelectors: ['[data-automation-id="atc"]'],
    titleSelectors: ['h1[itemprop="name"]', 'h1']
  },
  {
    id: 'target',
    hostPattern: /(^|\.)target\.com$/i,
    baseSelectors: ['[data-test="product-price"]'],
    feeSelectors: ['[data-test="shipping-fee"]'],
    ctaSelectors: ['[data-test="shippingButton"]', '[data-test="orderPickupButton"]'],
    titleSelectors: ['[data-test="product-title"]', 'h1']
  },
  {
    id: 'google-flights',
    hostPattern: /(^|\.)google\.[a-z.]+\/travel\/flights/i,
    baseSelectors: ['[data-gs] span[role="text"]', '.YMlIz.FpEdX span'],
    feeSelectors: [],
    ctaSelectors: ['button[aria-label*="Select"]'],
    titleSelectors: ['h1']
  },
  {
    id: 'pricelens-fixture',
    hostPattern: /^(localhost|127\.0\.0\.1)$/i,
    baseSelectors: ['[data-pl-price="base"]', '[data-price-role="base"]'],
    feeSelectors: ['[data-pl-price="fee"]', '[data-price-role="fee"]'],
    shippingSelectors: ['[data-pl-price="shipping"]', '[data-price-role="shipping"]'],
    totalSelectors: ['[data-pl-price="total"]', '[data-price-role="total"]'],
    ctaSelectors: ['[data-pl-cta]', 'button.buy-now', 'button.book-now'],
    titleSelectors: ['h1']
  }
];

export function matchSiteRule(urlString) {
  try {
    const parsed = new URL(urlString);
    const hostAndPath = `${parsed.hostname}${parsed.pathname}`;
    for (const rule of SITE_RULEPACK) {
      if (rule.hostPattern.test(parsed.hostname) || rule.hostPattern.test(hostAndPath)) {
        return rule;
      }
    }
  } catch {
    return null;
  }
  return null;
}
