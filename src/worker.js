/**
 * Nordic Tender & Brreg Radar — B2B Micro-SaaS Worker (Polar.sh MoR + Live Preview + Paid Pro API).
 * - Free landing page & 3-result live preview for EU/Nordic tenders (TED v3) + Norway company financials (Brreg).
 * - Polar.sh Standard Webhooks HMAC-SHA256 verification (/webhooks/polar) issuing/revoking subscriber keys.
 */

const UA = 'NordicTenderRadar/1.0 (+https://github.com/bergvictor)';
const TED_URL = 'https://api.ted.europa.eu/v3/notices/search';
const BRREG_BASE = 'https://data.brreg.no';

function escHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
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

function renderLanding(env) {
  const checkout = escHtml(env.POLAR_CHECKOUT_URL || 'https://polar.sh/');
  const price = escHtml(env.PRICE_LABEL || '$29/mo');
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
  p.lead{color:#9fb2cc;font-size:18px;max-width:680px}
  .cta{display:inline-block;margin-top:16px;padding:12px 22px;border-radius:10px;background:#38bdf8;color:#081221;font-weight:700;text-decoration:none}
  .card{margin-top:28px;background:#111c30;border:1px solid #1e3152;border-radius:14px;padding:22px}
  .row{display:flex;gap:10px;flex-wrap:wrap;margin-bottom:14px}
  input,select,button{padding:10px 12px;border-radius:8px;border:1px solid #2b426a;background:#0b1220;color:#e5edf7;font-size:14px}
  button{background:#2563eb;border-color:#2563eb;font-weight:600;cursor:pointer}
  pre{background:#080e1a;border:1px solid #1a2a47;border-radius:10px;padding:14px;overflow:auto;font-size:13px;max-height:360px}
</style>
</head>
<body>
<div class="wrap">
  <span class="badge">LIVE EU TED v3 + NORWAY BRREG FINANCIALS</span>
  <h1>Win Nordic Public Tenders &amp; Vet Norwegian Companies Automatically</h1>
  <p class="lead">Daily filtered EU/Nordic public procurement alerts, audited Norwegian annual accounts (Regnskapsregisteret), and plug-and-play n8n/API access. Powered by official government APIs — zero scraping breakage.</p>
  <a class="cta" href="${checkout}" target="_blank" rel="noopener">Get Pro API + n8n Pack (${price})</a>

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

  <div class="card">
    <h2>Plug-and-Play Apify Actors &amp; x402 Pay-Per-Call API</h2>
    <p class="lead" style="font-size:15px">Prefer zero-subscription usage or n8n/Make batch pipelines? Use our live Apify Store Actors or call our x402 Base-USDC API directly with zero API key:</p>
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

export async function handleFetch(request, env = {}) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';

  if (path === '/') {
    return new Response(renderLanding(env), { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  }
  if (path === '/health') {
    return Response.json({ ok: true, app: env.APP_NAME || 'Nordic Tender & Brreg Radar', kvBound: Boolean(env.SUBSCRIBERS) });
  }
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
      'Live EU public procurement tender alerts (TED Europa v3) + Norway Brreg audited financials.',
      'Free preview endpoints:',
      `- GET ${url.origin}/api/preview/tenders?country=NOR&keyword=software`,
      `- GET ${url.origin}/api/preview/company?orgNumber=923609016`,
      'Pro subscriber endpoints (Bearer API key issued via Polar.sh webhook):',
      `- GET ${url.origin}/api/pro/tenders?country=NOR&keyword=software&limit=25`,
      `- GET ${url.origin}/api/pro/company?orgNumber=923609016`,
      'Pay-per-call x402 API (Base USDC): https://x402-nordic-eu-api.levitinvlad.workers.dev/llms.txt',
      'Apify Store Actors: https://apify.com/vimplement',
    ].join('\n') + '\n', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
  if (path === '/api/pro/tenders' || path === '/api/pro/company') {
    const auth = request.headers.get('Authorization') || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (!token || !env.SUBSCRIBERS) return Response.json({ error: 'Valid Pro API key required' }, { status: 401 });
    const rec = await env.SUBSCRIBERS.get(`key:${token}`);
    if (!rec) return Response.json({ error: 'Invalid or revoked Pro API key' }, { status: 401 });
    try {
      if (path === '/api/pro/tenders') {
        const limit = Number(url.searchParams.get('limit') || 25);
        const tenders = await fetchLivePreviewTenders(url.searchParams.get('country') || 'NOR', url.searchParams.get('keyword') || '', limit);
        return Response.json({ pro: true, count: tenders.length, tenders });
      }
      const data = await fetchBrregSummary(url.searchParams.get('orgNumber') || '');
      if (!data) return Response.json({ error: 'Not found' }, { status: 404 });
      return Response.json({ pro: true, company: data });
    } catch (err) {
      return Response.json({ error: err.message }, { status: err.status || 502 });
    }
  }
  if (path === '/api/preview/tenders') {
    try {
      const tenders = await fetchLivePreviewTenders(
        url.searchParams.get('country') || 'NOR',
        url.searchParams.get('keyword') || 'software',
        3,
      );
      return Response.json({ preview: true, limit: 3, count: tenders.length, tenders });
    } catch (err) {
      return Response.json({ error: err.message }, { status: 502 });
    }
  }
  if (path === '/api/preview/company') {
    try {
      const data = await fetchBrregSummary(url.searchParams.get('orgNumber') || '');
      if (!data) return Response.json({ error: 'Not found' }, { status: 404 });
      return Response.json({ preview: true, company: data });
    } catch (err) {
      return Response.json({ error: err.message }, { status: err.status || 502 });
    }
  }
  if (path === '/webhooks/polar' && request.method === 'POST') {
    const raw = await request.text();
    const sig = await verifyPolarWebhook(raw, request.headers, env.POLAR_WEBHOOK_SECRET);
    if (!sig.ok) return Response.json({ ok: false, error: sig.reason }, { status: 401 });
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
    return Response.json({ ok: true, received: type });
  }
  return Response.json({ error: 'Not found' }, { status: 404 });
}

export default { fetch: (req, env) => handleFetch(req, env) };
