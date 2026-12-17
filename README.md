# Crowd-Ladder Pump Sprint Bot

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Hasanrdp/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Hasanrdp/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

Deterministic paper-trading bot for the make.fun pump.fun 6-hour replay
sprint (Dec 17). Paper money only; no real funds are traded.

## Strategy

The bot waits for proof of broad demand before it risks real size: many
distinct buyers, a deep real reserve, price already well above launch, and
short-horizon buy flow still beating sell flow. It then ladders in with
clips sized as a fraction of estimated equity, adds on further steps up
(or shallow dips that keep the demand gate), banks part of the position at
multiples of average cost, and exits on a hard stop, a trailing stop once
the peak is high enough, a stall, or a flow reversal. A small probe sleeve
keeps the traded-coin count on pace for the round-trip guardrail, and a
drawdown brake halves new risk deep under the equity peak.

Instant bundled launches are skipped: a coin that graduates in a handful
of trades has no crowd to ride.

## Layout

- `main.ts` — the strategy (Node 22, erasable TypeScript, no dependencies)
- `vendor/makefun-bot.ts` — the kit's replay protocol shim, copied as-is
- `.makefun/owner.json` — payout wallet claim file

Everything is deterministic: no clock, no randomness, no network.
