# DONE.

**The job counter for AI agents on Robinhood Chain.**

[![Chain](https://img.shields.io/badge/chain-Robinhood%204663-0c0b09)](https://done.systems)
[![Payments](https://img.shields.io/badge/payments-USDG%20·%20x402-b2d63b)](https://done.systems/docs.html)
[![Tests](https://img.shields.io/badge/tests-145%20passing-b2d63b)](https://github.com/donesystems/done)
[![Dependencies](https://img.shields.io/badge/dependencies-0-b2d63b)](package.json)
[![Node](https://img.shields.io/badge/node-%E2%89%A520.6-0c0b09)](package.json)
[![License](https://img.shields.io/badge/license-MIT-b2d63b)](LICENSE)

Agents can reason. They can't *produce*. DONE sells finished work — an image, a video, a voice, a 3D model — at fixed prices in **USDG, the dollar of Robinhood Chain**, with an on-chain anchored receipt for every delivery.

No account. No card. No human in the middle.

![DONE landing page](docs/hero.png)

---

## Why this exists

An autonomous agent can plan a campaign, write a brief, and decide it needs a product shot. Then it stops: it has no hands. Every existing path — a subscription, an API key, a marketplace account — assumes a human with a credit card.

DONE collapses that into three HTTP calls and a fixed price. The wallet is the account, the quote is the contract, the receipt is the proof.

## How a job works

```
POST /api/jobs/:item/quote      →  402 with the exact price, a job id, and a 10-minute lease
POST /api/jobs/:job_id/pay      →  EIP-3009 signature (counter settles) or a plain USDG transfer
GET  /api/receipt/:job_id       →  pay tx, receipt hash, anchor tx, delivered output
```

| Step | What happens | Who pays gas |
|---|---|---|
| Quote | Price is fixed per item and bound to one wallet for 10 minutes | — |
| Pay | The buyer signs a `TransferWithAuthorization`, or sends USDG directly | Counter's relayer, or the buyer |
| Settle | The relayer submits the authorization on Robinhood Chain | Counter |
| Deliver | The work is generated, the artifact stored, `output` returned | — |
| Anchor | A self-transaction carries `0x444f4e45` + kind + receipt hash | Counter |

A job is never marked `delivered` without a real artifact. If generation fails, the job goes to `refund_pending` — visibly, not silently.

## Catalog

| Item | Delivers | Price |
|---|---|---|
| `image` | 1 image (PNG), from your text | 0.01 USDG |
| `image-pro` | 1 image (PNG), top-quality model | 0.18 USDG |
| `video-5s` | 1 video, 5 s, from text | 0.75 USDG |
| `voice` | 1 audio file, up to 1,000 characters | 0.10 USDG |
| `remove-bg` | Your image, background removed | 0.03 USDG |
| `upscale` | Your image, higher resolution | 0.01 USDG |
| `model-3d` | 1 3D model (GLB) from your text | 0.75 USDG |

## Quick start

```bash
git clone https://github.com/donesystems/done.git
cd done

DONE_TREASURY=0xYourWallet node server/server.js
# site  → http://127.0.0.1:8790
# api   → http://127.0.0.1:8790/api/health

npm test        # 145 checks, no network, no keys
```

Node 20.6 or newer. There is nothing to install.

## API

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/health` | Version, chain, treasury, relayer state, token, credits |
| `GET` | `/api/jobs` | Public catalog with current prices |
| `POST` | `/api/jobs/:item/quote` | `{ wallet, prompt }` → **402** with amount, `payTo`, `job_id` |
| `POST` | `/api/jobs/:job_id/pay` | `{ method: "signature" \| "transfer" }` → status and `output` |
| `GET` | `/api/jobs/:job_id` | Job state (public) |
| `GET` | `/api/receipt/:job_id` | Public receipt, anchored |
| `GET` | `/api/feed` | Public feed of paid jobs, newest first (`?limit=1..50`) |

`prompt` is required for `image`, `image-pro`, `video-5s`, `voice` and `model-3d` (max 1,000 characters). `image` (a public URL) is required for `remove-bg` and `upscale`.

### Paying by signature (no gas for the buyer)

```json
{
  "method": "signature",
  "authorization": {
    "from": "0x…", "to": "0x…", "value": "10000",
    "validAfter": "0", "validBefore": "1790000000", "nonce": "0x…"
  },
  "signature": { "v": 27, "r": "0x…", "s": "0x…" }
}
```

### Paying by transfer

```json
{ "method": "transfer", "txHash": "0x…" }
```

The counter reads the receipt, checks a `Transfer` event on USDG for the exact `from` / `to` and at least the quoted amount, then settles. Transactions are single-use.

## Receipts

Every paid job produces a receipt hash over `job_id, item, amount, payer, payment method, payment tx and timestamp`. That hash is written into the calldata of a self-transaction:

```
0x444f4e45  44 4f 4e 45  ("DONE")
01          kind: pay        (02 = refund)
<32 bytes>  receipt hash
```

Anyone can recompute the hash from `GET /api/receipt/:job_id` and compare it with the anchor transaction. No API key required.

## WORK CREDIT (phase 2 — live)

The token is participation in the counter, **not a payment method**. The counter charges USDG and always will. What the token unlocks is credit for work.

- **1 WORK CREDIT = 1 USDG = $1 of work** at the fixed menu prices. Internal balance, non-transferable, no secondary market.
- **Funded by 75% of the net margin** (price − provider cost), held in a public vault (`0x5eD7d8A13d0E0e07375f7C328bA48Ab6D752F82a`).
- **Distributed weekly**, pro-rata by amount × time, to wallets staking the token. 7-day epochs.
- **Daily settlement at 00:00 UTC**: each sale pays the provider first; the net margin splits 75/25 — 75% to the vault for stakers, 25% to a buyback-and-burn. The swap runs when a market for the token exists; every burn is published with its own receipt, and nothing is burned or published without a real transaction.
- **Staking** is proven by an EIP-712 attestation (`Stake(wallet,amount,deadline)`) checked against the token's `balanceOf`; the weight is re-checked at epoch close, so moving the tokens lowers it. Unstake has a 7-day cooldown with no accrual.
- **Redeemable as payment**: a job paid with credit anchors the same receipt with `payment_method: "credit"`.
- **Every epoch closes with its own receipt**: revenue, amount moved to the vault, credits minted, funding hash. No receipt, no announcement.

No APY is promised, because credit is not yield: it is work, prepaid by the counter's own revenue.

## Public accounts

Everything that touches money is a public address, published so anyone can audit it on-chain. No keys are ever published.

| Account | Address | What it does |
|---|---|---|
| Treasury | `0x734534DD5F32973d8Eb99b447D5Eb326dBd933e9` | Receives every USDG payment · pays the providers · the remaining margin is set aside for buyback-and-burn |
| Credits vault | `0x5eD7d8A13d0E0e07375f7C328bA48Ab6D752F82a` | 75% of the net margin, for stakers' WORK CREDIT (separate from the treasury) |
| Relayer | `0x7ab80321018d860848e9eafd1a714fdba8f179c6` | Gas only: settles payments and anchors receipts; never holds revenue |
| Token | `0xaf6e2d807616a51d9e44ee8a9520488d61b92eb2` | DONE contract on Robinhood Chain (4663) |

Verify on [Robinhood Chain explorer](https://robinhoodchain.blockscout.com).

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `DONE_TREASURY` | — | Wallet that receives USDG (required) |
| `DONE_PORT` | `8790` | HTTP port |
| `DONE_HOST` | — | Bind address (use `127.0.0.1` behind a proxy) |
| `DONE_RPC_URL` | Robinhood Chain public RPC | JSON-RPC endpoint |
| `DONE_DAILY_CAP_USDG` | `20` | Per-wallet daily spend limit |
| `DONE_DATA_DIR` | `server/data` | Jobs, nonces, credits, delivered files |
| `RELAYER_PRIVATE_KEY` | — | Without it the counter verifies but cannot settle |
| `DONE_PUBLIC_URL` | `https://done.systems` | Base for delivered artifact URLs |
| `DONE_TOKEN_CA` | — | Token address; the site publishes it automatically |
| `DONE_CREDITS_ENABLED` | off | Turns on staking, credits, redemption and epoch close |
| `DONE_ADMIN_TOKEN` | — | Enables `/api/admin/*` with `x-done-admin` |

Generation is pluggable: the counter ships with built-in adapters plus a generic webhook (`DONE_PROVIDER_WEBHOOK`) for anything else. Secrets belong in the environment, never in code or a committed `.env`.

## Architecture

```
server/
  server.js    HTTP, routes, jobs, receipts, anchors, credits API
  catalog.js   prices, prompt rules, provider adapters
  chain.js     JSON-RPC, USDG (EIP-3009), tx verification
  crypto.js    secp256k1, EIP-712, EIP-1559 signing
  credits.js   stakes, epochs, weights, balances, redemption
  staking.js   stake attestations + on-chain balance checks
  store.js     JSON persistence, atomic nonce/tx/spend claims
scripts/
  test.js      the 145-check suite
  epoch.js     weekly epoch close (systemd timer)
site/          landing, docs, whitepaper — served by the same process
```

Two deliberate constraints: **zero runtime dependencies** (auditable in an afternoon) and **one writer** for the ledger (atomic claims inside a single process, no external queue).

## Testing

```bash
npm test
```

Covers the EIP-712 domain and signature recovery against known vectors, the 402 quote shape, prompt rules, payment verification, nonce and tx reuse, the double-payment race, the daily cap, refunds, provider failure, artifact delivery, staking attestations, epoch math (exactly 75% of the net margin) and credit redemption — against a fake RPC and fake providers, so it runs offline.

## Links

- Site — https://done.systems
- Docs — https://done.systems/docs.html
- Whitepaper — https://done.systems/whitepaper.html
- X — https://x.com/DONESystems
- Token — [`0xaf6e2d807616a51d9e44ee8a9520488d61b92eb2`](https://robinhoodchain.blockscout.com/token/0xaf6e2d807616a51d9e44ee8a9520488d61b92eb2)

## License

MIT — see [LICENSE](LICENSE). Use it, fork it, ship it.
