#!/usr/bin/env node
/**
 * Rehearses the move to the cloud on this PC, without any account (D42):
 *  1. the opt-in test test/cloud.rehearsal.test.ts writes a realistic SQLite file;
 *  2. an in-memory Postgres (PGlite) gets prisma/postgres/migrations;
 *  3. scripts/copy-sqlite-to-postgres.mjs copies the data;
 *  4. the Vercel entry (dist/vercel.js, built with the Postgres client) serves real requests:
 *     health, sign-in, bills, reference reveal, reports, exports, alerts, the reminder tick.
 * The SQLite Prisma client and dist/ are rebuilt at the end, whatever happens.
 *
 *   npm run cloud:rehearse
 *   (needs PGlite: npm i --no-save @electric-sql/pglite @electric-sql/pglite-socket)
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '..');
const node = process.execPath;
const prisma = path.join(root, 'node_modules/prisma/build/index.js');
const tsc = path.join(root, 'node_modules/typescript/bin/tsc');
const copyScript = path.join(root, 'scripts/copy-sqlite-to-postgres.mjs');
const work = mkdtempSync(path.join(tmpdir(), 'dueora-cloud-'));
const sqliteFile = path.join(work, 'source.db');
const port = 54331;
const pgUrl = `postgresql://postgres:postgres@127.0.0.1:${port}/postgres?sslmode=disable`;
// Async on purpose: PGlite serves from this process, so the event loop must stay free.
const run = (args, env = {}, stdio = 'inherit') =>
  new Promise((resolve, reject) => {
    const child = spawn(node, args, { cwd: root, stdio, env: { ...process.env, ...env } });
    child.on('error', reject);
    child.on('exit', (code) =>
      code === 0 ? resolve() : reject(new Error(`${path.basename(args[0])} exited with ${code}`)),
    );
  });
const pgEnv = {
  PRISMA_SCHEMA: 'prisma/postgres/schema.prisma',
  PRISMA_MIGRATIONS: 'prisma/postgres/migrations',
  DATABASE_URL: pgUrl,
};

const checks = [];
const check = (name, ok, detail = '') => {
  checks.push([name, Boolean(ok)]);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};
const items = (body) => (Array.isArray(body) ? body : (body?.items ?? body?.data ?? []));

let pgServer;
try {
  console.log('1/4 Building the SQLite data through the API...');
  await run(
    [path.join(root, 'node_modules/vitest/vitest.mjs'), 'run', 'test/cloud.rehearsal.test.ts'],
    {
      CLOUD_REHEARSAL_OUT: sqliteFile,
    },
  );

  console.log('2/4 Starting Postgres (PGlite) and applying the Postgres migrations...');
  const { PGlite } = await import('@electric-sql/pglite');
  const { PGLiteSocketServer } = await import('@electric-sql/pglite-socket');
  const db = await PGlite.create();
  pgServer = new PGLiteSocketServer({ db, port, host: '127.0.0.1' });
  await pgServer.start();
  await run([prisma, 'generate'], pgEnv);
  await run([prisma, 'migrate', 'deploy'], pgEnv);

  console.log('3/4 Copying the data...');
  await run([copyScript, '--from', sqliteFile, '--to', pgUrl]);
  let refused = false;
  try {
    await run([copyScript, '--from', sqliteFile, '--to', pgUrl], {}, 'ignore');
  } catch {
    refused = true;
  }
  check('a second copy refuses the non-empty target', refused);

  console.log('4/4 Serving the Vercel entry against Postgres...');
  await run([tsc, '-p', 'tsconfig.build.json']);
  Object.assign(process.env, {
    NODE_ENV: 'production',
    DATABASE_URL: pgUrl,
    // PGlite's socket server takes one connection at a time.
    DATABASE_POOL_MAX: '1',
    VERCEL_PROJECT_PRODUCTION_URL: 'rehearsal.example.com',
    JWT_ACCESS_SECRET: 'test-secret-test-secret-test-secret-123456',
    ACCOUNT_REF_SECRET: 'test-account-reference-secret-0123456789abcdef',
    CRON_SECRET: 'rehearsal-cron-secret',
    LOG_LEVEL: process.env.REHEARSAL_LOG_LEVEL ?? 'silent',
  });
  const handler = (await import(pathToFileURL(path.join(root, 'dist/vercel.js')).href)).default;
  const server = createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, url, { token, workspace, body, headers = {} } = {}) => {
    const res = await fetch(base + url, {
      method,
      headers: {
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(workspace ? { 'x-workspace-id': workspace } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const type = res.headers.get('content-type') ?? '';
    return {
      status: res.status,
      body: type.includes('json') ? await res.json() : await res.arrayBuffer(),
    };
  };

  const health = await call('GET', '/health');
  check('GET /health on Postgres', health.status === 200 && health.body.database === 'ok');
  const admin = await call('POST', '/api/v1/auth/login', {
    body: { email: 'ada@fixture.test', password: 'correct-horse-9' },
  });
  check('sign in with the copied password hash', admin.status === 200, `${admin.status}`);
  const finance = await call('POST', '/api/v1/auth/login', {
    body: { email: 'finn@fixture.test', password: 'correct-horse-9' },
  });
  const token = admin.body.accessToken;
  const workspace = items((await call('GET', '/api/v1/workspaces', { token })).body)[0]?.id;
  check('workspace copied', workspace);
  const bills = await call('GET', '/api/v1/bills?limit=50', { token, workspace });
  const list = items(bills.body);
  check(
    '12 bills copied',
    bills.status === 200 && (bills.body.total ?? list.length) === 12,
    `${bills.body.total ?? list.length}`,
  );
  const internet = list.find((b) => b.name === 'Internet');
  const reveal =
    internet && (await call('GET', `/api/v1/bills/${internet.id}/reference`, { token, workspace }));
  check(
    'encrypted reference decrypts after the move',
    reveal?.status === 200 && JSON.stringify(reveal.body).includes('REF-REHEARSAL-4242'),
  );
  const companies = items((await call('GET', '/api/v1/companies', { token, workspace })).body);
  check('2 companies copied', companies.length === 2);
  const categories = items(
    (await call('GET', `/api/v1/categories?companyId=${companies[0]?.id}`, { token, workspace }))
      .body,
  );
  const create = await call('POST', '/api/v1/bills', {
    token: finance.body.accessToken,
    workspace,
    body: {
      name: 'New after move',
      companyId: companies[0]?.id,
      categoryId: categories[0]?.id,
      amountCents: 1_000,
      frequencyUnit: 'MONTH',
      frequencyInterval: 1,
      startDate: '2026-12-01',
      nextDueDate: '2026-12-01',
    },
  });
  check(
    'create a bill on Postgres (Finance)',
    create.status === 201,
    `${create.status} ${create.status === 201 ? '' : JSON.stringify(create.body)}`,
  );
  const pay =
    create.status === 201 &&
    (await call('POST', `/api/v1/bills/${create.body.id}/payments`, {
      token: finance.body.accessToken,
      workspace,
      body: { amountCents: 1_000, paidOn: new Date().toISOString().slice(0, 10), method: 'CARD' },
    }));
  check(
    'record a payment on Postgres',
    pay && pay.status === 201,
    `${pay?.status} ${pay?.status === 201 ? '' : JSON.stringify(pay?.body)}`,
  );
  const report = await call('GET', '/api/v1/reports?period=year&year=2026', { token, workspace });
  check('reports on Postgres', report.status === 200, `${report.status}`);
  const xlsx = await call('GET', '/api/v1/reports/export?format=xlsx&period=year&year=2026', {
    token,
    workspace,
  });
  check('Excel export on Postgres', xlsx.status === 200 && xlsx.body.byteLength > 1000);
  const pdf = await call('GET', '/api/v1/reports/export?format=pdf&period=year&year=2026', {
    token,
    workspace,
  });
  check('PDF export on Postgres', pdf.status === 200 && pdf.body.byteLength > 1000);
  const alerts = await call('GET', '/api/v1/notifications', { token, workspace });
  check(
    'in-app notifications copied',
    alerts.status === 200 && items(alerts.body).length > 0,
    `${items(alerts.body).length}`,
  );
  const tick = await call('POST', '/internal/tick', {
    headers: { authorization: 'Bearer rehearsal-cron-secret' },
  });
  check(
    'reminder tick runs on Postgres',
    tick.status === 200 && tick.body.status === 'ok',
    JSON.stringify(tick.body.stats ?? tick.body),
  );
  // Not repeated here: the next tick of the same day hits the expected unique-key claim, and PGlite's
  // socket server drops the connection after any SQL error (real Postgres does not). Repeated ticks
  // are covered by test/tick.test.ts, and every caught unique violation runs outside a transaction.
  server.close();
} catch (err) {
  console.error(err);
  check('rehearsal ran to the end', false, err instanceof Error ? err.message : String(err));
} finally {
  await pgServer?.stop().catch(() => {});
  console.log('Restoring the SQLite Prisma client and dist/...');
  await run([prisma, 'generate']);
  await run([tsc, '-p', 'tsconfig.build.json']);
  rmSync(work, { recursive: true, force: true });
}

const failed = checks.filter(([, ok]) => !ok);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
process.exit(failed.length || !checks.length ? 1 : 0);
