import express from 'express';
import QRCode from 'qrcode';
import * as dbModule from '../db.js';
import { env, adminIds, isOwner } from '../config/env.js';
import { getPrices, toCrypto, inrPerUsd } from '../lib/prices.js';
import { findPayment } from '../lib/chain.js';
import { botPost } from '../lib/botPush.js';

const router = express.Router();

const pool = dbModule.pool ?? dbModule.default ?? dbModule;
const q = (text, params) => pool.query(text, params);

const PLANS = {
  '10d': { label: '10 Days', days: 10, inr: 30 },
  '30d': { label: '30 Days', days: 30, inr: 80 },
  life:  { label: 'Lifetime', days: null, inr: 435 },
};
const COIN_ENV = { SOL: 'SOL_ADDRESS', LTC: 'LTC_ADDRESS' };
const TTL_MS = (env.PREMIUM_INTENT_TTL_MIN || 30) * 60_000;

const uid = (req) =>
  String(req.user?.id ?? req.user?.discordId ?? req.user?.discord_id ?? req.user?.user_id ?? '');
const needUser = (req, res, next) =>
  req.user ? next() : res.status(401).json({ error: 'unauthorized' });
const addressFor = (currency) => env[COIN_ENV[currency]] || '';

// owner / admins hamesha premium
const isPrivileged = (id) => isOwner(id) || adminIds.includes(String(id));

// ---------- bot se premium status ----------
// 30s cache: har render pe bot ko na maaro
const statusCache = new Map();
const CACHE_MS = 30_000;

async function botPremium(userId) {
  const base = String(env.BOT_API_URL || '').replace(/\/+$/, '');
  if (!base || !env.BOT_API_KEY) return null;

  const key = `bot:${userId}`;
  const hit = statusCache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.data;

  const headers = { 'X-API-Key': env.BOT_API_KEY };
  let result = null;

  // precise endpoint (expiry aware)
  try {
    const r = await fetch(`${base}/api/premium/check/${userId}`, {
      headers,
      signal: AbortSignal.timeout(4000),
    });
    if (r.ok) result = (await r.json())?.data || null;
  } catch (e) {
    console.warn('[premium] bot check failed:', e.message);
  }

  // fallback: purani list endpoint (agar check route deploy nahi hui)
  if (result === null) {
    try {
      const r = await fetch(`${base}/api/premium`, { headers, signal: AbortSignal.timeout(4000) });
      if (r.ok) {
        const list = ((await r.json())?.data || []).map(String);
        result = list.includes(String(userId))
          ? { premium: true, until: null, source: 'bot' }
          : { premium: false };
      }
    } catch (e) {
      console.warn('[premium] bot list failed:', e.message);
    }
  }

  if (result !== null) statusCache.set(key, { at: Date.now(), data: result });
  return result;
}

// ---------- unified status ----------
async function resolveStatus(userId) {
  if (isPrivileged(userId)) {
    return {
      premium: true,
      lifetime: true,
      until: null,
      source: 'owner',
      label: 'Premium',
      vip: 'Unlocked',
      support: 'Priority',
    };
  }

  const { rows } = await q('select * from premium_entitlements where user_id=$1', [String(userId)]);
  const e = rows[0];
  const dbActive = !!e && (!e.expires_at || new Date(e.expires_at) > new Date());

  let bot = null;
  if (!dbActive) bot = await botPremium(userId);

  const active = dbActive || !!bot?.premium;
  return {
    premium: active,
    lifetime: dbActive ? !e.expires_at : !!(bot?.premium && !bot?.until),
    until: dbActive ? e.expires_at : bot?.until || null,
    source: dbActive ? e.source : bot?.source || null,
    label: active ? 'Premium' : 'Free',
    vip: active ? 'Unlocked' : 'Locked',
    support: active ? 'Priority' : 'Standard',
  };
}

function paymentUri(intent) {
  const label = PLANS[intent.plan]?.label || 'Premium';
  return intent.currency === 'SOL'
    ? `solana:${intent.address}?amount=${intent.amount_crypto}&label=NBCPrime&message=${encodeURIComponent(label)}`
    : `litecoin:${intent.address}?amount=${intent.amount_crypto}&label=NBCPrime&message=${encodeURIComponent(label)}`;
}

const intentPayload = (row) => ({
  id: row.id,
  plan: row.plan,
  label: PLANS[row.plan]?.label || row.plan,
  currency: row.currency,
  amount: Number(row.amount_crypto),
  address: row.address,
  expiresAt: row.expires_at,
  uri: paymentUri(row),
  qr: `/api/premium/invoice/${row.id}/qr.svg`,
});

let sweeping = false;
function sweep() {
  if (sweeping) return;
  sweeping = true;
  setInterval(() => {
    q("update payment_intents set status='expired' where status='pending' and expires_at < now()")
      .catch(() => {});
  }, 120_000).unref?.();
}
sweep();

router.get('/plans', async (_req, res) => {
  const prices = await getPrices();
  const rate = inrPerUsd(prices);
  res.json({
    plans: Object.entries(PLANS).map(([id, v]) => ({
      id,
      label: v.label,
      inr: v.inr,
      usd: Number((v.inr / rate).toFixed(2)),
      days: v.days,
    })),
  });
});

router.get('/status', needUser, async (req, res) => {
  const me = uid(req);
  const status = await resolveStatus(me);

  const { rows: pend } = await q(
    `select * from payment_intents
     where user_id=$1 and status='pending' and expires_at > now()
     order by created_at desc limit 1`,
    [me]
  );

  res.json({ ...status, pending: pend[0] ? intentPayload(pend[0]) : null });
});

router.post('/intent', needUser, async (req, res) => {
  const me = uid(req);
  const { plan, currency } = req.body || {};
  const p = PLANS[plan];
  if (!p) return res.status(400).json({ error: 'bad_plan' });
  if (!COIN_ENV[currency]) return res.status(400).json({ error: 'bad_currency' });

  const address = addressFor(currency);
  if (!address) return res.status(500).json({ error: 'address_missing' });

  const prices = await getPrices();
  const amount = toCrypto(p.inr, currency, prices[currency].inr);
  if (!amount || amount <= 0) return res.status(500).json({ error: 'price_unavailable' });

  const settled = [];
  const { rows: old } = await q(
    "select * from payment_intents where user_id=$1 and status='pending'",
    [me]
  );
  for (const it of old) {
    const done = await settleIntent(it, me).catch(() => null);
    if (done?.status === 'approved')
      settled.push({ id: it.id, plan: it.plan, amount: Number(it.amount_crypto), currency: it.currency });
    else await q("update payment_intents set status='expired' where id=$1", [it.id]);
  }

  const { rows } = await q(
    `insert into payment_intents
       (user_id, plan, currency, amount_inr, amount_crypto, address, expires_at)
     values ($1,$2,$3,$4,$5,$6, now() + ($7 || ' milliseconds')::interval)
     returning *`,
    [me, plan, currency, p.inr, amount, address, TTL_MS]
  );

  res.json({ intent: intentPayload(rows[0]), settled });
});

// ---------- verify: explicit messages ----------
router.post('/verify/:id', needUser, async (req, res) => {
  const me = uid(req);
  const { rows } = await q('select * from payment_intents where id=$1 and user_id=$2', [
    req.params.id,
    me,
  ]);
  const it = rows[0];
  if (!it) return res.status(404).json({ error: 'not_found' });
  if (it.status === 'approved')
    return res.json({ status: 'approved', message: 'Payment pehle hi confirm ho chuka hai.' });
  if (it.status === 'expired')
    return res.json({ status: 'expired', message: 'Payment window expire ho gaya. Naya QR banao.' });

  const out = await settleIntent(it, me, (req.body || {}).txId);

  if (out.status === 'approved')
    return res.json({ status: 'approved', message: 'Payment mil gaya. Premium activate ho gaya.' });
  if (out.status === 'rejected')
    return res.json({ status: 'rejected', message: 'Ye transaction pehle use ho chuka hai.' });
  if (out.error === 'chain_unreachable')
    return res.json({ status: 'pending', error: 'chain_unreachable', message: 'Chain se connect nahi hua, 1 min baad phir dabao.' });

  return res.json({ status: 'pending', message: 'Payment nahi mila. Do Payment — exact amount bhejo, phir Verify dabao.' });
});

router.post('/cancel/:id', needUser, async (req, res) => {
  await q(
    "update payment_intents set status='expired' where id=$1 and user_id=$2 and status='pending'",
    [req.params.id, uid(req)]
  );
  res.json({ ok: true });
});

router.get('/history', needUser, async (req, res) => {
  const { rows } = await q(
    `select id, plan, currency, amount_crypto, status, created_at
     from payment_intents where user_id=$1 order by created_at desc limit 25`,
    [uid(req)]
  );
  res.json({
    data: rows.map((r) => ({
      id: r.id,
      plan: PLANS[r.plan]?.label || r.plan,
      amountCrypto: Number(r.amount_crypto),
      currency: r.currency,
      status: r.status,
      createdAt: r.created_at,
    })),
  });
});

async function settleIntent(it, me, txHint) {
  if (new Date(it.expires_at) < new Date()) {
    await q("update payment_intents set status='expired' where id=$1", [it.id]);
    return { status: 'expired' };
  }

  let found;
  try {
    found = await findPayment({
      currency: it.currency,
      amountCrypto: Number(it.amount_crypto),
      sinceSec: Math.floor(new Date(it.created_at).getTime() / 1000),
      txHint,
      until: it.last_sig || undefined,
    });
  } catch (e) {
    console.error('[verify]', it.currency, e.message);
    return { status: 'pending', error: 'chain_unreachable' };
  }

  if (found.newestSig && found.newestSig !== it.last_sig) {
    await q('update payment_intents set last_sig=$1 where id=$2', [found.newestSig, it.id]);
  }
  if (!found.hit) return { status: 'pending' };

  const led = await q(
    `insert into payment_ledger (tx_id, currency, intent_id, amount_crypto)
     values ($1,$2,$3,$4) on conflict (tx_id) do nothing returning tx_id`,
    [found.hit.txId, it.currency, it.id, found.hit.amount]
  );
  if (!led.rowCount) {
    await q("update payment_intents set status='rejected', tx_id=$1 where id=$2", [found.hit.txId, it.id]);
    return { status: 'rejected' };
  }

  const plan = PLANS[it.plan];
  const { rows: ex } = await q('select expires_at from premium_entitlements where user_id=$1', [me]);

  let until = null;
  if (plan.days) {
    const base =
      ex[0]?.expires_at && new Date(ex[0].expires_at) > new Date()
        ? new Date(ex[0].expires_at)
        : new Date();
    until = new Date(base.getTime() + plan.days * 86400_000);
  }

  await q(
    `insert into premium_entitlements (user_id, plan, source, starts_at, expires_at, updated_at)
     values ($1,$2,$3, now(), $4, now())
     on conflict (user_id) do update
       set plan = excluded.plan,
           source = excluded.source,
           expires_at = case
             when premium_entitlements.expires_at is null then null
             when excluded.expires_at is null then null
             else excluded.expires_at end,
           updated_at = now()`,
    [me, it.plan, `web:${me}`, until]
  );

  await q("update payment_intents set status='approved', tx_id=$1, settled_at=now() where id=$2", [
    found.hit.txId,
    it.id,
  ]);

  botPost('/api/premium/grant', {
    user_id: me,
    until: until ? until.toISOString() : null,
    source: `web:${me}`,
    plan: it.plan,
    tx_id: found.hit.txId,
  });

  // cache clear — agla /status turant sach bole
  statusCache.delete(`bot:${me}`);

  return { status: 'approved', until, txId: found.hit.txId };
}

router.get('/invoice/:id/qr.svg', async (req, res) => {
  const { rows } = await q('select * from payment_intents where id=$1', [req.params.id]);
  const it = rows[0];
  if (!it) return res.status(404).end();

  const uri = paymentUri(it);
  try {
    const svg = await QRCode.toString(uri, {
      type: 'svg',
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 512,
      color: { dark: '#000000ff', light: '#ffffffff' },
    });
    return res.type('image/svg+xml').set('Cache-Control', 'public, max-age=600').send(svg);
  } catch (e) {
    console.warn('[qr] fallback:', e.message);
    return res
      .set('Cache-Control', 'no-store')
      .redirect(
        302,
        'https://api.qrserver.com/v1/create-qr-code/?size=512x512&margin=8&ecc=M&data=' +
          encodeURIComponent(uri)
      );
  }
});

router.get('/snapshot', async (req, res) => {
  if (req.get('x-ingest-key') !== env.INGEST_KEY) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  const { rows } = await q(
    `select user_id, expires_at, source from premium_entitlements
     where expires_at is null or expires_at > now()`
  );
  const users = {};
  for (const r of rows) users[r.user_id] = { until: r.expires_at, source: r.source };
  res.json({ ok: true, users, count: rows.length });
});

router.post('/revoke', needUser, async (req, res) => {
  const me = uid(req);
  if (!isOwner(me) && !adminIds.includes(me)) return res.status(403).json({ error: 'admin_only' });
  const target = String((req.body || {}).user_id || '');
  if (!target) return res.status(400).json({ error: 'bad_user_id' });

  await q('delete from premium_entitlements where user_id=$1', [target]);
  botPost('/api/premium/revoke', { user_id: target });
  statusCache.delete(`bot:${target}`);
  res.json({ ok: true });
});

export default router;
