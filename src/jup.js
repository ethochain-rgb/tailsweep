// Jupiter (Solana's swap aggregator) for the "Swap out" path: a real exit quote for each small balance,
// and the swap transaction the user's wallet signs. Free public API, no key.
const JUP = process.env.JUPITER_API_URL?.trim() || "https://lite-api.jup.ag/swap/v1";
export const WSOL = "So11111111111111111111111111111111111111112";
const cache = new Map();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const FETCH_TIMEOUT_MS = Number(process.env.TAILSWEEP_FETCH_TIMEOUT_MS || 15_000);
const QUOTE_TTL_MS = Number(process.env.TAILSWEEP_QUOTE_TTL_MS || 10 * 60_000);

// Quote selling the whole balance for SOL. Returns null when there is no route.
// Returns undefined when the quote could not be checked (timeout, network error, rate limit), so callers can say "not checked".
export async function quoteToSol(mint, amountRaw, log) {
  const key = `${mint}:${amountRaw}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < QUOTE_TTL_MS) { log?.push({ endpoint: "Jupiter /quote", status: "cache" }); return hit.q; }
  const url = `${JUP}/quote?inputMint=${mint}&outputMint=${WSOL}&amount=${amountRaw}&slippageBps=300`;
  for (let attempt = 0; attempt < 3; attempt++) {
    let res;
    try { res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }); }
    catch { await sleep(500); continue; }
    if (res.status === 429) { await sleep(1500 * (attempt + 1)); continue; }
    log?.push({ endpoint: "Jupiter /quote", status: res.status });
    const body = await res.json().catch(() => ({}));
    if (res.status >= 500) { await sleep(500); continue; }
    const q = res.ok && body.outAmount ? body : null;
    cache.set(key, { t: Date.now(), q });
    return q;
  }
  log?.push({ endpoint: "Jupiter /quote", status: "failed" });
  return undefined;
}

// Unsigned versioned swap transaction (base64) for a quote.
export async function swapTx(quote, owner) {
  let res;
  for (let attempt = 0; attempt < 4; attempt++) {
    res = await fetch(`${JUP}/swap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ quoteResponse: quote, userPublicKey: owner, wrapAndUnwrapSol: true, dynamicComputeUnitLimit: true }),
    });
    if (res.status !== 429) break;
    await sleep(1500 * (attempt + 1));
  }
  const body = await res.json();
  if (!res.ok || !body.swapTransaction) throw new Error(body.error || `Jupiter swap ${res.status}`);
  return body.swapTransaction;
}
