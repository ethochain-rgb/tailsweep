// Solana side: read every token account a wallet owns, and build the transactions that close them.
import "./env.js";
import { Connection, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";

export const RPC_URL = process.env.SOLANA_RPC_URL?.trim() || "https://api.mainnet-beta.solana.com";
export const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const TOKEN_2022_PROGRAM = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
export const conn = new Connection(RPC_URL, "confirmed");

// Max close instructions per transaction. 3 accounts each, so this stays well inside the 1232 byte limit.
export const CLOSE_PER_TX = 18;

export function isWallet(s) {
  try { return PublicKey.isOnCurve(new PublicKey(s).toBytes()); } catch { return false; }
}

export async function solBalance(owner) {
  return conn.getBalance(new PublicKey(owner));
}

// All SPL Token and Token-2022 accounts owned by the wallet, with the lamports locked in each one as rent.
export async function tokenAccounts(owner) {
  const pk = new PublicKey(owner);
  const out = [];
  for (const programId of [TOKEN_PROGRAM, TOKEN_2022_PROGRAM]) {
    const res = await conn.getParsedTokenAccountsByOwner(pk, { programId });
    for (const { pubkey, account } of res.value) {
      const info = account.data.parsed.info;
      const ext = info.extensions ?? [];
      const withheld = ext.find((e) => e.extension === "transferFeeAmount")?.state?.withheldAmount;
      out.push({
        account: pubkey.toBase58(),
        mint: info.mint,
        program: programId.equals(TOKEN_PROGRAM) ? "spl-token" : "token-2022",
        amountRaw: info.tokenAmount.amount,
        uiAmount: Number(info.tokenAmount.uiAmountString ?? 0),
        decimals: info.tokenAmount.decimals,
        state: info.state,
        closeAuthority: info.closeAuthority ?? null,
        withheldFees: withheld && withheld !== 0 && withheld !== "0" ? String(withheld) : null,
        lamports: account.lamports,
      });
    }
  }
  return out;
}

// SPL Token instruction 9: CloseAccount. Sends the rent lamports to `dest`. Needs a zero balance.
function closeIx(programId, account, dest, owner) {
  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: account, isSigner: false, isWritable: true },
      { pubkey: dest, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: true, isWritable: false },
    ],
    data: Buffer.from([9]),
  });
}

// SPL Token instruction 15: BurnChecked. Only used when the user explicitly opts in to burn a dead or copycat balance.
function burnCheckedIx(programId, account, mint, owner, amountRaw, decimals) {
  const data = Buffer.alloc(10);
  data.writeUInt8(15, 0);
  data.writeBigUInt64LE(BigInt(amountRaw), 1);
  data.writeUInt8(decimals, 9);
  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: account, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: true, isWritable: false },
    ],
    data,
  });
}

// Build unsigned legacy transactions (base64) for the chosen accounts. The wallet signs them in the browser.
// `items` come from tokenAccounts(); `burn` is a set of account addresses the user ticked for burn + close.
export async function buildCloseTxs(owner, items, burn = new Set()) {
  const ownerPk = new PublicKey(owner);
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  // Greedy chunks: a close costs 1 slot, a burn plus close costs 2 (it also touches the mint), max CLOSE_PER_TX slots.
  const chunks = [];
  let cur = [], used = 0;
  for (const it of items) {
    const w = it.amountRaw !== "0" ? 2 : 1;
    if (used + w > CLOSE_PER_TX) { chunks.push(cur); cur = []; used = 0; }
    cur.push(it); used += w;
  }
  if (cur.length) chunks.push(cur);
  const txs = [];
  for (const chunk of chunks) {
    const tx = new Transaction({ feePayer: ownerPk, recentBlockhash: blockhash });
    for (const it of chunk) {
      const programId = it.program === "token-2022" ? TOKEN_2022_PROGRAM : TOKEN_PROGRAM;
      const acc = new PublicKey(it.account);
      if (it.amountRaw !== "0") {
        if (!burn.has(it.account)) throw new Error(`Account ${it.account} still holds tokens and was not marked for burn`);
        tx.add(burnCheckedIx(programId, acc, new PublicKey(it.mint), ownerPk, it.amountRaw, it.decimals));
      }
      tx.add(closeIx(programId, acc, ownerPk, ownerPk));
    }
    const bytes = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
    txs.push({ base64: bytes.toString("base64"), bytes: bytes.length, accounts: chunk.map((c) => c.account) });
  }
  return { txs, blockhash, lastValidBlockHeight };
}

// Dry run against mainnet: simulate without signatures and read the wallet's SOL balance after.
// Nothing is signed or sent.
export async function simulate(owner, base64) {
  const res = await conn._rpcRequest("simulateTransaction", [
    base64,
    { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed",
      accounts: { encoding: "base64", addresses: [owner] } },
  ]);
  if (res.error) throw new Error(res.error.message);
  const v = res.result.value;
  return { err: v.err, logs: v.logs, unitsConsumed: v.unitsConsumed, ownerLamportsAfter: v.accounts?.[0]?.lamports ?? null };
}
