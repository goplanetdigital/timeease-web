import { createHash, randomUUID } from 'node:crypto';
import { get, put, del } from '@vercel/blob';
import { NextRequest, NextResponse } from 'next/server';
import { Pool, type PoolClient } from 'pg';
import { RESUME_HOST, RESUME_PROJECT, RESUME_XLSX_BASE64 } from '../../../../lib/isolated-delivery-fixtures';
import { FIXED_PREVIEW_ALIAS } from '../../../../lib/isolated-preview-alias';
import { claimPaidJob } from '../../../../lib/paid-job-claim';
import { persistedDeliveryArtifact, XLSX_TYPE } from '../../../../lib/persisted-delivery-artifact';
import { TEST_RECIPIENT, syntheticInvoicePdf } from '../../../../lib/preview-order-fixture';
import { previewBlobOptions } from '../../../../lib/preview-runtime-evidence';
import { reversalBearer } from '../../../../lib/preview-shopify-reversal';
import { isAllowedTestRecipient, isIsolatedPreview, PREVIEW_NEON_BRANCH, PREVIEW_NEON_PROJECT } from '../../../../lib/test-worker-guards';
import { claimV2Outbox, completeV2Outbox, failV2OutboxBeforeSend, inspectV2Outbox, publishV2Result, requireV2OutboxSchema } from '../../../../lib/v2-delivery-outbox';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const fixtures = {
  delivery: { id: '186cb98b-aead-4da6-bfd9-c7531fc62204', order: '900000002611291' },
  failure: { id: '7e815348-157b-4010-bdef-217177143301', order: '900000002611292' },
} as const;
const shop = 'timeease-final-acceptance.example.invalid';
const deadline = Date.parse('2026-11-29T18:00:00Z');
const testWorkbook = Buffer.from(RESUME_XLSX_BASE64, 'base64');
const workbookHash = createHash('sha256').update(testWorkbook).digest('hex');
const reply = (status: number, data: Record<string, unknown>) => NextResponse.json(data, {
  status, headers: { 'Cache-Control': 'no-store' },
});

function deny(request: NextRequest) {
  const env = process.env;
  const host = new URL(request.url).hostname;
  if (Date.now() >= deadline || !isIsolatedPreview(env) ||
      env.VERCEL_PROJECT_ID !== RESUME_PROJECT ||
      env.VERCEL_GIT_COMMIT_REF !== 'diagnostics/pr20-final-shopify-reversal' ||
      !env.VERCEL_URL || (host !== env.VERCEL_URL && host !== FIXED_PREVIEW_ALIAS) ||
      !isAllowedTestRecipient(TEST_RECIPIENT, env.TIMEEASE_TEST_ALLOWED_RECIPIENT)) {
    return reply(404, { error: 'ISOLATED_ACCEPTANCE_CLOSED' });
  }
  if (!reversalBearer(request.headers.get('authorization') || '', env.TIMEEASE_TEST_WORKER_SECRET)) {
    return reply(401, { error: 'UNAUTHORIZED' });
  }
  if (!/^[a-f0-9]{40}$/.test(env.VERCEL_GIT_COMMIT_SHA || '') ||
      request.headers.get('x-timeease-preview-commit') !== env.VERCEL_GIT_COMMIT_SHA) {
    return reply(409, { error: 'PREVIEW_COMMIT_MISMATCH' });
  }
  return null;
}

async function withFixture(
  kind: keyof typeof fixtures,
  operation: (client: PoolClient, id: string, row: Record<string, unknown>) => Promise<NextResponse>,
) {
  let client: PoolClient | undefined;
  let pool: Pool | undefined;
  try {
    const url = new URL(process.env.TIMEEASE_DB_DATABASE_URL || '');
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.hostname !== RESUME_HOST ||
        url.username !== 'timeease_worker_limited' || url.pathname !== '/neondb') {
      return reply(503, { error: 'ISOLATED_DB_REQUIRED' });
    }
    url.searchParams.set('sslmode', 'verify-full');
    pool = new Pool({ connectionString: url.toString(), max: 1, connectionTimeoutMillis: 4000, statement_timeout: 5000 });
    client = await pool.connect();
    const tls = client.connection.stream as unknown as { authorized?: boolean; encrypted?: boolean; getProtocol?: () => string | null };
    if (tls.authorized !== true || tls.encrypted !== true || !['TLSv1.2', 'TLSv1.3'].includes(tls.getProtocol?.() || '')) {
      return reply(503, { error: 'VERIFIED_TLS_REQUIRED' });
    }
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout='3s'");
    const identity = (await client.query(
      `SELECT current_user AS role, current_database() AS db,
       current_setting('neon.project_id',true) AS project, current_setting('neon.branch_id',true) AS branch,
       (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname=current_user) AS elevated,
       pg_has_role(current_user,'neon_superuser','MEMBER') AS admin,
       has_table_privilege(current_user,'public.timeease_v2_orders','INSERT') OR
       has_table_privilege(current_user,'public.timeease_v2_orders','DELETE') AS forbidden`,
    )).rows[0];
    if (identity?.role !== 'timeease_worker_limited' || identity?.db !== 'neondb' ||
        identity.project !== PREVIEW_NEON_PROJECT || identity.branch !== PREVIEW_NEON_BRANCH ||
        identity.elevated !== false || identity.admin !== false || identity.forbidden !== false) {
      return reply(503, { error: 'ISOLATED_DB_REQUIRED' });
    }
    await requireV2OutboxSchema(client);
    const fixture = fixtures[kind];
    const row = (await client.query(
      'SELECT * FROM public.timeease_v2_orders WHERE intake_id=$1 FOR UPDATE', [fixture.id],
    )).rows[0];
    if (!row || row.shopify_order_id !== fixture.order || row.shopify_shop_domain !== shop ||
        row.variant_id !== 'synthetic-invoice' || row.customer_email !== TEST_RECIPIENT ||
        Number(row.amount_usd) !== 1 || row.source_manifest_path !== `intake-v2/${fixture.id}/manifest.json`) {
      return reply(409, { error: 'FIXED_SYNTHETIC_ORDER_REQUIRED' });
    }
    const result = await operation(client, fixture.id, row);
    await client.query('COMMIT');
    return result;
  } catch {
    return reply(503, { error: 'ISOLATED_ACCEPTANCE_FAILED', send: false });
  } finally {
    await client?.query('ROLLBACK').catch(() => {});
    client?.release();
    await pool?.end().catch(() => {});
  }
}

export async function GET(request: NextRequest) {
  const error = deny(request);
  if (error) return error;
  if (new URL(request.url).search) return reply(400, { error: 'FIXED_ROUTE_REQUIRED' });
  return withFixture('delivery', async (client, id) => {
    const options = await previewBlobOptions(process.env);
    const found = await persistedDeliveryArtifact(id, client, async path => {
      const file = await get(path, { ...options, access: 'private', useCache: false });
      return file?.statusCode === 200 ? { stream: file.stream, ...file.blob } : null;
    });
    if (!found) return reply(409, { error: 'ARTIFACT_UNAVAILABLE' });
    return new NextResponse(found.stream, { headers: {
      'Content-Type': XLSX_TYPE, 'Content-Disposition': 'attachment; filename="timeease-final-synthetic.xlsx"',
      'Cache-Control': 'private, no-store', 'X-TimeEase-XLSX-SHA256': workbookHash,
    } });
  });
}

export async function POST(request: NextRequest) {
  const error = deny(request);
  if (error) return error;
  if (new URL(request.url).search || request.headers.get('content-type') !== 'application/json' || !request.body) {
    return reply(400, { error: 'FIXED_JSON_REQUIRED' });
  }
  const reader = request.body.getReader();
  let payload: Record<string, unknown>;
  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > 512) return reply(413, { error: 'BODY_TOO_LARGE' });
      chunks.push(part.value);
    }
    payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return reply(400, { error: 'FIXED_JSON_REQUIRED' });
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
      (payload.kind !== 'delivery' && payload.kind !== 'failure')) {
    return reply(400, { error: 'FIXED_CASE_REQUIRED' });
  }
  const kind = payload.kind;
  const action = payload.action;
  const allowed = action === 'receipt' ? ['kind', 'action', 'deliveryId', 'messageId'] : ['kind', 'action'];
  if (Object.keys(payload).some(key => !allowed.includes(key))) return reply(400, { error: 'FIXED_FIELDS_REQUIRED' });

  return withFixture(kind, async (client, id, row) => {
    const path = `results-v2/${id}/consolidated.xlsx`;
    if (action === 'stage') {
      if (row.status !== 'PAID' || row.processing_attempts !== 0 || row.result_path || row.delivery_message_id) {
        return reply(409, { error: 'FRESH_FIXTURE_REQUIRED' });
      }
      if (!await claimPaidJob(id, client)) throw Error('CLAIM_FAILED');
      const options = await previewBlobOptions(process.env);
      const pdf = syntheticInvoicePdf();
      const source = `intake-v2/${id}/file-001.pdf`;
      const object = { ...options, access: 'private' as const, addRandomSuffix: false, allowOverwrite: false };
      await put(source, pdf, { ...object, contentType: 'application/pdf' });
      await put(String(row.source_manifest_path), JSON.stringify({
        id, synthetic: true, service: 'invoice', files: [{ pathname: source, bytes: pdf.length, originalName: 'synthetic-invoice.pdf' }],
      }), { ...object, contentType: 'application/json' });
      await put(path, testWorkbook, { ...object, contentType: XLSX_TYPE });
      if (await publishV2Result(id, path, randomUUID(), client) !== 'ENQUEUED') throw Error('PUBLISH_FAILED');
      return reply(200, { staged: true, fixture: id, attempt: 1, workbookHash });
    }
    if (action === 'claim') {
      const status = await claimV2Outbox(id, client);
      const pair = await inspectV2Outbox(id, client);
      return reply(status === 'CLAIMED' ? 200 : 409, {
        outbox: status, deliveryId: pair.ledger?.delivery_id,
        send: status === 'CLAIMED' && kind === 'delivery', synthetic: true,
      });
    }
    if (action === 'receipt' && kind === 'delivery') {
      if (typeof payload.messageId !== 'string' || !/^[a-f0-9]{10,64}$/i.test(payload.messageId)) {
        return reply(400, { error: 'GMAIL_MESSAGE_ID_REQUIRED' });
      }
      const pair = await inspectV2Outbox(id, client);
      if (!pair.ledger || pair.ledger.delivery_id !== payload.deliveryId) {
        return reply(409, { error: 'DELIVERY_ID_MISMATCH' });
      }
      const result = await completeV2Outbox(id, payload.messageId, client);
      return reply(result === 'REJECTED' ? 409 : 200, { receipt: result, send: false });
    }
    if (action === 'fail' && kind === 'failure') {
      const quarantined = await failV2OutboxBeforeSend(id, client);
      return reply(quarantined ? 200 : 409, { quarantined, send: false, noAutoRetry: true });
    }
    if (action === 'status') {
      const pair = await inspectV2Outbox(id, client);
      return reply(200, { orderStatus: row.status, orderAttempts: row.processing_attempts,
        outboxStatus: pair.outbox?.status, deliveryStatus: pair.ledger?.status,
        providerReceipt: Boolean(pair.ledger?.provider_message_id), send: false });
    }
    if (action === 'cleanup') {
      if (!['DELIVERED', 'REVIEW_REQUIRED'].includes(String(row.status))) {
        return reply(409, { error: 'TERMINAL_FIXTURE_REQUIRED' });
      }
      const options = await previewBlobOptions(process.env);
      await del([path, String(row.source_manifest_path), `intake-v2/${id}/file-001.pdf`], options);
      return reply(200, { cleaned: true, send: false });
    }
    return reply(400, { error: 'FIXED_ACTION_REQUIRED' });
  });
}
