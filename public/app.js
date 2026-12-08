// TailSweep browser app. Talks to the TailSweep server for data and unsigned transactions,
// and to the user's own wallet (Phantom, Solflare or Backpack) for signing.
const $ = (id) => document.getElementById(id);
let scan = null, tab = "empty", provider = null, connected = null;
const ticked = new Set();
const NOTES = {
  swap: "These still have a market. TailSweep gets a live Jupiter quote for each one. Swap it to SOL, then the empty account shows up under Close.",
  burn: "No usable market: CoinGecko shows little or no liquidity, Jupiter finds no route, or a swap would return less than the network fee. Burning destroys the tokens for good, so tick only what you are sure about. Press Check to see what CoinGecko knows about a token first.",
  copycat: "These borrow the name of a coin CoinGecko lists, but they are a different token, or they hide invisible characters in their name. Most were sent to the wallet unasked. Never open links that appear in their names.",
  blocked: "These accounts can't be closed by the owner right now.",
};

const usd = (n) => n == null ? "n/a" : n === 0 ? "$0" : n < 0.01 ? "<$0.01" : "$" + n.toLocaleString("en-US", { maximumFractionDigits: n < 100 ? 2 : 0 });
const sol = (lamports) => (lamports / 1e9).toFixed(4);
const short = (s) => s.slice(0, 4) + "…" + s.slice(-4);
const clean = (s) => String(s ?? "").replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, "");
const esc = (s) => clean(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function status(msg, err = false) { const s = $("status"); s.hidden = !msg; s.textContent = msg || ""; s.className = "status" + (err ? " err" : ""); }

async function api(path, body) {
  const res = await fetch(path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {});
  const j = await res.json();
  if (!res.ok) throw new Error(j.error || res.statusText);
  return j;
}

async function runScan(wallet, fresh = false) {
  status("Reading token accounts from Solana, checking every token on CoinGecko and asking Jupiter for exit quotes…");
  $("result").hidden = true;
  try {
    scan = await api(`/api/scan?wallet=${encodeURIComponent(wallet)}${fresh ? "&fresh=1" : ""}`);
    ticked.clear();
    render();
    status("");
    history.replaceState(null, "", `?wallet=${wallet}`);
  } catch (e) { status(e.message, true); }
}

const mine = () => connected && connected === scan.summary.owner;

function render() {
  const s = scan.summary;
  $("total-sol").textContent = s.totalRecoverableSol.toFixed(4);
  $("empty-sol").textContent = s.reclaimableSol.toFixed(4);
  $("empty-count").textContent = s.empty;
  $("acc-count").textContent = s.accounts;
  $("listed").textContent = s.listedOnCoinGecko;
  $("never").textContent = s.walletEndpoints && s.pnlKnown !== false ? s.neverBought : "n/a";
  if (!s.walletEndpoints) $("never-s").textContent = "needs a CoinGecko Analyst key (wallet PnL endpoint)";
  else if (s.pnlKnown === false) $("never-s").textContent = "CoinGecko wallet PnL has no data for this wallet, so this is unknown";
  const notes = [];
  if (s.exitUnchecked) notes.push(`${s.exitUnchecked} tokens have no Jupiter exit check (skipped to keep the scan fast, or Jupiter didn't answer). They sit under Burn and say so.`);
  if (s.unverifiedExit) notes.push(`${s.unverifiedExit} tokens got a Jupiter exit quote but have no CoinGecko price, so TailSweep can't check it and doesn't count it. They sit under Burn.`);
  const sn = $("scan-notes");
  if (sn) { sn.hidden = !notes.length; sn.textContent = notes.join(" "); }
  $("copy-count").textContent = s.copycat;
  $("close-empty").disabled = !s.empty || !mine();
  $("close-empty").title = mine() ? "" : "Connect this wallet to close accounts";
  $("dryrun-out").hidden = true;
  for (const b of document.querySelectorAll(".tabs button")) {
    b.classList.toggle("on", b.dataset.tab === tab);
    b.querySelector("span").textContent = s[b.dataset.tab];
  }
  $("tab-note").hidden = !NOTES[tab];
  $("tab-note").textContent = NOTES[tab] || "";
  const rows = scan.rows.filter((r) => r.group === tab);
  const last = tab === "swap" ? "Exit" : tab === "burn" || tab === "copycat" ? "Burn" : "Rent";
  $("rows").innerHTML = `<div class="row head"><div></div><div>Token</div><div class="hide-s">Your balance</div><div>Value</div><div class="hide-s">Liquidity</div><div class="hide-s">Why</div><div>${last}</div></div>` +
    (rows.length ? rows.map(rowHtml).join("") : `<div class="row"><div></div><div class="why">Nothing here.</div></div>`);
  updateBurnBar();
  const tally = {};
  for (const c of scan.calls) tally[`${c.status}  ${c.endpoint}`] = (tally[`${c.status}  ${c.endpoint}`] || 0) + 1;
  $("calls").textContent = Object.entries(tally).map(([k, n]) => k + (n > 1 ? `  x${n}` : "")).join("\n") + `\n\nCoinGecko mode: ${s.coingeckoMode}. Scan took ${s.ms} ms.`;
  $("result").hidden = false;
}

function updateBurnBar() {
  const visible = (tab === "burn" || tab === "copycat") && mine();
  $("burn-bar").hidden = !visible;
  $("burn-n").textContent = ticked.size;
  $("burn-go").disabled = !ticked.size;
}

function rowHtml(r) {
  const img = r.image ? `<img src="${esc(r.image)}" alt="" loading="lazy" />` : `<div class="ph"></div>`;
  let last;
  if (r.group === "swap") last = `<span class="mono">${sol(r.exitLamports)} SOL</span>${mine() ? ` <button class="mini" data-swap="${r.account}">Swap</button>` : ""}`;
  else if (r.group === "burn" || r.group === "copycat") last = `<label class="chk"><input type="checkbox" data-burn="${r.account}" ${ticked.has(r.account) ? "checked" : ""} ${mine() ? "" : "disabled"}/> burn</label> <a href="#" data-info="${r.mint}" class="chk">Check</a>`;
  else last = `<span class="mono">${sol(r.lamports)}</span>`;
  const tags = [r.program === "token-2022" ? "2022" : "", r.thinLiquidity && r.group !== "empty" ? "thin liquidity" : "", r.bought === false && r.amountRaw !== "0" ? "never bought" : ""].filter(Boolean);
  return `<div class="row">${img}
    <div><div class="sym">${esc(r.symbol || short(r.mint))}${tags.map((t) => `<span class="tag">${t}</span>`).join("")}</div><div class="nm">${esc(r.name || "Not on CoinGecko")} · <span class="mono">${short(r.account)}</span></div></div>
    <div class="hide-s mono">${r.uiAmount.toLocaleString("en-US", { maximumFractionDigits: 4 })}</div>
    <div>${usd(r.valueUsd)}</div>
    <div class="hide-s">${usd(r.liquidityUsd)}</div>
    <div class="hide-s why">${esc(r.reason)} ${esc((r.notes || []).join(" "))}<span id="info-${r.mint}"></span></div>
    <div>${last}</div></div>`;
}

// ---- wallet ----
function findProvider() {
  return window.phantom?.solana || window.solflare || window.backpack || (window.solana?.signAndSendTransaction ? window.solana : null);
}
$("connect").onclick = async () => {
  provider = findProvider();
  if (!provider) return status("No Solana wallet found in this browser. Install Phantom, Solflare or Backpack, or paste an address to scan read only.", true);
  const r = await provider.connect();
  connected = (r?.publicKey || provider.publicKey).toString();
  $("connect").textContent = short(connected);
  $("wallet").value = connected;
  runScan(connected, true);
};

let web3 = null;
async function loadWeb3() {
  web3 ??= await import("https://esm.sh/@solana/web3.js@1.98.4");
  return web3;
}
const b64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function closeAccounts(accounts, burn = []) {
  const per = 18;
  const { Transaction } = await loadWeb3();
  const sigs = [];
  for (let i = 0; i < accounts.length; i += per) {
    const chunk = accounts.slice(i, i + per);
    status(`Building transactions for accounts ${i + 1} to ${i + chunk.length}. Approve each one in your wallet.`);
    const built = await api("/api/build", { owner: connected, accounts: chunk, burn: burn.filter((b) => chunk.includes(b)) });
    for (const t of built.txs) {
      const { signature } = await provider.signAndSendTransaction(Transaction.from(b64(t.base64)));
      sigs.push(signature);
    }
  }
  status(`Sent ${sigs.length} transaction(s). ` + sigs.map((s) => `https://solscan.io/tx/${s}`).join("  "));
  setTimeout(() => runScan(connected, true), 5000);
}

async function swapOut(account) {
  const { VersionedTransaction } = await loadWeb3();
  status("Getting a fresh Jupiter quote. Approve the swap in your wallet.");
  const t = await api("/api/swap", { owner: connected, account });
  const { signature } = await provider.signAndSendTransaction(VersionedTransaction.deserialize(b64(t.base64)));
  status(`Swap sent: https://solscan.io/tx/${signature}. The empty account will show up under Close after a rescan.`);
  setTimeout(() => runScan(connected, true), 5000);
}

$("close-empty").onclick = () => {
  const accts = scan.rows.filter((r) => r.group === "empty").map((r) => r.account);
  closeAccounts(accts).catch((e) => status(e.message, true));
};
$("burn-go").onclick = () => {
  const list = [...ticked];
  if (!confirm(`Burn the tokens in ${list.length} account(s) and close them? Burned tokens are gone for good.`)) return;
  closeAccounts(list, list).catch((e) => status(e.message, true));
};
$("tick-all").onclick = () => { for (const r of scan.rows.filter((x) => x.group === tab)) ticked.add(r.account); render(); };
$("dryrun").onclick = async () => {
  const out = $("dryrun-out");
  out.hidden = false; out.textContent = "Building every close transaction and every Jupiter swap, then simulating them on Solana mainnet. Nothing is signed or sent…";
  try {
    const r = await api("/api/dryrun", { owner: scan.summary.owner });
    const fails = r.txs.filter((t) => t.err).length;
    out.textContent = `Close: ${r.txs.length} transactions, ${r.txs.reduce((a, t) => a + t.closes, 0)} accounts, ${fails} failed, +${sol(r.totalLamports)} SOL after fees` +
      (r.swaps.length ? "\n" + r.swaps.map((s) => `Swap out ${clean(s.symbol)}: ${s.err ? "fails" : "ok"}, +${sol(s.lamportsDelta ?? 0)} SOL`).join("\n") : "") +
      (r.burns?.accounts ? `\nBurn and close (if you tick them all): ${r.burns.txs} transactions, ${r.burns.accounts} accounts, ${r.burns.failed} failed, +${sol(r.burns.lamports)} SOL` : "");
  } catch (e) { out.textContent = e.message; }
};

// ---- UI events ----
$("scan-form").onsubmit = (e) => { e.preventDefault(); const w = $("wallet").value.trim(); if (w) runScan(w); };
for (const b of document.querySelectorAll(".tabs button")) b.onclick = () => { tab = b.dataset.tab; render(); };
$("xray").onchange = (e) => { $("calls").hidden = !e.target.checked; };
$("rows").onclick = async (e) => {
  const info = e.target.dataset?.info;
  if (info) {
    e.preventDefault();
    const el = $(`info-${info}`); el.textContent = " Checking…";
    try {
      const t = await api(`/api/token/${info}`);
      el.textContent = ` CoinGecko: mint authority ${t.mintAuthority ?? "unknown"}, freeze authority ${t.freezeAuthority ?? "unknown"}, GT Score ${t.gtScore == null ? "n/a" : Number(t.gtScore).toFixed(0)}, ${t.holders ?? "n/a"} holders${t.top10HolderPct ? `, top 10 hold ${Number(t.top10HolderPct).toFixed(0)}%` : ""}.`;
    } catch (err) { el.textContent = " " + err.message; }
  }
  const b = e.target.dataset?.burn;
  if (b) { e.target.checked ? ticked.add(b) : ticked.delete(b); updateBurnBar(); }
  const sw = e.target.dataset?.swap;
  if (sw) swapOut(sw).catch((err) => status(err.message, true));
};

const q = new URLSearchParams(location.search).get("wallet");
if (q) { $("wallet").value = q; runScan(q); }
