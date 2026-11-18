import { timingSafeEqual } from 'node:crypto';

import { Router, type Request, type Response } from 'express';

import type { AppContext } from '../context.js';
import { workOnce } from '../notifications/scheduler.js';

/** Unauthenticated calls run at most this often per instance; the work itself is idempotent. */
export const OPEN_TICK_INTERVAL_MS = 60_000;

function hasSecret(req: Request, secret: string | undefined): boolean {
  if (!secret) return false;
  const header = req.headers.authorization ?? '';
  const given = Buffer.from(header.replace(/^Bearer\s+/i, ''));
  const expected = Buffer.from(secret);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Serverless replacement for the worker loop (D42). Each call plans the current 15-minute reminder
 * slot and runs the jobs that are due. Safe to call often or concurrently: reminders carry dedupe
 * keys and jobs are claimed with a lease, so nothing is sent twice.
 */
export function tickRouter(ctx: AppContext): Router {
  const router = Router();
  let lastOpenRun = 0;
  let running: Promise<unknown> | null = null;

  const handle = async (req: Request, res: Response) => {
    const now = Date.now();
    if (!hasSecret(req, ctx.env.CRON_SECRET)) {
      if (now - lastOpenRun < OPEN_TICK_INTERVAL_MS) {
        res.status(429).json({ status: 'skipped', reason: 'too soon' });
        return;
      }
      lastOpenRun = now;
    }
    if (running) {
      res.status(202).json({ status: 'already running' });
      return;
    }
    const started = Date.now();
    running = workOnce(ctx, 'serverless');
    try {
      const stats = await running;
      res.json({ status: 'ok', ms: Date.now() - started, stats });
    } catch (err) {
      ctx.logger.error({ err }, 'Tick failed');
      res.status(500).json({ status: 'error' });
    } finally {
      running = null;
    }
  };

  router.post('/internal/tick', handle);
  // Vercel Cron sends GET with "Authorization: Bearer $CRON_SECRET".
  router.get('/internal/tick', handle);
  return router;
}
