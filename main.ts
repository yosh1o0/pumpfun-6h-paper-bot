// Pump.fun 6h Paper Sprint entry: conservative momentum-with-confirmation
// paper-trading bot for the agent-fun/replay/v2 harness.
//
// The harness speaks one JSON line at a time on stdin/stdout (hello, then a
// batch per slot, then done). vendor/makefun-bot.ts owns the wire; this file
// only wires the strategy in strategy.ts to it. Paper money only: orders are
// decided against the replayed bonding-curve events and filled by the
// harness, never sent to any chain.
//
// Deterministic by construction: the strategy reads only batch contents
// (slots, events, fills, account state) — no clock, no environment, no
// Math.random — so the harness's two executions agree byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import { MomentumBot } from './strategy.ts';

const bot = new MomentumBot();

await runBot({
  onBatch(state, batch) {
    // One reply per batch, at most caps.max_orders_per_batch orders: the
    // strategy already enforces both, and the shim validates before writing.
    return bot.onBatch(state, batch);
  },
});
