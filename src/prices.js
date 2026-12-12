import { formatUnits, getAddress } from 'viem';

// USD prices for display only (never used to decide amounts on-chain).
// - ETH: Coinbase, then CoinGecko, then derived from a DexScreener WETH pair.
// - ERC-20 on Robinhood Chain: DexScreener (best pair per token).
// Everything is cached for 60s and fails soft (returns null → no USD shown).
const TTL = 60_000;
const DEX_CHAIN = 'robinhood';

async function getJson(url, ms = 4_000) {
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
    const ok = (v) => {
      if (!Number.isFinite(v) || v <= 0) throw new Error('bad price');
      return v;
    };
    try {
      // both sources in parallel, first good answer wins
      const v = await Promise.any([
        getJson('https://api.coinbase.com/v2/prices/ETH-USD/spot').then((j) => ok(Number(j.data.amount))),
        getJson('https://api.coingecko.com/api/v3/simple/price?ids=ethereum&vs_currencies=usd').then((j) => ok(Number(j.ethereum.usd))),
      ]);
      eth = { value: v, at: Date.now() };
      return v;
    } catch {
      if (ethFromDex) eth = { value: ethFromDex, at: Date.now() - TTL / 2 };
      return eth.value; // stale is better than nothing
    }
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

  // One call per screen. Waits at most maxWait ms for fresh prices; after that it uses
  // whatever is cached and lets the fetch finish in the background, so a slow price API
  // never holds up a Telegram screen.
  async function snapshot(tokenAddresses = [], maxWait = 1_500) {
    const fetching = Promise.all([tokenUsd(tokenAddresses).catch(() => null), ethUsd().catch(() => null)]);
    await Promise.race([fetching, new Promise((r) => setTimeout(r, maxWait))]);
    const e = eth.value;
    const priceOf = (address) => (address ? tokens.get(getAddress(address))?.value ?? null : e);
    const usdOf = (address, amount, decimals = 18) => {
      const p = priceOf(address);
      if (p == null || amount == null) return null;
      return Number(formatUnits(amount, decimals)) * p;
    };
    return { eth: e, priceOf, usdOf };
  }

  // Keep prices warm in the background so screens rarely wait at all.
  function startRefresher(getAddresses, every = 45_000) {
    const tick = () => Promise.all([tokenUsd(getAddresses()).catch(() => {}), ethUsd().catch(() => {})]);
    tick();
    setInterval(tick, every).unref?.();
  }

  return { ethUsd, tokenUsd, snapshot, startRefresher };
}

export function fmtUsd(n) {
  if (n == null || !Number.isFinite(n)) return '';
  if (n === 0) return '$0';
  if (n < 0.01) return '~$0'; // never '<': Telegram HTML would read it as a tag
  const digits = n >= 1000 ? 0 : 2;
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

// " (~$12.34)" or "" when the price is unknown
export const usdTag = (n) => {
  if (n == null || !Number.isFinite(n)) return '';
  const t = fmtUsd(n);
  return ` (${t.startsWith('~') ? t : `~${t}`})`;
};
