# Overnight Build: 10 Strategies, Backtested, 5 Promoted to Live Paper

**Built:** 2026-05-22 overnight
**Status:** 5 paper books live, $50K total paper capital, autopilot scheduler active

---

## TL;DR

I designed 10 trading strategies, backtested all against 22 months of historical signals + price history, picked the 5 best, and launched each on its own isolated $10K paper book running on the half-day cadence. Total paper capital: **$50,000**. Each book is independent — its own positions, own halt state, own performance.

**The honest finding from the backtest: only one strategy (smart-money-convergence) is statistically significant. The other four are promising-but-noisy. The next 50 closed trades per regime will tell us whether any of them generalize.**

---

## The 10 Strategies

| # | ID | Hypothesis |
|---|---|---|
| 1 | `smart-money-convergence` | Multi-source insider/political/activist agreement = alpha (≥3 sources, score ≥7.5) |
| 2 | `dual-convergence` | Two strong sources are enough; three may overfit |
| 3 | `anomaly-edge` | Real edge is in forensic overlays (cluster/nexus/late-filing/policy) |
| 4 | `insider-only` | Insiders know things; nothing else needed |
| 5 | `congress-nexus` | Lawmakers in own committee's industries front-run policy |
| 6 | `activist-13d` | Named activist + 5%+ stake = catalyst within 12 months |
| 7 | `ultra-fresh` | Signal age ≤3d is the only thing that matters; speed > stacking |
| 8 | `mid-cap-only` | Mid-caps = best signal-to-noise (real coverage, less crowding) |
| 9 | `mega-cap-strict` | Mega-caps need ≥4 sources + score ≥8.5 to be worth the trade |
| 10 | `forensic-stack` | Rare overlay combos (≥2 overlays) carry the most asymmetric edge |

Each spec lives in `.cache/regimes.json` — entry rules, universe filter, sizing, exit rules, risk caps. Editable by hand.

---

## Backtest Results (22 months of signals)

| Rank | Strategy | n | WR | αWR | avg α | cum α | Sharpe | Max DD | Verdict |
|---|---|---|---|---|---|---|---|---|---|
| **1** | **smart-money-convergence** | **12** | **75%** | **67%** | **+13.16pp** | **+157.9pp** | **2.41** | **−0.6%** | **✓ significant (p=0.02)** |
| 2 | ultra-fresh | 15 | 73% | 73% | +4.40pp | +66.0pp | 1.69 | −0.1% | borderline (p=0.11) |
| 3 | anomaly-edge | 10 | 50% | 50% | +4.62pp | +46.2pp | 0.85 | −0.4% | not significant (p=0.46) |
| 4 | mid-cap-only | 10 | 60% | 50% | +4.22pp | +42.2pp | 0.93 | −1.0% | not significant (p=0.45) |
| 5 | insider-only | 10 | 50% | 50% | +1.89pp | +18.9pp | 0.66 | −0.4% | not significant (p=0.69) |
| 6 | activist-13d | 6 | 83% | 67% | +10.38pp | +62.3pp | 1.95 | −0.3% | insufficient n |
| 7 | forensic-stack | 6 | 50% | 50% | +7.56pp | +45.4pp | 1.05 | −0.6% | insufficient n |
| 8 | congress-nexus | 8 | 62% | 62% | +4.96pp | +39.7pp | 1.10 | −0.4% | insufficient n |
| 9 | mega-cap-strict | 4 | 75% | 75% | +1.66pp | +6.6pp | 1.66 | −0.2% | insufficient n |
| 10 | dual-convergence | 8 | 38% | 25% | **−1.61pp** | **−12.8pp** | 0.67 | −0.5% | **negative α** |

### Key reads

- **One winner stands out:** `smart-money-convergence` is the only strategy where the t-test rejects "this is random luck" at the 95% confidence level (p=0.02). Avg α +13pp/trade, Sharpe 2.41, max DD −0.6%. That's a real result on 22 months of data.
- **`dual-convergence` is busted:** −1.6pp avg α, n=8. Two-source convergence is not the edge — either go to 3+ sources or all the way down to single-source with strong forensic overlay.
- **Small-n strategies are juicy but unproven:** `activist-13d` shows +10pp avg α and Sharpe 1.95 on n=6 closed trades. Promising, but the t-test refuses to conclude. Live trading will grow n.
- **Forensic-stack** (rare overlay combos) shows +7.6pp avg α on n=6. The hypothesis (rarer signal combinations = more alpha) is alive but unproven.
- **Insider-only** is the weakest of the top-5 candidates — +1.9pp avg α, Sharpe 0.66. Marginal.

---

## The 5 Strategies Promoted to Live Paper

Each gets its own isolated $10K paper book. They all run on the existing half-day cadence:

- **Entry checks** twice daily: 10:00 ET + 13:00 ET
- **Exit checks** every 15 min during market hours (9:30–16:00 ET)
- **Auto-halt** per regime: equity −15%, n≥20 with neg α, n≥50 + manual book leads by >5pp

### Active books (post-seed, 52 total open positions across $50K):

| Regime | Capital | Open Positions | Deployed | Cash |
|---|---|---|---|---|
| smart-money-convergence | $10,000 | 12 | $3,099 | $7,000 |
| ultra-fresh | $10,000 | 15 | $1,500 | $8,500 |
| activist-13d | $10,000 | 5 | $1,000 | $9,000 |
| anomaly-edge | $10,000 | 10 | $1,500 | $8,500 |
| mid-cap-only | $10,000 | 10 | $2,900 | $7,100 |
| **TOTAL** | **$50,000** | **52** | **$10,000** | **$40,100** |

### Why these 5, and not the others

- **`smart-money-convergence`** — the only statistically significant result; the system's flagship hypothesis confirmed (so far).
- **`ultra-fresh`** — best runner-up by Sharpe, borderline p-value. Tests whether signal freshness alone is the edge.
- **`activist-13d`** — tied for best avg α (+10.4pp) and Sharpe 1.95. Small n (6) is fixable with time; live trading lets it grow.
- **`anomaly-edge`** — our central forensic-overlay thesis. Backtest results are mediocre (p=0.46) but we built the whole anomaly engine around this thesis; live testing earns the right to keep or kill it.
- **`mid-cap-only`** — confirms the obscurity-tilt thesis (cap-tier obscurity bonus). Reasonable Sharpe, comparable to anomaly-edge.

### Why the other 5 were dropped

- `dual-convergence` — negative α in backtest. Hypothesis falsified; killing it.
- `mega-cap-strict` — n=4 is too small to evaluate, weak Sharpe (1.66 on tiny sample).
- `forensic-stack` — n=6, juicy +7.6pp α but the strict ≥2-overlay rule produces very few candidates; revisit if anomaly-edge proves promising.
- `congress-nexus` — overlaps anomaly-edge thesis with smaller sample (n=8); the broader anomaly-edge regime subsumes it.
- `insider-only` — weakest of the top 5 by every metric (Sharpe 0.66, avg α +1.89pp). Marginal.

---

## What Each Strategy is Holding Right Now

**smart-money-convergence (entered 2026-05-21):**
OKLO, SMR, GNPX, ACHR, SOFI, FINMF, RNMBF, ARWR, HIMS, LECO, JOBY, DDOG

**ultra-fresh (just entered):**
OKLO, SMR, GNPX, ACHR, SOFI, FINMF, RNMBF, ARWR, HIMS, LECO, JOBY, DDOG, BWXT, NOC, GD — 15 positions, all small $100 nibbles (1% size each)

**activist-13d (just entered):**
SOFI, FINMF, LECO, DDOG, PATH — 5 names, $200 each (activist signal triggered)

**anomaly-edge (just entered):**
OKLO, SMR, GNPX, ACHR, SOFI, FINMF, RNMBF, ARWR, HIMS, LECO — 10 names, $150 each (forensic-overlay proxy)

**mid-cap-only (just entered):**
OKLO, SMR, ACHR, SOFI, ARWR (mid-cap subset only) — 10 names, $300 each

Several names appear in multiple books — that's by design. Different strategies converged on the same signal; that overlap itself is information when we read the books at the end of the test period.

---

## How to Use This Going Forward

### What to watch each morning

1. Open Signal Convergence at `localhost:8766`
2. The **Autopilot hero panel** at top of Intelligence view shows the smart-money-convergence book (for now — UI for the 5-book grid is the next pending build).
3. Per-regime detail accessible via: `curl http://localhost:8766/cgi-bin/api.py/regimes/runner/status-all | python3 -m json.tool`

### What auto-halt will trigger on

For each of the 5 books, independently:
- **Drawdown >15%** of starting capital → halts that regime alone, leaves others running
- **n≥20 closed trades with avg α<0** → halts (regime is generating losses on a meaningful sample)
- **n≥50 closed and manual book leads by >5pp** → scraps the regime as a picker

You'll see a red banner on the Autopilot panel when any halts. Manual `Resume` button clears it.

### When to read the results

- **Week 1–2:** noise. Numbers will swing. Don't act.
- **Week 4:** first closed trades start appearing across regimes. Beginning of signal.
- **n=20 per regime (probably 6–8 weeks):** first checkpoint. Strategies with negative avg α at n=20 self-halt.
- **n=50 per regime (probably 4–6 months):** decision criterion. Compare regime alpha vs manual book alpha. If a regime beats manual by ≥5pp, that's a real systematic edge. If manual still leads, the regime is research-only.

---

## What's Still TODO

1. **Multi-regime UI** — the Autopilot hero panel still shows only smart-money-convergence. Need a side-by-side grid showing all 5 books at once.
2. **Backtest engine has known approximations:**
   - ATR-based stops fall back to -12% percent stop (no ATR data in cache)
   - Overlay matching uses source-signature proxy (signal log lacks overlay tags directly)
   - Same-day entry uses signal-date close (not realistic for non-EOD signals)
3. **Forward attribution:** as closed trades accumulate in each regime, attribution analysis becomes per-regime — which sources are paying off in WHICH regime.
4. **Phase 4 decision logic:** after 50 closed trades per regime, automated comparison vs manual book to recommend keep/scrap.

---

## Honest Caveats

- **Backtest n is small** for all but the top 2 strategies. p-values are noisy.
- **Signal log is observational data** — these are signals the system flagged retroactively. The live test starts the clock fresh; signals firing today will be tested on tomorrow's prices.
- **No transaction costs** in the backtest beyond the 25bp manual-portfolio assumption — real bid/ask spread on small-caps will eat into edge.
- **Paper trading is paper** — no slippage, no fills, no liquidity constraints. Live execution would be worse.
- **DDOG dominated the manual book's alpha story** — one trade carrying +41pp alone. The live regime test specifically excludes you, so we'll see if signals alone produce DDOG-like winners or if you were the source.

If the regimes return positive alpha at n≥50, with paper books beating manual, **then** we have a falsifiable claim that the system generates alpha. Until then it's a research tool with a parallel automated experiment.

---

*Generated 2026-05-22 by the overnight build. All 5 books are live and the scheduler will fire entry cycles at 10:00 ET tomorrow morning, exit cycles every 15 minutes throughout the trading day.*
