/**
 * Opt-in (npm run cloud:rehearse): builds the test fixture through the API into a SQLite file and
 * saves it at $CLOUD_REHEARSAL_OUT, so scripts/rehearse-cloud.mjs can move it to Postgres and drive
 * the Vercel entry against it (D42). Skipped in the normal test run.
 */
import { copyFileSync } from 'node:fs';

import Database from 'better-sqlite3';
import { afterAll, describe, expect, it } from 'vitest';

import { createApp } from '../src/app.js';
import { workOnce } from '../src/notifications/scheduler.js';

import { createTestContext } from './helpers/context.js';
import { buildFixture } from './helpers/fixture.js';

const out = process.env.CLOUD_REHEARSAL_OUT;
const ctx = createTestContext();
const app = createApp(ctx);

afterAll(async () => {
  await ctx.db.$disconnect();
});

describe.skipIf(!out)('cloud rehearsal data', () => {
  it('writes a SQLite file with companies, members, bills, payments, a reference and notifications', async () => {
    ctx.clock.set('2026-11-02T07:00:00Z');
    const fx = await buildFixture(app, ctx);
    const ref = await fx
      .as('admin')
      .patch(`/api/v1/bills/${fx.billIds.internet}`)
      .send({ accountReference: 'REF-REHEARSAL-4242' });
    expect(ref.status).toBe(200);
    await workOnce(ctx, 'rehearsal');
    await ctx.db.$disconnect();
    const file = ctx.env.DATABASE_URL.replace(/^file:/, '');
    const raw = new Database(file);
    raw.pragma('wal_checkpoint(TRUNCATE)');
    raw.close();
    copyFileSync(file, out!);
  });
});
