/**
 * x402 v2 Base Mainnet USDC Pay-Per-Call middleware (PayAI + Ultravioleta failover facilitator).
 * Fail-closed: verifies payment before execution; settles ONLY after handler returns valid data.
 */

function b64Encode(obj) {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function b64DecodeJson(raw) {
  if (raw && typeof raw === 'object') return raw;
  const trimmed = String(raw || '').trim();
  if (trimmed.startsWith('{')) return JSON.parse(trimmed);
  const bin = atob(trimmed);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return JSON.parse(new TextDecoder().decode(bytes));
}

export function buildPaymentRequirements({ resource, description, amountAtomic, payTo, network = 'eip155:8453', asset, outputSchema }) {
  return {
    scheme: 'exact',
    network,
    maxAmountRequired: String(amountAtomic),
    amount: String(amountAtomic),
    resource,
    description,
    mimeType: 'application/json',
    payTo,
    maxTimeoutSeconds: 60,
    asset,
    ...(outputSchema ? { outputSchema } : {}),
    extra: { name: 'USD Coin', version: '2' },
  };
}

export function buildPaymentRequiredBody(requirements, serviceName) {
  return {
    x402Version: 2,
    error: 'Payment Required (Pro Bearer key or Base Mainnet USDC via x402)',
    resource: { url: requirements.resource, description: requirements.description, mimeType: 'application/json', serviceName },
    accepts: [requirements],
    ...(requirements.outputSchema
      ? {
          extensions: {
            bazaar: {
              info: {
                input: requirements.outputSchema.input,
                output: { type: 'json', example: requirements.outputSchema.example || { pro: true } },
              },
              schema: {
                type: 'object',
                properties: {
                  input: {
                    type: 'object',
                    properties: {
                      type: { type: 'string', const: 'http' },
                      method: { type: 'string', const: 'GET' },
                      queryParams: {
                        type: 'object',
                        properties: Object.fromEntries(
                          Object.entries(requirements.outputSchema.input?.queryParams || {}).map(
                            ([k, desc]) => [k, { type: String(desc).includes('integer') ? 'integer' : 'string', description: String(desc) }],
                          ),
                        ),
                      },
                    },
                  },
                  output: {
                    type: 'object',
                    properties: {
                      type: { type: 'string', const: 'json' },
                      example: requirements.outputSchema.output || { type: 'object' },
                    },
                  },
                },
              },
            },
          },
        }
      : {}),
  };
}

async function callFacilitator(urls, endpoint, body, fetchImpl) {
  let lastRes = null;
  let lastData = {};
  for (const base of urls) {
    try {
      const res = await fetchImpl(`${base.replace(/\/+$/, '')}/${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body,
      });
      const data = await res.json().catch(() => ({}));
      if (res.status < 500) return { res, data, base };
      lastRes = res;
      lastData = data;
    } catch {
      lastRes = { ok: false, status: 502 };
    }
  }
  return { res: lastRes || { ok: false, status: 502 }, data: lastData, base: urls[0] };
}

export async function verifyAndExecutePaid({ resourceUrl, paymentRaw, env, routeSpec, handler, fetchImpl = fetch }) {
  const payTo = env.PAY_TO || '0xb7101421A2275B6C6c19F4bB4513c348337bBdfa';
  const network = env.NETWORK || 'eip155:8453';
  const asset = env.USDC_ASSET || '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
  const facilitators = [env.FACILITATOR_URL || 'https://facilitator.payai.network'];
  if (env.FALLBACK_FACILITATOR_URL && env.FALLBACK_FACILITATOR_URL !== facilitators[0]) {
    facilitators.push(env.FALLBACK_FACILITATOR_URL);
  }

  const requirements = buildPaymentRequirements({
    resource: resourceUrl,
    description: routeSpec.description,
    amountAtomic: routeSpec.amountAtomic,
    payTo,
    network,
    asset,
    outputSchema: routeSpec.outputSchema,
  });

  if (!paymentRaw) return { ok: false, status: 402, requirements };

  let paymentPayload;
  try {
    paymentPayload = b64DecodeJson(paymentRaw);
  } catch {
    return { ok: false, status: 402, error: 'Malformed X-PAYMENT / PAYMENT-SIGNATURE payload', requirements };
  }

  const x402Version = paymentPayload.x402Version || 2;
  const verifyReqs = x402Version === 1 ? { ...requirements, network: 'base' } : requirements;
  const verifyBody = JSON.stringify({ x402Version, paymentPayload, paymentRequirements: verifyReqs });

  const { res: verifyRes, data: verifyData, base: chosenFacilitator } = await callFacilitator(facilitators, 'verify', verifyBody, fetchImpl);
  if (!verifyRes.ok || !verifyData.isValid) {
    return { ok: false, status: 402, error: 'Payment verification failed', invalidReason: verifyData.invalidReason || `HTTP ${verifyRes.status}`, requirements };
  }

  let data;
  try {
    data = await handler();
  } catch (err) {
    return { ok: false, status: err.status || 502, error: err.message, charged: false };
  }
  if (data === null) return { ok: false, status: 404, error: 'Resource not found', charged: false };

  const { res: settleRes, data: settleData } = await callFacilitator([chosenFacilitator], 'settle', verifyBody, fetchImpl);
  if (!settleRes.ok || settleData.success === false) {
    return { ok: false, status: 402, error: 'Payment settlement failed', detail: settleData.errorReason || `HTTP ${settleRes.status}` };
  }

  const receipt = {
    success: true,
    transaction: settleData.transaction || settleData.txHash || null,
    network: settleData.network || network,
    payer: settleData.payer || verifyData.payer || null,
  };
  return { ok: true, status: 200, data, receipt, encodedReceipt: b64Encode(receipt) };
}

export async function handlePaidRequest({ request, env, routeSpec, handler, fetchImpl = fetch, serviceName = 'Nordic Tender & Brreg Radar' }) {
  const paymentHeader = request.headers.get('X-PAYMENT') || request.headers.get('PAYMENT-SIGNATURE');
  const result = await verifyAndExecutePaid({ resourceUrl: request.url, paymentRaw: paymentHeader, env, routeSpec, handler, fetchImpl });

  if (!result.ok) {
    const body = result.status === 402 && result.requirements && !paymentHeader
      ? buildPaymentRequiredBody(result.requirements, serviceName)
      : {
          error: result.error || 'Payment required',
          ...(result.invalidReason ? { invalidReason: result.invalidReason } : {}),
          ...(result.detail ? { detail: result.detail } : {}),
          ...(result.charged === false ? { charged: false } : {}),
          ...(result.requirements ? { accepts: [result.requirements] } : {}),
        };
    return new Response(JSON.stringify(body, null, 2), {
      status: result.status,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        ...(result.status === 402 && result.requirements ? { 'PAYMENT-REQUIRED': b64Encode(buildPaymentRequiredBody(result.requirements, serviceName)) } : {}),
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Expose-Headers': 'PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE',
      },
    });
  }

  return new Response(JSON.stringify(result.data, null, 2), {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'X-PAYMENT-RESPONSE': result.encodedReceipt,
      'PAYMENT-RESPONSE': result.encodedReceipt,
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Expose-Headers': 'PAYMENT-RESPONSE, X-PAYMENT-RESPONSE',
    },
  });
}
