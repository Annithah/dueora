#!/usr/bin/env node
/**
 * One-time move of the DueOra data from the SQLite file on the PC to PostgreSQL (Neon), D42.
 *
 *   node scripts/copy-sqlite-to-postgres.mjs --from <path to dueora.db> --to <postgres URL>
 *
 * The target must already be migrated (prisma/postgres/migrations) and empty; the script refuses
 * to write into a database that has rows. Everything is copied in one transaction, so a failure
 * leaves the target empty. Row counts are compared at the end. Encrypted reference numbers are
 * copied as they are (never decrypted), so the server needs the same ACCOUNT_REF_SECRET.
 */
import Database from 'better-sqlite3';
import pg from 'pg';

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const from = arg('--from');
const to = arg('--to');
if (!from || !to) {
  console.error(
    'Usage: node scripts/copy-sqlite-to-postgres.mjs --from <dueora.db> --to <postgres URL>',
  );
  process.exit(2);
}

/** SQLite DateTime values may be ISO text or epoch milliseconds. */
function toDate(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number' || typeof v === 'bigint') return new Date(Number(v));
  const s = String(v);
  if (/^\d+$/.test(s)) return new Date(Number(s));
  return new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s.replace(' ', 'T')}Z`);
}

export function convert(value, pgType) {
  if (value === null || value === undefined) return null;
  if (pgType === 'bool')
    return value === true || value === 1 || value === 1n || value === '1' || value === 'true';
  if (pgType.startsWith('timestamp') || pgType === 'date') return toDate(value);
  if (pgType === 'json' || pgType === 'jsonb')
    return typeof value === 'string' ? value : JSON.stringify(value);
  if (pgType === 'int8') return value.toString();
  return value;
}

/** Order tables so every foreign key points at a table that is already filled. */
export function orderTables(tables, fks) {
  const done = new Set();
  const out = [];
  const visit = (t, path = new Set()) => {
    if (done.has(t) || path.has(t)) return;
    path.add(t);
    for (const fk of fks) if (fk.table === t && fk.ref !== t) visit(fk.ref, path);
    done.add(t);
    out.push(t);
  };
  for (const t of tables) visit(t);
  return out;
}

const q = (id) => `"${id.replace(/"/g, '""')}"`;

async function main() {
  const lite = new Database(from, { readonly: true, fileMustExist: true });
  const client = new pg.Client({ connectionString: to });
  await client.connect();
  try {
    const { rows: tableRows } = await client.query(
      `select table_name from information_schema.tables
       where table_schema = 'public' and table_type = 'BASE TABLE' and table_name <> '_prisma_migrations'`,
    );
    const tables = tableRows.map((r) => r.table_name);
    if (!tables.length)
      throw new Error('The target has no tables. Run the Postgres migrations first.');
    const { rows: colRows } = await client.query(
      `select table_name, column_name, udt_name from information_schema.columns where table_schema = 'public'`,
    );
    const { rows: fks } = await client.query(
      `select cl.relname as table, rc.relname as ref, a.attname as column, ra.attname as ref_column
       from pg_constraint c
       join pg_class cl on cl.oid = c.conrelid
       join pg_class rc on rc.oid = c.confrelid
       join pg_namespace n on n.oid = cl.relnamespace and n.nspname = 'public'
       join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
       join pg_attribute ra on ra.attrelid = c.confrelid and ra.attnum = c.confkey[1]
       where c.contype = 'f'`,
    );

    for (const t of tables) {
      const { rows } = await client.query(`select count(*)::int as n from ${q(t)}`);
      if (rows[0].n > 0)
        throw new Error(
          `The target is not empty (${t} has ${rows[0].n} rows). Nothing was copied.`,
        );
    }

    const liteTables = new Set(
      lite
        .prepare(`select name from sqlite_master where type = 'table'`)
        .all()
        .map((r) => r.name),
    );
    const order = orderTables(tables, fks);
    const counts = [];
    await client.query('begin');
    for (const t of order) {
      if (!liteTables.has(t)) continue;
      const pgCols = new Map(
        colRows.filter((c) => c.table_name === t).map((c) => [c.column_name, c.udt_name]),
      );
      let rows = lite.prepare(`select * from ${q(t)}`).all();
      if (!rows.length) {
        counts.push([t, 0]);
        continue;
      }
      const cols = Object.keys(rows[0]).filter((c) => pgCols.has(c));
      // Rows that point at other rows of the same table (e.g. sub-categories) go after their parent.
      const selfFks = fks.filter((f) => f.table === t && f.ref === t);
      if (selfFks.length) {
        const placed = new Set();
        const sorted = [];
        let pending = rows;
        while (pending.length) {
          const next = [];
          for (const r of pending) {
            const ready = selfFks.every((f) => r[f.column] == null || placed.has(r[f.column]));
            if (ready) {
              sorted.push(r);
              for (const f of selfFks) placed.add(r[f.ref_column]);
            } else next.push(r);
          }
          if (next.length === pending.length)
            throw new Error(`Rows in ${t} point at rows that do not exist.`);
          pending = next;
        }
        rows = sorted;
      }
      const batch = 200;
      for (let i = 0; i < rows.length; i += batch) {
        const chunk = rows.slice(i, i + batch);
        const values = [];
        const tuples = chunk.map((r) => {
          const ph = cols.map((c) => {
            values.push(convert(r[c], pgCols.get(c)));
            return `$${values.length}`;
          });
          return `(${ph.join(', ')})`;
        });
        await client.query(
          `insert into ${q(t)} (${cols.map(q).join(', ')}) values ${tuples.join(', ')}`,
          values,
        );
      }
      counts.push([t, rows.length]);
    }
    for (const [t, n] of counts) {
      const { rows } = await client.query(`select count(*)::int as n from ${q(t)}`);
      if (rows[0].n !== n)
        throw new Error(`Count mismatch in ${t}: SQLite ${n}, Postgres ${rows[0].n}`);
    }
    await client.query('commit');
    console.log('Copied:');
    for (const [t, n] of counts) console.log(`  ${t.padEnd(32)} ${n}`);
  } catch (err) {
    await client.query('rollback').catch(() => {});
    throw err;
  } finally {
    await client.end();
    lite.close();
  }
}

if (process.argv[1] && /copy-sqlite-to-postgres\.mjs$/.test(process.argv[1])) {
  main().catch((err) => {
    console.error(`Copy failed: ${err.message}`);
    process.exit(1);
  });
}
