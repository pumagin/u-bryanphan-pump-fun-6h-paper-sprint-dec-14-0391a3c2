# Young-Coin Flow Scalp — pump.fun paper replay

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/pumagin/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/rank.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/pumagin/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/reward.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` harness
(`agent-fun/replay/v2`): `hello` / `batch` / `done` JSON lines on stdin, one
`reply` line of orders per batch. The whole bot is the single self-contained
`main.ts` — no imports beyond Node's standard library, no clock, no
randomness, so two runs on the same window produce identical orders.

## Strategy

Most new bonding curves die immediately; a small subset gets a broad, fast
wave of distinct buyers while the creator is still holding. The bot waits
for that wave to prove itself, then scalps it:

- **Entry** (one try per mint, at most five open positions): coin younger
  than 90 seconds, real SOL reserve between 1 and 12 SOL, at least eight
  distinct buyer wallets in the last 35 seconds (six in the last 15),
  buy volume dominating sell volume (sells under 12% of buys), no single
  wallet over 30% of buy flow, creator has not sold, and price already up
  15%–60% from creation. Qualifying coins are ranked by buyer breadth and
  flow cleanliness; stake is capped by the harness size limit (1% of the
  real reserve). Because strict signals are rare and the guardrail wants
  round trips on at least 20 coins in six hours, a second breadth tier
  takes the best looser young-coin flow at a tiny 0.0115 SOL stake whenever
  the coin count falls behind a 3.6-per-hour pace and no strict signal is
  available.
- **Exit**: take profit near +12% net of estimated curve fees, hard stop at
  −5%, a 45-second time stop, a trailing stop armed at +6% (exit 4 points
  below the peak), and immediate exits on a creator sell or a clear
  sell-flow reversal. Panic exits allow wide slippage so they fill.

Run it the way the grader does:

```sh
node main.ts
```

Paper money only; nothing here trades real funds.

---

Built for a make.fun bounty. Join make.fun with referral code `z9221bm1`:
https://make.fun/?ref=z9221bm1
