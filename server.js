// TailSweep server: serves the web app and a small JSON API.
// The CoinGecko key (if any) stays here. The browser only talks to this server and to the user's own wallet.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { ROOT } from "./src/env.js";
import { scanWallet } from "./src/sweep.js";
import { buildCloseTxs, simulate, isWallet, solBalance, CLOSE_PER_TX } from "./src/solana.js";
import { tokenInfo, MODE } from "./src/cg.js";
import { quoteToSol, swapTx } from "./src/jup.js";

const PORT = Number(process.env.PORT || 4517);
const PUBLIC = path.join(ROOT, "public");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png" };

// Short cache of scans so building transactions uses the same state the user just saw.
const scans = new Map();
const inflight = new Map();
const SCAN_CACHE_MS = Number(process.env.TAILSWEEP_SCAN_CACHE_MS || 5 * 60_000);

// Cached scans (5 minutes) and one scan per wallet at a time: a second request for a wallet that is still being scanned
// waits for the first instead of starting a duplicate that doubles the upstream calls.
async function getScan(owner, fresh = false) {
  const hit = scans.get(owner);
  if (!fresh && hit && Date.now() - hit.t < SCAN_CACHE_MS) return hit.data;
  if (inflight.has(owner)) return inflight.get(owner);
  const p = scanWallet(owner)
    .then((data) => { scans.set(owner, { t: Date.now(), data }); return data; })
    .finally(() => inflight.delete(owner));
  inflight.set(owner, p);
  return p;
}

function send(res, code, body) {
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}
async function readJson(req) {
  let s = "";
  for await (const c of req) { s += c; if (s.length > 200_000) throw new Error("Body too large"); }
  return JSON.parse(s || "{}");
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  try {
    if (url.pathname === "/api/config") return send(res, 200, { coingeckoMode: MODE, closePerTx: CLOSE_PER_TX });

    if (url.pathname === "/api/scan") {
      const owner = url.searchParams.get("wallet")?.trim();
      if (!owner || !isWallet(owner)) return send(res, 400, { error: "That doesn't look like a Solana wallet address." });
      return send(res, 200, await getScan(owner, url.searchParams.has("fresh")));
    }

    if (url.pathname.startsWith("/api/token/")) {
      const mint = url.pathname.split("/").pop();
      return send(res, 200, await tokenInfo(mint));
    }

    // Build unsigned close transactions. Only empty accounts, plus Burn or Copycat accounts the user explicitly ticked for burning.
    if (url.pathname === "/api/build" && req.method === "POST") {
      const { owner, accounts = [], burn = [] } = await readJson(req);
      if (!isWallet(owner)) return send(res, 400, { error: "Bad wallet address." });
      const { rows } = await getScan(owner);
      const burnSet = new Set(burn);
      const picked = rows.filter((r) => accounts.includes(r.account) && (r.group === "empty" || (["burn", "copycat"].includes(r.group) && burnSet.has(r.account))));
      if (!picked.length) return send(res, 400, { error: "Nothing closable was selected." });
      return send(res, 200, await buildCloseTxs(owner, picked, burnSet));
    }

    // Swap out: a fresh Jupiter quote and an unsigned swap transaction for one "Swap out" account.
    if (url.pathname === "/api/swap" && req.method === "POST") {
      const { owner, account } = await readJson(req);
      if (!isWallet(owner)) return send(res, 400, { error: "Bad wallet address." });
      const { rows } = await getScan(owner);
      const r = rows.find((x) => x.account === account && (x.group === "swap" || x.group === "copycat"));
      if (!r) return send(res, 400, { error: "That account isn't marked Swap out." });
      const q = await quoteToSol(r.mint, r.amountRaw);
      if (!q) return send(res, 400, { error: "No swap route right now." });
      return send(res, 200, { base64: await swapTx(q, owner), outLamports: Number(q.outAmount) });
    }

    // Dry run: build every close tx for the empty accounts and simulate them on mainnet. Nothing is signed or sent.
    if (url.pathname === "/api/dryrun" && req.method === "POST") {
      const { owner } = await readJson(req);
      if (!isWallet(owner)) return send(res, 400, { error: "Bad wallet address." });
      const { rows } = await getScan(owner);
      const empty = rows.filter((r) => r.group === "empty");
      const before = await solBalance(owner);
      const { txs } = await buildCloseTxs(owner, empty);
      const results = [];
      for (const t of txs) {
        const sim = await simulate(owner, t.base64);
        results.push({ closes: t.accounts.length, bytes: t.bytes, err: sim.err, unitsConsumed: sim.unitsConsumed,
          lamportsDelta: sim.ownerLamportsAfter == null ? null : sim.ownerLamportsAfter - before });
      }
      // Also simulate each Swap out transaction from Jupiter.
      const swaps = [];
      for (const r of rows.filter((x) => x.group === "swap")) {
        try {
          const q = await quoteToSol(r.mint, r.amountRaw);
          const sim = await simulate(owner, await swapTx(q, owner));
          swaps.push({ symbol: r.symbol, err: sim.err, lamportsDelta: sim.ownerLamportsAfter == null ? null : sim.ownerLamportsAfter - before });
        } catch (e) { swaps.push({ symbol: r.symbol, err: e.message, lamportsDelta: null }); }
      }
      // And the burn and close transactions for every Burn and Copycat account, as if the user ticked them all.
      const burnable = rows.filter((x) => x.group === "burn" || (x.group === "copycat" && !x.exitLamports));
      const burns = { txs: 0, accounts: burnable.length, failed: 0, lamports: 0 };
      if (burnable.length) {
        const built = await buildCloseTxs(owner, burnable, new Set(burnable.map((x) => x.account)));
        for (const t of built.txs) {
          const sim = await simulate(owner, t.base64);
          burns.txs++; if (sim.err) burns.failed++;
          burns.lamports += (sim.ownerLamportsAfter ?? before) - before;
        }
      }
      return send(res, 200, { txs: results, swaps, burns, totalLamports: results.reduce((s, r) => s + (r.lamportsDelta ?? 0), 0) });
    }

    // Static files
    let p = path.normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, "");
    if (p === "/" || p === "\\") p = "/index.html";
    const file = path.join(PUBLIC, p);
    if (!file.startsWith(PUBLIC) || !fs.existsSync(file)) { res.writeHead(404); return res.end("Not found"); }
    res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    console.error(`[${new Date().toISOString()}] ${url.pathname}: ${e.message}`);
    send(res, 500, { error: e.message });
  }
});

server.listen(PORT, () => console.log(`TailSweep on http://localhost:${PORT}  (CoinGecko mode: ${MODE})`));
