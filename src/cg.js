// CoinGecko API client for the onchain (GeckoTerminal) endpoints TailSweep uses.
// Mode is picked from the environment:
//   COINGECKO_API_KEY       -> pro-api.coingecko.com/api/v3/onchain  (Analyst key from the hackathon)
//   COINGECKO_DEMO_API_KEY  -> api.coingecko.com/api/v3/onchain      (free Demo key)
//   neither                 -> api.geckoterminal.com/api/v2           (CoinGecko's keyless public onchain API)
// The key is only ever sent as a request header from the server. It is never logged or sent to the browser.
import "./env.js";

// COINGECKO_API_KEY is the documented name. CG_PRO_API_KEY is accepted too, so an existing environment works unchanged.
const PRO = (process.env.COINGECKO_API_KEY || process.env.CG_PRO_API_KEY)?.trim();
const DEMO = process.env.COINGECKO_DEMO_API_KEY?.trim();

export const MODE = PRO ? "pro" : DEMO ? "demo" : "public";
const BASE = {
  pro: "https://pro-api.coingecko.com/api/v3/onchain",
  demo: "https://api.coingecko.com/api/v3/onchain",
  public: "https://api.geckoterminal.com/api/v2",
}[MODE];
const CORE = {
  pro: "https://pro-api.coingecko.com/api/v3",
  demo: "https://api.coingecko.com/api/v3",
  public: "https://api.coingecko.com/api/v3",
}[MODE];
const HEADERS = { accept: "application/json" };
if (PRO) HEADERS["x-cg-pro-api-key"] = PRO;
else if (DEMO) HEADERS["x-cg-demo-api-key"] = DEMO;

// Batch size for /tokens/multi. Public and Demo accept 30 addresses; paid plans accept more but 30 is safe everywhere.
const MULTI_BATCH = 30;
const TTL_MS = 60_000;
const cache = new Map();

// Every call is recorded so the UI and CLI can show which endpoint produced which number.
export function newCallLog() { return []; }

// No single upstream call may hang the scan.
const FETCH_TIMEOUT_MS = Number(process.env.TAILSWEEP_FETCH_TIMEOUT_MS || 15_000);
// Parallel CoinGecko requests for tokens/multi batches. Analyst allows 500 requests a minute, so 4 at a time is well inside it.
const CG_CONCURRENCY = Number(process.env.TAILSWEEP_CG_CONCURRENCY || 4);

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

async function get(path, log, base = BASE, ttl = TTL_MS) {
  const url = base + path;
  const hit = cache.get(url);
  if (hit && Date.now() - hit.t < ttl) {
    log?.push({ endpoint: templ(path), status: "cache" });
    return hit.body;
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    let res;
    try { res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }); }
    catch { await sleep(500); continue; }
    if (res.status === 429) { await sleep(2000 * (attempt + 1)); continue; }
    log?.push({ endpoint: templ(path), status: res.status });
    if (!res.ok) throw new Error(`CoinGecko API ${res.status} on ${templ(path)}`);
    const body = await res.json();
    cache.set(url, { t: Date.now(), body });
    return body;
  }
  log?.push({ endpoint: templ(path), status: 429 });
  throw new Error(`CoinGecko API rate limit on ${templ(path)}`);
}

// Show endpoints as templates, not with wallet-specific addresses in them.
function templ(path) {
  if (/^\/(coins|key)/.test(path)) return path.split("?")[0];
  return "/onchain" + path
    .replace(/token_price\/[^?]+/, "token_price/{addresses}")
    .replace(/tokens\/multi\/[^?]+/, "tokens/multi/{addresses}")
    .replace(/tokens\/(?!multi)[1-9A-HJ-NP-Za-km-z]{32,44}/, "tokens/{address}")
    .replace(/wallets\/[1-9A-HJ-NP-Za-km-z]{32,44}/, "wallets/{address}")
    .split("?")[0];
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const WSOL = "So11111111111111111111111111111111111111112";

// SOL price in USD from onchain pools, used to show what the reclaimable rent is worth.
export async function solPriceUsd(log) {
  const body = await get(`/simple/networks/solana/token_price/${WSOL}`, log);
  const v = body?.data?.attributes?.token_prices?.[WSOL];
  return v ? Number(v) : null;
}

// Name, symbol, logo, price, total liquidity across pools and 24h volume for many mints at once.
export async function tokensMulti(mints, log) {
  const out = new Map();
  const batches = [];
  for (let i = 0; i < mints.length; i += MULTI_BATCH) batches.push(mints.slice(i, i + MULTI_BATCH));
  const bodies = await mapLimit(batches, CG_CONCURRENCY, async (batch) => {
    try { return await get(`/networks/solana/tokens/multi/${batch.join(",")}`, log); }
    catch (e) { log?.push({ endpoint: "/onchain/networks/solana/tokens/multi/{addresses}", status: "failed" }); return null; }
  });
  for (const body of bodies) {
    for (const t of body?.data ?? []) {
      const a = t.attributes;
      out.set(a.address, {
        name: a.name,
        symbol: a.symbol,
        image: a.image_url && a.image_url !== "missing.png" ? a.image_url : null,
        coingeckoId: a.coingecko_coin_id,
        priceUsd: a.price_usd == null ? null : Number(a.price_usd),
        liquidityUsd: a.total_reserve_in_usd == null ? null : Number(a.total_reserve_in_usd),
        volume24hUsd: a.volume_usd?.h24 == null ? null : Number(a.volume_usd.h24),
      });
    }
  }
  return out;
}

// Mint and freeze authority plus GT score for one token. Used for the tokens a user might burn.
export async function tokenInfo(mint, log) {
  const body = await get(`/networks/solana/tokens/${mint}/info`, log);
  const a = body?.data?.attributes ?? {};
  return {
    gtScore: a.gt_score ?? null,
    mintAuthority: a.mint_authority ?? null,
    freezeAuthority: a.freeze_authority ?? null,
    holders: a.holders?.count ?? null,
    top10HolderPct: a.holders?.distribution_percentage?.top_10 ?? null,
  };
}

// ---- Analyst plan endpoints (skipped automatically without a paid key) ----
export const HAS_WALLET_ENDPOINTS = MODE === "pro";

// Per token buy and sell counts for a wallet. A token the wallet holds but never bought was sent to it.
export async function walletPnl(owner, log) {
  if (!HAS_WALLET_ENDPOINTS) return null;
  try {
    // token_stats come 100 per page. Read every page (up to 20) so "never bought" is never a false positive.
    const m = new Map();
    let total = Infinity;
    for (let page = 1; page <= 20 && m.size < total; page++) {
      const body = await get(`/wallets/${owner}/pnl?networks=solana&page=${page}`, log);
      const a = body?.data?.attributes;
      total = Number(a?.total_tokens ?? 0);
      const stats = a?.token_stats ?? [];
      for (const t of stats) m.set(t.address, { buys: Number(t.total_buy_count ?? 0), sells: Number(t.total_sell_count ?? 0) });
      if (!stats.length) break;
    }
    if (m.size < total) return null; // incomplete: report "unknown" rather than guess
    if (total === 0) return null; // CoinGecko has no PnL data for this wallet: unknown, not "never bought"
    return m;
  } catch { return null; }
}

// Wallet holdings valued by CoinGecko. value_usd is null when a token can't be valued, as with look-alike tokens.
export async function walletBalances(owner, log) {
  if (!HAS_WALLET_ENDPOINTS) return null;
  try {
    const body = await get(`/wallets/${owner}/balances?networks=solana`, log);
    const m = new Map();
    for (const b of body?.data?.attributes?.balances ?? []) m.set(b.address, { valueUsd: b.value_usd == null ? null : Number(b.value_usd) });
    return m;
  } catch { return null; }
}

// Canonical coins: the top 1,000 coins by market cap with their official Solana mint, if any.
// Used to spot copycat tokens that borrow a well known symbol. Cached for 24 hours.
const DAY = 24 * 3600_000;
let canon = null;
export async function canonicalCoins(log) {
  if (canon && Date.now() - canon.t < DAY) { log?.push({ endpoint: "/coins/markets + /coins/list (canonical coins)", status: "cache" }); return canon.map; }
  const top = [];
  for (let page = 1; page <= 4; page++) {
    const rows = await get(`/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=250&page=${page}`, log, CORE, DAY);
    top.push(...rows);
  }
  const list = await get(`/coins/list?include_platform=true`, log, CORE, DAY);
  const platforms = new Map(list.map((c) => [c.id, c.platforms?.solana || null]));
  const map = new Map();
  for (const c of top) {
    const sym = String(c.symbol).toLowerCase();
    if (!map.has(sym)) map.set(sym, []);
    map.get(sym).push({ id: c.id, name: c.name, rank: c.market_cap_rank, solana: platforms.get(c.id) || null });
  }
  canon = { t: Date.now(), map };
  return map;
}
