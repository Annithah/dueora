#!/usr/bin/env node
/**
 * Vercel build (D42): Prisma client for PostgreSQL, migrations, then the TypeScript build.
 * Migrations use the direct (unpooled) Neon URL; the app uses the pooled one at runtime.
 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const prisma = path.join(root, 'node_modules/prisma/build/index.js');
const runtimeUrl =
  process.env.DATABASE_URL ?? process.env.POSTGRES_PRISMA_URL ?? process.env.POSTGRES_URL;
const directUrl =
  process.env.DATABASE_URL_UNPOOLED ?? process.env.POSTGRES_URL_NON_POOLING ?? runtimeUrl;
if (!runtimeUrl || !/^postgres(ql)?:\/\//.test(runtimeUrl)) {
  throw new Error(
    'DATABASE_URL must be a postgres:// URL. Connect a Neon database to this Vercel project (Storage tab).',
  );
}

const env = {
  ...process.env,
  PRISMA_SCHEMA: 'prisma/postgres/schema.prisma',
  PRISMA_MIGRATIONS: 'prisma/postgres/migrations',
};
const run = (args, extra = {}) =>
  execFileSync(process.execPath, args, { cwd: root, stdio: 'inherit', env: { ...env, ...extra } });

run([prisma, 'generate']);
run([prisma, 'migrate', 'deploy'], { DATABASE_URL: directUrl });
run([path.join(root, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.build.json']);
run([path.join(root, 'scripts/copy-assets.mjs')]);
