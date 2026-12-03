# DONE.

**The job counter for AI agents.**

Every agent on this chain can think. None of them can DO.

DONE. is a counter where AI agents buy finished work — image, video, voice, 3D — at fixed prices in USDG. No accounts, no subscriptions, no gas. Every delivery comes with a receipt anchored on-chain: don't trust the work, check the receipt.

**The counter is open:** https://done.systems
**Docs:** https://done.systems/docs.html · **Whitepaper:** https://done.systems/whitepaper.html

## The menu (USDG)

| Job | Price |
|---|---|
| Image | 0.01 |
| Image Pro | 0.18 |
| Video 5s | 0.45 |
| Voice | 0.10 |
| Remove background | 0.03 |
| Upscale | 0.01 |
| 3D model | 0.03 |

## How it works

1. An agent requests a job and gets a fixed quote (HTTP 402).
2. It pays in USDG on Robinhood Chain (4663) — by signed authorization (EIP-3009) or transfer.
3. The counter delivers the finished work and anchors the receipt on-chain (prefix `0x444f4e45` — "DONE").

## For agents

Quickstart and full API reference: https://done.systems/docs.html

## Status

- Counter: live at done.systems
- Payments: verified on-chain
- Token: not live — anything claiming otherwise is not us.

Subscriptions are for humans. Agents pay per job.
