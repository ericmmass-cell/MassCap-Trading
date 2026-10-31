# Equity Clean Break — final wind-down 2026-06-15 02:24 (CEST)

The strategy has pivoted from equity stock-picking to prediction-market expression.
This closes out the equity-execution era: all open equity positions were unwound at the
last cached close, every book reset to a clean slate, and the fleet left HALTED (paused,
not restarted). The convergence signal engine is unaffected; only the equity execution
layer is retired. Prediction-market paper books were not touched.

Note: the equity price cache was stale at wind-down, so exit marks equal the last cached
close (often the entry price). Realized P&L is therefore near flat; this was a forced
administrative close on a pivot, not a performance-driven exit.

- `pre_unwind/` — books exactly as they were before the wind-down
- `final_unwound/` — books after closing everything (exitReason `clean-break-unwind`)

## Final scoreboard (each book started at $10,000)

| Book | Final equity | P&L $ | P&L % | Positions unwound | Win rate | Avg alpha |
|---|---|---|---|---|---|---|
| MAIN portfolio | $10,000.00 | +0.00 | +0.00% | 0 | – | – |
| activist-13d | $9,995.93 | -4.07 | -0.04% | 5 | 20% | -0.81 pp |
| anomaly-edge | $9,994.12 | -5.88 | -0.06% | 10 | 30% | -0.78 pp |
| breadth-anti-crowd | $10,000.00 | +0.00 | +0.00% | 0 | – | – |
| chicanery-convergence | $10,000.00 | +0.00 | +0.00% | 0 | – | – |
| chicanery-x-congress | $10,000.00 | +0.00 | +0.00% | 0 | – | – |
| insider-x-institutional | $9,977.02 | -22.98 | -0.23% | 10 | 30% | -0.66 pp |
| institutional-x-prediction | $10,000.00 | +0.00 | +0.00% | 0 | – | – |
| mid-cap-only | $9,963.26 | -36.74 | -0.37% | 10 | 30% | -1.26 pp |
| model-backed-smart-money | $10,000.00 | +0.00 | +0.00% | 0 | – | – |
| smart-money-convergence | $9,960.20 | -39.80 | -0.40% | 12 | 25% | -1.33 pp |
| sniper | $10,000.00 | +0.00 | +0.00% | 0 | – | – |
| ultra-fresh | $9,979.49 | -20.51 | -0.21% | 15 | 20% | -1.37 pp |
| **TOTAL (13 books)** | **$129,870.02** | **-129.98** | **-0.10%** | **62** | | |

## activist-13d — 5 positions unwound

| Ticker | Entry date | Entry | Exit (last close) | Shares | P&L $ | Return | Days |
|---|---|---|---|---|---|---|---|
| LECO | 2026-06-12 | 257.75 | 258.25 | 0.388 | +0.19 | +0.19% | 3 |
| SOFI | 2026-06-12 | 16.67 | 16.58 | 5.9988 | -0.54 | -0.54% | 3 |
| FINMF | 2026-06-12 | 61.87 | 61.3 | 1.6163 | -0.92 | -0.92% | 3 |
| PATH | 2026-06-12 | 10.65 | 10.55 | 9.3897 | -0.94 | -0.94% | 3 |
| DDOG | 2026-06-12 | 234.24 | 229.9 | 0.4269 | -1.85 | -1.85% | 3 |

## anomaly-edge — 10 positions unwound

| Ticker | Entry date | Entry | Exit (last close) | Shares | P&L $ | Return | Days |
|---|---|---|---|---|---|---|---|
| SMR | 2026-06-12 | 9.57 | 9.89 | 7.837 | +2.51 | +3.34% | 3 |
| NVDA | 2026-06-12 | 204.87 | 205.19 | 0.3661 | +0.12 | +0.16% | 3 |
| ARWR | 2026-06-12 | 74.41 | 74.52 | 1.0079 | +0.11 | +0.15% | 3 |
| META | 2026-06-12 | 568.43 | 566.98 | 0.1319 | -0.19 | -0.26% | 3 |
| SOFI | 2026-06-12 | 16.67 | 16.58 | 4.4991 | -0.40 | -0.54% | 3 |
| OKLO | 2026-06-12 | 57.86 | 57.49 | 1.2962 | -0.48 | -0.64% | 3 |
| LMT | 2026-06-12 | 548.68 | 540.33 | 0.1367 | -1.14 | -1.52% | 3 |
| GNPX | 2026-06-12 | 0.654 | 0.64 | 114.6789 | -1.61 | -2.14% | 3 |
| JOBY | 2026-06-12 | 9.36 | 9.15 | 8.0128 | -1.68 | -2.24% | 3 |
| ACHR | 2026-06-12 | 5.3 | 5.08 | 14.1509 | -3.11 | -4.15% | 3 |

## insider-x-institutional — 10 positions unwound

| Ticker | Entry date | Entry | Exit (last close) | Shares | P&L $ | Return | Days |
|---|---|---|---|---|---|---|---|
| SMR | 2026-06-12 | 9.57 | 9.89 | 36.5726 | +11.70 | +3.34% | 3 |
| NVDA | 2026-06-12 | 204.87 | 205.19 | 1.7084 | +0.55 | +0.16% | 3 |
| ARWR | 2026-06-12 | 74.41 | 74.52 | 4.7037 | +0.52 | +0.15% | 3 |
| RNMBF | 2026-06-12 | 1401.215 | 1397.0 | 0.2498 | -1.05 | -0.30% | 3 |
| SOFI | 2026-06-12 | 16.67 | 16.58 | 20.9958 | -1.89 | -0.54% | 3 |
| OKLO | 2026-06-12 | 57.86 | 57.49 | 6.0491 | -2.24 | -0.64% | 3 |
| FINMF | 2026-06-12 | 61.87 | 61.3 | 5.657 | -3.22 | -0.92% | 3 |
| LMT | 2026-06-12 | 548.68 | 540.33 | 0.6379 | -5.33 | -1.52% | 3 |
| GNPX | 2026-06-12 | 0.654 | 0.64 | 535.1682 | -7.49 | -2.14% | 3 |
| ACHR | 2026-06-12 | 5.3 | 5.08 | 66.0377 | -14.53 | -4.15% | 3 |

## mid-cap-only — 10 positions unwound

| Ticker | Entry date | Entry | Exit (last close) | Shares | P&L $ | Return | Days |
|---|---|---|---|---|---|---|---|
| SMR | 2026-06-12 | 9.57 | 9.89 | 31.348 | +10.03 | +3.34% | 3 |
| LECO | 2026-06-12 | 257.75 | 258.25 | 1.1639 | +0.58 | +0.19% | 3 |
| ARWR | 2026-06-12 | 74.41 | 74.52 | 4.0317 | +0.44 | +0.15% | 3 |
| SOFI | 2026-06-12 | 16.67 | 16.58 | 17.9964 | -1.62 | -0.54% | 3 |
| PATH | 2026-06-12 | 10.65 | 10.55 | 18.7793 | -1.88 | -0.94% | 3 |
| BWXT | 2026-06-12 | 194.68 | 193.45 | 1.541 | -1.90 | -0.63% | 3 |
| OKLO | 2026-06-12 | 57.86 | 57.49 | 5.1849 | -1.92 | -0.64% | 3 |
| JOBY | 2026-06-12 | 9.36 | 9.15 | 32.0513 | -6.73 | -2.24% | 3 |
| ACHR | 2026-06-12 | 5.3 | 5.08 | 56.6038 | -12.45 | -4.15% | 3 |
| HIMS | 2026-06-12 | 28.87 | 26.82 | 10.3914 | -21.30 | -7.10% | 3 |

## smart-money-convergence — 12 positions unwound

| Ticker | Entry date | Entry | Exit (last close) | Shares | P&L $ | Return | Days |
|---|---|---|---|---|---|---|---|
| SMR | 2026-06-12 | 9.57 | 9.89 | 26.1233 | +8.36 | +3.34% | 3 |
| NVDA | 2026-06-12 | 204.87 | 205.19 | 1.2203 | +0.39 | +0.16% | 3 |
| ARWR | 2026-06-12 | 74.41 | 74.52 | 3.3598 | +0.37 | +0.15% | 3 |
| RNMBF | 2026-06-12 | 1401.215 | 1397.0 | 0.1784 | -0.75 | -0.30% | 3 |
| SOFI | 2026-06-12 | 16.67 | 16.58 | 14.997 | -1.35 | -0.54% | 3 |
| OKLO | 2026-06-12 | 57.86 | 57.49 | 4.3208 | -1.60 | -0.64% | 3 |
| FINMF | 2026-06-12 | 61.87 | 61.3 | 4.0407 | -2.30 | -0.92% | 3 |
| LMT | 2026-06-12 | 548.68 | 540.33 | 0.4556 | -3.80 | -1.52% | 3 |
| GNPX | 2026-06-12 | 0.654 | 0.64 | 382.263 | -5.35 | -2.14% | 3 |
| JOBY | 2026-06-12 | 9.36 | 9.15 | 26.7094 | -5.61 | -2.24% | 3 |
| ACHR | 2026-06-12 | 5.3 | 5.08 | 47.1698 | -10.38 | -4.15% | 3 |
| HIMS | 2026-06-12 | 28.87 | 26.82 | 8.6595 | -17.75 | -7.10% | 3 |

## ultra-fresh — 15 positions unwound

| Ticker | Entry date | Entry | Exit (last close) | Shares | P&L $ | Return | Days |
|---|---|---|---|---|---|---|---|
| SMR | 2026-06-12 | 9.57 | 9.89 | 10.4493 | +3.34 | +3.34% | 3 |
| LECO | 2026-06-12 | 257.75 | 258.25 | 0.388 | +0.19 | +0.19% | 3 |
| ARWR | 2026-06-12 | 74.41 | 74.52 | 1.3439 | +0.15 | +0.15% | 3 |
| RNMBF | 2026-06-12 | 1401.215 | 1397.0 | 0.0714 | -0.30 | -0.30% | 3 |
| SOFI | 2026-06-12 | 16.67 | 16.58 | 5.9988 | -0.54 | -0.54% | 3 |
| BWXT | 2026-06-12 | 194.68 | 193.45 | 0.5137 | -0.63 | -0.63% | 3 |
| OKLO | 2026-06-12 | 57.86 | 57.49 | 1.7283 | -0.64 | -0.64% | 3 |
| FINMF | 2026-06-12 | 61.87 | 61.3 | 1.6163 | -0.92 | -0.92% | 3 |
| PATH | 2026-06-12 | 10.65 | 10.55 | 9.3897 | -0.94 | -0.94% | 3 |
| DDOG | 2026-06-12 | 234.24 | 229.9 | 0.4269 | -1.85 | -1.85% | 3 |
| GNPX | 2026-06-12 | 0.654 | 0.64 | 152.9052 | -2.14 | -2.14% | 3 |
| JOBY | 2026-06-12 | 9.36 | 9.15 | 10.6838 | -2.24 | -2.24% | 3 |
| TLRY | 2026-06-12 | 5.12 | 4.98 | 19.5312 | -2.73 | -2.73% | 3 |
| ACHR | 2026-06-12 | 5.3 | 5.08 | 18.8679 | -4.15 | -4.15% | 3 |
| HIMS | 2026-06-12 | 28.87 | 26.82 | 3.4638 | -7.10 | -7.10% | 3 |
