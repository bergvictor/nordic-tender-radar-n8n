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

test('Polar.sh webhook accepts valid HMAC-SHA256 signature, issues working Pro key, and rejects invalid Bearer/tampered payload', async () => {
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
  const issuedKey = JSON.parse(store.get('sub:sub_99')).apiKey;

  const proRes = await handleFetch(
    new Request('https://radar.example.workers.dev/api/pro/company?orgNumber=923609016', {
      headers: { Authorization: `Bearer ${issuedKey}` },
    }),
    env,
  );
  assert.equal(proRes.status, 200);

  const badKeyRes = await handleFetch(
    new Request('https://radar.example.workers.dev/api/pro/company?orgNumber=923609016', {
      headers: { Authorization: 'Bearer invalid_key' },
    }),
    env,
  );
  assert.equal(badKeyRes.status, 401);

  const badSigRes = await handleFetch(
    new Request('https://radar.example.workers.dev/webhooks/polar', {
      method: 'POST',
      headers: { 'webhook-id': 'msg_1', 'webhook-timestamp': '1798000000', 'webhook-signature': 'v1,invalid==' },
      body,
    }),
    env,
  );
  assert.equal(badSigRes.status, 401);
});

test('Pro endpoints and /mcp advertise x402 Base Mainnet 402 Payment Required & settle only on valid payment', async () => {
  const env = { PAY_TO: '0xb7101421A2275B6C6c19F4bB4513c348337bBdfa', NETWORK: 'eip155:8453', FACILITATOR_URL: 'https://facilitator.mock' };

  const res402 = await handleFetch(new Request('https://radar.example.workers.dev/api/pro/dossier?country=NOR&keyword=software'), env);
  assert.equal(res402.status, 402);
  assert.ok(res402.headers.get('PAYMENT-REQUIRED'));
  const body402 = await res402.json();
  assert.equal(body402.accepts[0].amount, '50000');
  assert.equal(body402.accepts[0].payTo, env.PAY_TO);

  const wk = await handleFetch(new Request('https://radar.example.workers.dev/.well-known/x402'), env);
  assert.equal(wk.status, 200);
  const wkJson = await wk.json();
  assert.equal(wkJson.resources.length, 3);

  const mcpList = await handleFetch(
    new Request('https://radar.example.workers.dev/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    }),
    env,
  );
  assert.equal(mcpList.status, 200);
  assert.equal((await mcpList.json()).result.tools.length, 3);

  let settled = false;
  const mockFetch = async (u) => {
    if (String(u).endsWith('/verify')) return new Response(JSON.stringify({ isValid: true, payer: '0x1111' }), { status: 200 });
    if (String(u).endsWith('/settle')) { settled = true; return new Response(JSON.stringify({ success: true, transaction: '0xtx999' }), { status: 200 }); }
    throw new Error(`Unexpected fetch ${u}`);
  };
  const paidRes = await handleFetch(
    new Request('https://radar.example.workers.dev/api/pro/company?orgNumber=923609016', {
      headers: { 'PAYMENT-SIGNATURE': btoa(JSON.stringify({ x402Version: 2, payload: { sig: 'ok' } })) },
    }),
    env,
    mockFetch,
  );
  assert.equal(paidRes.status, 200);
  assert.equal(settled, true);
  assert.ok(paidRes.headers.get('PAYMENT-RESPONSE'));
});

test('Landing page and live Brreg preview return 200 with Equinor financials', async () => {
  const html = await handleFetch(new Request('https://radar.example.workers.dev/'), {});
  assert.equal(html.status, 200);
  assert.ok((await html.text()).includes('x402 Base USDC'));

  const brreg = await handleFetch(new Request('https://radar.example.workers.dev/api/preview/company?orgNumber=923609016'), {});
  assert.equal(brreg.status, 200);
  const json = await brreg.json();
  assert.ok(json.company.name.includes('EQUINOR'));
  assert.ok(json.company.revenue > 0);
});
