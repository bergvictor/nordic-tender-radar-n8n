import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { handleFetch } from './src/worker.js';

async function signWebhook(body, id, ts, secret) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${id}.${ts}.${body}`));
  return `v1,${btoa(String.fromCharCode(...new Uint8Array(mac)))}`;
}

test('All 3 commercial n8n workflows are valid JSON with nodes, connections, and vimplement Apify slugs', () => {
  const files = [
    ['./workflows/01-eu-nordic-tender-slack-alerts.json', 'vimplement~eu-ted-public-procurement-tenders-api'],
    ['./workflows/02-norway-b2b-lead-enrichment-pipeline.json', 'vimplement~norway-brreg-company-lead-registry-scraper'],
    ['./workflows/03-pdf-to-rag-knowledge-sync.json', 'vimplement~document-to-markdown'],
  ];
  for (const [rel, expectedSlug] of files) {
    const raw = readFileSync(new URL(rel, import.meta.url), 'utf8');
    const wf = JSON.parse(raw);
    assert.ok(Array.isArray(wf.nodes) && wf.nodes.length >= 3);
    assert.ok(wf.connections && Object.keys(wf.connections).length >= 2);
    assert.ok(raw.includes(expectedSlug), `Expected ${expectedSlug} in ${rel}`);
  }
});

test('Polar.sh webhook accepts valid HMAC-SHA256 signature and rejects tampered payload', async () => {
  const secret = 'test_polar_secret_123';
  const body = JSON.stringify({ type: 'subscription.active', data: { id: 'sub_99', customer: { email: 'buyer@example.no' } } });
  const sig = await signWebhook(body, 'msg_1', '1798000000', secret);
  const store = new Map();
  const env = {
    POLAR_WEBHOOK_SECRET: secret,
    SUBSCRIBERS: {
      get: async (k) => store.get(k) ?? null,
      put: async (k, v) => store.set(k, v),
      delete: async (k) => store.delete(k),
    },
  };

  const okRes = await handleFetch(
    new Request('https://radar.example.workers.dev/webhooks/polar', {
      method: 'POST',
      headers: { 'webhook-id': 'msg_1', 'webhook-timestamp': '1798000000', 'webhook-signature': sig },
      body,
    }),
    env,
  );
  assert.equal(okRes.status, 200);
  assert.ok(store.has('sub:sub_99'));
  const issuedKey = JSON.parse(store.get('sub:sub_99')).apiKey;
  assert.ok(store.has(`key:${issuedKey}`));

  const proRes = await handleFetch(
    new Request('https://radar.example.workers.dev/api/pro/company?orgNumber=923609016', {
      headers: { Authorization: `Bearer ${issuedKey}` },
    }),
    env,
  );
  assert.equal(proRes.status, 200);

  const unauthRes = await handleFetch(new Request('https://radar.example.workers.dev/api/pro/company?orgNumber=923609016'), env);
  assert.equal(unauthRes.status, 401);

  const badRes = await handleFetch(
    new Request('https://radar.example.workers.dev/webhooks/polar', {
      method: 'POST',
      headers: { 'webhook-id': 'msg_1', 'webhook-timestamp': '1798000000', 'webhook-signature': 'v1,invalid==' },
      body,
    }),
    env,
  );
  assert.equal(badRes.status, 401);
});

test('Landing page and live Brreg preview return 200 with Equinor financials', async () => {
  const html = await handleFetch(new Request('https://radar.example.workers.dev/'), {});
  assert.equal(html.status, 200);
  assert.ok((await html.text()).includes('Nordic Tender'));

  const brreg = await handleFetch(new Request('https://radar.example.workers.dev/api/preview/company?orgNumber=923609016'), {});
  assert.equal(brreg.status, 200);
  const json = await brreg.json();
  assert.ok(json.company.name.includes('EQUINOR'));
  assert.ok(json.company.revenue > 0);
});
