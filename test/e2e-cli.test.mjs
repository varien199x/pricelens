import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { startSurveillanceTestServer } from './e2e-server.mjs';
import { sha256Hex } from '../src/core/receipt-builder.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliPath = path.resolve(__dirname, '..', 'cli', 'pricelens-cli.mjs');

test('Real Chrome CDP CLI E2E: isolated BrowserContexts detect cookie markup and write verified receipts', async () => {
  const fixture = await startSurveillanceTestServer();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-cli-out-'));

  try {
    const { stdout } = await execFileAsync(process.execPath, [
      cliPath,
      `${fixture.baseUrl}/scenario/cookie-markup?utm_source=cli_test&fbclid=xyz`,
      '--cookie',
      'member_tier=returning_high_intent',
      '--out-dir',
      outDir
    ]);

    assert.match(stdout, /Verdict:\s+surveillance_pricing_detected/);
    assert.match(stdout, /\$?USD 60\.00|60\.00/);

    const files = fs.readdirSync(outDir);
    const htmlFile = files.find((f) => f.endsWith('.html'));
    const jsonFile = files.find((f) => f.endsWith('.json'));
    assert.ok(htmlFile && jsonFile, 'Expected both HTML and JSON receipts on disk');

    const jsonText = fs.readFileSync(path.join(outDir, jsonFile), 'utf8');
    const htmlText = fs.readFileSync(path.join(outDir, htmlFile), 'utf8');
    const parsed = JSON.parse(jsonText);

    assert.equal(parsed.payload.verdict, 'surveillance_pricing_detected');
    assert.equal(parsed.payload.maxSavings, 60);
    assert.ok(!jsonText.includes('fbclid'));
    assert.ok(!htmlText.includes('Jane Doe'));
    assert.ok(htmlText.includes('data:image/jpeg;base64,'));

    const recomputed = await sha256Hex(JSON.stringify(parsed.payload, null, 2));
    assert.equal(parsed.integrity.payloadSha256, recomputed);

    // Optionally save a copy of the HTML receipt to scratch/artifacts for visual inspection
    if (process.env.PRICELENS_SAVE_RECEIPT_HTML) {
      fs.mkdirSync(path.dirname(process.env.PRICELENS_SAVE_RECEIPT_HTML), { recursive: true });
      fs.writeFileSync(process.env.PRICELENS_SAVE_RECEIPT_HTML, htmlText, 'utf8');
    }
  } finally {
    await fixture.close();
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});
