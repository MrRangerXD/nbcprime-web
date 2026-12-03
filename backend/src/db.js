import pg from 'pg';
import { env } from './config/env.js';

const { Pool } = pg;

// pooler saturation / transient network — ek retry se kaafi baar bach jaata hai
const RETRYABLE = new Set(['EMAXCONNSESSION', 'ECONNRESET', 'ETIMEDOUT', '57P01', '08006']);

const poolConfig = {
  // serverless: har lambda apna pool banata hai -> 1 hi sahi
  max: env.DB_POOL_MAX || 1,
  min: 0,
  idleTimeoutMillis: 10000,
  connectionTimeoutMillis: 15000,
  query_timeout: env.DB_QUERY_TIMEOUT || 20000,
  allowExitOnIdle: true,
};

// FIX: connectionString undefined hone pe bhi crash na ho
if (env.DATABASE_URL) poolConfig.connectionString = env.DATABASE_URL;
if (env.DB_SSL) poolConfig.ssl = { rejectUnauthorized: false };
if (env.DB_STATEMENT_TIMEOUT > 0) poolConfig.statement_timeout = env.DB_STATEMENT_TIMEOUT;

export const pool = new Pool(poolConfig);

// FIX: idle client marne par pool 'error' emit karta hai -> listener na ho to process crash
pool.on('error', (err) => console.error('[pg] idle client error:', err.message));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// FIX: EMAXCONNSESSION / reset pe turant fail na ho, chhota wait karke ek retry
async function run(text, params = []) {
  try {
    return await pool.query(text, params);
  } catch (err) {
    const saturated =
      RETRYABLE.has(err.code) || /max clients reached|too many connections/i.test(err.message || '');
    if (!saturated) throw err;
    console.warn('[pg] retry after saturation:', err.message);
    await sleep(150);
    return pool.query(text, params);
  }
}

export async function connectDB() {
  const client = await pool.connect();
  try {
    await client.query('SELECT 1');
    console.log('[db] postgres connected');
  } finally {
    client.release();
  }
}

const camel = (s) => s.replace(/_([a-z])/g, (_, c) => c.toUpperCase());

export function mapRow(row) {
  if (!row) return row;
  const out = {};
  for (const key of Object.keys(row)) {
    out[key] = row[key];
    out[camel(key)] = row[key];
  }
  if (out.id !== undefined) out._id = String(out.id);
  return out;
}

export async function q(text, params = []) { return run(text, params); }

export async function many(text, params = []) {
  const res = await run(text, params);
  return res.rows.map(mapRow);
}

export async function one(text, params = []) {
  const res = await run(text, params);
  return res.rows[0] ? mapRow(res.rows[0]) : null;
}

export async function scalar(text, params = []) {
  const res = await run(text, params);
  if (!res.rows[0]) return null;
  return Object.values(res.rows[0])[0];
}

// multi-step kaam ek connection pe, retry ke bina (rollback safe)
export async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const out = await fn(client);
    await client.query('commit');
    return out;
  } catch (err) {
    await client.query('rollback').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}