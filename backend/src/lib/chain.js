import { env } from '../config/env.js';

const RPC = env.SOL_RPC_URL;
const SOL_ADDRESS = env.SOL_ADDRESS;
const LTC_ADDRESS = env.LTC_ADDRESS;

const TOLERANCE = 0.995;
const CLOCK_SLACK = 180;
const UA = { 'user-agent': 'NBCPrime/1.0 (+https://nbcprime.vercel.app)', accept: 'application/json' };

async function getJson(url, ms = 10_000) {
  const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.json();
}

// ---------------- SOL ----------------
async function rpc(method, params) {
  const r = await fetch(RPC, {
    method: 'POST',
    headers: { ...UA, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(12_000),
  });
  if (!r.ok) throw new Error(`sol rpc ${r.status}`);
  const j = await r.json();
  if (j.error) throw new Error(j.error.message);
  return j.result;
}

async function checkSolTx(sig, minLamports, sinceSec) {
  const tx = await rpc('getTransaction', [
    sig,
    { encoding: 'json', maxSupportedTransactionVersion: 0, commitment: 'confirmed' },
  ]);
  if (!tx || tx.meta?.err) return null;
  if ((tx.blockTime || 0) + CLOCK_SLACK < sinceSec) return null;

  const keys = [
    ...tx.transaction.message.accountKeys,
    ...(tx.meta?.loadedAddresses?.writable || []),
    ...(tx.meta?.loadedAddresses?.readonly || []),
  ];
  const i = keys.indexOf(SOL_ADDRESS);
  if (i < 0) return null;

  const delta = (tx.meta.postBalances[i] || 0) - (tx.meta.preBalances[i] || 0);
  if (delta < minLamports) return null;
  return { txId: sig, amount: delta / 1e9, blockTime: tx.blockTime };
}

async function scanSol(minLamports, sinceSec, until) {
  if (!SOL_ADDRESS) return {};
  const params = { limit: 20 };
  if (until) params.until = until;

  const sigs = (await rpc('getSignaturesForAddress', [SOL_ADDRESS, params])) || [];
  const newestSig = sigs[0]?.signature || until || null;

  for (const s of sigs) {
    if (s.err) continue;
    const hit = await checkSolTx(s.signature, minLamports, sinceSec).catch(() => null);
    if (hit) return { hit, newestSig };
  }
  return { newestSig };
}

// ---------------- LTC : multi provider ----------------
async function ltcBlockchair(minSats, sinceSec) {
  const j = await getJson(
    `https://api.blockchair.com/litecoin/dashboards/address/${LTC_ADDRESS}?limit=60`
  );
  const txs = j?.data?.[LTC_ADDRESS]?.transactions || [];
  for (const tx of txs) {
    const time = Number(tx.time) || 0;
    if (time + CLOCK_SLACK < sinceSec) continue;
    const delta = Number(tx.balance_change) || 0; // satoshi, +ve = received
    if (delta >= minSats) return { txId: tx.hash, amount: delta / 1e8, blockTime: time };
  }
  return null;
}

async function ltcSpace(minSats, sinceSec) {
  for (const suffix of ['txs', 'txs/mempool']) {
    let txs = [];
    try {
      txs = await getJson(`https://litecoinspace.org/api/address/${LTC_ADDRESS}/${suffix}`);
    } catch {
      continue;
    }
    for (const tx of txs || []) {
      const time = tx.status?.block_time || Math.floor(Date.now() / 1000);
      if (time + CLOCK_SLACK < sinceSec) continue;
      let sats = 0;
      for (const out of tx.vout || []) {
        if (out.scriptpubkey_address === LTC_ADDRESS) sats += out.value || 0;
      }
      if (sats >= minSats) return { txId: tx.txid, amount: sats / 1e8, blockTime: time };
    }
  }
  return null;
}

async function ltcBlockcypher(minSats, sinceSec) {
  const j = await getJson(
    `https://api.blockcypher.com/v1/ltc/main/addrs/${LTC_ADDRESS}/full?limit=30`
  );
  for (const tx of j?.txs || []) {
    if (!tx.confirmed) continue;
    const time = Math.floor(new Date(tx.confirmed).getTime() / 1000);
    if (time + CLOCK_SLACK < sinceSec) continue;
    let sats = 0;
    for (const out of tx.outputs || []) {
      if ((out.addresses || []).includes(LTC_ADDRESS)) sats += out.value || 0;
    }
    if (sats >= minSats) return { txId: tx.hash, amount: sats / 1e8, blockTime: time };
  }
  return null;
}

async function scanLtc(minSats, sinceSec) {
  if (!LTC_ADDRESS) return null;
  const providers = [ltcBlockchair, ltcSpace, ltcBlockcypher];
  const errors = [];

  for (const provider of providers) {
    try {
      const hit = await provider(minSats, sinceSec);
      if (hit) return hit;
    } catch (e) {
      errors.push(e.message);
    }
  }
  // koi provider chala hi nahi -> throw (chain_unreachable), warna null (not paid)
  if (errors.length === providers.length) throw new Error(`all ltc providers failed: ${errors.join(' | ')}`);
  return null;
}

// ---------------- public ----------------
export async function findPayment({ currency, amountCrypto, sinceSec, txHint, until }) {
  if (currency === 'SOL') {
    const min = Math.floor(amountCrypto * TOLERANCE * 1e9);
    if (txHint) {
      const hit = await checkSolTx(txHint, min, sinceSec).catch(() => null);
      if (hit) return { hit, newestSig: null };
    }
    return scanSol(min, sinceSec, until);
  }
  const min = Math.floor(amountCrypto * TOLERANCE * 1e8);
  return { hit: await scanLtc(min, sinceSec) };
}