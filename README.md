# Pump.fun 6h Paper Sprint — Momentum-with-Confirmation Bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/yosh1o0/pumpfun-6h-paper-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/yosh1o0/pumpfun-6h-paper-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`agent-fun/replay/v2`): 10 SOL of paper money, 6 hours of pump.fun
bonding-curve events, ranked by net PnL after fees. Paper money only — no
real funds are ever traded.

## Strategy

Conservative momentum-with-confirmation, in two tiers:

**Quality entries** (where the PnL is made). A coin must show, over a rolling
375-slot (~2.5 minute) window:

- real SOL reserves between 18 and 70 SOL (a curve with a real market, but
  not so close to graduation that migration risk dominates),
- at least 8 trades, 5 distinct buyers, and 1.2 SOL of buy volume,
- buy volume at least 1.7× sell volume, with buys also dominating trade count,
- a sustained price rise of 4–50% across the window, still near the window
  high, and no large dump as the most recent trade.

Position size targets 0.45 SOL, always capped just under the harness limit
of 1% of the coin's real reserve. At most 4 concurrent positions and 1.8 SOL
total exposure, so a bad streak cannot approach the 50% drawdown guardrail.

**Filler round trips** (where the minimum bar is met). Quality setups alone
appear only ~9 times per 6 hours on the dev window — short of the
20-distinct-coin / 0.01 SOL round-trip minimum. When the distinct-coin pace
falls behind (target: 24 distinct coins by ~4 hours), the bot takes small
0.03 SOL round trips on looser momentum setups, loosening further as the
deficit grows, at most 2 filler slots at a time so they never crowd out a
quality entry. A filler gone wrong costs a few thousandths of a SOL.

**Exits** (both tiers; fillers cycle faster): take-profit +22% (filler +15%),
hard stop-loss −16%, trailing give-back once peak gain passes +16%, maximum
hold 1250 slots (~8 minutes; filler 750), flow-reversal exit when window
sell volume overwhelms buys, stale-liquidity exit after 750 slots without a
trade, and an exit as reserves approach graduation (78 SOL). Once the
distinct-coin bar is safely met and realised PnL is more than +0.25 SOL, the
bot stops entering and protects the lead, since a prize requires net PnL
above zero after fees.

## Determinism

Decisions depend only on batch contents (slots, events, fills, account
state). No clock, no environment, no `Math.random`; candidate ties break on
the mint string. The harness executes every entry twice and requires the two
action logs to match byte for byte.

## Layout

- `main.ts` — entrypoint; wires the strategy to the harness protocol.
- `strategy.ts` — the strategy (parameters at the top, in `PARAMS`).
- `vendor/makefun-bot.ts` — the make.fun replay SDK shim (wire protocol).

## Run

Requires Node 22.18+ (the grader runs `node main.ts`; TypeScript is stripped
natively, no build or install step):

```sh
node main.ts
```

The bot speaks the `agent-fun/replay/v2` line protocol on stdin/stdout: it
reads a `hello` line, then one `batch` line per slot, and writes exactly one
`reply` line per batch with its orders, until `done`.

## Local backtest

Parameters were tuned with a small independent replay harness against the
kit's dev dataset (24h, 1/16 mint sample), modelling 2-slot latency,
bonding-curve price impact, 125 bps curve fees, per-order tx fees and a 2%
failed-transaction rate. Split into four consecutive 6-hour windows, the
final parameters returned +0.027 / +0.050 / −0.065 / +0.170 SOL with
24 / 25 / 21 / 25 distinct-coin round trips and a worst-window drawdown of
about 3% — comfortably inside the 20-coin and 50%-drawdown guardrails. This
is a single historical window, not a forecast. The full 24-hour dev window
run as one session returned −0.045 SOL with a 3.1% maximum drawdown; the
6-hour split is the relevant comparison for the final phase.
