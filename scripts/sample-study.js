// Field study: what does the long tail of real, active Solana wallets look like?
// Wallets are picked round robin from recent trades in CoinGecko's trending Solana pools, read from Solana,
// and run through TailSweep's triage (without Jupiter quotes, to keep the call count low).
// Usage: node scripts/sample-study.js [walletCount=40]
import "../src/env.js";
import { tokenAccounts } from "../src/solana.js";
import { MODE } from "../src/cg.js";
import { scanWallet } from "../src/sweep.js";

const N = Number(process.argv[2] || 40);
const MAX_TRIAGE = 1500; // wallets with more token accounts than this are counted for rent only
const BASE = MODE === "public" ? "https://api.geckoterminal.com/api/v2" : MODE === "pro" ? "https://pro-api.coingecko.com/api/v3/onchain" : "https://api.coingecko.com/api/v3/onchain";
const H = { accept: "application/json" };
const KEY = process.env.COINGECKO_API_KEY || process.env.CG_PRO_API_KEY;
if (MODE === "pro") H["x-cg-pro-api-key"] = KEY;
if (MODE === "demo") H["x-cg-demo-api-key"] = process.env.COINGECKO_DEMO_API_KEY;
const get = async (p) => (await fetch(BASE + p, { headers: H })).json();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const pools = (await get("/networks/solana/trending_pools")).data.slice(0, 5);
const lists = [];
for (const p of pools) lists.push(((await get(`/networks/solana/pools/${p.attributes.address}/trades`)).data ?? []).map((t) => t.attributes.tx_from_address));
const wallets = [];
for (let i = 0; wallets.length < N && i < 300; i++) for (const l of lists) { const w = l[i]; if (w && !wallets.includes(w) && wallets.length < N) wallets.push(w); }

const rows = [];
for (const w of wallets) {
  try {
    const acc = await tokenAccounts(w);
    const empty = acc.filter((a) => a.amountRaw === "0" && a.state !== "frozen" && !a.withheldFees);
    const row = { total: acc.length, empty: empty.length, sol: empty.reduce((s, a) => s + a.lamports, 0) / 1e9, triaged: false };
    if (acc.length && acc.length <= MAX_TRIAGE) {
      const { summary } = await scanWallet(w, { quotes: false, accounts: acc });
      Object.assign(row, { triaged: true, neverBought: summary.neverBought, copycat: summary.copycat, walletEndpoints: summary.walletEndpoints });
    }
    rows.push(row);
  } catch (e) { console.error("skip", e.message); }
  await sleep(300);
}
const sorted = (k) => rows.map((r) => r[k]).sort((a, b) => a - b);
const median = (a) => a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2;
const tri = rows.filter((r) => r.triaged);
const out = {
  ranAt: new Date().toISOString(),
  coingeckoMode: MODE,
  trendingPoolsUsed: pools.map((p) => p.attributes.name),
  walletsScanned: rows.length,
  walletsWithEmptyAccounts: rows.filter((r) => r.empty > 0).length,
  medianEmptyPerWallet: median(sorted("empty")),
  medianReclaimableSol: +median(sorted("sol")).toFixed(6),
  walletsWith10PlusEmpty: rows.filter((r) => r.empty >= 10).length,
  walletsWith100PlusEmpty: rows.filter((r) => r.empty >= 100).length,
  totalEmptyAccounts: rows.reduce((s, r) => s + r.empty, 0),
  walletsTriaged: tri.length,
  triagedWithNeverBoughtTokens: tri.filter((r) => r.neverBought > 0).length,
  triagedWithCopycats: tri.filter((r) => r.copycat > 0).length,
  totalNeverBoughtTokens: tri.reduce((s, r) => s + (r.neverBought || 0), 0),
  totalCopycats: tri.reduce((s, r) => s + (r.copycat || 0), 0),
  failedReads: N - rows.length,
};
console.log(JSON.stringify(out, null, 2));
