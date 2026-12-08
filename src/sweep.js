// The scan: Solana token accounts + CoinGecko long tail data + Jupiter exit quotes -> a plain-language triage plan.
// Every verdict here (Close, Swap out, Burn, Copycat, Keep, Can't close) is TailSweep's own rule computed from the data.
// None of them are CoinGecko fields, and none of them are financial advice.
import { tokenAccounts, solBalance } from "./solana.js";
import { tokensMulti, solPriceUsd, newCallLog, MODE, walletPnl, walletBalances, canonicalCoins, HAS_WALLET_ENDPOINTS } from "./cg.js";
import { quoteToSol } from "./jup.js";

export const KEEP_USD = Number(process.env.TAILSWEEP_KEEP_USD || process.env.TAILSWEEP_DUST_USD || 1); // at or above this, a balance is kept
export const DEAD_LIQ_USD = 100;        // under this much pool liquidity across all pools, there is no market left
export const MIN_SWAP_LAMPORTS = 100_000; // 0.0001 SOL: under this, a swap isn't worth its network fee
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Limits that keep a scan under the ~100 s proxy timeout of hosts like Render, even for wallets with thousands of accounts.
// Jupiter quotes run a few at a time; each quote is about 0.3 s. The quote phase stops at the deadline and the rest are "not checked".
export const JUP_CONCURRENCY = Number(process.env.TAILSWEEP_JUP_CONCURRENCY || 6);
export const QUOTE_DEADLINE_MS = Number(process.env.TAILSWEEP_QUOTE_DEADLINE_MS || 50_000);
export const MAX_QUOTES = Number(process.env.TAILSWEEP_MAX_QUOTES || 3000);

async function runPool(items, limit, fn) {
  let next = 0;
  async function worker() { while (next < items.length) { const i = next++; await fn(items[i], i); } }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

export async function scanWallet(owner, { quotes = true, accounts: preread = null } = {}) {
  const calls = newCallLog();
  const t0 = Date.now();
  const [accounts, lamports] = await Promise.all([preread ?? tokenAccounts(owner), solBalance(owner)]);
  calls.push({ endpoint: "Solana RPC getTokenAccountsByOwner (SPL Token + Token 2022)", status: 200 });
  calls.push({ endpoint: "Solana RPC getBalance", status: 200 });

  const mints = [...new Set(accounts.map((a) => a.mint))];
  const [meta, solUsd, pnl, balances, canon] = await Promise.all([
    tokensMulti(mints, calls),
    solPriceUsd(calls).catch(() => null),
    walletPnl(owner, calls),
    walletBalances(owner, calls),
    canonicalCoins(calls).catch(() => null),
  ]);

  const rows = [];
  for (const a of accounts) {
    const m = meta.get(a.mint) ?? null;
    const valueUsd = m?.priceUsd != null && a.uiAmount > 0 ? a.uiAmount * m.priceUsd : a.uiAmount > 0 ? null : 0;
    const bought = pnl ? (pnl.get(a.mint)?.buys ?? 0) > 0 : null; // null = unknown (no Analyst key)
    const rawSym = m?.symbol || "";
    // Invisible and direction-changing characters let a spam token display as, say, "USDC" while its symbol is something else.
    const hidden = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/.test(rawSym + (m?.name || ""));
    const sym = rawSym.replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, "").toLowerCase();
    const symVariants = [sym, [...sym].reverse().join("")];
    const real = symVariants.map((v) => canon?.get(v)?.find((c) => c.solana !== a.mint)).find(Boolean) ?? null;
    const isCanonical = canon?.get(sym)?.some((c) => c.solana === a.mint);
    let copycatOf = null;
    if (a.uiAmount > 0 && !m?.coingeckoId && !isCanonical) {
      if (real) copycatOf = { ...real, hidden };
      else if (hidden) copycatOf = { name: "another token", hidden, solana: null };
    }
    rows.push({
      ...a,
      name: m?.name ?? null, symbol: m?.symbol ?? null, image: m?.image ?? null, coingeckoId: m?.coingeckoId ?? null,
      priceUsd: m?.priceUsd ?? null, liquidityUsd: m?.liquidityUsd ?? null, volume24hUsd: m?.volume24hUsd ?? null,
      listed: !!m, valueUsd, bought, copycatOf,
      cgWalletValueNull: balances?.has(a.mint) ? balances.get(a.mint).valueUsd == null : null,
    });
  }

  // Exit quotes from Jupiter, only for small non-empty balances that aren't copycats (keeps calls low).
  const candidates = (quotes ? rows : []).filter((r) =>
    !(r.amountRaw === "0" || (!r.copycatOf && r.valueUsd != null && r.valueUsd >= KEEP_USD) || r.state === "frozen"));
  // Check the tokens most likely to have an exit first: priced by CoinGecko, then listed with liquidity, then the rest.
  // So a cap or deadline cuts the tokens least likely to be sellable.
  const prio = (r) => (r.valueUsd != null ? 0 : 2) + (r.listed && (r.liquidityUsd ?? 0) >= DEAD_LIQ_USD ? 0 : 1);
  candidates.sort((a, b) => prio(a) - prio(b) || (b.valueUsd ?? -1) - (a.valueUsd ?? -1));
  const deadline = t0 + QUOTE_DEADLINE_MS;
  let checked = 0;
  await runPool(candidates.slice(0, MAX_QUOTES), JUP_CONCURRENCY, async (r) => {
    if (Date.now() > deadline) {
      // Already dead by CoinGecko data (not tracked, or no liquidity left): the exit quote would not change the verdict.
      if (!r.listed || (r.liquidityUsd ?? 0) < DEAD_LIQ_USD) r.quoteUnchecked = "moot"; else r.quoteUnchecked = "deadline";
      return;
    }
    const q = await quoteToSol(r.mint, r.amountRaw, calls);
    if (q === undefined) { r.quoteUnchecked = "failed"; return; }
    checked++;
    r.quote = q;
    r.exitLamports = q ? Number(q.outAmount) : 0;
  });
  for (const r of candidates.slice(MAX_QUOTES)) r.quoteUnchecked = (!r.listed || (r.liquidityUsd ?? 0) < DEAD_LIQ_USD) ? "moot" : "cap";

  for (const r of rows) {
    const notes = [];
    if (r.bought === false && r.amountRaw !== "0") notes.push("CoinGecko wallet PnL shows no buys of this token by this wallet, so it was most likely sent to it.");
    let group, reason;
    if (r.state === "frozen") { group = "blocked"; reason = "The token issuer froze this account, so it can't be closed."; }
    else if (r.closeAuthority && r.closeAuthority !== owner) { group = "blocked"; reason = "Another address holds the close authority for this account."; }
    else if (r.withheldFees) { group = "blocked"; reason = "Transfer fees are still withheld in this Token 2022 account."; }
    else if (r.amountRaw === "0") { group = "empty"; reason = "Holds nothing. Closing it returns the rent to your wallet."; }
    else if (r.copycatOf) {
      group = "copycat";
      reason = r.copycatOf.hidden
        ? `Hides invisible or reversed characters in its name so it can pass for ${r.copycatOf.name}.`
        : `Uses the ${r.copycatOf.name} symbol, but it isn't the ${r.copycatOf.name} that CoinGecko lists${r.copycatOf.solana ? " on Solana" : ""}.`;
      if (r.cgWalletValueNull) notes.push("CoinGecko can't value it.");
      notes.push(r.exitLamports >= MIN_SWAP_LAMPORTS ? "It still trades, so you could swap it out instead of burning it." : "Burn it and close the account. Don't interact with any link in its name.");
    }
    else if (r.valueUsd != null && r.valueUsd >= KEEP_USD) { group = "keep"; reason = "Has real value. TailSweep won't touch it."; }
    else if (r.quoteUnchecked === "moot") {
      group = "burn";
      reason = !r.listed ? "CoinGecko doesn't track this token." : `No market left: under $${DEAD_LIQ_USD} of liquidity across all its pools on CoinGecko.`;
    }
    else if (r.quoteUnchecked) {
      group = "burn";
      r.exitUnknown = true;
      reason = r.quoteUnchecked === "failed"
        ? "Jupiter didn't answer the exit quote, so it isn't checked whether this token can be sold."
        : "Exit quote skipped to keep the scan fast for this large wallet, so it isn't checked whether this token can be sold.";
    }
    else if (r.exitLamports >= MIN_SWAP_LAMPORTS && r.valueUsd == null) {
      // Jupiter quotes an exit, but CoinGecko has no price for the token, so the quote can't be checked against a value.
      group = "burn";
      r.unverifiedExit = true;
      reason = "Jupiter quotes an exit, but CoinGecko has no price for this token, so TailSweep can't check it and doesn't count it.";
    }
    else if (r.exitLamports >= MIN_SWAP_LAMPORTS) {
      group = "swap";
      const gap = r.valueUsd && solUsd ? (r.exitLamports / 1e9 * solUsd) / r.valueUsd : null;
      reason = "Still has a market. Swap it to SOL first, then close the account.";
      if (gap != null && gap < 0.8) notes.push(`A real sale returns only ${Math.round(gap * 100)}% of the value shown, because liquidity is thin.`);
    }
    else if (!r.listed) { group = "burn"; reason = "CoinGecko doesn't track this token and no swap route exists."; }
    else if ((r.liquidityUsd ?? 0) < DEAD_LIQ_USD) { group = "burn"; reason = `No market left: under $${DEAD_LIQ_USD} of liquidity across all its pools on CoinGecko.`; }
    else if (!r.quote) { group = "burn"; reason = "No swap route right now, even though CoinGecko still shows some liquidity."; }
    else { group = "burn"; reason = "A swap would return less than the network fee."; }
    r.group = group; r.reason = reason; r.notes = notes;
    r.thinLiquidity = r.liquidityUsd != null && r.liquidityUsd < 1000;
    delete r.quote;
  }

  const sumL = (g) => rows.filter((r) => r.group === g).reduce((s, r) => s + r.lamports, 0);
  const count = (g) => rows.filter((r) => r.group === g).length;
  const swapOut = rows.filter((r) => r.group === "swap").reduce((s, r) => s + r.exitLamports, 0);
  const summary = {
    owner,
    solBalance: lamports / 1e9,
    accounts: rows.length,
    mints: mints.length,
    listedOnCoinGecko: rows.filter((r) => r.listed).length,
    empty: count("empty"), swap: count("swap"), burn: count("burn"), copycat: count("copycat"), keep: count("keep"), blocked: count("blocked"),
    neverBought: pnl ? rows.filter((r) => r.bought === false && r.amountRaw !== "0").length : null,
    pnlKnown: !!pnl,
    exitUnchecked: rows.filter((r) => r.exitUnknown).length,
    unverifiedExit: rows.filter((r) => r.unverifiedExit).length,
    quotesChecked: checked,
    quoteCandidates: candidates.length,
    reclaimableSol: sumL("empty") / 1e9,
    swapExitSol: swapOut / 1e9,
    swapRentSol: sumL("swap") / 1e9,
    burnRentSol: (sumL("burn") + sumL("copycat")) / 1e9,
    totalRecoverableSol: (sumL("empty") + sumL("swap") + sumL("burn") + sumL("copycat") + swapOut) / 1e9,
    solPriceUsd: solUsd,
    keepValueUsd: rows.filter((r) => r.group === "keep").reduce((s, r) => s + r.valueUsd, 0),
    keepThresholdUsd: KEEP_USD,
    coingeckoMode: MODE,
    walletEndpoints: HAS_WALLET_ENDPOINTS,
    ms: Date.now() - t0,
    scannedAt: new Date().toISOString(),
  };
  const order = { empty: 0, swap: 1, burn: 2, copycat: 3, keep: 4, blocked: 5 };
  rows.sort((a, b) => order[a.group] - order[b.group] || (b.valueUsd ?? -1) - (a.valueUsd ?? -1));
  return { summary, rows, calls };
}
