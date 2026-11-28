'use strict';

const { Client } = require('pg');

const project = 'odd-base-63790740';
const branch = 'br-wispy-river-aoo9eown';
const purposes = [
  ['worker', 'TIMEEASE_WORKER_DATABASE_URL', 'timeease_worker_limited'],
  ['payment', 'TIMEEASE_PAYMENT_DATABASE_URL', 'timeease_payment_limited'],
];

const identitySql = `
  SELECT current_database() = 'neondb' AS database_ok,
         current_user::text = $1 AS role_ok,
         current_setting('neon.project_id', true) = $2 AS project_ok,
         current_setting('neon.branch_id', true) = $3 AS branch_ok,
         current_setting('transaction_read_only') = 'on' AS read_only,
         NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole
              OR r.rolbypassrls OR r.rolreplication
              OR pg_has_role(current_user, 'neon_superuser', 'MEMBER')) AS role_restricted
  FROM pg_roles AS r WHERE r.rolname = current_user
`;

const privilegesSql = `
  SELECT NOT (has_table_privilege(current_user, 'public.timeease_v2_orders', 'DELETE')
       OR has_table_privilege(current_user, 'public.timeease_v2_orders', 'TRUNCATE')
       OR has_column_privilege(current_user, 'public.timeease_v2_orders', 'intake_id', 'UPDATE')
       OR has_column_privilege(current_user, 'public.timeease_v2_orders', 'shopify_order_id', 'UPDATE')
       OR has_column_privilege(current_user, 'public.timeease_v2_orders', 'source_manifest_path', 'UPDATE'))
       AS destructive_and_binding_writes_denied,
       NOT $1 OR NOT has_any_column_privilege(current_user, 'public.timeease_v2_orders', 'INSERT')
       AS worker_insert_denied,
       has_column_privilege(current_user, 'public.timeease_payment_holds', 'shopify_order_id', 'SELECT')
       AS holds_read_allowed,
       to_regclass('public.timeease_fulfillment_outbox') IS NOT NULL
       AND to_regclass('public.timeease_delivery_ledger') IS NOT NULL AS outbox_tables_present
`;

function configuration(env, key, role) {
  const url = new URL(env[key] ?? '');
  const host = url.hostname;
  if (!['postgres:', 'postgresql:'].includes(url.protocol)
      || !host.endsWith('.neon.tech')
      || (url.port && url.port !== '5432')
      || url.pathname !== '/neondb'
      || decodeURIComponent(url.username) !== role
      || !url.password) {
    throw new Error('invalid_connection_scope');
  }
  // Pass individual fields so query-string options cannot override role, host, CA or TLS.
  return {
    host, port: 5432, database: 'neondb', user: role,
    password: decodeURIComponent(url.password),
    ssl: { rejectUnauthorized: true, servername: host },
    enableChannelBinding: url.searchParams.get('channel_binding') === 'require',
    connectionTimeoutMillis: 6000, statement_timeout: 5000,
    application_name: 'timeease_production_readonly_probe',
  };
}

async function verify(env, [purpose, key, role], ClientType = Client) {
  let client;
  let stage = 'configuration';
  try {
    const options = configuration(env, key, role);
    client = new ClientType(options);
    stage = 'tls_and_login';
    await client.connect();
    const socket = client.connection.stream;
    if (socket.encrypted !== true || socket.authorized !== true) {
      return { purpose, passed: false, stage };
    }
    stage = 'identity';
    await client.query('BEGIN READ ONLY');
    const { rows: [identity] } = await client.query(identitySql, [role, project, branch]);
    const identityPassed = !!identity && Object.values(identity).every(value => value === true);
    if (!identityPassed) return { purpose, passed: false, stage, tlsVerified: true };
    stage = 'permissions';
    const { rows: [permissions] } = await client.query(privilegesSql, [purpose === 'worker']);
    return {
      purpose,
      passed: !!permissions && Object.values(permissions).every(value => value === true),
      tlsVerified: true, identity, permissions,
    };
  } catch {
    // Never emit driver diagnostics, connection strings, credentials or customer data.
    return { purpose, passed: false, stage };
  } finally {
    if (client) {
      if (stage === 'identity' || stage === 'permissions') {
        await client.query('ROLLBACK').catch(() => {});
      }
      await client.end().catch(() => {});
    }
  }
}

async function main(env) {
  if (env.VERCEL_ENV !== 'production'
      || env.VERCEL_PROJECT_ID !== 'prj_2w1jB9WzF64hLNb6jRDxQw3LGSKR') {
    console.log(JSON.stringify({ passed: false, stage: 'project_scope' }));
    return 1;
  }
  const checks = [];
  for (const purpose of purposes) checks.push(await verify(env, purpose));
  const passed = checks.every(check => check.passed);
  console.log(JSON.stringify({ passed, checks }));
  return passed ? 0 : 1;
}

module.exports = { configuration, verify };
if (require.main === module) {
  main(process.env).then(code => { process.exitCode = code; }, () => {
    console.log(JSON.stringify({ passed: false, stage: 'unexpected' }));
    process.exitCode = 1;
  });
}
