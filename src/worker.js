/**
 * Nordic Tender & Brreg Radar — Dual-Monetized B2B Micro-SaaS Worker:
 * 1. Instant Pay-Per-Call Base Mainnet USDC via x402 (PayAI + Ultravioleta failover) on /api/pro/* & /mcp.
 * 2. Monthly Card Subscription ($29/mo) via Polar.sh MoR Standard Webhooks HMAC-SHA256 -> KV Bearer API keys.
 */

import { buildPaymentRequiredBody, handlePaidRequest, verifyAndExecutePaid } from './x402.js';

const UA = 'NordicTenderRadar/1.1 (+https://github.com/bergvictor)';
const TED_URL = 'https://api.ted.europa.eu/v3/notices/search';
const BRREG_BASE = 'https://data.brreg.no';
const SERVICE_NAME = 'Nordic Tender & Brreg Radar';

const PRO_ROUTES = {
  tenders: {
    path: '/api/pro/tenders',
    priceUsd: '0.02',
    amountAtomic: '20000',
    description: 'Full EU/Nordic TED v3 tender feed (up to 25 notices per call) — Pro API key or $0.02 Base USDC via x402.',
    outputSchema: {
      input: { type: 'http', method: 'GET', queryParams: { country: 'ISO-3 buyer country code (e.g. NOR, SWE, DNK, DEU)', keyword: 'Full-text search keyword (e.g. software, cloud)', limit: 'integer (1-25)' } },
      output: { type: 'object', properties: { pro: { type: 'boolean' }, count: { type: 'integer' }, tenders: { type: 'array' } } },
      example: { pro: true, count: 1, tenders: [{ publicationNumber: '123456-2026', title: 'Cloud platform tender', buyer: 'Statens vegvesen', country: 'NOR' }] },
    },
  },
  company: {
    path: '/api/pro/company',
    priceUsd: '0.02',
    amountAtomic: '20000',
    description: 'Official Norwegian Brreg entity + audited annual accounts — Pro API key or $0.02 Base USDC via x402.',
    outputSchema: {
      input: { type: 'http', method: 'GET', queryParams: { orgNumber: '9-digit Norwegian organization number (e.g. 923609016)' } },
      output: { type: 'object', properties: { pro: { type: 'boolean' }, company: { type: 'object', properties: { orgNumber: { type: 'string' }, name: { type: 'string' }, revenue: { type: 'number' }, operatingProfit: { type: 'number' } } } } },
      example: { pro: true, company: { orgNumber: '923609016', name: 'EQUINOR ASA', currency: 'NOK', revenue: 1000000000 } },
    },
  },
  dossier: {
    path: '/api/pro/dossier',
    priceUsd: '0.05',
    amountAtomic: '50000',
    description: 'Combined Nordic Tender + Buyer Financial Health Dossier (EU TED tenders enriched with Norwegian Brreg revenue & operating profit) — Pro API key or $0.05 Base USDC via x402.',
    outputSchema: {
      input: { type: 'http', method: 'GET', queryParams: { country: 'ISO-3 buyer country code (e.g. NOR, SWE)', keyword: 'Full-text search keyword (e.g. software)', limit: 'integer (1-10)' } },
      output: { type: 'object', properties: { pro: { type: 'boolean' }, country: { type: 'string' }, keyword: { type: 'string' }, count: { type: 'integer' }, dossiers: { type: 'array' } } },
      example: { pro: true, country: 'NOR', keyword: 'software', count: 1, dossiers: [{ publicationNumber: '123456-2026', buyer: 'Equinor ASA', buyerProfile: { orgNumber: '923609016', revenue: 1000000000 } }] },
    },
  },
};

function escHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function jsonRes(obj, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(obj, null, 2), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-PAYMENT, PAYMENT-SIGNATURE',
      'Access-Control-Expose-Headers': 'PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE',
      ...extraHeaders,
    },
  });
}

export async function verifyPolarWebhook(rawBody, headers, secret) {
  if (!secret) return { ok: false, reason: 'POLAR_WEBHOOK_SECRET not configured' };
  const msgId = headers.get('webhook-id') || '';
  const ts = headers.get('webhook-timestamp') || '';
  const sigHeader = headers.get('webhook-signature') || '';
  if (!msgId || !ts || !sigHeader) return { ok: false, reason: 'Missing Standard Webhooks headers' };

  const keyRaw = secret.startsWith('whsec_') ? secret.slice(6) : secret;
  let keyBytes;
  try {
    const bin = atob(keyRaw);
    keyBytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    keyBytes = new TextEncoder().encode(secret);
  }
  const cryptoKey = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signedPayload = new TextEncoder().encode(`${msgId}.${ts}.${rawBody}`);
  const mac = await crypto.subtle.sign('HMAC', cryptoKey, signedPayload);
  const expectedB64 = btoa(String.fromCharCode(...new Uint8Array(mac)));

  const signatures = sigHeader.split(' ').map((p) => p.split(',')[1]).filter(Boolean);
  const matched = signatures.some((s) => s.length === expectedB64.length && s === expectedB64);
  return matched ? { ok: true } : { ok: false, reason: 'Invalid webhook signature' };
}

async function fetchLivePreviewTenders(country = 'NOR', keyword = 'software', limit = 3) {
  const from = new Date(Date.now() - 30 * 86400 * 1000).toISOString().slice(0, 10).replace(/-/g, '');
  const safeKw = keyword.replace(/[^a-zA-Z0-9\s-]/g, ' ').trim();
  const c = /^[A-Z]{3}$/.test(country.toUpperCase()) ? country.toUpperCase() : 'NOR';
  const clauses = [`publication-date >= ${from}`, `buyer-country = ${c}`];
  if (safeKw) clauses.push(`FT ~ (${safeKw})`);

  const res = await fetch(TED_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': UA },
    body: JSON.stringify({
      query: clauses.join(' AND '),
      fields: ['publication-number', 'publication-date', 'notice-title', 'buyer-name', 'buyer-country', 'deadline-receipt-tender-date-lot', 'estimated-value-proc', 'estimated-value-cur-proc'],
      limit: Math.max(1, Math.min(25, limit)),
    }),
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) throw new Error(`TED HTTP ${res.status}`);
  const data = await res.json();
  const pick = (v) => (typeof v === 'string' ? v : Array.isArray(v) ? pick(v[0]) : v && typeof v === 'object' ? pick(v.eng || v.nob || v.nor || Object.values(v)[0]) : null);
  return (data.notices || []).map((n) => {
    const pub = Array.isArray(n['publication-number']) ? n['publication-number'][0] : n['publication-number'];
    return {
      publicationNumber: pub,
      title: pick(n['notice-title']),
      buyer: pick(n['buyer-name']),
      country: Array.isArray(n['buyer-country']) ? n['buyer-country'][0] : n['buyer-country'],
      deadline: Array.isArray(n['deadline-receipt-tender-date-lot']) ? n['deadline-receipt-tender-date-lot'][0] : n['deadline-receipt-tender-date-lot'],
      estimatedValue: Array.isArray(n['estimated-value-proc']) ? n['estimated-value-proc'][0] : n['estimated-value-proc'],
      currency: Array.isArray(n['estimated-value-cur-proc']) ? n['estimated-value-cur-proc'][0] : n['estimated-value-cur-proc'],
      url: pub ? `https://ted.europa.eu/en/notice/${pub}/html` : null,
    };
  });
}

async function fetchBrregSummary(orgNumber) {
  const digits = String(orgNumber || '').replace(/\s+/g, '');
  if (!/^\d{9}$/.test(digits)) throw Object.assign(new Error('Expected 9-digit Norwegian org number'), { status: 400 });
  const [eRes, fRes] = await Promise.all([
    fetch(`${BRREG_BASE}/enhetsregisteret/api/enheter/${digits}`, { headers: { Accept: 'application/json', 'User-Agent': UA } }),
    fetch(`${BRREG_BASE}/regnskapsregisteret/regnskap/${digits}`, { headers: { Accept: 'application/json', 'User-Agent': UA } }),
  ]);
  if (eRes.status === 404) return null;
  const e = await eRes.json();
  const finList = fRes.ok ? await fRes.json() : [];
  const f = Array.isArray(finList) ? (finList.find((x) => x.regnskapstype === 'SELSKAP') || finList[0]) : null;
  const inn = f?.resultatregnskapResultat?.driftsresultat?.driftsinntekter || {};
  return {
    orgNumber: e.organisasjonsnummer,
    name: e.navn,
    orgForm: e.organisasjonsform?.kode || null,
    employees: e.antallAnsatte ?? null,
    city: e.forretningsadresse?.poststed || null,
    fiscalTo: f?.regnskapsperiode?.tilDato || null,
    currency: f?.valuta || 'NOK',
    revenue: inn.sumDriftsinntekter ?? inn.salgsinntekter ?? null,
    operatingProfit: f?.resultatregnskapResultat?.driftsresultat?.driftsresultat ?? null,
  };
}

async function fetchBuyerByName(name) {
  const q = String(name || '').trim();
  if (q.length < 3) return null;
  const res = await fetch(`${BRREG_BASE}/enhetsregisteret/api/enheter?navn=${encodeURIComponent(q)}&size=1`, {
    headers: { Accept: 'application/json', 'User-Agent': UA },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) return null;
  const data = await res.json();
  const hit = data?._embedded?.enheter?.[0];
  if (!hit?.organisasjonsnummer) return null;
  return fetchBrregSummary(hit.organisasjonsnummer).catch(() => ({
    orgNumber: hit.organisasjonsnummer,
    name: hit.navn,
    employees: hit.antallAnsatte ?? null,
    city: hit.forretningsadresse?.poststed || null,
  }));
}

async function fetchNordicDossier(country = 'NOR', keyword = 'software', limit = 5) {
  const tenders = await fetchLivePreviewTenders(country, keyword, Math.max(1, Math.min(10, limit)));
  const enriched = await Promise.all(
    tenders.map(async (t) => ({
      ...t,
      buyerProfile: t.country === 'NOR' && t.buyer ? await fetchBuyerByName(t.buyer) : null,
    })),
  );
  return { pro: true, country: country.toUpperCase(), keyword, count: enriched.length, dossiers: enriched };
}

function isPolarLive(env) {
  const u = String(env.POLAR_CHECKOUT_URL || '').trim();
  return /^https:\/\/(buy\.polar\.sh|polar\.sh\/[^/]+\/products\/|checkout\.polar\.sh)\S+/i.test(u);
}

function renderLanding(env) {
  const polarReady = isPolarLive(env);
  const checkout = escHtml(env.POLAR_CHECKOUT_URL || 'https://polar.sh/');
  const price = escHtml(env.PRICE_LABEL || '$29/mo');
  const primaryCta = polarReady
    ? `<a class="cta" href="${checkout}" target="_blank" rel="noopener">Subscribe Pro API + n8n Pack (${price})</a>`
    : `<a class="cta" href="#x402-instant">Start Instantly via x402 Base USDC ($0.02/call)</a>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Nordic Tender &amp; Brreg Radar</title>
<style>
  body{margin:0;font-family:system-ui,-apple-system,sans-serif;background:#0b1220;color:#e5edf7;line-height:1.5}
  .wrap{max-width:920px;margin:0 auto;padding:40px 20px}
  .badge{display:inline-block;padding:4px 10px;border-radius:999px;background:#132a4a;color:#38bdf8;font-size:12px;font-weight:600}
  h1{font-size:clamp(28px,4vw,42px);margin:14px 0 10px;line-height:1.15}
  p.lead{color:#9fb2cc;font-size:18px;max-width:700px}
  .cta-row{display:flex;gap:12px;flex-wrap:wrap;margin-top:18px}
  .cta{display:inline-block;padding:12px 22px;border-radius:10px;background:#38bdf8;color:#081221;font-weight:700;text-decoration:none}
  .cta.sec{background:#16243d;color:#e5edf7;border:1px solid #2b426a}
  .card{margin-top:26px;background:#111c30;border:1px solid #1e3152;border-radius:14px;padding:22px}
  .row{display:flex;gap:10px;flex-wrap:wrap;margin-bottom:14px}
  input,select,button{padding:10px 12px;border-radius:8px;border:1px solid #2b426a;background:#0b1220;color:#e5edf7;font-size:14px}
  button{background:#2563eb;border-color:#2563eb;font-weight:600;cursor:pointer}
  pre{background:#080e1a;border:1px solid #1a2a47;border-radius:10px;padding:14px;overflow:auto;font-size:13px;max-height:360px}
  code{background:#080e1a;padding:2px 6px;border-radius:5px;color:#7dd3fc}
</style>
</head>
<body>
<div class="wrap">
  <span class="badge">LIVE EU TED v3 + NORWAY BRREG AUDITED FINANCIALS · x402 + MCP READY</span>
  <h1>Win Nordic Public Tenders &amp; Vet Norwegian Companies Automatically</h1>
  <p class="lead">Live European public procurement intelligence (TED v3), audited Norwegian annual accounts (Regnskapsregisteret), and combined Tender+Buyer Dossiers. Pay per call instantly with Base Mainnet USDC (x402) or unlock unlimited Pro API access (${price}).</p>
  <div class="cta-row">
    ${primaryCta}
    <a class="cta sec" href="https://apify.com/vimplement/eu-ted-public-procurement-tenders-api" target="_blank" rel="noopener">Run on Apify Store</a>
  </div>

  <div class="card">
    <h2>Live Free Preview (Top 3 Tenders)</h2>
    <div class="row">
      <select id="country"><option value="NOR">Norway (NOR)</option><option value="SWE">Sweden (SWE)</option><option value="DNK">Denmark (DNK)</option><option value="DEU">Germany (DEU)</option></select>
      <input id="kw" value="software" placeholder="Keyword (e.g. cloud, construction)">
      <button onclick="runTender()">Search Live Tenders</button>
    </div>
    <pre id="out">Click "Search Live Tenders" to query live TED Europa v3 notices...</pre>
  </div>

  <div class="card">
    <h2>Live Norway Audited Financials Check (Brreg)</h2>
    <div class="row">
      <input id="org" value="923609016" placeholder="9-digit Org.nr (e.g. 923609016)">
      <button onclick="runBrreg()">Lookup Financials</button>
    </div>
    <pre id="brregOut">Enter any 9-digit Norwegian organization number...</pre>
  </div>

  <div class="card" id="x402-instant">
    <h2>Instant Pay-Per-Call Pro Endpoints (Base Mainnet USDC via x402 or Bearer Pro Key)</h2>
    <p class="lead" style="font-size:15px">Zero signup required for AI agents &amp; scripts — send an x402 Base Mainnet USDC payment header or a Polar.sh Pro Bearer token. Never settles on 404 or upstream errors.</p>
    <ul>
      <li><code>GET /api/pro/tenders?country=NOR&amp;keyword=software&amp;limit=25</code> — <strong>$0.02 USDC</strong></li>
      <li><code>GET /api/pro/company?orgNumber=923609016</code> — <strong>$0.02 USDC</strong></li>
      <li><code>GET /api/pro/dossier?country=NOR&amp;keyword=software&amp;limit=5</code> — <strong>$0.05 USDC</strong> (Tenders + matched Brreg buyer financials)</li>
      <li><code>POST /mcp</code> — Streamable HTTP MCP server (<code>/.well-known/x402</code> &amp; <code>/llms.txt</code> discovery)</li>
    </ul>
  </div>

  <div class="card">
    <h2>Plug-and-Play Apify Actors &amp; Dedicated x402 APIs</h2>
    <ul>
      <li><a style="color:#38bdf8" href="https://apify.com/vimplement/eu-ted-public-procurement-tenders-api" target="_blank" rel="noopener">EU &amp; Norway TED Public Procurement Tenders API (Apify)</a></li>
      <li><a style="color:#38bdf8" href="https://apify.com/vimplement/norway-brreg-company-lead-registry-scraper" target="_blank" rel="noopener">Norway Brreg Company &amp; CEO Registry API (Apify)</a></li>
      <li><a style="color:#38bdf8" href="https://apify.com/vimplement/document-to-markdown" target="_blank" rel="noopener">PDF to Markdown &amp; RAG Extractor (Apify)</a></li>
      <li><a style="color:#38bdf8" href="https://x402-nordic-eu-api.levitinvlad.workers.dev/llms.txt" target="_blank" rel="noopener">x402 Base-USDC Pay-Per-Call API (EU Tenders + Brreg Financials + Global GLEIF LEI)</a></li>
    </ul>
  </div>
</div>
<script>
async function runTender(){
  const c=document.getElementById('country').value, k=document.getElementById('kw').value;
  document.getElementById('out').textContent='Loading live EU TED notices...';
  const r=await fetch('/api/preview/tenders?country='+encodeURIComponent(c)+'&keyword='+encodeURIComponent(k));
  document.getElementById('out').textContent=JSON.stringify(await r.json(),null,2);
}
async function runBrreg(){
  const o=document.getElementById('org').value;
  document.getElementById('brregOut').textContent='Loading official Brreg financials...';
  const r=await fetch('/api/preview/company?orgNumber='+encodeURIComponent(o));
  document.getElementById('brregOut').textContent=JSON.stringify(await r.json(),null,2);
}
</script>
</body></html>`;
}

async function hasValidProKey(request, env) {
  const auth = request.headers.get('Authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!token || !env.SUBSCRIBERS) return false;
  return Boolean(await env.SUBSCRIBERS.get(`key:${token}`));
}

async function handleProAccess({ request, env, routeSpec, handler, fetchImpl }) {
  const hasBearer = (request.headers.get('Authorization') || '').startsWith('Bearer ');
  if (hasBearer) {
    if (!(await hasValidProKey(request, env))) return jsonRes({ error: 'Invalid or revoked Pro API key' }, 401);
    try {
      const data = await handler();
      if (data === null) return jsonRes({ error: 'Not found' }, 404);
      return jsonRes(data, 200);
    } catch (err) {
      return jsonRes({ error: err.message }, err.status || 502);
    }
  }
  return handlePaidRequest({ request, env, routeSpec, handler, fetchImpl, serviceName: SERVICE_NAME });
}

const MCP_TOOLS = [
  { name: 'pro_tenders', description: 'Search up to 25 live EU/Nordic TED v3 public tenders ($0.02 Base USDC via x402).', inputSchema: { type: 'object', properties: { country: { type: 'string' }, keyword: { type: 'string' }, limit: { type: 'integer' } } } },
  { name: 'pro_company', description: 'Fetch official Norwegian Brreg audited company financials ($0.02 Base USDC via x402).', inputSchema: { type: 'object', required: ['orgNumber'], properties: { orgNumber: { type: 'string' } } } },
  { name: 'pro_dossier', description: 'Combined Nordic Tender + matched Brreg buyer financial health dossier ($0.05 Base USDC via x402).', inputSchema: { type: 'object', properties: { country: { type: 'string' }, keyword: { type: 'string' }, limit: { type: 'integer' } } } },
];

async function handleMcp(request, env, origin, fetchImpl) {
  if (request.method === 'GET') {
    return jsonRes({ name: 'nordic-tender-radar', version: '1.1.0', protocol: 'mcp-streamable-http', x402: true, network: env.NETWORK || 'eip155:8453', tools: MCP_TOOLS.map((t) => t.name) });
  }
  let msg;
  try { msg = await request.json(); } catch { return jsonRes({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } }, 400); }
  const id = msg?.id ?? null;
  if (msg?.method === 'notifications/initialized') return new Response(null, { status: 202, headers: { 'Access-Control-Allow-Origin': '*' } });
  if (msg?.method === 'ping') return jsonRes({ jsonrpc: '2.0', id, result: {} });
  if (msg?.method === 'initialize') {
    return jsonRes({ jsonrpc: '2.0', id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'nordic-tender-radar', version: '1.1.0' } } });
  }
  if (msg?.method === 'tools/list') return jsonRes({ jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } });
  if (msg?.method === 'tools/call') {
    const name = msg?.params?.name;
    const args = msg?.params?.arguments || {};
    const dispatch = {
      pro_tenders: { routeSpec: PRO_ROUTES.tenders, resourceUrl: `${origin}/api/pro/tenders`, handler: async () => ({ pro: true, tenders: await fetchLivePreviewTenders(args.country || 'NOR', args.keyword || '', Number(args.limit || 25)) }) },
      pro_company: { routeSpec: PRO_ROUTES.company, resourceUrl: `${origin}/api/pro/company`, handler: async () => { const c = await fetchBrregSummary(args.orgNumber || ''); return c ? { pro: true, company: c } : null; } },
      pro_dossier: { routeSpec: PRO_ROUTES.dossier, resourceUrl: `${origin}/api/pro/dossier`, handler: () => fetchNordicDossier(args.country || 'NOR', args.keyword || 'software', Number(args.limit || 5)) },
    }[name];
    if (!dispatch) return jsonRes({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${name}` } }, 400);
    const paymentRaw = msg?.params?._meta?.['x402/payment'] || request.headers.get('PAYMENT-SIGNATURE') || request.headers.get('X-PAYMENT');
    const res = await verifyAndExecutePaid({ ...dispatch, paymentRaw, env, fetchImpl });
    if (!res.ok) {
      if (res.status === 402 && res.requirements) {
        const prBody = buildPaymentRequiredBody(res.requirements, SERVICE_NAME);
        const prHeader = btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(prBody))));
        return jsonRes({ jsonrpc: '2.0', id, error: { code: 402, message: res.error || 'Payment Required', data: prBody } }, 402, { 'PAYMENT-REQUIRED': prHeader });
      }
      return jsonRes({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: res.error, charged: false }) }] } });
    }
    return jsonRes({ jsonrpc: '2.0', id, result: { _meta: { 'x402/payment-response': res.receipt }, content: [{ type: 'text', text: JSON.stringify(res.data, null, 2) }] } });
  }
  return jsonRes({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${msg?.method}` } }, 404);
}

export async function handleFetch(request, env = {}, fetchImpl = fetch) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-PAYMENT, PAYMENT-SIGNATURE' } });
  }
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';

  if (path === '/') return new Response(renderLanding(env), { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  if (path === '/favicon.ico' || path === '/favicon.svg') {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#0b1220"/><circle cx="32" cy="32" r="18" fill="none" stroke="#38bdf8" stroke-width="5"/><circle cx="32" cy="32" r="5" fill="#38bdf8"/></svg>';
    return new Response(svg, { headers: { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=86400' } });
  }
  if (path === '/openapi.json') {
    const payTo = env.PAY_TO || '0xb7101421A2275B6C6c19F4bB4513c348337bBdfa';
    const network = env.NETWORK || 'eip155:8453';
    const asset = env.USDC_ASSET || '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
    const paidOp = (r, params) => ({
      summary: r.description,
      description: `${r.description} Never settles on 404 or upstream errors.`,
      parameters: params,
      'x-payment-info': {
        price: { mode: 'fixed', amount: r.priceUsd, currency: 'USD' },
        protocols: [{ x402: { network, asset, payTo } }],
      },
      responses: {
        200: { description: 'Structured JSON response', content: { 'application/json': { schema: r.outputSchema?.output || { type: 'object' } } } },
        402: { description: 'Payment Required (Base Mainnet USDC via x402)' },
      },
    });
    return jsonRes({
      openapi: '3.1.0',
      info: {
        title: SERVICE_NAME,
        version: '1.1.0',
        description: 'EU/Nordic TED v3 public procurement tenders, Norway Brreg audited accounts, and combined Buyer Dossiers over Base Mainnet USDC (x402) or Polar.sh Pro API keys.',
        contact: {
          name: 'Victor Berg',
          url: 'https://github.com/bergvictor/nordic-tender-radar-n8n',
          email: 'bergvictor1999@gmail.com',
        },
        'x-guidance': 'Use /api/pro/tenders for up to 25 live EU/Nordic public tenders ($0.02 USDC), /api/pro/company?orgNumber=<9-digits> for Norwegian audited annual accounts ($0.02 USDC), and /api/pro/dossier for tenders automatically enriched with Norwegian buyer financial profiles ($0.05 USDC). Free previews are available at /api/preview/tenders and /api/preview/company. Paid endpoints accept x402 Base Mainnet USDC or Bearer Pro keys and never settle on 404 or upstream errors.',
      },
      servers: [{ url: url.origin }],
      paths: {
        '/api/pro/tenders': { get: paidOp(PRO_ROUTES.tenders, [{ name: 'country', in: 'query', schema: { type: 'string', default: 'NOR' } }, { name: 'keyword', in: 'query', schema: { type: 'string', default: 'software' } }, { name: 'limit', in: 'query', schema: { type: 'integer', default: 25 } }]) },
        '/api/pro/company': { get: paidOp(PRO_ROUTES.company, [{ name: 'orgNumber', in: 'query', required: true, schema: { type: 'string', pattern: '^[0-9]{9}$', example: '923609016' } }]) },
        '/api/pro/dossier': { get: paidOp(PRO_ROUTES.dossier, [{ name: 'country', in: 'query', schema: { type: 'string', default: 'NOR' } }, { name: 'keyword', in: 'query', schema: { type: 'string', default: 'software' } }, { name: 'limit', in: 'query', schema: { type: 'integer', default: 5 } }]) },
      },
    });
  }
  if (path === '/.well-known/agent-card.json') {
    return jsonRes({
      name: SERVICE_NAME,
      description: 'EU TED public tenders + Norway Brreg audited financials + Buyer Dossiers (x402 Base Mainnet USDC & MCP).',
      url: url.origin,
      version: '1.1.0',
      capabilities: { streaming: false, pushNotifications: false },
      skills: Object.entries(PRO_ROUTES).map(([id, r]) => ({ id, name: id, description: r.description })),
    });
  }
  if (path === '/health') {
    return jsonRes({ ok: true, app: env.APP_NAME || SERVICE_NAME, kvBound: Boolean(env.SUBSCRIBERS), polarConfigured: isPolarLive(env), x402Enabled: true, network: env.NETWORK || 'eip155:8453' });
  }
  if (path === '/.well-known/x402') {
    return jsonRes({
      version: 1,
      resources: Object.values(PRO_ROUTES).map((r) => `${url.origin}${r.path}`),
    });
  }
  if (path === '/mcp') return handleMcp(request, env, url.origin, fetchImpl);
  if (path === '/robots.txt') {
    return new Response(`User-agent: *\nAllow: /\nSitemap: ${url.origin}/sitemap.xml\n`, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
  if (path === '/sitemap.xml') {
    return new Response(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${url.origin}/</loc></url><url><loc>${url.origin}/llms.txt</loc></url></urlset>`, { headers: { 'Content-Type': 'application/xml; charset=utf-8' } });
  }
  if (path === '/llms.txt') {
    return new Response([
      '# Nordic Tender & Brreg Radar',
      `Site: ${url.origin}`,
      'Live EU public procurement tender alerts (TED Europa v3) + Norway Brreg audited financials + Combined Tender+Buyer Dossiers.',
      'Free preview endpoints:',
      `- GET ${url.origin}/api/preview/tenders?country=NOR&keyword=software`,
      `- GET ${url.origin}/api/preview/company?orgNumber=923609016`,
      'Pro / x402 Base Mainnet USDC endpoints (accepts Bearer Pro key OR x402 PAYMENT-SIGNATURE / X-PAYMENT):',
      `- GET ${url.origin}/api/pro/tenders?country=NOR&keyword=software&limit=25 ($0.02 USDC)`,
      `- GET ${url.origin}/api/pro/company?orgNumber=923609016 ($0.02 USDC)`,
      `- GET ${url.origin}/api/pro/dossier?country=NOR&keyword=software&limit=5 ($0.05 USDC)`,
      `- POST ${url.origin}/mcp (Streamable HTTP MCP server)`,
      'Apify Store Actors: https://apify.com/vimplement',
    ].join('\n') + '\n', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
  if (path === '/api/pro/tenders') {
    return handleProAccess({
      request, env, routeSpec: PRO_ROUTES.tenders, fetchImpl,
      handler: async () => {
        const limit = Number(url.searchParams.get('limit') || 25);
        const tenders = await fetchLivePreviewTenders(url.searchParams.get('country') || 'NOR', url.searchParams.get('keyword') || '', limit);
        return { pro: true, count: tenders.length, tenders };
      },
    });
  }
  if (path === '/api/pro/company') {
    return handleProAccess({
      request, env, routeSpec: PRO_ROUTES.company, fetchImpl,
      handler: async () => {
        const data = await fetchBrregSummary(url.searchParams.get('orgNumber') || '');
        return data ? { pro: true, company: data } : null;
      },
    });
  }
  if (path === '/api/pro/dossier') {
    return handleProAccess({
      request, env, routeSpec: PRO_ROUTES.dossier, fetchImpl,
      handler: () => fetchNordicDossier(url.searchParams.get('country') || 'NOR', url.searchParams.get('keyword') || 'software', Number(url.searchParams.get('limit') || 5)),
    });
  }
  if (path === '/api/preview/tenders') {
    try {
      const tenders = await fetchLivePreviewTenders(url.searchParams.get('country') || 'NOR', url.searchParams.get('keyword') || 'software', 3);
      return jsonRes({ preview: true, limit: 3, count: tenders.length, tenders });
    } catch (err) {
      return jsonRes({ error: err.message }, 502);
    }
  }
  if (path === '/api/preview/company') {
    try {
      const data = await fetchBrregSummary(url.searchParams.get('orgNumber') || '');
      if (!data) return jsonRes({ error: 'Not found' }, 404);
      return jsonRes({ preview: true, company: data });
    } catch (err) {
      return jsonRes({ error: err.message }, err.status || 502);
    }
  }
  if (path === '/webhooks/polar' && request.method === 'POST') {
    const raw = await request.text();
    const sig = await verifyPolarWebhook(raw, request.headers, env.POLAR_WEBHOOK_SECRET);
    if (!sig.ok) return jsonRes({ ok: false, error: sig.reason }, 401);
    const event = JSON.parse(raw);
    const type = event.type || '';
    const subId = event.data?.id || event.data?.customer_id || 'unknown';
    if (env.SUBSCRIBERS && (type === 'subscription.active' || type === 'order.paid')) {
      const apiKey = `ntr_${crypto.randomUUID().replace(/-/g, '')}`;
      const record = JSON.stringify({ active: true, subId, apiKey, email: event.data?.customer?.email || null, updatedAt: new Date().toISOString() });
      await env.SUBSCRIBERS.put(`sub:${subId}`, record);
      await env.SUBSCRIBERS.put(`key:${apiKey}`, record);
    } else if (env.SUBSCRIBERS && (type === 'subscription.revoked' || type === 'subscription.canceled')) {
      const prev = await env.SUBSCRIBERS.get(`sub:${subId}`);
      if (prev) {
        try {
          const parsed = JSON.parse(prev);
          if (parsed.apiKey) await env.SUBSCRIBERS.delete(`key:${parsed.apiKey}`);
        } catch {}
      }
      await env.SUBSCRIBERS.delete(`sub:${subId}`);
    }
    return jsonRes({ ok: true, received: type });
  }
  return jsonRes({ error: 'Not found' }, 404);
}

export default { fetch: (req, env) => handleFetch(req, env) };
