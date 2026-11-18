import type { IncomingMessage, ServerResponse } from 'node:http';

import type { Express } from 'express';

import { createApp } from './app.js';
import { createContext } from './bootstrap.js';
import { loadEnv } from './config/env.js';
import { initSentry } from './lib/sentry.js';

/**
 * Vercel serverless entry (D42). One app per function instance, built on the first request.
 * Vercel provides the production host name, so API_BASE_URL can stay unset there.
 */
let app: Express | undefined;

function build(): Express {
  const source = { ...process.env };
  if (!source.API_BASE_URL?.startsWith('https://') && source.VERCEL_PROJECT_PRODUCTION_URL) {
    source.API_BASE_URL = `https://${source.VERCEL_PROJECT_PRODUCTION_URL}`;
  }
  source.SERVERLESS ??= 'true';
  source.RUN_WORKER_IN_API = 'false';
  // Neon through the Vercel integration names the pooled URL DATABASE_URL; fall back to POSTGRES_URL.
  source.DATABASE_URL ??= source.POSTGRES_PRISMA_URL ?? source.POSTGRES_URL;
  const env = loadEnv(source);
  const ctx = createContext(env);
  if (initSentry(env, process.env.npm_package_version)) ctx.logger.info('Sentry error reporting on');
  return createApp(ctx);
}

export default function handler(req: IncomingMessage, res: ServerResponse): void {
  try {
    app ??= build();
  } catch (err) {
    // Usually a missing setting; the message names the variable, never its value.
    process.stderr.write(`DueOra failed to start: ${err instanceof Error ? err.message : String(err)}\n`);
    res.statusCode = 500;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ error: { code: 'SERVER_MISCONFIGURED', message: 'The server is not configured yet.' } }));
    return;
  }
  app(req as Parameters<Express>[0], res as Parameters<Express>[1]);
}
