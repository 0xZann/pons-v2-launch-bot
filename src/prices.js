import { formatUnits, getAddress } from 'viem';

// USD prices for display only (never used to decide amounts on-chain).
// - ETH: Coinbase, then CoinGecko, then derived from a DexScreener WETH pair.
// - ERC-20 on Robinhood Chain: DexScreener (best pair per token).
// Everything is cached for 60s and fails soft (returns null → no USD shown).
const TTL = 60_000;
const DEX_CHAIN = 'robinhood';

async function getJson(url, ms = 5_000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(ms), headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export function createPriceFeed({ stableTokens = [] } = {}) {
  const stables = new Set(stableTokens.map((a) => getAddress(a)));
  let eth = { value: null, at: 0 };
  let ethFromDex = null;
  const tokens = new Map(); // address -> { value, at }

  async function ethUsd() {
    if (eth.value && Date.now() - eth.at < TTL) return eth.value;
    const sources = [
      async () => Number((await getJson('https://api.coinbase.com/v2/prices/ETH-USD/spot')).data.amount),
      async () => Number((await getJson('https://api.coingecko.com/api/v3/simple/price?ids=ethereum&vs_currencies=usd')).ethereum.usd),
    ];
    for (const src of sources) {
      try {
        const v = await src();
        if (Number.isFinite(v) && v > 0) {
          eth = { value: v, at: Date.now() };
          return v;
        }
      } catch {
        /* next source */
      }
    }
    return ethFromDex || eth.value; // stale is better than nothing
  }

  async function tokenUsd(addresses) {
    const want = [...new Set(addresses.filter(Boolean).map((a) => getAddress(a)))];
    const stale = want.filter((a) => !tokens.has(a) || Date.now() - tokens.get(a).at >= TTL);
    for (let i = 0; i < stale.length; i += 30) {
      const chunk = stale.slice(i, i + 30);
      try {
        const pairs = await getJson(`https://api.dexscreener.com/tokens/v1/${DEX_CHAIN}/${chunk.join(',')}`);
        const best = new Map();
        for (const p of Array.isArray(pairs) ? pairs : []) {
          const base = p?.baseToken?.address && getAddress(p.baseToken.address);
          const price = Number(p?.priceUsd);
          if (!base || !Number.isFinite(price) || price <= 0) continue;
          const liq = Number(p?.liquidity?.usd) || 0;
          if (!best.has(base) || liq > best.get(base).liq) best.set(base, { price, liq });
          const native = Number(p?.priceNative);
          if (/^W?ETH$/i.test(p?.quoteToken?.symbol || '') && native > 0 && liq > 50_000) ethFromDex = price / native;
        }
        for (const a of chunk) {
          const hit = best.get(a);
          // Unpriced tokens are cached as null too, so we don't hammer the API.
          tokens.set(a, { value: hit ? hit.price : stables.has(a) ? 1 : null, at: Date.now() });
        }
      } catch {
        for (const a of chunk) if (!tokens.has(a)) tokens.set(a, { value: stables.has(a) ? 1 : null, at: Date.now() - TTL + 15_000 });
      }
    }
    return new Map(want.map((a) => [a, tokens.get(a)?.value ?? null]));
  }

  // One call per screen: fetch everything it needs, then format synchronously.
  async function snapshot(tokenAddresses = []) {
    const [tokenMap, e] = await Promise.all([tokenUsd(tokenAddresses).catch(() => new Map()), ethUsd().catch(() => null)]);
    const priceOf = (address) => (address ? tokenMap.get(getAddress(address)) ?? null : e);
    const usdOf = (address, amount, decimals = 18) => {
      const p = priceOf(address);
      if (p == null || amount == null) return null;
      return Number(formatUnits(amount, decimals)) * p;
    };
    return { eth: e, priceOf, usdOf };
  }

  return { ethUsd, tokenUsd, snapshot };
}

export function fmtUsd(n) {
  if (n == null || !Number.isFinite(n)) return '';
  if (n === 0) return '$0';
  if (n < 0.01) return '<$0.01';
  const digits = n >= 1000 ? 0 : 2;
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

// " (~$12.34)" or "" when the price is unknown
export const usdTag = (n) => (n == null || !Number.isFinite(n) ? '' : ` (~${fmtUsd(n)})`);
