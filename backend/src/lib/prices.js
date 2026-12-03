const TTL = 60_000;
const FALLBACK = {
  SOL: { inr: 13200, usd: 155 },
  LTC: { inr: 8300, usd: 98 },
};
const DECIMALS = { SOL: 6, LTC: 8 };

let cache = { at: 0, data: null };

export async function getPrices() {
  if (Date.now() - cache.at < TTL && cache.data) return cache.data;
  try {
    const r = await fetch(
      'https://api.coingecko.com/api/v3/simple/price?ids=solana,litecoin&vs_currencies=inr,usd',
      { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(6000) }
    );
    if (!r.ok) throw new Error(`coingecko ${r.status}`);
    const j = await r.json();
    const data = {
      SOL: {
        inr: Number(j?.solana?.inr) || FALLBACK.SOL.inr,
        usd: Number(j?.solana?.usd) || FALLBACK.SOL.usd,
      },
      LTC: {
        inr: Number(j?.litecoin?.inr) || FALLBACK.LTC.inr,
        usd: Number(j?.litecoin?.usd) || FALLBACK.LTC.usd,
      },
    };
    cache = { at: Date.now(), data };
    return data;
  } catch (e) {
    console.warn('[prices] fallback:', e.message);
    return cache.data || FALLBACK;
  }
}

export const toCrypto = (inr, currency, priceInr) =>
  Number((inr / priceInr).toFixed(DECIMALS[currency] || 8));

/** INR per 1 USD — LTC pair se nikalta hai, koi extra API nahi */
export const inrPerUsd = (prices) => {
  const p = prices.LTC || FALLBACK.LTC;
  const ratio = p.inr / p.usd;
  return Number.isFinite(ratio) && ratio > 1 ? ratio : 88;
};