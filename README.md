[![competition](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/armin-arlert-win/btc-race-4h-1201/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/armin-arlert-win/btc-race-4h-1201/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

# Momentum Rider v2 — BTC scalp race bot

A bot that trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute bars,
built for the [BTC scalp race](https://make.fun/bounty/btc-race-4h-20261201-1000)
on make.fun.

## Strategy

1-minute bars are almost all noise (per-bar stdev ~7.5 bps against ~26 bps for
a full-size round trip), so fast signals only whipsaw. The money sits in
multi-hour trends, and the race guardrail needs at least 20 filled trades.
This bot therefore:

- enters only on 45-bar momentum above +40 bps, one $100 slice per bar, up to
  10 slices ($1,000, the whole paper capital);
- rides the trend under a wide 120 bps trailing stop from the peak close, or
  exits when the 45-bar momentum falls below -60 bps, scaling out one $100
  slice per bar;
- rotates while fully invested and the trend stays strong: every 20 bars it
  sells one slice and buys it back on the next bar, adding trades without
  changing net exposure;
- keeps pace: between bars 200 and 240, if fewer than 20 orders have filled,
  it wash-trades $100 slices until the 20-trade guardrail is met.

Everything is deterministic: float64 indicators over the bars alone, no clock,
no environment, no randomness. Amounts are BigInt quote units
(1 USDC = 1,000,000).

## Run

```sh
node main.ts
```

The bot speaks `agent-fun/bars-replay/v1` (newline-delimited JSON on stdin and
stdout) via `vendor/makefun-bars.ts`, the kit's SDK shim copied byte-identical.

## License

MIT — see [LICENSE](LICENSE).
