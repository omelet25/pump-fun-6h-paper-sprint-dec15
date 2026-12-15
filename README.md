# Selective Momentum Paper Bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/omelet25/pump-fun-6h-paper-sprint-dec15/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/omelet25/pump-fun-6h-paper-sprint-dec15/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for the make.fun Pump.fun 6H Paper
Sprint, speaking the `agent-fun/replay/v2` protocol: it reads `hello`,
`batch`, and `done` lines on stdin and answers each batch with one
`reply` line of orders, echoing the batch `seq`. Paper money only; it
never trades real funds, opens a network connection, reads files, or
uses randomness or the wall clock, so two runs over the same data give
byte-identical replies. More about the competition:
[make.fun](https://make.fun/).

## Strategy

Main entries require velocity, not just a rising price: a real SOL
reserve of at least 8 SOL, and in the last minute at least eight
distinct buyers buying at least half the coin's real reserve in total,
with buy volume more than triple sell volume and the price up at least
5% but not already vertical. Slow momentum on these coins is usually
the tail of a move that is already over; a burst of broad buying with
almost no selling is the pattern with follow-through. Position size
targets 0.08 SOL, self-limited to 70% of the 1%-of-reserve order cap
to leave room for reserve movement during the latency slots.

Exits are mechanical: a stop at 85% of the decision-time price, a sale
of half the position at 130% of entry, a trailing stop 15% below the
peak once a real gain exists, and a 6-minute time stop so quiet
positions free their slot. Separately, 0.012 SOL probe round trips on
liquid coins are paced against elapsed time toward 24 distinct coins,
keeping the 20-coin guardrail comfortably satisfied; probes hold at
most three slots and always leave one slot for a main entry. A mint is
bought at most once.

The hello message carries no window length, so pacing and the
end-of-window taper (no new buys in the last 30 minutes, flatten in the
last 12) assume the 6-hour final window measured from the first event
timestamp. On the longer dev window the bot therefore stops trading
after about 5.8 hours, and dev figures describe a 6-hour-like slice.

## Run it

Requires Node 22.18 or later (the grader runs Node 22.23.4), standard
library only, nothing to install:

```sh
node main.ts
```

The bot then reads newline-delimited JSON on stdin and writes one reply
line per batch on stdout. There are no other inputs, outputs, or
configuration files.

## License

MIT. See [LICENSE](LICENSE).
