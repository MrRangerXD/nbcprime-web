import { env } from '../config/env.js';

const RPC = env.SOL_RPC_URL;
const SOL_ADDRESS = env.SOL_ADDRESS;
const LTC_ADDRESS = env.LTC_ADDRESS;

const TOLERANCE = 0.995;
const CLOCK_SLACK = 180;

async function rpc(method, params) {
  const r = await fetch(RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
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

async function scanLtc(minSats, sinceSec) {
  if (!LTC_ADDRESS) return null;
  const urls = [
    `https://litecoinspace.org/api/address/${LTC_ADDRESS}/txs`,
    `https://litecoinspace.org/api/address/${LTC_ADDRESS}/txs/mempool`,
  ];

  for (const url of urls) {
    let txs = [];
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(12_000) });
      if (!r.ok) continue;
      txs = await r.json();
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