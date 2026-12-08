#!/usr/bin/env node
// TailSweep CLI. Usage:
//   node cli.js <wallet>              scan and print the triage plan
//   node cli.js <wallet> --simulate   also build every transaction (closes, burns, Jupiter swaps) and dry run them
//                                     against Solana mainnet. Nothing is signed or sent.
//   node cli.js <wallet> --json       raw JSON
import { scanWallet } from "./src/sweep.js";
import { buildCloseTxs, simulate, isWallet, solBalance } from "./src/solana.js";
import { quoteToSol, swapTx } from "./src/jup.js";

const [owner, ...flags] = process.argv.slice(2);
if (!owner || !isWallet(owner)) {
  console.error("Usage: node cli.js <solana wallet address> [--simulate] [--json]");
  process.exit(1);
}
const short = (s) => s.slice(0, 4) + "…" + s.slice(-4);
const usd = (n) => (n == null ? "n/a" : n === 0 ? "$0" : n < 0.01 ? "<$0.01" : "$" + n.toLocaleString("en-US", { maximumFractionDigits: 2 }));
const clean = (s) => String(s ?? "?").replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, "");

const { summary: s, rows, calls } = await scanWallet(owner);
if (flags.includes("--json")) { console.log(JSON.stringify({ summary: s, rows, calls }, null, 2)); process.exit(0); }

console.log(`TailSweep scan of ${short(owner)}  (CoinGecko mode: ${s.coingeckoMode}, wallet endpoints: ${s.walletEndpoints ? "on" : "off"}, ${s.ms} ms)`);
console.log(`Token accounts: ${s.accounts} across ${s.mints} mints, ${s.listedOnCoinGecko} found on CoinGecko onchain`);
console.log(`  Close (empty):        ${String(s.empty).padStart(4)}  -> ${s.reclaimableSol.toFixed(6)} SOL rent`);
console.log(`  Swap out, then close: ${String(s.swap).padStart(4)}  -> ${s.swapExitSol.toFixed(6)} SOL from Jupiter quotes + ${s.swapRentSol.toFixed(6)} SOL rent`);
console.log(`  Burn (dead or tiny):  ${String(s.burn).padStart(4)}`);
console.log(`  Copycats:             ${String(s.copycat).padStart(4)}  (burn rent for both groups: ${s.burnRentSol.toFixed(6)} SOL)`);
console.log(`  Keep:                 ${String(s.keep).padStart(4)}`);
console.log(`  Can't close:          ${String(s.blocked).padStart(4)}`);
console.log(`  Never bought (sent to the wallet): ${s.pnlKnown === false ? "unknown (CoinGecko wallet PnL has no data for this wallet)" : s.neverBought}`);
  if (s.exitUnchecked) console.log(`  Exit not checked (skipped or Jupiter failed): ${s.exitUnchecked}`);
  if (s.unverifiedExit) console.log(`  Jupiter exit quoted but no CoinGecko price, not counted: ${s.unverifiedExit}`);
console.log(`  Everything recoverable if you follow the plan: ${s.totalRecoverableSol.toFixed(6)} SOL`);
console.log("");
for (const r of rows.filter((x) => x.group !== "empty")) {
  console.log(`[${r.group.padEnd(7)}] ${clean(r.symbol).slice(0, 10).padEnd(10)} value ${usd(r.valueUsd).padEnd(8)} liq ${usd(r.liquidityUsd).padEnd(13)} exit ${r.exitLamports ? (r.exitLamports / 1e9).toFixed(5) + " SOL" : "none     "}  ${r.reason} ${r.notes.join(" ")}`);
}
console.log(`\n(${s.empty} empty accounts not listed one by one.)`);
const tally = {};
for (const c of calls) tally[`${c.status}  ${c.endpoint}`] = (tally[`${c.status}  ${c.endpoint}`] || 0) + 1;
console.log("\nCalls behind this scan:");
for (const [k, n] of Object.entries(tally)) console.log(`  ${k}${n > 1 ? `  x${n}` : ""}`);

if (flags.includes("--simulate")) {
  const before = await solBalance(owner);
  const empty = rows.filter((r) => r.group === "empty");
  console.log(`\nDry run on Solana mainnet (sigVerify off, nothing signed or sent):`);
  if (empty.length) {
    const { txs } = await buildCloseTxs(owner, empty);
    let gained = 0, fails = 0;
    for (const t of txs) {
      const sim = await simulate(owner, t.base64);
      if (sim.err) fails++;
      gained += (sim.ownerLamportsAfter ?? before) - before;
    }
    console.log(`  Close: ${txs.length} transactions for ${empty.length} empty accounts, ${fails} failed, ${(gained / 1e9).toFixed(6)} SOL back after fees`);
  }
  for (const r of rows.filter((x) => x.group === "swap")) {
    try {
      const q = await quoteToSol(r.mint, r.amountRaw);
      const sim = await simulate(owner, await swapTx(q, owner));
      const d = sim.ownerLamportsAfter == null ? null : sim.ownerLamportsAfter - before;
      console.log(`  Swap out ${clean(r.symbol)}: ${sim.err ? "FAILS " + JSON.stringify(sim.err) : "ok"}, wallet SOL change ${d == null ? "n/a" : (d / 1e9).toFixed(6)} after fees`);
    } catch (e) { console.log(`  Swap out ${clean(r.symbol)}: ${e.message}`); }
  }
  const burnable = rows.filter((x) => x.group === "burn" || (x.group === "copycat" && !x.exitLamports));
  if (burnable.length) {
    const { txs } = await buildCloseTxs(owner, burnable, new Set(burnable.map((x) => x.account)));
    let gained = 0, fails = 0;
    for (const t of txs) {
      const sim = await simulate(owner, t.base64);
      if (sim.err) fails++;
      gained += (sim.ownerLamportsAfter ?? before) - before;
    }
    console.log(`  Burn and close: ${txs.length} transactions for ${burnable.length} accounts, ${fails} failed, ${(gained / 1e9).toFixed(6)} SOL back after fees`);
  }
}
console.log("\nData by CoinGecko API. Swap quotes by Jupiter. Verdicts are TailSweep's own rules, not CoinGecko fields. Not financial advice.");
