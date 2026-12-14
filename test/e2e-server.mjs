import http from 'node:http';

// Local realistic multi-scenario surveillance-pricing storefront for E2E verification.
// Records every incoming HTTP request's headers so tests can assert exact isolation
// (zero Cookie leaks, exact User-Agent / Sec-CH-UA-Mobile / Referer headers).

export function startSurveillanceTestServer() {
  const requestLog = [];
  let abCounter = 0;

  function renderPage({ title, basePrice, fee = 0, feeLabel = 'Service & Resort Fee', mode = 'rulepack', banner = '', extraText = '' }) {
    const total = (basePrice + fee).toFixed(2);
    const jsonLdBlock =
      mode === 'json-ld'
        ? `<script type="application/ld+json">${JSON.stringify({
            '@context': 'https://schema.org',
            '@type': 'Offer',
            name: title,
            price: basePrice.toFixed(2),
            priceCurrency: 'USD'
          })}</script>`
        : '';

    const priceMarkup =
      mode === 'heuristic'
        ? `
          <div class="price-box">
            <div class="was"><del>$429.00</del></div>
            <div class="main-price" style="font-size:34px;font-weight:700;">$${basePrice.toFixed(2)}</div>
            <div class="financing" style="font-size:13px;">Or $24/mo with 12-month financing</div>
            ${fee > 0 ? `<div class="fee-line">Resort fee: $${fee.toFixed(2)}</div>` : ''}
            <button class="book-now" type="button">Book Now</button>
          </div>`
        : mode === 'json-ld'
          ? `
          <div class="price-box">
            <div class="main-price" style="font-size:32px;font-weight:700;">$${basePrice.toFixed(2)}</div>
            <button class="book-now" type="button">Reserve Room</button>
          </div>`
          : `
          <div class="price-box">
            <div class="label">Nightly Rate</div>
            <div data-pl-price="base" style="font-size:32px;font-weight:700;">$${basePrice.toFixed(2)}</div>
            ${fee > 0 ? `<div data-pl-price="fee" data-pl-label="${feeLabel}">+${feeLabel}: $${fee.toFixed(2)}</div>` : ''}
            <div data-pl-price="total" style="margin-top:8px;font-size:18px;font-weight:600;">Total: $${total}</div>
            <button data-pl-cta="true" class="book-now" type="button">Book Now</button>
          </div>`;

    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${title}</title>
  ${jsonLdBlock}
  <style>
    body { font-family: system-ui, sans-serif; margin: 32px; background: #f8fafc; color: #0f172a; }
    .card { max-width: 560px; background: #fff; border: 1px solid #cbd5e1; border-radius: 10px; padding: 24px; }
    .banner { font-size: 12px; color: #475569; margin-bottom: 12px; }
    .price-box { margin-top: 16px; padding: 16px; background: #f1f5f9; border-radius: 8px; }
    .book-now { margin-top: 12px; padding: 10px 18px; background: #0284c7; color: #fff; border: none; border-radius: 6px; font-weight: 600; }
  </style>
</head>
<body>
  <div class="card">
    <div class="banner">${banner}</div>
    <h1>${title}</h1>
    <p>${extraText}</p>
    ${priceMarkup}
  </div>
</body>
</html>`;
  }

  const server = http.createServer((req, res) => {
    const parsed = new URL(req.url, 'http://127.0.0.1');
    const pathname = parsed.pathname;
    const cookieHeader = req.headers.cookie || '';
    const ua = req.headers['user-agent'] || '';
    const secMobile = req.headers['sec-ch-ua-mobile'] || '';
    const referer = req.headers.referer || '';

    const isReturningMember = /member_tier=returning_high_intent/i.test(cookieHeader);
    const isMobileUa = /Android|Mobile|iPhone/i.test(ua) || secMobile === '?1';
    const isComparisonReferrer = /google\.com\/shopping/i.test(referer);

    requestLog.push({
      ts: Date.now(),
      pathname,
      cookie: cookieHeader,
      userAgent: ua,
      secMobile,
      referer,
      isReturningMember,
      isMobileUa,
      isComparisonReferrer
    });

    const headers = {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store'
    };

    if (pathname === '/scenario/cookie-markup') {
      // Deliberately emit Set-Cookie on guest requests to verify PriceLens strips Set-Cookie
      // on clean probes and NEVER overwrites or logs out the user's real session.
      if (!isReturningMember) {
        headers['Set-Cookie'] = 'member_tier=guest_overwritten; Path=/';
      }
      const price = isReturningMember ? 249 : 189;
      res.writeHead(200, headers);
      res.end(
        renderPage({
          title: 'Nonstop Flight JFK -> LAX',
          basePrice: price,
          banner: isReturningMember ? 'Welcome back, Jane Doe (jane.doe@example.com)' : 'Guest Session'
        })
      );
      return;
    }

    if (pathname === '/scenario/apple-device-tax') {
      const price = isMobileUa ? 269 : 319;
      res.writeHead(200, headers);
      res.end(
        renderPage({
          title: 'Oceanfront King Suite — 1 Night',
          basePrice: price,
          mode: 'heuristic',
          banner: isMobileUa ? 'Mobile Web Rate' : 'Desktop Web Rate'
        })
      );
      return;
    }

    if (pathname === '/scenario/referrer-discount') {
      const price = isComparisonReferrer ? 159 : 199;
      res.writeHead(200, headers);
      res.end(
        renderPage({
          title: 'Midsize SUV Car Rental — 3 Days',
          basePrice: price,
          mode: 'json-ld',
          banner: isComparisonReferrer ? 'Comparison Partner Rate' : 'Direct Web Rate'
        })
      );
      return;
    }

    if (pathname === '/scenario/hidden-fees') {
      const fee = isReturningMember ? 38 : 0;
      res.writeHead(200, headers);
      res.end(
        renderPage({
          title: 'Downtown Boutique Hotel',
          basePrice: 149,
          fee,
          feeLabel: 'Dynamic Platform & Resort Fee',
          banner: isReturningMember ? 'Returning Member Session' : 'Clean Guest Session'
        })
      );
      return;
    }

    if (pathname === '/scenario/ab-noise') {
      // Returning member sees $230; clean requests alternate $185 / $214 so clean_1 vs clean_2 disagree.
      let price = 230;
      if (!isReturningMember) {
        abCounter++;
        price = abCounter % 2 === 1 ? 185 : 214;
      }
      res.writeHead(200, headers);
      res.end(
        renderPage({
          title: 'Live Inventory Fare Bucket Test',
          basePrice: price,
          banner: 'Dynamic inventory test'
        })
      );
      return;
    }

    if (pathname === '/scenario/captcha-gate') {
      if (!isReturningMember) {
        res.writeHead(200, headers);
        res.end(`<!doctype html><html><head><title>Just a moment...</title></head><body>
          <div data-pl-challenge="true"><h1>Verify you are human</h1><p>Please complete the security check to continue.</p></div>
        </body></html>`);
        return;
      }
      res.writeHead(200, headers);
      res.end(
        renderPage({
          title: 'Protected Event Tickets',
          basePrice: 210,
          banner: 'Verified session'
        })
      );
      return;
    }

    if (pathname === '/scenario/fair-price') {
      res.writeHead(200, headers);
      res.end(
        renderPage({
          title: 'USB-C Mechanical Keyboard',
          basePrice: 129,
          banner: 'Consistent pricing across all visitors'
        })
      );
      return;
    }

    if (pathname === '/scenario/loyalty-discount') {
      const price = isReturningMember ? 160 : 195;
      res.writeHead(200, headers);
      res.end(
        renderPage({
          title: 'Member Rewards Hotel Room',
          basePrice: price,
          banner: isReturningMember ? 'Member Discount Applied' : 'Standard Public Rate'
        })
      );
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        server,
        port,
        baseUrl: `http://127.0.0.1:${port}`,
        requestLog,
        clearLog: () => {
          requestLog.length = 0;
          abCounter = 0;
        },
        close: () => new Promise((r) => server.close(r))
      });
    });
  });
}
