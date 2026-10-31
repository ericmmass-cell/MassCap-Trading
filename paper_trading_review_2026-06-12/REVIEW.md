# Paper Trading Review — full unwind 2026-06-12 10:07 (CEST)

All open positions across every book were unwound (closed) at the last cached
close in `.cache/prices_<TICKER>.json` (most recent market close, 2026-06-11),
then every book was reset to a fresh $10,000. This folder is the permanent
record of the run that ended today.

- `pre_unwind/` — books exactly as they were before the unwind (open positions intact)
- `final_unwound/` — books after closing everything (every trade realized; exitReason `unwound`)
- `old_backups_and_debris/` — loadfail snapshots and old backups moved out of `.cache/`

Note: `regime_paper_trades.json` (no suffix) in `pre_unwind/` is a stale 2026-05-22
pre-migration snapshot of the smart-money-convergence book. It is excluded from the
totals below and was deleted from the live cache.

## Scoreboard (each book started with $10,000)

| Book | Final equity | P&L $ | P&L % | Trades | Unwound today | Win rate | Avg return | Avg alpha |
|---|---|---|---|---|---|---|---|---|
| MAIN portfolio (manual + auto-trader) | $10,115.49 | +115.49 | +1.15% | 26 | 0 | 57.7% | +3.52% | +1.51 pp |
| Regime book: activist-13d | $10,430.29 | +430.29 | +4.30% | 6 | 5 | 50.0% | -3.14% | +2.70 pp |
| Regime book: anomaly-edge | $9,960.49 | -39.51 | -0.40% | 14 | 10 | 35.7% | -1.81% | -0.16 pp |
| Regime book: breadth-anti-crowd | $9,850.67 | -149.33 | -1.49% | 18 | 12 | 27.8% | -5.53% | -2.85 pp |
| Regime book: chicanery-convergence | $9,951.81 | -48.19 | -0.48% | 7 | 5 | 14.3% | -2.75% | -0.21 pp |
| Regime book: chicanery-x-congress | $9,905.67 | -94.33 | -0.94% | 5 | 4 | 0.0% | -5.39% | -2.75 pp |
| Regime book: insider-x-institutional | $9,761.98 | -238.02 | -2.38% | 14 | 10 | 14.3% | -4.86% | -3.09 pp |
| Regime book: institutional-x-prediction | $9,906.01 | -93.99 | -0.94% | 10 | 6 | 20.0% | -3.76% | -1.35 pp |
| Regime book: mid-cap-only | $9,907.52 | -92.48 | -0.92% | 14 | 10 | 35.7% | -2.29% | -0.64 pp |
| Regime book: model-backed-smart-money | $9,824.24 | -175.76 | -1.76% | 8 | 4 | 12.5% | -7.32% | -5.03 pp |
| Regime book: smart-money-convergence | $9,965.67 | -34.33 | -0.34% | 14 | 12 | 35.7% | -0.98% | +1.26 pp |
| Regime book: sniper | $10,000.00 | +0.00 | +0.00% | 0 | 0 | – | – | – |
| Regime book: ultra-fresh | $10,397.61 | +397.61 | +3.98% | 22 | 15 | 36.4% | -2.33% | -0.60 pp |
| **TOTAL (13 books)** | **$129,977.45** | **-22.55** | **-0.02%** | **158** | **93** | | | |

## MAIN portfolio (manual + auto-trader)

Final equity **$10,115.49** (+1.15%). 26 closed trades, of which 0 were force-unwound today. Exit reasons: manual x26.

Best trades: DDOG +114.09 (+44.0%); RNMBF +92.25 (+7.0%); CVX +33.36 (+3.6%)

Worst trades: PATH -55.53 (-13.2%); ARWR -47.28 (-5.9%); HIMS -36.41 (-7.5%)

## Regime book: activist-13d

Final equity **$10,430.29** (+4.30%). 6 closed trades, of which 5 were force-unwound today. Exit reasons: stop x1, unwound x5.

Best trades: SOFI +4.41 (+2.2%); DDOG +4.34 (+2.2%); LECO +0.07 (+0.0%)

Worst trades: RUN -17.97 (-18.0%); FINMF -5.78 (-2.9%); PATH -4.72 (-2.4%)

| Unwound position | Entry date | Entry | Exit (last close) | Shares | P&L $ | Return | Alpha | Days held |
|---|---|---|---|---|---|---|---|---|
| SOFI | 2026-05-26 | 16.115 | 16.47 | 12.4108 | +4.41 | +2.20% | +5.07 pp | 17 |
| DDOG | 2026-05-26 | 222.51 | 227.34 | 0.8988 | +4.34 | +2.17% | +5.04 pp | 17 |
| LECO | 2026-05-26 | 265.36 | 265.45 | 0.7537 | +0.07 | +0.03% | +2.90 pp | 17 |
| PATH | 2026-05-26 | 11.01 | 10.75 | 18.1653 | -4.72 | -2.36% | +0.51 pp | 17 |
| FINMF | 2026-05-26 | 62.24 | 60.44 | 3.2134 | -5.78 | -2.89% | -0.02 pp | 17 |

## Regime book: anomaly-edge

Final equity **$9,960.49** (-0.40%). 14 closed trades, of which 10 were force-unwound today. Exit reasons: stop x4, unwound x10.

Best trades: HIMS +33.03 (+22.0%); SOFI +8.16 (+5.4%); SMR +2.52 (+3.4%)

Worst trades: GNPX -18.45 (-12.3%); SMR -18.03 (-12.0%); OKLO -18.01 (-12.0%)

| Unwound position | Entry date | Entry | Exit (last close) | Shares | P&L $ | Return | Alpha | Days held |
|---|---|---|---|---|---|---|---|---|
| HIMS | 2026-05-25 | 23.75 | 28.98 | 6.3158 | +33.03 | +22.02% | +24.89 pp | 18 |
| SOFI | 2026-05-25 | 15.62 | 16.47 | 9.6031 | +8.16 | +5.44% | +8.31 pp | 18 |
| SMR | 2026-06-10 | 9.675 | 10.0 | 7.7519 | +2.52 | +3.36% | +1.66 pp | 2 |
| GNPX | 2026-06-08 | 0.6467 | 0.665 | 115.9734 | +2.12 | +2.83% | +3.03 pp | 4 |
| LECO | 2026-05-25 | 263.43 | 265.45 | 0.5694 | +1.15 | +0.77% | +3.64 pp | 18 |
| DDOG | 2026-06-10 | 227.76 | 227.34 | 0.3293 | -0.14 | -0.18% | -1.88 pp | 2 |
| ACHR | 2026-06-08 | 5.54 | 5.32 | 13.5379 | -2.98 | -3.97% | -3.77 pp | 4 |
| ARWR | 2026-05-25 | 74.95 | 73.33 | 2.0013 | -3.24 | -2.16% | +0.71 pp | 18 |
| RNMBF | 2026-05-25 | 1407.25 | 1375.5 | 0.1066 | -3.38 | -2.26% | +0.61 pp | 18 |
| FINMF | 2026-05-25 | 62.24 | 60.44 | 2.41 | -4.34 | -2.89% | -0.02 pp | 18 |

## Regime book: breadth-anti-crowd

Final equity **$9,850.67** (-1.49%). 18 closed trades, of which 12 were force-unwound today. Exit reasons: stop x6, unwound x12.

Best trades: HIMS +16.23 (+10.8%); LECO +4.04 (+2.7%); CVX +3.54 (+2.4%)

Worst trades: JOBY -18.03 (-12.0%); NNE -18.02 (-12.0%); RKLB -18.00 (-12.0%)

| Unwound position | Entry date | Entry | Exit (last close) | Shares | P&L $ | Return | Alpha | Days held |
|---|---|---|---|---|---|---|---|---|
| HIMS | 2026-06-01 | 26.15 | 28.98 | 5.7361 | +16.23 | +10.82% | +13.69 pp | 11 |
| LECO | 2026-06-01 | 258.49 | 265.45 | 0.5803 | +4.04 | +2.69% | +5.56 pp | 11 |
| CVX | 2026-06-01 | 182.46 | 186.76 | 0.8221 | +3.54 | +2.36% | +5.23 pp | 11 |
| SCHW | 2026-06-01 | 87.35 | 88.77 | 1.7172 | +2.44 | +1.63% | +4.50 pp | 11 |
| KR | 2026-06-01 | 62.15 | 62.99 | 2.4135 | +2.03 | +1.35% | +4.22 pp | 11 |
| BWXT | 2026-06-01 | 195.88 | 188.96 | 0.7658 | -5.30 | -3.53% | -0.66 pp | 11 |
| MHVYF | 2026-06-01 | 23.77 | 22.32 | 6.3105 | -9.15 | -6.10% | -3.23 pp | 11 |
| TLRY | 2026-06-01 | 5.51 | 5.17 | 27.2232 | -9.26 | -6.17% | -3.30 pp | 11 |
| FINMF | 2026-06-01 | 64.73 | 60.44 | 2.3173 | -9.94 | -6.63% | -3.76 pp | 11 |
| META | 2026-06-01 | 632.51 | 584.59 | 0.2372 | -11.37 | -7.58% | -4.71 pp | 11 |
| DDOG | 2026-06-01 | 247.35 | 227.34 | 0.6064 | -12.13 | -8.09% | -5.22 pp | 11 |
| PATH | 2026-06-01 | 11.72 | 10.75 | 12.7986 | -12.41 | -8.28% | -5.41 pp | 11 |

## Regime book: chicanery-convergence

Final equity **$9,951.81** (-0.48%). 7 closed trades, of which 5 were force-unwound today. Exit reasons: stop x2, unwound x5.

Best trades: GEO +49.14 (+19.6%); LMT -1.30 (-0.5%); NVDA -7.76 (-3.1%)

Worst trades: OKLO -29.99 (-12.0%); JOBY -29.95 (-12.0%); ARWR -17.00 (-6.8%)

| Unwound position | Entry date | Entry | Exit (last close) | Shares | P&L $ | Return | Alpha | Days held |
|---|---|---|---|---|---|---|---|---|
| GEO | 2026-05-28 | 22.59 | 27.03 | 11.0668 | +49.14 | +19.65% | +22.52 pp | 15 |
| LMT | 2026-05-27 | 532.9 | 530.13 | 0.4691 | -1.30 | -0.52% | +2.35 pp | 16 |
| NVDA | 2026-05-27 | 214.86 | 208.19 | 1.1635 | -7.76 | -3.10% | -0.23 pp | 16 |
| META | 2026-05-27 | 612.34 | 584.59 | 0.4083 | -11.33 | -4.53% | -1.66 pp | 16 |
| ARWR | 2026-05-27 | 78.68 | 73.33 | 3.1774 | -17.00 | -6.80% | -3.93 pp | 16 |

## Regime book: chicanery-x-congress

Final equity **$9,905.67** (-0.94%). 5 closed trades, of which 4 were force-unwound today. Exit reasons: stop x1, unwound x4.

Best trades: LMT -1.82 (-0.5%); NVDA -10.87 (-3.1%); META -15.86 (-4.5%)

Worst trades: OKLO -41.98 (-12.0%); ARWR -23.80 (-6.8%); META -15.86 (-4.5%)

| Unwound position | Entry date | Entry | Exit (last close) | Shares | P&L $ | Return | Alpha | Days held |
|---|---|---|---|---|---|---|---|---|
| LMT | 2026-05-27 | 532.9 | 530.13 | 0.6568 | -1.82 | -0.52% | +2.35 pp | 16 |
| NVDA | 2026-05-27 | 214.86 | 208.19 | 1.629 | -10.87 | -3.10% | -0.23 pp | 16 |
| META | 2026-05-27 | 612.34 | 584.59 | 0.5716 | -15.86 | -4.53% | -1.66 pp | 16 |
| ARWR | 2026-05-27 | 78.68 | 73.33 | 4.4484 | -23.80 | -6.80% | -3.93 pp | 16 |

## Regime book: insider-x-institutional

Final equity **$9,761.98** (-2.38%). 14 closed trades, of which 10 were force-unwound today. Exit reasons: stop x4, unwound x10.

Best trades: SOFI +10.73 (+3.1%); GNPX +9.90 (+2.8%); OKLO +0.00 (+0.0%)

Worst trades: SMR -42.10 (-12.0%); OKLO -41.98 (-12.0%); ACHR -41.94 (-12.0%)

| Unwound position | Entry date | Entry | Exit (last close) | Shares | P&L $ | Return | Alpha | Days held |
|---|---|---|---|---|---|---|---|---|
| SOFI | 2026-05-27 | 15.98 | 16.47 | 21.9024 | +10.73 | +3.07% | +5.94 pp | 16 |
| GNPX | 2026-06-08 | 0.6467 | 0.665 | 541.2092 | +9.90 | +2.83% | +3.03 pp | 4 |
| OKLO | 2026-06-11 | 56.48 | 56.48 | 6.1969 | +0.00 | +0.00% | +0.00 pp | 1 |
| LMT | 2026-05-27 | 532.9 | 530.13 | 0.6568 | -1.82 | -0.52% | +2.35 pp | 16 |
| FINMF | 2026-05-27 | 62.3 | 60.44 | 5.618 | -10.45 | -2.99% | -0.12 pp | 16 |
| NVDA | 2026-05-27 | 214.86 | 208.19 | 1.629 | -10.87 | -3.10% | -0.23 pp | 16 |
| RNMBF | 2026-05-27 | 1430.29 | 1375.5 | 0.2447 | -13.41 | -3.83% | -0.96 pp | 16 |
| ACHR | 2026-06-08 | 5.54 | 5.32 | 63.1769 | -13.90 | -3.97% | -3.77 pp | 4 |
| SMR | 2026-06-08 | 10.5 | 10.0 | 33.3333 | -16.67 | -4.76% | -4.56 pp | 4 |
| ARWR | 2026-05-27 | 78.68 | 73.33 | 4.4484 | -23.80 | -6.80% | -3.93 pp | 16 |

## Regime book: institutional-x-prediction

Final equity **$9,906.01** (-0.94%). 10 closed trades, of which 6 were force-unwound today. Exit reasons: stop x4, unwound x6.

Best trades: HIMS +53.77 (+21.5%); SOFI +7.67 (+3.1%); LMT -1.30 (-0.5%)

Worst trades: SMR -30.07 (-12.0%); OKLO -29.99 (-12.0%); ACHR -29.95 (-12.0%)

| Unwound position | Entry date | Entry | Exit (last close) | Shares | P&L $ | Return | Alpha | Days held |
|---|---|---|---|---|---|---|---|---|
| HIMS | 2026-05-27 | 23.85 | 28.98 | 10.4822 | +53.77 | +21.51% | +24.38 pp | 16 |
| SOFI | 2026-05-27 | 15.98 | 16.47 | 15.6446 | +7.67 | +3.07% | +5.94 pp | 16 |
| LMT | 2026-05-27 | 532.9 | 530.13 | 0.4691 | -1.30 | -0.52% | +2.35 pp | 16 |
| NVDA | 2026-05-27 | 214.86 | 208.19 | 1.1635 | -7.76 | -3.10% | -0.23 pp | 16 |
| RNMBF | 2026-05-27 | 1430.29 | 1375.5 | 0.1748 | -9.58 | -3.83% | -0.96 pp | 16 |
| ARWR | 2026-05-27 | 78.68 | 73.33 | 3.1774 | -17.00 | -6.80% | -3.93 pp | 16 |

## Regime book: mid-cap-only

Final equity **$9,907.52** (-0.92%). 14 closed trades, of which 10 were force-unwound today. Exit reasons: stop x4, unwound x10.

Best trades: HIMS +66.06 (+22.0%); SOFI +16.33 (+5.4%); SMR +10.08 (+3.4%)

Worst trades: SMR -36.05 (-12.0%); OKLO -36.02 (-12.0%); JOBY -35.99 (-12.0%)

| Unwound position | Entry date | Entry | Exit (last close) | Shares | P&L $ | Return | Alpha | Days held |
|---|---|---|---|---|---|---|---|---|
| HIMS | 2026-05-25 | 23.75 | 28.98 | 12.6316 | +66.06 | +22.02% | +24.89 pp | 18 |
| SOFI | 2026-05-25 | 15.62 | 16.47 | 19.2061 | +16.33 | +5.44% | +8.31 pp | 18 |
| SMR | 2026-06-10 | 9.675 | 10.0 | 31.0078 | +10.08 | +3.36% | +1.66 pp | 2 |
| LECO | 2026-05-25 | 263.43 | 265.45 | 1.1388 | +2.30 | +0.77% | +3.64 pp | 18 |
| OKLO | 2026-06-10 | 55.43 | 56.48 | 1.8041 | +1.89 | +1.89% | +0.19 pp | 2 |
| JOBY | 2026-06-08 | 9.55 | 9.27 | 10.4712 | -2.93 | -2.93% | -2.73 pp | 4 |
| PATH | 2026-05-25 | 10.93 | 10.75 | 18.2983 | -3.29 | -1.65% | +1.22 pp | 18 |
| ARWR | 2026-05-25 | 74.95 | 73.33 | 4.0027 | -6.48 | -2.16% | +0.71 pp | 18 |
| ACHR | 2026-06-08 | 5.54 | 5.32 | 54.1516 | -11.91 | -3.97% | -3.77 pp | 4 |
| BWXT | 2026-05-25 | 202.91 | 188.96 | 1.4785 | -20.63 | -6.87% | -4.00 pp | 18 |

## Regime book: model-backed-smart-money

Final equity **$9,824.24** (-1.76%). 8 closed trades, of which 4 were force-unwound today. Exit reasons: stop x4, unwound x4.

Best trades: SOFI +9.20 (+3.1%); NVDA -9.31 (-3.1%); RNMBF -11.49 (-3.8%)

Worst trades: SMR -36.09 (-12.0%); OKLO -35.98 (-12.0%); ACHR -35.94 (-12.0%)

| Unwound position | Entry date | Entry | Exit (last close) | Shares | P&L $ | Return | Alpha | Days held |
|---|---|---|---|---|---|---|---|---|
| SOFI | 2026-05-27 | 15.98 | 16.47 | 18.7735 | +9.20 | +3.07% | +5.94 pp | 16 |
| NVDA | 2026-05-27 | 214.86 | 208.19 | 1.3963 | -9.31 | -3.10% | -0.23 pp | 16 |
| RNMBF | 2026-05-27 | 1430.29 | 1375.5 | 0.2097 | -11.49 | -3.83% | -0.96 pp | 16 |
| ARWR | 2026-05-27 | 78.68 | 73.33 | 3.8129 | -20.40 | -6.80% | -3.93 pp | 16 |

## Regime book: smart-money-convergence

Final equity **$9,965.67** (-0.34%). 14 closed trades, of which 12 were force-unwound today. Exit reasons: stop x2, unwound x12.

Best trades: HIMS +64.45 (+25.8%); DDOG +17.79 (+7.1%); SOFI +12.43 (+5.0%)

Worst trades: OKLO -30.00 (-12.0%); GNPX -28.48 (-11.4%); ACHR -19.90 (-8.0%)

| Unwound position | Entry date | Entry | Exit (last close) | Shares | P&L $ | Return | Alpha | Days held |
|---|---|---|---|---|---|---|---|---|
| HIMS | 2026-05-21 | 23.04 | 28.98 | 10.8507 | +64.45 | +25.78% | +28.65 pp | 22 |
| DDOG | 2026-05-21 | 212.24 | 227.34 | 1.1779 | +17.79 | +7.11% | +9.98 pp | 22 |
| SOFI | 2026-05-21 | 15.69 | 16.47 | 15.9337 | +12.43 | +4.97% | +7.84 pp | 22 |
| GNPX | 2026-06-08 | 0.6467 | 0.665 | 386.578 | +7.07 | +2.83% | +3.03 pp | 4 |
| LECO | 2026-05-21 | 260.51 | 265.45 | 0.9597 | +4.74 | +1.90% | +4.77 pp | 22 |
| OKLO | 2026-06-11 | 56.48 | 56.48 | 4.4263 | +0.00 | +0.00% | +0.00 pp | 1 |
| FINMF | 2026-05-21 | 62.65 | 60.44 | 3.9904 | -8.82 | -3.53% | -0.66 pp | 22 |
| SMR | 2026-05-21 | 10.39 | 10.0 | 24.0616 | -9.38 | -3.75% | -0.88 pp | 22 |
| RNMBF | 2026-05-21 | 1445.0 | 1375.5 | 0.173 | -12.02 | -4.81% | -1.94 pp | 22 |
| ARWR | 2026-05-21 | 77.14 | 73.33 | 3.2409 | -12.35 | -4.94% | -2.07 pp | 22 |
| JOBY | 2026-05-21 | 10.07 | 9.27 | 24.8262 | -19.86 | -7.94% | -5.07 pp | 22 |
| ACHR | 2026-05-21 | 5.78 | 5.32 | 43.2526 | -19.90 | -7.96% | -5.09 pp | 22 |

## Regime book: sniper

Final equity **$10,000.00** (+0.00%). 0 closed trades, of which 0 were force-unwound today. Exit reasons: none.

## Regime book: ultra-fresh

Final equity **$10,397.61** (+3.98%). 22 closed trades, of which 15 were force-unwound today. Exit reasons: stop x7, unwound x15.

Best trades: HIMS +20.60 (+20.6%); GEO +6.80 (+6.8%); BWXT +3.02 (+3.0%)

Worst trades: GNPX -10.27 (-10.3%); ACHR -10.06 (-10.1%); JOBY -10.02 (-10.0%)

| Unwound position | Entry date | Entry | Exit (last close) | Shares | P&L $ | Return | Alpha | Days held |
|---|---|---|---|---|---|---|---|---|
| HIMS | 2026-05-26 | 24.03 | 28.98 | 4.1615 | +20.60 | +20.60% | +23.47 pp | 17 |
| GEO | 2026-06-08 | 25.31 | 27.03 | 3.951 | +6.80 | +6.80% | +7.00 pp | 4 |
| BWXT | 2026-06-10 | 183.42 | 188.96 | 0.5452 | +3.02 | +3.02% | +1.32 pp | 2 |
| GNPX | 2026-06-08 | 0.6467 | 0.665 | 154.6312 | +2.83 | +2.83% | +3.03 pp | 4 |
| SOFI | 2026-05-26 | 16.115 | 16.47 | 6.2054 | +2.20 | +2.20% | +5.07 pp | 17 |
| DDOG | 2026-05-26 | 222.51 | 227.34 | 0.4494 | +2.17 | +2.17% | +5.04 pp | 17 |
| NNE | 2026-06-08 | 23.56 | 23.94 | 4.2445 | +1.61 | +1.61% | +1.81 pp | 4 |
| LECO | 2026-05-26 | 265.36 | 265.45 | 0.3768 | +0.03 | +0.03% | +2.90 pp | 17 |
| OKLO | 2026-06-11 | 56.48 | 56.48 | 1.7705 | +0.00 | +0.00% | +0.00 pp | 1 |
| ARWR | 2026-05-26 | 74.84 | 73.33 | 1.3362 | -2.02 | -2.02% | +0.85 pp | 17 |
| PATH | 2026-05-26 | 11.01 | 10.75 | 9.0827 | -2.36 | -2.36% | +0.51 pp | 17 |
| FINMF | 2026-05-26 | 62.24 | 60.44 | 1.6067 | -2.89 | -2.89% | -0.02 pp | 17 |
| ACHR | 2026-06-08 | 5.54 | 5.32 | 18.0505 | -3.97 | -3.97% | -3.77 pp | 4 |
| RNMBF | 2026-05-26 | 1439.0 | 1375.5 | 0.0695 | -4.41 | -4.41% | -1.54 pp | 17 |
| TLRY | 2026-05-26 | 5.4201 | 5.17 | 18.4498 | -4.61 | -4.61% | -1.74 pp | 17 |
