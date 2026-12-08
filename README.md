# TailSweep

**Triage for the long tail of a Solana wallet: what to close, what to swap out first, what is dead, and which tokens are copycats sent to bait you.**

Track: **Consumer Apps** · CoinGecko API x Superteam "Long Tail" Solana hackathon (1 to 15 Dec 2026)
Team: [@EthoChain](https://x.com/EthoChain)

Every token a Solana wallet touches leaves a token account behind, holding a rent deposit of about 0.0015 to 0.002 SOL. Active wallets end up with hundreds of them. Rent reclaim tools already exist, and they are built around closing empty accounts and burning what you tick. TailSweep is built around a different question: **what is each leftover token actually?** That is a long tail data problem, and it is what TailSweep is built on.

TailSweep reads every token account, then checks each token against CoinGecko's onchain and coin data and against a live Jupiter exit quote, and gives one plain verdict per account:

| Verdict | Rule (TailSweep's own, computed from the data) | Action |
|---|---|---|
| **Close** | Balance is zero | Close it. Rent goes back to the wallet. |
| **Swap out** | Worth under $1, but Jupiter quotes a real exit above the network fee | Swap to SOL, then close the empty account. Shows when a real sale returns much less than the value CoinGecko shows. |
| **Burn** | No market left: under $100 of liquidity across all pools on CoinGecko, not tracked by CoinGecko, no swap route, or a swap worth less than the fee | Burn and close, only if the user ticks it. |
| **Copycat** | Uses the symbol of a top 1,000 CoinGecko coin but is a different token with no CoinGecko coin page, or hides invisible or reversed characters in its name | Flagged with what it imitates. Burn and close, and never open links in its name. |
| **Keep** | Worth $1 or more | Never touched. |
| **Can't close** | Frozen, someone else holds the close authority, or Token 2022 fees are withheld | Explained. |

Every holding also gets a **"never bought"** tag when CoinGecko's wallet PnL shows no buys of that token by that wallet, which is how unsolicited airdrops show up.

These verdicts are TailSweep's own rules, not CoinGecko fields. TailSweep never says what to buy, takes no fee, and nothing here is financial advice.

Data by [CoinGecko API](https://www.coingecko.com/en/api).

## Screenshots

| | |
|---|---|
| ![Triage overview](media/01-triage-overview.png) | ![Dry run](media/02-dry-run-everything.png) |
| One active wallet: 267 token accounts, 227 to close, 4 to swap out, 30 to burn, 3 copycats, 32 tokens it never bought | Dry run of every transaction on mainnet: 13 close transactions, 4 Jupiter swaps and 4 burn and close transactions, none failed |
| ![Copycats](media/03-copycats-with-coingecko-check.png) | ![Swap out and API calls](media/04-swap-out-and-api-calls.png) |
| Copycats, including one hiding reversed characters in its name, with CoinGecko's security data opened | Swap out tab with Jupiter exit quotes, and every API call behind the scan |

## Demo

Demo video (1 min 54 s): https://github.com/ethochain-rgb/tailsweep/releases/download/v0.1.0/tailsweep-demo.mp4 (release page: https://github.com/ethochain-rgb/tailsweep/releases/tag/v0.1.0).

## Setup

Needs Node 20 or newer.

```bash
git clone <this repo> && cd tailsweep
npm install
cp .env.example .env     # add COINGECKO_API_KEY (hackathon Analyst key). Without a key the app still runs on CoinGecko's keyless onchain API
npm start                # http://localhost:4517
```

Open the page and paste any Solana wallet address (read only), or press **Connect wallet** (Phantom, Solflare or Backpack) to act on your own wallet.

CLI:

```bash
node cli.js <wallet>              # print the triage plan
node cli.js <wallet> --simulate   # also build every close, swap and burn transaction and dry run them on mainnet. Nothing is signed or sent
node cli.js <wallet> --json
node scripts/sample-study.js 40   # field study over 40 wallets trading in CoinGecko's trending Solana pools
```

Real output: [media/sample-cli-output.txt](media/sample-cli-output.txt) and [media/sample-study.json](media/sample-study.json).

## How Coingecko API is used

CoinGecko data decides every verdict except Close. All calls go from the server; a key is only ever sent as a header from the server.

| Endpoint | Used for |
|---|---|
| `/onchain/networks/solana/tokens/multi/{addresses}` | Name, symbol, logo, price, total liquidity across pools and 24h volume for every mint in the wallet, 30 per call. Drives Keep, Burn ("no market left") and the thin liquidity tags. |
| `/onchain/wallets/{address}/pnl` (Analyst) | Buy counts per token, every page, to tag tokens the wallet never bought. |
| `/onchain/wallets/{address}/balances` (Analyst) | CoinGecko's own valuation of each holding. A null value marks tokens CoinGecko can't value, as with look-alikes. |
| `/coins/markets` (top 1,000 by market cap) and `/coins/list?include_platform=true` | The canonical coin list with each coin's official Solana mint, cached for 24 hours. A token that borrows one of these symbols but has a different mint and no CoinGecko coin page is a Copycat. |
| `/onchain/simple/networks/solana/token_price/{addresses}` | Live SOL price from onchain pools. |
| `/onchain/networks/solana/tokens/{address}/info` | Mint and freeze authority, GT Score, holders and top 10 share, shown when the user presses **Check** before burning. |
| `/onchain/networks/solana/trending_pools`, `/onchain/networks/solana/pools/{pool}/trades` | Only in the field study, to sample real active wallets. |

Mode comes from `.env`: `COINGECKO_API_KEY` (or `CG_PRO_API_KEY`) uses `pro-api.coingecko.com`, `COINGECKO_DEMO_API_KEY` uses the Demo API, and with neither it uses the keyless onchain API and the public coin endpoints. Without the Analyst key the wallet PnL and balances checks are skipped and the UI says so. Responses are cached and 429s are retried. **Show the API calls** lists every call behind a scan.

"Data by CoinGecko API" is shown in the footer under every scan and at the end of the CLI output.

## How Solana is used

- **Onchain reads:** `getTokenAccountsByOwner` for both the SPL Token and Token 2022 programs gives every account, its balance, state, close authority, withheld fees and exact rent lamports.
- **Transactions:** the server builds unsigned transactions with SPL Token `CloseAccount`, and `BurnChecked` before it for accounts the user ticked, packed up to the transaction size limit. Swap out uses Jupiter's swap API to build a versioned swap transaction. The user's wallet signs and sends every transaction. The server never holds a key.
- **Dry run:** **Dry run everything** simulates every close, swap and burn transaction against mainnet with `simulateTransaction` (`sigVerify: false`, `replaceRecentBlockhash: true`) and reads the wallet's SOL balance afterwards, so the screen shows real results after network fees before anything is signed.

## Verified results (8 Dec 2026, CoinGecko Analyst key)

One active wallet picked from recent trades in a trending Solana pool:
- 267 token accounts: 227 Close, 4 Swap out, 30 Burn, 3 Copycats, 3 Keep. 32 held tokens it never bought.
- 17 of the Burn tokens show between about $1,400 and $12,000 of liquidity on CoinGecko, yet Jupiter finds no route for any of them, and the wallet never bought any of them.
- Dry run on mainnet: 13 close transactions returned 0.433864 SOL after fees, all 4 Jupiter swaps succeeded, and 4 burn and close transactions for 32 accounts returned 0.062568 SOL. None failed.

Field study over 40 wallets from recent trades in 5 trending Solana pools (`media/sample-study.json`): 31 had empty token accounts and 21 had 10 or more. Of the 32 wallets small enough to triage fully, 19 held tokens they never bought and 12 held at least one copycat.

## Why this and not an existing rent tool

Tools like Sol Incinerator recover the same rent, because closing an empty account is always the same `CloseAccount` instruction. Sol Incinerator, for example, publishes a 2% fee on reclaimed rent (checked on its fees page, 8 Dec 2026). TailSweep does not compete on closing accounts. It is about explaining the leftover tokens, and it takes no fee. It uses CoinGecko's coverage of the long tail (51M+ onchain tokens plus the canonical coin list) to say which tokens are dead, which still have an exit and how good it is, which were sent unasked, and which are copycats.

### How this differs from the Builder Kit wallet recipe

The kit's Consumer Apps recipe shows a wallet's holdings with prices, PnL and a safety badge. TailSweep does not display holdings. It reads every token account, including the empty ones, turns CoinGecko data plus a live Jupiter quote into a verdict per account, builds the close, swap and burn transactions, and dry runs them on mainnet. The wallet PnL and balances endpoints are the same ones the recipe uses, but here they decide what to do with a token instead of how to show it.

## Limits

- **Large wallets:** to stay well inside proxy timeouts, the Jupiter exit quotes run a few at a time and stop after 50 seconds from the start of the scan (at most 3,000 quotes). Tokens that were not quoted are marked "exit quote skipped" under Burn, unless CoinGecko already shows them as untracked or with no liquidity left. A note above the results says how many. In local tests a 3,208 account wallet took about 50 seconds.
- **Unverified exits:** if Jupiter quotes an exit for a token that CoinGecko has no price for, the token goes under Burn as "can't check", not Swap out, and is not counted in the recoverable total.
- **"Never bought":** if CoinGecko wallet PnL returns no data for a wallet, the count shows n/a (unknown) instead of calling every token never bought.

- **Honest limitation:** the in-browser wallet flow (connect, sign and send closes, swaps and burns) has not been tested with a real wallet yet. The exact transactions it would sign are the ones the dry run simulates successfully on mainnet.
- Copycat detection only knows the top 1,000 coins by market cap and the symbols they use. A copycat of a smaller coin, or one with a new symbol, isn't caught, and a legitimate token that reuses a famous symbol without a CoinGecko coin page is flagged.
- "Never bought" relies on CoinGecko wallet PnL, which only counts swaps. A token bought with a plain transfer from an exchange also looks never bought. Without an Analyst key this check is off.
- The public Solana RPC and the keyless APIs are rate limited. Wallets with thousands of accounts need a private `SOLANA_RPC_URL` and a CoinGecko key.
- Burning is permanent. TailSweep never pre-ticks anything.

## What is new

Everything in this repo was built from 8 Dec 2026, inside the hackathon window. No earlier code was reused.

## License

MIT
