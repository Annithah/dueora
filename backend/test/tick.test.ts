import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';

import { createApp } from '../src/app.js';

import { createTestContext } from './helpers/context.js';

const SECRET = 'tick-secret-0123456789';
const ctx = createTestContext({}, { SERVERLESS: 'true', CRON_SECRET: SECRET });
const app = createApp(ctx);
const plain = createTestContext();
const plainApp = createApp(plain);

afterAll(async () => {
  await ctx.db.$disconnect();
  await plain.db.$disconnect();
});

describe('/internal/tick (serverless worker, D42)', () => {
  it('is not mounted unless SERVERLESS is on', async () => {
    const res = await request(plainApp).post('/internal/tick');
    expect(res.status).toBe(404);
  });

  it('runs one worker cycle with the secret, as often as asked', async () => {
    for (let i = 0; i < 2; i++) {
      const res = await request(app)
        .post('/internal/tick')
        .set('authorization', `Bearer ${SECRET}`);
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('ok');
    }
    const cron = await request(app).get('/internal/tick').set('authorization', `Bearer ${SECRET}`);
    expect(cron.status).toBe(200);
  });

  it('lets an open call through at most once a minute', async () => {
    const first = await request(app).post('/internal/tick');
    expect(first.status).toBe(200);
    const second = await request(app).post('/internal/tick').set('authorization', 'Bearer wrong');
    expect(second.status).toBe(429);
  });
});
