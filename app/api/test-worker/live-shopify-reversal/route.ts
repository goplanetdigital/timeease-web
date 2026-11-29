import { createHmac, timingSafeEqual } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { shopifyPaymentState } from '../../../../lib/shopify-payment-state';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const host = 'timeease-reversal-check-60edf40.vercel.app';
const branch = 'diagnostics/pr20-final-shopify-reversal';
const project = 'prj_2w1jB9WzF64hLNb6jRDxQw3LGSKR';
const deadline = Date.parse('2026-11-29T18:00:00Z');
const maxBodyBytes = 1024 * 1024;

function reply(status: number, body: Record<string, unknown>) {
  return NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

export async function POST(request: NextRequest) {
  const env = process.env;
  if (Date.now() >= deadline || new URL(request.url).hostname !== host ||
      env.VERCEL_ENV !== 'production' || env.VERCEL_PROJECT_ID !== project ||
      env.VERCEL_GIT_COMMIT_REF !== branch ||
      env.TIMEEASE_RELEASE_ACCEPTING_WORK !== 'false' || env.TIMEEASE_RELEASE_SEND_ENABLED !== 'false') {
    return reply(404, { error: 'ACCEPTANCE_CLOSED' });
  }

  const topic = request.headers.get('x-shopify-topic');
  if (topic !== 'orders/cancelled' && topic !== 'refunds/create') {
    return reply(422, { error: 'REVERSAL_TOPIC_REQUIRED' });
  }
  const secret = env.SHOPIFY_WEBHOOK_SECRET;
  if (!secret || !env.SHOPIFY_SHOP_DOMAIN) return reply(503, { error: 'SHOPIFY_SCOPE_MISSING' });
  if (request.headers.get('x-shopify-shop-domain') !== env.SHOPIFY_SHOP_DOMAIN) {
    return reply(403, { error: 'UNEXPECTED_SHOP' });
  }
  const signature = request.headers.get('x-shopify-hmac-sha256');
  if (!signature || !/^[A-Za-z0-9+/]{43}=$/.test(signature)) {
    return reply(401, { error: 'INVALID_WEBHOOK_SIGNATURE' });
  }
  if (!request.body) return reply(400, { error: 'BODY_REQUIRED' });
  const hmac = createHmac('sha256', secret);
  const reader = request.body.getReader();
  let bytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxBodyBytes) return reply(413, { error: 'BODY_TOO_LARGE' });
      hmac.update(chunk.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (!timingSafeEqual(hmac.digest(), Buffer.from(signature, 'base64'))) {
    return reply(401, { error: 'INVALID_WEBHOOK_SIGNATURE' });
  }

  // The signed payload is discarded. Only the topic is used to classify a fixed synthetic fixture.
  const fixture = topic === 'orders/cancelled'
    ? { id: '900000001109002', test: false }
    : { order_id: '900000001109003' };
  const state = shopifyPaymentState(topic, fixture);
  if (state.kind !== 'HOLD') return reply(500, { error: 'EXPECTED_HOLD_CLASSIFICATION' });
  console.info('timeease_acceptance_shopify_reversal', {
    topic, signatureVerified: true, syntheticOrderId: state.orderId, expectedHold: state.reason,
  });
  return reply(200, { verified: true, topic, expectedHold: state.reason, mutated: false });
}
