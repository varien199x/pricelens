const scanBtn = document.getElementById('scanBtn');
const optControl = document.getElementById('optControl');
const optDevice = document.getElementById('optDevice');
const optReferrer = document.getElementById('optReferrer');
const statusBox = document.getElementById('statusBox');
const resultsArea = document.getElementById('resultsArea');
const emptyState = document.getElementById('emptyState');
const verdictCard = document.getElementById('verdictCard');
const verdictTag = document.getElementById('verdictTag');
const controlBadge = document.getElementById('controlBadge');
const verdictHeadline = document.getElementById('verdictHeadline');
const verdictSummary = document.getElementById('verdictSummary');
const actionRow = document.getElementById('actionRow');
const openCheaperBtn = document.getElementById('openCheaperBtn');
const probeRows = document.getElementById('probeRows');
const exportHtmlBtn = document.getElementById('exportHtmlBtn');
const exportJsonBtn = document.getElementById('exportJsonBtn');
const exportNote = document.getElementById('exportNote');
const lightbox = document.getElementById('lightbox');
const lightboxTitle = document.getElementById('lightboxTitle');
const lightboxImg = document.getElementById('lightboxImg');
const lightboxClose = document.getElementById('lightboxClose');

let currentResult = null;
let activeTabId = null;

function formatMoney(amount, currency) {
  if (amount === null || amount === undefined) return '—';
  const sym = currency === 'USD' ? '$' : currency === 'EUR' ? '€' : currency === 'GBP' ? '£' : `${currency || ''} `;
  return `${sym}${Number(amount).toFixed(2)}`;
}

function setStatus(message, isError = false) {
  if (!message) {
    statusBox.classList.add('hidden');
    statusBox.classList.remove('error');
    statusBox.textContent = '';
    return;
  }
  statusBox.textContent = message;
  statusBox.classList.toggle('error', isError);
  statusBox.classList.remove('hidden');
}

function renderResult(result) {
  currentResult = result;
  const analysis = result.analysis;
  emptyState.classList.add('hidden');
  resultsArea.classList.remove('hidden');

  verdictCard.className = `verdict-card ${analysis.severity || 'info'}`;
  const tagMap = {
    surveillance_pricing_detected: 'MARKUP DETECTED',
    loyalty_discount_detected: 'YOUR SESSION WINS',
    fair_pricing: 'FAIR PRICING',
    inconclusive_noise: 'A/B OR INVENTORY NOISE',
    challenge_required: 'VERIFICATION GATE',
    currency_changed: 'CURRENCY SWITCHED',
    no_price_found: 'NO PRICE FOUND'
  };
  verdictTag.textContent = tagMap[analysis.verdict] || analysis.verdict;

  if (analysis.noiseControl?.evaluated) {
    controlBadge.textContent = analysis.noiseControl.consistent
      ? 'Control pair matched'
      : `Control spread: ${formatMoney(analysis.noiseControl.spread, analysis.currency)}`;
  } else {
    controlBadge.textContent = '';
  }

  verdictHeadline.textContent = analysis.headline;
  verdictSummary.textContent = analysis.summary;

  if (
    analysis.verdict === 'surveillance_pricing_detected' &&
    analysis.winningProfileId &&
    analysis.winningProfileId !== 'baseline'
  ) {
    const winProbe = analysis.probes.find((p) => p.profileId === analysis.winningProfileId);
    openCheaperBtn.textContent = `Open ${winProbe?.label || 'Clean Context'} (Save ${formatMoney(analysis.maxSavings, analysis.currency)})`;
    actionRow.classList.remove('hidden');
  } else {
    actionRow.classList.add('hidden');
  }

  probeRows.replaceChildren();
  const baseTotal = analysis.baselineTotal;

  for (const probe of analysis.probes || []) {
    const tr = document.createElement('tr');
    if (probe.profileId === analysis.winningProfileId && analysis.verdict === 'surveillance_pricing_detected') {
      tr.classList.add('row-win');
    }

    const tdName = document.createElement('td');
    const titleEl = document.createElement('div');
    titleEl.textContent = probe.label;
    tdName.appendChild(titleEl);

    const sub = document.createElement('div');
    sub.className = 'row-sub';
    const ex = probe.extraction || {};
    const metaSpan = document.createElement('span');
    metaSpan.textContent =
      ex.status === 'ok' ? ex.extractionSource : ex.status === 'challenge_required' ? 'CAPTCHA gate' : ex.status || 'error';
    sub.appendChild(metaSpan);

    if (probe.screenshotDataUrl) {
      const shotBtn = document.createElement('button');
      shotBtn.type = 'button';
      shotBtn.className = 'shot-link';
      shotBtn.textContent = 'View capture';
      shotBtn.addEventListener('click', () => {
        lightboxTitle.textContent = `${probe.label} — ${formatMoney(ex.totalPrice, ex.currency)}`;
        lightboxImg.src = probe.screenshotDataUrl;
        lightbox.classList.remove('hidden');
      });
      sub.appendChild(shotBtn);
    }
    tdName.appendChild(sub);

    const tdBase = document.createElement('td');
    tdBase.className = 'num';
    tdBase.textContent = ex.status === 'ok' ? formatMoney(ex.basePrice, ex.currency) : '—';

    const tdFees = document.createElement('td');
    tdFees.className = 'num';
    const feesSum = (ex.fees || 0) + (ex.shipping || 0);
    tdFees.textContent = ex.status === 'ok' ? formatMoney(feesSum, ex.currency) : '—';

    const tdTotal = document.createElement('td');
    tdTotal.className = 'num total-cell';
    if (ex.status === 'ok') {
      tdTotal.textContent = formatMoney(ex.totalPrice, ex.currency);
      if (probe.profileId !== 'baseline' && baseTotal !== null && ex.currency === analysis.currency) {
        const diff = ex.totalPrice - baseTotal;
        if (Math.abs(diff) > 0.05) {
          const chip = document.createElement('span');
          chip.className = `delta-chip ${diff < 0 ? 'delta-save' : 'delta-high'}`;
          chip.textContent = `${diff < 0 ? '-' : '+'}${formatMoney(Math.abs(diff), ex.currency)}`;
          tdTotal.appendChild(chip);
        }
      }
    } else {
      tdTotal.textContent = ex.status === 'challenge_required' ? 'Gate' : '—';
    }

    tr.append(tdName, tdBase, tdFees, tdTotal);
    probeRows.appendChild(tr);
  }
}

function downloadTextFile(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

scanBtn.addEventListener('click', async () => {
  scanBtn.disabled = true;
  exportNote.textContent = '';
  setStatus('Running simultaneous clean, control, device, and referrer probes...');
  try {
    const resp = await chrome.runtime.sendMessage({
      type: 'RUN_DIFF',
      tabId: activeTabId,
      options: {
        includeControlPair: optControl.checked,
        includeDeviceSwap: optDevice.checked,
        includeReferrerSwap: optReferrer.checked
      }
    });
    if (!resp?.ok) {
      throw new Error(resp?.error || 'Scan failed');
    }
    setStatus('');
    renderResult(resp.result);
  } catch (err) {
    setStatus(err?.message || String(err), true);
  } finally {
    scanBtn.disabled = false;
  }
});

openCheaperBtn.addEventListener('click', async () => {
  if (!currentResult?.analysis?.winningProfileId) return;
  const resp = await chrome.runtime.sendMessage({
    type: 'OPEN_WINNING_CONTEXT',
    url: currentResult.url,
    profileId: currentResult.analysis.winningProfileId
  });
  if (resp?.ok) {
    exportNote.textContent = resp.info?.note || `Opened ${resp.info?.mode} window with winning context.`;
  } else {
    setStatus(resp?.error || 'Could not open winning context.', true);
  }
});

async function handleExport(kind) {
  exportNote.textContent = 'Scrubbing PII and computing SHA-256 integrity hash...';
  const resp = await chrome.runtime.sendMessage({
    type: 'BUILD_RECEIPT',
    tabId: activeTabId
  });
  if (!resp?.ok) {
    setStatus(resp?.error || 'Receipt export failed', true);
    exportNote.textContent = '';
    return;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  if (kind === 'html') {
    downloadTextFile(`pricelens-receipt-${stamp}.html`, resp.receipt.html, 'text/html;charset=utf-8');
  } else {
    downloadTextFile(`pricelens-receipt-${stamp}.json`, resp.receipt.json, 'application/json;charset=utf-8');
  }
  exportNote.textContent = `Exported PII-scrubbed ${kind.toUpperCase()} receipt (SHA-256: ${resp.receipt.sha256.slice(0, 16)}…).`;
}

exportHtmlBtn.addEventListener('click', () => handleExport('html'));
exportJsonBtn.addEventListener('click', () => handleExport('json'));
lightboxClose.addEventListener('click', () => lightbox.classList.add('hidden'));
lightbox.addEventListener('click', (e) => {
  if (e.target === lightbox) lightbox.classList.add('hidden');
});

// Hydrate any cached session result for the active tab (supports ?tabId= override for E2E UI verification)
(async () => {
  const params = new URLSearchParams(window.location.search);
  const paramTabId = params.get('tabId');
  if (paramTabId && /^\d+$/.test(paramTabId)) {
    activeTabId = Number.parseInt(paramTabId, 10);
  } else {
    const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
    activeTabId = active?.id || null;
  }

  const resp = await chrome.runtime.sendMessage({
    type: 'GET_LAST_RESULT',
    tabId: activeTabId
  });
  if (resp?.ok && resp.result) {
    renderResult(resp.result);
  }
})();
