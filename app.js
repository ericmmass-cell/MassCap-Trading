/* app.js — Signal Convergence v5 — Alpha Edge */

(function () {
  'use strict';

  // Defensive: some builds referenced `metaMap` for live company metadata.
  // In demo/offline mode, keep it defined so the Alpha Edge anomaly engine never crashes.
  const metaMap = {};

  const CGI_BIN = 'cgi-bin';
  const POLYMARKET_DIRECT = 'https://gamma-api.polymarket.com/events?active=true&closed=false&limit=100';

  // =============================================
  // MARKET-CAP INVERSE WEIGHTING (v6 — Alpha Focus)
  // =============================================
  // The thesis: signal convergence on a mega-cap is noise (everyone trades NVDA).
  // Signal convergence on a small/mid-cap is genuinely anomalous and potentially
  // indicates informed/insider activity worth investigating.

  // Market cap thresholds (in dollars) — we compute tier from actual marketCap
  // rather than trusting the label in metadata, since many were mis-classified.
  const CAP_THRESHOLDS = {
    mega:  100_000_000_000,  // >$100B = mega (PLTR at $150B, AMD at $280B, etc.)
    large:  20_000_000_000,  // $20B-$100B = large
    mid:     2_000_000_000,  // $2B-$20B = mid
    // Below $2B = small; no metadata = unknown/OTC
  };

  const CAP_TIER_SCORE_MULTIPLIERS = {
    small:   2.0,    // 200% — obscure names with convergence are the real signal
    mid:     1.6,    // 160% — mid-caps with unusual activity get strong boost
    large:   1.15,   // 115% — slight boost, still interesting
    mega:    0.55,   // 55%  — mega-caps heavily discounted (priced in / noise)
    unknown: 2.0,    // 200% — unknown/OTC tickers get highest boost (obscure = interesting)
  };

  // Small-cap focus mode: when enabled, mega-caps are suppressed from leaderboards
  // Default ON — the whole point is surfacing obscure names
  let smallCapFocusMode = true;

  function _buildCapLookup(data) {
    const map = {};
    const meta = (data && data.tickerMetadata) || (typeof ACTIVE_DATA !== 'undefined' && ACTIVE_DATA.tickerMetadata) || [];
    meta.forEach(m => { map[m.ticker] = m; });
    return map;
  }

  let _capLookupCache = null;
  function getCapLookup(data) {
    if (!_capLookupCache) _capLookupCache = _buildCapLookup(data);
    return _capLookupCache;
  }
  function invalidateCapLookup() { _capLookupCache = null; }

  // Compute tier from actual market cap value, not the label
  function getCapTier(ticker, data) {
    const lookup = getCapLookup(data);
    const meta = lookup[ticker];
    if (!meta || !meta.marketCap) return 'unknown';
    const cap = meta.marketCap;
    if (cap >= CAP_THRESHOLDS.mega) return 'mega';
    if (cap >= CAP_THRESHOLDS.large) return 'large';
    if (cap >= CAP_THRESHOLDS.mid) return 'mid';
    return 'small';
  }

  function getCapMultiplier(ticker, data) {
    const tier = getCapTier(ticker, data);
    return CAP_TIER_SCORE_MULTIPLIERS[tier] || 1.0;
  }

  function getMarketCap(ticker, data) {
    const lookup = getCapLookup(data);
    return (lookup[ticker] && lookup[ticker].marketCap) || 0;
  }

  // Check if an insider trade is a routine 10b5-1 sell on a mega-cap (pure noise)
  function isRoutineMegaCapSell(signal, data) {
    if (!signal) return false;
    const type = (signal.type || '').toLowerCase();
    const isPlannedSell = type.includes('10b5') || type.includes('routine');
    const isMega = getCapTier(signal.ticker, data) === 'mega';
    return isPlannedSell && isMega;
  }

  function capTierLabel(tier) {
    const labels = { mega: 'MEGA', large: 'LRG', mid: 'MID', small: 'SML', unknown: 'OTC' };
    return labels[tier] || tier.toUpperCase();
  }

  // =============================================
  // OBSCURITY SCORING ENGINE (v6)
  // =============================================
  // The thesis: one congressional trade in FINMF is worth more than
  // 5-source convergence on SOFI. The fewer people watching, the
  // higher the information asymmetry, the more likely it's informed.

  // Is this ticker in the "well-known" universe? (original COMPANY_MAP, not expanded)
  const WELL_KNOWN_TICKERS = new Set([
    'NVDA','AAPL','MSFT','AMZN','META','GOOG','GOOGL','TSLA','AMD','INTC',
    'CRM','ORCL','AVGO','TSM','ASML','MU','LRCX','NET','DDOG','VRT','PLTR',
    'ANET','COIN','HOOD','AFRM','PYPL','FISV','LLY','BIIB','VRTX','CVS',
    'ISRG','BSX','LMT','RTX','TDG','CVX','COST','HD','AZO','PG','JPM','V',
    'C','GS','BAC','NOW','SHOP','MELI','UBER','BABA','SPOT','WMT','TGT',
    'CAT','DE','PH','UNP','T','VZ','PGR','SCHW',
    'SOFI','HIMS','KR','RIVN','LCID','SNAP','ROKU','RBLX','DASH','ABNB',
  ]);

  function computeObscurityScore(ticker, data) {
    const tier = getCapTier(ticker, data);
    const cap = getMarketCap(ticker, data);
    const isWellKnown = WELL_KNOWN_TICKERS.has(ticker);
    const isOTC = tier === 'unknown' || (ticker.length >= 5 && ticker.endsWith('F'));

    let score = 0;

    // Base: market cap drives obscurity (0-40 points)
    if (cap === 0 || isOTC)          score += 40;  // No data / OTC = maximum obscurity
    else if (cap < 500_000_000)      score += 38;  // Under $500M
    else if (cap < 2_000_000_000)    score += 32;  // $500M - $2B
    else if (cap < 5_000_000_000)    score += 25;  // $2B - $5B
    else if (cap < 10_000_000_000)   score += 18;  // $5B - $10B
    else if (cap < 20_000_000_000)   score += 12;  // $10B - $20B
    else if (cap < 50_000_000_000)   score += 6;   // $20B - $50B
    else if (cap < 100_000_000_000)  score += 3;   // $50B - $100B
    else                             score += 0;   // >$100B = zero obscurity

    // Well-known penalty (0-15 points)
    if (!isWellKnown)                score += 15;
    if (isOTC)                       score += 10;  // OTC extra bonus

    // Ticker length heuristic: 5-letter OTC tickers ending in F are foreign ADRs
    if (ticker.length >= 5)          score += 5;

    return Math.min(100, score);
  }

  // Compute a combined "alpha interest" score that weighs signal quality
  // against obscurity. A single strong signal on an obscure name beats
  // multi-source convergence on a household name.
  function computeAlphaInterestScore(ticker, signalCount, sourceCount, maxStrength, data) {
    const obscurity = computeObscurityScore(ticker, data);

    // Signal quality (0-30): having ANY signal on an obscure name matters
    const signalQuality = Math.min(30, signalCount * 8 + sourceCount * 5);

    // Strength component (0-25)
    const strengthScore = Math.min(25, (maxStrength || 3) * 5);

    // Political nexus bonus (0-20): check alpha_data overlays
    let nexusBonus = 0;
    if (typeof ALPHA_EDGE_INLINE !== 'undefined') {
      const nexusHits = (ALPHA_EDGE_INLINE.committeeNexus || []).filter(n => n.ticker === ticker);
      const delayHits = (ALPHA_EDGE_INLINE.filingDelayFlags || []).filter(f => f.ticker === ticker);
      if (nexusHits.length > 0) nexusBonus += Math.min(12, nexusHits.length * 4);
      if (delayHits.some(d => d.flag_level === 'amber')) nexusBonus += 8;
    }

    // Final: obscurity is 50% of the score (dominant factor)
    const alphaScore = Math.round(obscurity * 0.50 + signalQuality * 0.20 + strengthScore * 0.15 + nexusBonus * 0.15);
    return {
      alphaScore: Math.min(100, alphaScore),
      obscurity,
      signalQuality,
      strengthScore,
      nexusBonus,
    };
  }

  function capTierClass(tier) {
    return 'cap-tier-' + (tier || 'unknown');
  }

  // =============================================
  // POLYMARKET TICKER MAPPING (client-side)
  // =============================================

  // v6: Expanded political event → ticker mapping
  // IMPORTANT: obscure/small-cap tickers listed FIRST in each array so they
  // get priority when the system surfaces "who benefits from this event?"
  const TICKER_KEYWORDS = {
    // --- Social media / content regulation ---
    'tiktok': ['SNAP', 'META', 'GOOG'],         // SNAP is smaller, benefits most
    'section 230': ['SNAP', 'META', 'GOOG'],
    'content moderation': ['SNAP', 'META'],

    // --- Semiconductors / chips ---
    'china chip': ['ALAB', 'INTC', 'NVDA', 'AMD'],  // Astera Labs = obscure semi play
    'chip export': ['ALAB', 'INTC', 'NVDA', 'AMD'],
    'semiconductor': ['ALAB', 'IONQ', 'SOUN', 'NVDA', 'AMD', 'INTC', 'TSM'],
    'chips act': ['ALAB', 'INTC', 'NVDA'],

    // --- Mergers / antitrust ---
    'kroger': ['KR'],
    'albertsons': ['ACI'],
    'ftc merger': ['KR', 'ACI'],
    'antitrust': ['SNAP', 'GOOG', 'META', 'AAPL', 'AMZN'],

    // --- Cannabis / drug policy ---
    'cannabis': ['TLRY', 'CGC'],
    'marijuana': ['TLRY', 'CGC'],
    'schedule ': ['TLRY', 'CGC'],      // rescheduling
    'drug policy': ['TLRY', 'CGC', 'HIMS'],
    'dea ': ['TLRY', 'CGC'],

    // --- Trade war / tariffs / China ---
    'tariff': ['XIACF', 'MHVYF', 'TCTZF', 'BABAF'],       // FINMF removed — Fairfax India ≠ China ADR
    'trade war': ['XIACF', 'TCTZF', 'BABAF', 'MHVYF'],
    'china sanction': ['XIACF', 'TCTZF', 'BABAF', 'MHVYF'],
    'china trade': ['XIACF', 'TCTZF', 'BABAF'],            // FINMF removed — not a China play
    'export control': ['ALAB', 'XIACF', 'MHVYF'],
    'brics': ['SAN', 'BABAF'],                              // FINMF removed — India ≠ BRICS play
    'asia pacific': ['TCTZF', 'XIACF', 'AJINF', 'BABAF'],  // FINMF removed — specifically India, not Asia Pacific
    // --- India-specific ---
    'india': ['FINMF'],
    'india defense': ['FINMF'],
    'india corridor': ['FINMF'],
    'nav discount': ['FINMF'],                              // Oaktree thesis: NAV-unlocking asset sales

    // --- Crypto ---
    'crypto': ['MSTR', 'COIN'],
    'bitcoin': ['MSTR', 'COIN'],
    'ethereum': ['MSTR', 'COIN'],
    'stablecoin': ['SQ', 'COIN', 'SOFI'],
    'digital asset': ['SQ', 'COIN', 'SOFI'],

    // --- Defense / military / geopolitics ---
    'defense': ['RNMBF', 'BWXT', 'RKLB', 'JOBY', 'ACHR', 'LMT', 'RTX', 'NOC', 'GD'],
    'military': ['RNMBF', 'BWXT', 'MHVYF', 'RKLB', 'LMT', 'RTX'],
    'nato': ['RNMBF', 'MHVYF', 'LMT', 'RTX'],
    'ukraine': ['RNMBF', 'MHVYF', 'BWXT', 'LMT', 'RTX'],
    'israel': ['RNMBF', 'LMT', 'RTX'],
    'taiwan': ['XIACF', 'TCTZF', 'MHVYF', 'ALAB'],
    'pentagon': ['RKLB', 'JOBY', 'BWXT', 'LMT', 'RTX'],
    'space force': ['RKLB', 'JOBY'],
    'hypersonic': ['RKLB', 'BWXT', 'LMT'],
    'drone': ['JOBY', 'ACHR', 'RKLB'],
    'evtol': ['JOBY', 'ACHR'],

    // --- Nuclear / energy transition ---
    'nuclear': ['OKLO', 'SMR', 'BWXT', 'GEV'],
    'small modular reactor': ['OKLO', 'SMR', 'BWXT'],  // BWXT manufactures SMR components
    'smr ': ['OKLO', 'SMR', 'BWXT'],
    'fusion': ['GEV'],  // OKLO/SMR are fission not fusion; GEV (GE Vernova) has fusion R&D exposure
    'solar': ['RUN', 'ENPH'],
    'clean energy': ['RUN', 'ENPH', 'BE', 'GEV', 'OKLO'],
    'green energy': ['RUN', 'ENPH', 'BE', 'GEV'],
    'ira repeal': ['RUN', 'ENPH'],          // Inflation Reduction Act repeal hurts solar
    'energy credit': ['RUN', 'ENPH', 'BE'],
    'hydrogen': ['BE', 'GEV'],
    'fuel cell': ['BE'],

    // --- Oil / fossil fuels ---
    'oil': ['CVX', 'XOM', 'OXY'],
    'opec': ['CVX', 'XOM', 'OXY'],
    'lng': ['CVX', 'GEV'],
    'drilling': ['CVX', 'XOM'],

    // --- Agriculture / food policy ---
    'farm bill': ['SMPL', 'DNUT', 'HSY', 'DE'],
    'agriculture': ['SMPL', 'DNUT', 'HSY', 'DE'],
    'food safety': ['SMPL', 'DNUT', 'HSY'],
    'snap benefit': ['WMT', 'TGT', 'KR'],       // food stamps
    'food stamp': ['WMT', 'TGT', 'KR'],
    'crop': ['DE', 'SMPL'],
    'cocoa': ['HSY'],
    'sugar': ['HSY', 'DNUT'],

    // --- Healthcare / pharma regulation ---
    'drug pricing': ['HIMS', 'GNPX', 'ARWR', 'LLY', 'BIIB'],
    'glp-1': ['HIMS', 'LLY'],
    'ozempic': ['HIMS', 'LLY'],
    'weight loss drug': ['HIMS', 'LLY'],
    'fda approval': ['GNPX', 'ARWR', 'HIMS', 'BIIB'],
    'gene therapy': ['GNPX', 'ARWR'],
    'rna ': ['ARWR'],
    'telehealth': ['HIMS'],
    'medicaid': ['UHS', 'HIMS', 'CVS'],
    'medicare': ['UHS', 'CVS'],
    'hospital': ['UHS'],
    'aca ': ['UHS', 'HIMS'],
    'affordable care': ['UHS', 'HIMS'],

    // --- Fintech / banking regulation ---
    'bank': ['SOFI', 'SQ', 'SAN', 'JPM', 'BAC'],          // FINMF removed — not a bank
    'banking charter': ['SOFI', 'SQ'],
    'fintech': ['SOFI', 'SQ', 'AFRM'],
    'interest rate': ['SOFI', 'SQ', 'SAN', 'JPM', 'BAC', 'SCHW'],
    'fed rate': ['SOFI', 'SQ', 'SAN', 'JPM', 'SCHW'],
    'federal reserve': ['SOFI', 'SQ', 'JPM', 'SCHW'],
    'buy now pay later': ['AFRM', 'SQ'],
    'bnpl': ['AFRM', 'SQ'],
    'consumer lending': ['SOFI', 'AFRM'],

    // --- Infrastructure / manufacturing ---
    'infrastructure': ['LECO', 'FAST', 'DE', 'CAT', 'PH'],
    'reshoring': ['LECO', 'FAST', 'DE'],
    'manufacturing': ['LECO', 'FAST', 'DE', 'CAT'],
    'welding': ['LECO'],
    'industrial': ['LECO', 'FAST', 'PH', 'CAT'],
    'construction': ['FAST', 'CAT'],

    // --- Quantum computing ---
    'quantum': ['IONQ'],           // SOUN removed — SoundHound is voice AI, not quantum
    'quantum computing': ['IONQ'],

    // --- Voice AI / edge AI ---
    'voice ai': ['SOUN'],
    'soundhound': ['SOUN'],
    'edge ai': ['SOUN', 'ALAB'],

    // --- Automation / robotics ---
    'automation': ['PATH', 'JOBY'],
    'rpa': ['PATH'],
    'robotics': ['PATH', 'JOBY'],

    // --- OBBBA / tax reform ---
    'obbba': ['LECO', 'FAST', 'DE', 'ARWR', 'GNPX', 'SOFI', 'SQ'],
    'beautiful bill': ['LECO', 'FAST', 'DE', 'ARWR'],
    'tax reform': ['LECO', 'FAST', 'DE', 'SOFI'],
    'bonus depreciation': ['LECO', 'FAST', 'DE', 'CAT'],
    'r&d expensing': ['ARWR', 'GNPX', 'ALAB'],
    'tip income': ['DNUT', 'HSY'],          // restaurant/service workers
    'salt deduction': ['SOFI', 'SQ'],
    'medicaid cut': ['UHS', 'HIMS'],

    // --- European defense / rearmament ---
    'european defense': ['RNMBF', 'MHVYF', 'HESAF'],
    'rearmament': ['RNMBF', 'MHVYF'],
    'rheinmetall': ['RNMBF'],
    'bundeswehr': ['RNMBF', 'MHVYF'],

    // --- Specific company names (obscure focus) ---
    'fairfax india': ['FINMF'],
    'first pacific': [],  // First Pacific Co ≠ FINMF; FINMF = Fairfax India Holdings
    'hensoldt': ['HESAF'],
    'mitsubishi heavy': ['MHVYF'],
    'tencent': ['TCTZF'],
    // 'rheinmetall' deduped — was in both European defense section (line 330) and here
    'xiaomi': ['XIACF'],
    'ajinomoto': ['AJINF'],
    'astera': ['ALAB'],
    'arrowhead': ['ARWR'],
    'genprex': ['GNPX'],
    'lincoln electric': ['LECO'],
    'bloom energy': ['BE'],
    'sunrun': ['RUN'],
    'enphase': ['ENPH'],
    'rocket lab': ['RKLB'],
    'joby': ['JOBY'],
    'archer': ['ACHR'],
    'oklo': ['OKLO'],
    'nuscale': ['SMR'],
    'soundhound': ['SOUN'],
    'ionq': ['IONQ'],
    'krispy kreme': ['DNUT'],
    'simply good': ['SMPL'],
    'hershey': ['HSY'],

    // --- SECOND-ORDER BENEFICIARIES ---
    // These are the non-obvious plays: when X happens, Y benefits
    'recession': ['DLTR', 'DG', 'COST', 'WMT'],    // Dollar stores/discount win in recession
    'rate cut': ['SOFI', 'AFRM', 'SQ'],             // Fintechs benefit from lower rates (FINMF removed — not rate-sensitive)
    'rate hike': ['SCHW', 'GS', 'JPM'],             // Banks benefit from higher rates
    'china ban': ['LECO', 'FAST', 'ALAB'],           // Domestic mfg benefits from China exclusion
    'steel tariff': ['LECO', 'NUE', 'X', 'STLD'],   // Domestic steel benefits
    'auto tariff': ['LECO', 'FAST', 'CAT'],          // US manufacturers benefit
    'ev mandate': ['ACHR', 'JOBY', 'RUN', 'ENPH'],  // Clean transport benefits
    'ev rollback': ['CVX', 'XOM', 'OXY'],            // Oil benefits from EV mandate rollback
    'tiktok ban': ['SNAP', 'META', 'GOOG', 'RBLX'], // US social platforms gain users
    'social media ban': ['SNAP', 'META', 'RBLX'],
    'data privacy': ['SNAP', 'META', 'GOOG'],        // Compliance moat for big platforms
    'ai regulation': ['SOUN', 'PATH', 'ALAB'],       // Smaller AI cos hit hardest
    'ai executive order': ['SOUN', 'PATH', 'IONQ'],
    'bank failure': ['JPM', 'BAC', 'GS'],            // Big banks acquire failed bank assets
    'fdic': ['JPM', 'BAC', 'SOFI'],
    'student loan': ['SOFI', 'SQ', 'AFRM'],          // Student loan policy = SOFI core biz
    'debt ceiling': ['SH', 'SQQQ'],                   // Market hedges
    'government shutdown': ['SH', 'SQQQ', 'LMT'],    // Defense contractors lose contracts
    'supply chain': ['LECO', 'FAST', 'DE', 'CAT'],   // Reshoring beneficiaries
    'bird flu': ['MRNA', 'PFE', 'BNTX'],             // Pandemic plays
    'pandemic': ['MRNA', 'PFE', 'HIMS'],
    'wildfire': ['RUN', 'ENPH'],                      // Solar rebuild demand
    'hurricane': ['GNRC', 'HOME'],                     // Generators, rebuilding
    'port strike': ['LECO', 'FAST', 'DE'],             // Domestic supply chain benefits

    // --- Keep original big-name mappings ---
    'google': ['GOOG'],
    'apple': ['AAPL'],
    'microsoft': ['MSFT'],
    'amazon': ['AMZN'],
    'nvidia': ['NVDA'],
    'tesla': ['TSLA'],
    'lockheed': ['LMT'],
    'chevron': ['CVX'],
    'exxon': ['XOM'],
    'intel': ['INTC'],
    'microstrategy': ['MSTR'],
    'coinbase': ['COIN'],
  };

  function matchTickers(text) {
    const lower = (' ' + text + ' ').toLowerCase();
    const tickers = new Set();
    for (const [kw, list] of Object.entries(TICKER_KEYWORDS)) {
      if (lower.includes(kw)) list.forEach(t => tickers.add(t));
    }
    return Array.from(tickers);
  }


  // =============================================
  // SIGNAL SPECIFICITY WEIGHTING (v14)
  // =============================================
  // Different signals have different "directness" to an individual ticker.
  // A CEO's Form 4 purchase is 100% specific to that ticker. A "DoD defense bill"
  // signal that lists 6 beneficiary tickers is only 1/sqrt(6) ≈ 0.41 specific to
  // each one. A quarterly 13F is backward-looking and confirming rather than
  // initiating — weighted lower.
  //
  // Base weight by source type × (1/sqrt(affectedTickers.length)) for broadcast sources.

  const _SPECIFICITY_BASE = {
    // 100% direct — the signal IS a specific action on this ticker
    insider:         1.00,  // Form 4 from an officer/director
    edgar:           1.00,
    congress:        1.00,  // STOCK Act filing names ticker
    activist:        1.00,  // 13D filed on this company
    // Near-direct — UOA is specific flow in this ticker's options
    uoa:             0.90,
    // Medium — prediction markets often ticker-specific, adjusted by breadth below
    prediction:      0.85,
    // Aggregate / confirming — these reveal allocation not conviction
    institutional:   0.65,  // quarterly 13F, many holdings
    short_interest:  0.55,  // aggregate market sentiment
    // Broadcast events — adjusted by number of affected tickers (see below)
    political:       0.95,  // per-signal base, THEN divided by breadth
    supply_chain:    0.90,
    // Retail noise — amplifies but rarely initiates alpha
    social_velocity: 0.40,
  };

  function _signalSpecificity(signal) {
    const src = signal.source || 'standard';
    let base = _SPECIFICITY_BASE[src];
    if (base === undefined) base = 0.6;  // unknown source — conservative
    // Broadcast discount — if this signal affects many tickers, its per-ticker
    // informational share is diluted. sqrt discount is gentler than linear.
    const affected = signal.affectedTickers || [signal.ticker];
    const n = affected.length;
    if (n > 1 && (src === 'political' || src === 'supply_chain' || src === 'prediction')) {
      base = base / Math.sqrt(n);
    }
    return Math.max(0.1, Math.min(1.0, base));
  }

  // Is this a "direct" signal — something SOMEONE specifically did about THIS ticker?
  // Used for gating: STRONG BUY should require at least one direct signal.
  function _isDirectSignal(signal) {
    const src = signal.source;
    if (!src) return false;
    if (['insider', 'edgar', 'congress', 'activist'].includes(src)) return true;
    // UOA is direct if it's specific options flow in this ticker
    if (src === 'uoa' && (!signal.affectedTickers || signal.affectedTickers.length <= 1)) return true;
    // Political/supply-chain: only direct if ticker-specific (not broadcast)
    if ((src === 'political' || src === 'supply_chain') &&
        (!signal.affectedTickers || signal.affectedTickers.length === 1)) return true;
    return false;
  }


  // =============================================
  // CONVERGENCE SCORING ENGINE (v3 — 6 sources)
  // =============================================

  function computeConvergence(data) {
    const { insiderTrades, congressionalTrades, predictionMarketSignals,
            activistFilings, institutionalHoldings, shortInterest, edgarForm4,
            politicalEvents, supplyChainEvents,
            unusualOptionsActivity, socialVelocitySignals, COMPANY_MAP } = data;

    const tickerSignals = {};

    function addSignal(signal) {
      const t = signal.ticker;
      if (!tickerSignals[t]) tickerSignals[t] = [];
      tickerSignals[t].push(signal);
    }

    // Insider trades with cluster detection
    const insiderByTicker = {};
    (insiderTrades || []).forEach(s => {
      if (!insiderByTicker[s.ticker]) insiderByTicker[s.ticker] = [];
      insiderByTicker[s.ticker].push(s);
    });

    (insiderTrades || []).forEach(s => {
      // v6: Suppress routine 10b5-1 plan sells on mega-caps — pure noise
      if (isRoutineMegaCapSell(s, data)) return;

      const sig = { ...s };
      const sameTicker = (insiderByTicker[s.ticker] || []).filter(x => x.direction === 'bullish');
      if (sameTicker.length >= 3 && s.direction === 'bullish') {
        const dates = sameTicker.map(x => new Date(x.date));
        const span = (Math.max(...dates) - Math.min(...dates)) / (1000 * 60 * 60 * 24);
        if (span <= 14) {
          sig.clusterBonus = true;
          sig.clusterBuy = true;
        }
      }
      addSignal(sig);
    });

    // Congressional trades with multi-lawmaker detection
    const congressByTicker = {};
    (congressionalTrades || []).forEach(s => {
      if (!congressByTicker[s.ticker]) congressByTicker[s.ticker] = [];
      congressByTicker[s.ticker].push(s);
    });

    (congressionalTrades || []).forEach(s => {
      const sig = { ...s };
      const sameTicker = congressByTicker[s.ticker] || [];
      const sameDirection = sameTicker.filter(x => x.direction === s.direction);
      if (sameDirection.length >= 2) {
        const dates = sameDirection.map(x => new Date(x.date));
        const span = (Math.max(...dates) - Math.min(...dates)) / (1000 * 60 * 60 * 24);
        if (span <= 30) {
          sig.multiLawmaker = true;
        }
      }
      addSignal(sig);
    });

    // Prediction markets affect multiple tickers
    (predictionMarketSignals || []).forEach(pred => {
      const tickers = pred.affectedTickers || [pred.ticker];
      tickers.forEach(t => {
        addSignal({ ...pred, ticker: t });
      });
    });

    // Activist filings
    (activistFilings || []).forEach(s => {
      addSignal({ ...s, source: 'activist' });
    });

    // Institutional holdings
    (institutionalHoldings || []).forEach(s => {
      addSignal({ ...s, source: 'institutional' });
    });

    // Short interest
    (shortInterest || []).forEach(s => {
      addSignal({ ...s, source: 'short_interest' });
    });

    // Political / regulatory events — can affect multiple tickers
    (politicalEvents || []).forEach(evt => {
      const tickers = evt.affectedTickers || [evt.ticker];
      tickers.forEach(t => {
        addSignal({ ...evt, ticker: t, source: 'political' });
      });
    });

    // Supply-chain / commodity events — can affect multiple tickers
    (supplyChainEvents || []).forEach(evt => {
      const tickers = evt.affectedTickers || [evt.ticker];
      tickers.forEach(t => {
        addSignal({ ...evt, ticker: t, source: 'supply_chain' });
      });
    });

    // Unusual Options Activity (UOA) — Tier 1.3
    (unusualOptionsActivity || []).forEach(uoa => {
      const tickers = uoa.affectedTickers || [uoa.ticker];
      tickers.forEach(t => {
        addSignal({ ...uoa, ticker: t, source: 'uoa' });
      });
    });

    // Social velocity — Tier 2.3 (mention spike as a signal)
    (socialVelocitySignals || []).forEach(sv => {
      // Only count as a signal if change7d >= +100% (actual spike) and sentiment > 0.5
      if ((sv.change7d || 0) >= 100 && (sv.sentiment || 0) > 0.5) {
        addSignal({
          ticker: sv.ticker,
          source: 'social_velocity',
          direction: 'bullish',
          strength: (sv.change7d || 0) >= 200 ? 4 : (sv.change7d || 0) >= 150 ? 3 : 2,
          date: new Date().toISOString().split('T')[0],  // today
          detail: `${sv.mentionsLast24h} mentions/24h, +${sv.change7d}% vs 7d avg, sentiment ${sv.sentiment.toFixed(2)} on ${(sv.platforms||[]).join(', ')}`,
        });
      }
    });

    // EDGAR Form 4
    (edgarForm4 || []).forEach(s => {
      if (isRoutineMegaCapSell(s, data)) return;
      addSignal({ ...s, source: 'edgar' });
    });

    // Compute convergence scores
    const convergenceResults = [];

    for (const [ticker, signals] of Object.entries(tickerSignals)) {
      const sources = new Set(signals.map(s => s.source));
      const sourceCount = sources.size;

      // === v14: SPECIFICITY-WEIGHTED EFFECTIVE SOURCE COUNT ===
      // Each signal contributes its specificity weight (0.1–1.0) rather than a flat 1.0.
      // Group by source and take the max-specificity signal per source (so duplicates
      // from the same source don't inflate — e.g. 3 insider buys still ≤ 1.0 "direct source").
      const specBySource = {};
      for (const sig of signals) {
        const src = sig.source;
        const spec = _signalSpecificity(sig);
        if (!specBySource[src] || spec > specBySource[src]) {
          specBySource[src] = spec;
        }
      }
      const effectiveSourceCount = Object.values(specBySource).reduce((a, b) => a + b, 0);
      // How many of the sources are "direct" (signal specifically about this ticker)?
      const directSignalSources = new Set();
      for (const sig of signals) {
        if (_isDirectSignal(sig)) directSignalSources.add(sig.source);
      }
      const directSourceCount = directSignalSources.size;

      const dirCounts = { bullish: 0, bearish: 0, neutral: 0 };
      signals.forEach(s => {
        dirCounts[s.direction] = (dirCounts[s.direction] || 0) + s.strength;
      });
      const dominantDir = Object.entries(dirCounts).sort((a, b) => b[1] - a[1])[0][0];

      const bestPerSource = {};
      signals.forEach(s => {
        if (s.direction === dominantDir) {
          if (!bestPerSource[s.source] || s.strength > bestPerSource[s.source]) {
            bestPerSource[s.source] = s.strength;
          }
        }
      });

      const alignedSourceCount = Object.keys(bestPerSource).length;
      const bestStrengths = Object.values(bestPerSource);
      const avgBest = bestStrengths.length > 0
        ? bestStrengths.reduce((a, b) => a + b, 0) / bestStrengths.length
        : 0;

      const hasCluster = signals.some(s => s.clusterBonus);
      const hasMultiLawmaker = signals.some(s => s.multiLawmaker);
      const bonusStrength = (hasCluster ? 1 : 0) + (hasMultiLawmaker ? 1 : 0);
      const hasConflict = signals.some(s => s.direction !== dominantDir && s.direction !== 'neutral');

      // v14: Use EFFECTIVE source count (specificity-weighted) for the multiplier,
      // not the raw count. A ticker with 4 "sources" that are 0.5 avg specificity
      // now gets the same score as one with 2 direct 1.0-specificity sources —
      // which correctly reflects informational edge.
      const effAligned = Object.entries(specBySource).reduce((sum, [src, spec]) => {
        // Only count sources where the best signal is directionally aligned
        const alignedSig = signals.find(s => s.source === src && s.direction === dominantDir);
        return alignedSig ? sum + spec : sum;
      }, 0);

      let score;
      if (effAligned < 1.2) {
        // Essentially one direct signal — or several diluted ones
        score = (bestStrengths.length > 0 ? Math.max(...bestStrengths) : 1) + bonusStrength * 0.3;
      } else if (effAligned < 2.0) {
        score = avgBest * 1.5 + bonusStrength * 0.3;
      } else if (effAligned < 3.0) {
        score = avgBest * 2.0 + bonusStrength * 0.3;
      } else if (effAligned < 4.0) {
        score = avgBest * 2.5 + bonusStrength * 0.3;
      } else {
        score = avgBest * 3.0 + bonusStrength * 0.3;
      }

      if (hasConflict) score *= 0.7;

      // v7: Source-conviction quality multiplier
      // Insider + Congress together = highest conviction (40% boost)
      // Congress + Prediction without insider = weaker (15% penalty)
      // Short interest without insider confirmation = noise (30% penalty)
      const srcArr = Array.from(sources);
      const _hasInsider = srcArr.some(s => s === 'insider' || s === 'edgar');
      const _hasCongress = srcArr.some(s => s === 'congress');
      const _hasActivist = srcArr.some(s => s === 'activist');
      const _hasPrediction = srcArr.some(s => s === 'prediction');
      const _hasShortInterest = srcArr.some(s => s === 'short_interest');

      let srcQualityMult = 1.0;
      let conviction = 'standard';
      if (_hasInsider && _hasCongress) {
        // v8: Quality-gated — check actual dollar amounts before applying boost
        const insiderSigs = signals.filter(s => s.source === 'insider' || s.source === 'edgar');
        const congressSigs = signals.filter(s => s.source === 'congress');
        const maxIns = Math.max(0, ...insiderSigs.map(s => s.amount || 0));
        const maxCon = Math.max(0, ...congressSigs.map(s => s.amount || 0));
        if (maxIns >= 200000 && maxCon >= 50000) {
          srcQualityMult = 1.35; conviction = 'insider-congress';
          if (_hasActivist) { srcQualityMult = 1.5; conviction = 'insider-congress-activist'; }
        } else if (maxIns >= 100000 || maxCon >= 50000) {
          srcQualityMult = 1.1; conviction = 'insider-congress-weak';
        }
      } else if (_hasInsider && _hasActivist) {
        srcQualityMult = 1.2;
        conviction = 'insider-activist';
      } else if (_hasCongress && _hasPrediction && !_hasInsider) {
        srcQualityMult = 0.85;
        conviction = 'policy-bet';
      } else if (_hasShortInterest && !_hasInsider && !_hasCongress) {
        srcQualityMult = 0.7;
        conviction = 'speculative';
      }
      score *= srcQualityMult;

      // v6: Market-cap-inverse weighting — small/mid caps get boosted, mega-caps discounted
      const capMult = getCapMultiplier(ticker, data);
      const rawScore = score;
      score *= capMult;

      score = Math.min(Math.round(score * 10) / 10, 10);

      convergenceResults.push({
        ticker,
        company: COMPANY_MAP[ticker] || ticker,
        score,
        rawScore: Math.min(Math.round(rawScore * 10) / 10, 10),
        capTier: getCapTier(ticker, data),
        capMultiplier: capMult,
        conviction,
        srcQualityMult,
        direction: dominantDir,
        sourceCount,
        effectiveSourceCount: Math.round(effectiveSourceCount * 100) / 100,
        directSourceCount,
        specBySource,   // {insider: 1.0, political: 0.41, ...}
        sources: Array.from(sources),
        signals,
        signalCount: signals.length,
      });
    }

    convergenceResults.sort((a, b) => b.score - a.score || b.sourceCount - a.sourceCount);
    return convergenceResults;
  }


  // =============================================
  // SMART SCORE ALGORITHM (v3)
  // =============================================

  function computeSmartScore(ticker, convergenceItem, allData) {
    const weights = {
      insider: 22,
      congress: 14,
      prediction: 14,      // Prediction markets are prob-based; meaningful but not dominant
      activist: 16,
      institutional: 10,
      shortInterest: 8,
      political: 10,       // NEW: direct policy/regulatory events move stocks
      supplyChain: 6,      // NEW: exogenous shocks — real but often already priced
    };

    const signals = convergenceItem ? convergenceItem.signals : [];
    const now = new Date();
    const nowMs = now.getTime();
    const DAY_MS = 86400000;

    const components = {};

    const sourceMapping = {
      insider: 'insider',
      congress: 'congress',
      prediction: 'prediction',
      activist: 'activist',
      institutional: 'institutional',
      short_interest: 'shortInterest',
      edgar: 'insider',
      political: 'political',
      supply_chain: 'supplyChain',
    };

    const byComponent = { insider: [], congress: [], prediction: [], activist: [], institutional: [], shortInterest: [], political: [], supplyChain: [] };

    signals.forEach(s => {
      const comp = sourceMapping[s.source] || s.source;
      if (byComponent[comp]) byComponent[comp].push(s);
    });

    // v8: Freshness decay — old signals lose weight, fresh signals keep full strength
    let newestSignalDate = null;
    for (const [comp, compSignals] of Object.entries(byComponent)) {
      if (compSignals.length === 0) {
        components[comp] = 0;
        continue;
      }

      // Decay-weighted strength: each signal's contribution decays with age
      let weightedStrengthSum = 0;
      let decayWeightSum = 0;
      compSignals.forEach(s => {
        const sigDate = s.date ? new Date(s.date) : now;
        const ageDays = Math.max(0, (nowMs - sigDate.getTime()) / DAY_MS);
        // Track newest signal across all sources
        if (!newestSignalDate || s.date > newestSignalDate) newestSignalDate = s.date;
        // Freshness decay curve
        let decay = 1.0;
        if (ageDays > 30)      decay = 0.1;
        else if (ageDays > 14) decay = 0.4;
        else if (ageDays > 7)  decay = 0.7;
        else if (ageDays > 3)  decay = 0.9;
        weightedStrengthSum += s.strength * decay;
        decayWeightSum += decay;
      });

      const avgStrength = decayWeightSum > 0 ? weightedStrengthSum / decayWeightSum : 0;
      const base = avgStrength * 20;

      const dirs = compSignals.map(s => s.direction);
      const hasMixed = dirs.some(d => d === 'bullish') && dirs.some(d => d === 'bearish');
      const directionPenalty = hasMixed ? -20 : 0;

      // Freshness bonus: proportion of signals that are within 7 days
      const recentCount = compSignals.filter(s => {
        const age = (nowMs - new Date(s.date || now).getTime()) / DAY_MS;
        return age <= 7;
      }).length;
      const recencyBoost = (recentCount / compSignals.length) * 0.3;

      const subScore = Math.max(0, Math.min(100, base * (1 + recencyBoost) + directionPenalty));
      components[comp] = Math.round(subScore);
    }

    let smartScore = 0;
    for (const [comp, weight] of Object.entries(weights)) {
      smartScore += (components[comp] || 0) * weight / 100;
    }

    // v7: Source-conviction multiplier — certain source COMBINATIONS are far more predictive
    // Based on backtest analysis: insider+congress = high conviction, prediction+short_interest = noise
    const activeSources = new Set();
    for (const [comp, compSignals] of Object.entries(byComponent)) {
      if (compSignals.length > 0) activeSources.add(comp);
    }

    let convictionMult = 1.0;
    let convictionLabel = 'standard';

    const hasInsider = activeSources.has('insider');
    const hasCongress = activeSources.has('congress');
    const hasPrediction = activeSources.has('prediction');
    const hasActivist = activeSources.has('activist');
    const hasInstitutional = activeSources.has('institutional');
    const hasShortInterest = activeSources.has('shortInterest');

    // TIER 1: Insider + Congress = "informed money" alignment (strongest signal)
    // v8: Quality-gated — conviction boost only if dollar amounts are meaningful
    if (hasInsider && hasCongress) {
      const maxInsiderAmt = Math.max(...byComponent.insider.map(s => s.amount || 0));
      const maxCongressAmt = Math.max(...byComponent.congress.map(s => s.amount || 0));
      const insiderQual = maxInsiderAmt >= 200000;
      const congressQual = maxCongressAmt >= 50000;
      if (insiderQual && congressQual) {
        convictionMult = 1.4; convictionLabel = 'insider-congress';
        if (hasActivist) { convictionMult = 1.6; convictionLabel = 'insider-congress-activist'; }
        if (hasInstitutional && hasActivist) { convictionMult = 1.8; convictionLabel = 'full-convergence'; }
      } else if (insiderQual || congressQual) {
        convictionMult = 1.15; convictionLabel = 'insider-congress-weak';
      } else {
        convictionMult = 1.0; convictionLabel = 'standard';
      }
    }
    // TIER 2: Insider + Institutional = "smart money" (moderate signal)
    else if (hasInsider && hasInstitutional) {
      convictionMult = 1.15;
      convictionLabel = 'insider-institutional';
    }
    // TIER 3: Congress + Prediction = "policy bet" (weaker — needs confirmation)
    else if (hasCongress && hasPrediction && !hasInsider) {
      convictionMult = 0.85;
      convictionLabel = 'policy-bet';
    }
    // NOISE: Prediction + Short Interest only = pure speculation
    else if (hasPrediction && hasShortInterest && !hasInsider && !hasCongress) {
      convictionMult = 0.6;
      convictionLabel = 'speculative';
    }
    // NOISE: Short Interest as sole differentiator
    else if (hasShortInterest && activeSources.size <= 2 && !hasInsider) {
      convictionMult = 0.7;
      convictionLabel = 'short-squeeze-spec';
    }

    smartScore *= convictionMult;

    // v6: Apply market-cap-inverse weighting
    const capMult = getCapMultiplier(ticker, allData);
    const rawSmartScore = Math.max(1, Math.min(100, Math.round(smartScore)));
    smartScore = Math.max(1, Math.min(100, Math.round(smartScore * capMult)));

    const direction = convergenceItem ? convergenceItem.direction : 'neutral';
    const capTier = getCapTier(ticker, allData);

    return { smartScore, rawSmartScore, capTier, capMultiplier: capMult, convictionMult, convictionLabel, components, direction, signalCount: signals.length, sourceCount: convergenceItem ? convergenceItem.sourceCount : 0, newestSignalDate };
  }

  function computeAllSmartScores(convergenceData, allData) {
    return convergenceData.map(item => {
      const result = computeSmartScore(item.ticker, item, allData);
      const maxStr = item.signals ? Math.max(...item.signals.map(s => s.strength || 0)) : 3;
      const alphaInterest = computeAlphaInterestScore(
        item.ticker, item.signalCount || 0, item.sourceCount || 0, maxStr, allData
      );
      return {
        ticker: item.ticker,
        company: item.company,
        ...result,
        alphaScore: alphaInterest.alphaScore,
        obscurity: alphaInterest.obscurity,
      };
    }).sort((a, b) => b.smartScore - a.smartScore);
  }


  // =============================================
  // STRENGTH SCORING HEURISTICS
  // =============================================

  function computeInsiderStrength(trade) {
    const amount = trade.amount || 0;
    const title = (trade.title || '').toUpperCase();
    // v8: Tightened thresholds — micro-buys (<$25K) are noise, require $250K+ for high signal
    if (amount < 25000) return 0;  // Filter noise
    let strength = 1;
    if (amount >= 1000000) strength = 5;
    else if (amount >= 500000) strength = 4;
    else if (amount >= 250000) strength = 3;
    else if (amount >= 100000) strength = 2;
    else strength = 1;
    if (title.includes('CEO') || title.includes('CFO') || title.includes('DIRECTOR')) {
      strength = Math.min(strength + 1, 5);
    }
    return strength;
  }

  function computeCongressStrength(trade) {
    const amount = trade.amount || 0;
    let strength = 1;
    if (amount >= 500000) strength = 5;
    else if (amount >= 250000) strength = 4;
    else if (amount >= 100000) strength = 3;
    else if (amount >= 50000) strength = 2;
    else strength = 1;
    if ((trade.filingDelay || trade.filing_delay || 0) > 45) {
      strength = Math.min(strength + 1, 5);
    }
    return strength;
  }

  function computePredictionStrength(event) {
    const change = Math.abs(event.change7d || 0);
    const prob = event.probability || 0;
    const change1d = Math.abs(event.change1d || 0);

    // Base: momentum (how fast is the probability moving?)
    let momentum = 0;
    if (change > 15) momentum = 5;
    else if (change > 10) momentum = 4;
    else if (change > 5) momentum = 3;
    else if (change > 2) momentum = 2;
    else momentum = 1;

    // Probability weight: events in the "decision zone" (30-70%) are most tradeable
    // A 95% event won't move much; a 5% event is unlikely. 40-60% is peak uncertainty.
    let probWeight = 1.0;
    if (prob >= 30 && prob <= 70) probWeight = 1.5;       // Sweet spot — max uncertainty
    else if (prob >= 20 && prob <= 80) probWeight = 1.2;   // Moderate uncertainty
    else probWeight = 0.8;                                  // Low actionability

    // Intraday acceleration: change1d in same direction as change7d = accelerating
    let accelBonus = 0;
    if (change1d > 0 && event.change7d > 0 && event.change1d > 0) accelBonus = 1;
    if (change1d > 0 && event.change7d < 0 && event.change1d < 0) accelBonus = 1;
    if (change1d >= 3) accelBonus = 2;  // Big 1-day move

    return Math.min(5, Math.round(momentum * probWeight + accelBonus));
  }


  // =============================================
  // DATA TRANSFORMATION (API → App format)
  // =============================================

  function transformInsiderTrades(apiTrades) {
    return apiTrades.map((t, i) => {
      const direction = (t.type || '').toLowerCase().includes('buy') ? 'bullish' : 'bearish';
      return {
        id: t.id || `ins-live-${i}`,
        ticker: t.ticker,
        insider: t.insider || 'Unknown',
        title: t.title || 'Officer',
        type: t.type || (direction === 'bullish' ? 'Buy' : 'Sell'),
        amount: t.amount || 0,
        shares: t.shares || 0,
        date: t.date || new Date().toISOString().split('T')[0],
        direction: t.direction || direction,
        strength: t.strength || computeInsiderStrength(t),
        detail: t.detail || `${t.insider || 'Unknown'} ${t.type || 'traded'} shares of ${t.ticker}`,
        source: 'insider',
      };
    });
  }

  function transformCongressTrades(apiTrades) {
    return apiTrades.map((t, i) => {
      const direction = (t.type || '').toLowerCase().includes('sell') ? 'bearish' : 'bullish';
      return {
        id: t.id || `cong-live-${i}`,
        ticker: t.ticker,
        lawmaker: t.lawmaker || 'Unknown',
        party: t.party || '?',
        chamber: t.chamber || 'Unknown',
        type: t.type || (direction === 'bullish' ? 'Buy' : 'Sell'),
        amount: t.amount || 0,
        amountRange: t.amountRange || t.amount_range || '$—',
        date: t.date || new Date().toISOString().split('T')[0],
        filingDelay: t.filingDelay || t.filing_delay || 0,
        direction: t.direction || direction,
        strength: t.strength || computeCongressStrength(t),
        detail: t.detail || `${t.lawmaker || 'Unknown'} traded ${t.ticker}`,
        source: 'congress',
        committee: t.committee || '',
      };
    });
  }

  function transformPolymarketEvents(apiEvents) {
    return apiEvents.map((e, i) => {
      const prob = e.probability || 0;
      const change = e.change7d || 0;
      const change1d = e.change1d || 0;
      const affectedTickers = e.affectedTickers || matchTickers(e.event + ' ' + (e.description || ''));
      // Direction: if we have momentum data, use it; otherwise infer from probability level
      const direction = change !== 0 ? (change > 0 ? 'bullish' : 'bearish')
                       : (prob >= 60 ? 'bullish' : prob <= 40 ? 'bearish' : 'neutral');
      return {
        id: e.id || `pred-live-${i}`,
        ticker: affectedTickers[0] || 'MARKET',
        source: 'prediction',
        direction,
        strength: e.strength || computePredictionStrength(e),
        date: new Date().toISOString().split('T')[0],
        detail: e.event,
        amount: change,
        event: e.event,
        probability: prob,
        change7d: change,
        change1d: change1d,
        affectedTickers,
        platform: e.platform || 'Polymarket',
        volume: e.volume || '$0',
      };
    });
  }


  // =============================================
  // TOAST NOTIFICATION SYSTEM
  // =============================================

  function showToast(message, type = 'info') {
    const container = document.getElementById('toast-container');
    if (!container) return;

    const icons = {
      info: '<svg class="toast-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/></svg>',
      success: '<svg class="toast-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>',
      warning: '<svg class="toast-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>',
      error: '<svg class="toast-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>',
    };

    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;
    toast.innerHTML = `${icons[type] || icons.info}<span class="toast-message">${message}</span>`;
    container.appendChild(toast);

    setTimeout(() => {
      toast.classList.add('toast-dismissing');
      setTimeout(() => toast.remove(), 200);
    }, 4000);
  }


  // =============================================
  // LIVE DATA FETCHING (v3 — 6 sources)
  // =============================================

  async function fetchJSON(url, options = {}) {
    try {
      // Strategy/backtest endpoints need longer timeout (fetches Yahoo Finance prices)
      const timeout = url.includes('strategy/') || url.includes('backtest/') || url.includes('trade-signals') ? 120000 : 15000;
      const resp = await fetch(url, { ...options, signal: AbortSignal.timeout(timeout) });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return await resp.json();
    } catch (e) {
      console.warn(`Fetch failed for ${url}:`, e.message);
      return null;
    }
  }

  async function fetchPolymarketDirect(query) {
    try {
      const resp = await fetch(POLYMARKET_DIRECT, { signal: AbortSignal.timeout(15000) });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const events = await resp.json();

      const results = [];
      for (const event of events) {
        const title = event.title || '';
        const desc = event.description || '';
        const combined = title + ' ' + desc;
        const tickers = matchTickers(combined);

        if (tickers.length === 0) continue;

        if (query) {
          const q = query.toUpperCase();
          if (!tickers.includes(q) && !combined.toLowerCase().includes(query.toLowerCase())) continue;
        }

        let probability = 0;
        let volume = 0;
        const markets = event.markets || [];
        for (const m of markets) {
          try {
            const prices = JSON.parse(m.outcomePrices || '[]');
            if (prices.length > 0) probability = Math.max(probability, Math.round(parseFloat(prices[0]) * 100 * 10) / 10);
          } catch (_) {}
          try { volume += parseFloat(m.volume || 0); } catch (_) {}
        }

        let volStr;
        if (volume >= 1e6) volStr = `$${(volume / 1e6).toFixed(1)}M`;
        else if (volume >= 1e3) volStr = `$${Math.round(volume / 1e3)}K`;
        else volStr = `$${Math.round(volume)}`;

        results.push({
          event: title,
          description: desc.slice(0, 300),
          probability,
          change7d: 0,
          affectedTickers: tickers,
          platform: 'Polymarket',
          volume: volStr,
        });

        if (results.length >= 20) break;
      }
      return results;
    } catch (e) {
      console.warn('Direct Polymarket fetch failed:', e.message);
      return null;
    }
  }

  async function refreshLiveData() {
    const refreshBtn = document.getElementById('btn-refresh');
    if (refreshBtn) refreshBtn.classList.add('loading');
    showToast('Refreshing data...', 'info');

    try {
      const [insiderResult, congressResult, polymarketResult, polymarketDirect,
             activistResult, institutionalResult, shortResult, edgarResult,
             smartCatalystResult] = await Promise.allSettled([
        fetchJSON(`${CGI_BIN}/api.py/insider?months=6`),
        fetchJSON(`${CGI_BIN}/api.py/congress?limit=50`),
        fetchJSON(`${CGI_BIN}/api.py/prediction-markets?limit=30`),
        fetchPolymarketDirect(),
        fetchJSON(`${CGI_BIN}/api.py/activist?limit=50`),
        fetchJSON(`${CGI_BIN}/api.py/institutional?limit=50`),
        fetchJSON(`${CGI_BIN}/api.py/short-interest?limit=50`),
        fetchJSON(`${CGI_BIN}/api.py/edgar-form4?limit=100`),
        fetchJSON(`${CGI_BIN}/api.py/smart-catalysts?limit=20`),
      ]);

      let hasLiveData = false;

      const insiderData = insiderResult.status === 'fulfilled' && insiderResult.value?.trades?.length > 0
        ? transformInsiderTrades(insiderResult.value.trades) : null;

      const congressData = congressResult.status === 'fulfilled' && congressResult.value?.trades?.length > 0
        ? transformCongressTrades(congressResult.value.trades) : null;

      let predictionData = null;
      // Combined endpoint returns array directly; legacy returns {events: [...]}
      if (polymarketResult.status === 'fulfilled') {
        const pval = polymarketResult.value;
        const pEvents = Array.isArray(pval) ? pval : pval?.events || pval?.data || [];
        if (pEvents.length > 0) {
          predictionData = transformPolymarketEvents(pEvents);
          hasLiveData = true;
        }
      }
      if (!predictionData && polymarketDirect.status === 'fulfilled' && polymarketDirect.value?.length > 0) {
        predictionData = transformPolymarketEvents(polymarketDirect.value);
        hasLiveData = true;
      }

      // Smart Catalysts — prediction market + congressional trade alignment
      let smartCatalysts = [];
      if (smartCatalystResult.status === 'fulfilled') {
        const cval = smartCatalystResult.value;
        smartCatalysts = Array.isArray(cval) ? cval : cval?.data || [];
      }

      if (insiderData?.length > 0) hasLiveData = true;
      if (congressData?.length > 0) hasLiveData = true;

      const activistData = activistResult.status === 'fulfilled' && activistResult.value?.filings?.length > 0
        ? activistResult.value.filings : null;
      const instData = institutionalResult.status === 'fulfilled' && institutionalResult.value?.holdings?.length > 0
        ? institutionalResult.value.holdings : null;
      const siData = shortResult.status === 'fulfilled' && shortResult.value?.data?.length > 0
        ? shortResult.value.data : null;
      const ef4Data = edgarResult.status === 'fulfilled' && edgarResult.value?.trades?.length > 0
        ? edgarResult.value.trades : null;

      if (activistData?.length > 0 || instData?.length > 0 || siData?.length > 0 || ef4Data?.length > 0) hasLiveData = true;

      // Build per-source data with independent fallbacks to DEMO_DATA.
// This prevents partial live refreshes (e.g., prediction-only) from wiping other sources.
const insiderFinal = (insiderData && insiderData.length) ? insiderData : DEMO_DATA.insiderTrades;
const congressFinal = (congressData && congressData.length) ? congressData : DEMO_DATA.congressionalTrades;
const activistFinal = (activistData && activistData.length) ? activistData : DEMO_DATA.activistFilings;
const instFinal = (instData && instData.length) ? instData : DEMO_DATA.institutionalHoldings;
const siFinal = (siData && siData.length) ? siData : DEMO_DATA.shortInterest;
const ef4Final = (ef4Data && ef4Data.length) ? ef4Data : DEMO_DATA.edgarForm4;
const predFinal = (predictionData && predictionData.length) ? predictionData : DEMO_DATA.predictionMarketSignals;

// Determine data status mode.
const anyLive = Boolean(
  (insiderData && insiderData.length) ||
  (congressData && congressData.length) ||
  (predictionData && predictionData.length) ||
  (activistData && activistData.length) ||
  (instData && instData.length) ||
  (siData && siData.length) ||
  (ef4Data && ef4Data.length)
);
const allCoreLive = Boolean(
  (insiderData && insiderData.length) &&
  (congressData && congressData.length) &&
  (predictionData && predictionData.length)
);
const dataMode = anyLive ? (allCoreLive ? 'live' : 'hybrid') : 'demo';

ACTIVE_DATA = {
  insiderTrades: insiderFinal,
  congressionalTrades: congressFinal,
  predictionMarketSignals: predFinal,
  activistFilings: activistFinal,
  institutionalHoldings: instFinal,
  shortInterest: siFinal,
  edgarForm4: ef4Final,
  smartCatalysts: smartCatalysts,
  // New v13+ sources — preserved from demo until live APIs exist
  politicalEvents: DEMO_DATA.politicalEvents || [],
  supplyChainEvents: DEMO_DATA.supplyChainEvents || [],
  unusualOptionsActivity: DEMO_DATA.unusualOptionsActivity || [],
  socialVelocitySignals: DEMO_DATA.socialVelocitySignals || [],
  tickerMetadata: DEMO_DATA.tickerMetadata,
  COMPANY_MAP: DEMO_DATA.COMPANY_MAP,
  TICKER_DESCRIPTIONS: DEMO_DATA.TICKER_DESCRIPTIONS || {},
};

LIVE_MODE = (dataMode !== 'demo');
updateDataStatus(dataMode);


      invalidateCapLookup();
      convergenceData = computeConvergence(ACTIVE_DATA);
      smartScoreData = computeAllSmartScores(convergenceData, ACTIVE_DATA);
      alphaEdgeLoaded = false; // Force re-fetch on next Alpha Edge render
      renderAll();
      updateTimestamp();
      postScoreHistory();
      logConvergenceSignals();
      fetchTradeSignals();  // Async — populates trade signals panel
      checkWatchlistTriggers();

      showToast('Data refreshed — all sources updated', 'success');

    } catch (e) {
      console.error('Refresh failed:', e);
      showToast('Failed to refresh data', 'error');
    } finally {
      if (refreshBtn) refreshBtn.classList.remove('loading');
    }
  }


  // =============================================
  // TICKER SEARCH
  // =============================================

  let searchTicker = null;

  async function performSearch(ticker) {
    if (!ticker) { clearSearch(); return; }
    ticker = ticker.toUpperCase().trim();
    if (!ticker) { clearSearch(); return; }

    showToast(`Searching for ${ticker}...`, 'info');

    try {
      const [searchResult, polyDirect] = await Promise.allSettled([
        fetchJSON(`${CGI_BIN}/api.py/search?ticker=${encodeURIComponent(ticker)}`),
        fetchPolymarketDirect(ticker),
      ]);

      let insiderMatches = [];
      let congressMatches = [];
      let predictionMatches = [];
      let activistMatches = [];
      let instMatches = [];
      let siMatches = [];

      if (searchResult.status === 'fulfilled' && searchResult.value) {
        const data = searchResult.value;
        if (data.insider?.length) insiderMatches = transformInsiderTrades(data.insider);
        if (data.congress?.length) congressMatches = transformCongressTrades(data.congress);
        if (data.polymarket?.length) predictionMatches = transformPolymarketEvents(data.polymarket);
        if (data.activist?.length) activistMatches = data.activist;
        if (data.institutional?.length) instMatches = data.institutional;
        if (data.shortInterest?.length) siMatches = data.shortInterest;
      }

      if (insiderMatches.length === 0) insiderMatches = ACTIVE_DATA.insiderTrades.filter(t => t.ticker === ticker);
      if (congressMatches.length === 0) congressMatches = ACTIVE_DATA.congressionalTrades.filter(t => t.ticker === ticker);
      if (activistMatches.length === 0) activistMatches = (ACTIVE_DATA.activistFilings || []).filter(t => t.ticker === ticker);
      if (instMatches.length === 0) instMatches = (ACTIVE_DATA.institutionalHoldings || []).filter(t => t.ticker === ticker);
      if (siMatches.length === 0) siMatches = (ACTIVE_DATA.shortInterest || []).filter(t => t.ticker === ticker);

      if (polyDirect.status === 'fulfilled' && polyDirect.value?.length > 0) {
        const direct = transformPolymarketEvents(polyDirect.value);
        const existingEvents = new Set(predictionMatches.map(e => e.event));
        for (const d of direct) {
          if (!existingEvents.has(d.event)) predictionMatches.push(d);
        }
      }

      if (predictionMatches.length === 0) {
        predictionMatches = ACTIVE_DATA.predictionMarketSignals.filter(
          s => s.affectedTickers?.includes(ticker) || s.ticker === ticker
        );
      }

      searchTicker = ticker;

      const searchData = {
        insiderTrades: insiderMatches,
        congressionalTrades: congressMatches,
        predictionMarketSignals: predictionMatches,
        activistFilings: activistMatches,
        institutionalHoldings: instMatches,
        shortInterest: siMatches,
        edgarForm4: (ACTIVE_DATA.edgarForm4 || []).filter(t => t.ticker === ticker),
        tickerMetadata: ACTIVE_DATA.tickerMetadata,
        COMPANY_MAP: DEMO_DATA.COMPANY_MAP,
      };

      const savedData = ACTIVE_DATA;
      ACTIVE_DATA = searchData;
      convergenceData = computeConvergence(searchData);
      smartScoreData = computeAllSmartScores(convergenceData, searchData);
      renderAll();
      ACTIVE_DATA = savedData;

      showSearchHeader(ticker);
      showToast(`Showing results for ${ticker}`, 'success');

    } catch (e) {
      console.error('Search failed:', e);
      showToast('Search failed', 'error');
    }
  }

  function clearSearch() {
    searchTicker = null;
    hideSearchHeader();
    document.getElementById('search-input').value = '';
    convergenceData = computeConvergence(ACTIVE_DATA);
    smartScoreData = computeAllSmartScores(convergenceData, ACTIVE_DATA);
    renderAll();
  }

  function showSearchHeader(ticker) {
    const header = document.getElementById('search-results-header');
    const tickerEl = document.getElementById('search-results-ticker');
    if (header && tickerEl) {
      tickerEl.textContent = ticker;
      header.style.display = 'flex';
    }
  }

  function hideSearchHeader() {
    const header = document.getElementById('search-results-header');
    if (header) header.style.display = 'none';
  }


  // =============================================
  // UI HELPERS
  // =============================================

  function updateDataStatus(isLive) {
    const status = document.getElementById('data-status');
    if (!status) return;
    const dot = status.querySelector('.status-dot');
    const label = status.querySelector('.status-label');
    if (dot) {
      dot.classList.toggle('demo', !isLive);
      dot.classList.toggle('live', isLive);
    }
    if (label) label.textContent = isLive ? 'Live Data' : 'Demo Data';
  }


  // =============================================
  // STATE
  // =============================================

  let convergenceData = [];
  let smartScoreData = [];
  let watchlistTickers = new Set();
  let previousScores = {};
  let timelineChart = null;
  let detailChart = null;
  let timelineRange = 7;
  let activeScoreFilter = 'all';
  let activeCapFilter = 'all';
  let currentView = 'intelligence';

  let activeFilters = {
    insider: { type: 'all' },
    congress: { type: 'all', party: 'all', chamber: 'all' },
    prediction: { category: 'all' },
  };
  let activePanel = 'insider';
  let activeTicker = null;
  let sortState = {
    insider: { col: 'date', dir: 'desc' },
    congress: { col: 'date', dir: 'desc' },
  };

  const alphaSortState = {
    nexus:   { col: 'score', dir: 'desc' },
    cluster: { col: 'score', dir: 'desc' },
    delay:   { col: 'score', dir: 'desc' },
  };

  // Watchlist triggers stored in memory (persisted via CGI)
  let watchlistTriggers = {};


  // =============================================
  // INITIALIZATION
  // =============================================

  function init() {
    convergenceData = computeConvergence(ACTIVE_DATA);
    smartScoreData = computeAllSmartScores(convergenceData, ACTIVE_DATA);
    loadWatchlist();
    loadPreviousScores();
    loadWatchlistTriggers();
    renderAll();
    setupEventListeners();
    setupThemeToggle();
    updateTimestamp();
    postScoreHistory();
    logConvergenceSignals();
    // Fetch trade signals after convergence is computed
    setTimeout(() => fetchTradeSignals(), 1500);
    // Relocate Portfolio Math + Paper Portfolio + Alpha Experiment to Holdings tab
    // + clean up Intelligence ordering. Do this BEFORE any renders so sections render
    // in their final homes.
    _relocateHoldingsSections();
    _reorderIntelligenceSections();

    // Fetch paper portfolio + performance report + holdings monitor + wire entry/reset controls
    fetchPaperPortfolio();
    fetchPerformanceReport();
    fetchHoldingsMonitor();
    wirePaperPortfolioControls();
    wireAdvancedSectionsToggle();
    initNotifications();
    initKeyboardShortcuts();
    initLiveFeedTabs();
    // Auto-refresh holdings monitor every 2 minutes for live exit watching
    setInterval(fetchHoldingsMonitor, 120000);
    // Tier 5 live feeds — auto-refresh every 5 minutes
    setInterval(fetchAndRenderLiveFeeds, 300000);
    // Daily Open hero — refresh every 2 minutes to sync with holdings/cascades
    setInterval(renderDailyOpen, 120000);
    // Cascade + catalyst alerts — check every 3 minutes
    setInterval(_checkCascadeAlerts, 180000);
    setInterval(_checkCatalystAlerts, 180000);
    // Initial kick
    setTimeout(_checkCascadeAlerts, 5000);
    setTimeout(_checkCatalystAlerts, 6000);
    // Auto-fetch live data on page load
    setTimeout(() => refreshLiveData(), 300);
    // Pre-fetch Alpha Edge data so it's ready when user clicks the tab
    setTimeout(() => loadAlphaEdgeData(), 500);
  }

  function renderAll() {
    renderDailyOpen();           // v15: hero — ONE thing to look at first
    renderStatsBar();
    renderTodaysPicks();
    // Tier 1+2+3 sniper feature pack — async
    fetchAndRenderCascadeWatch();
    fetchAndRenderShortCandidates();
    fetchAndRenderCatalystCalendar();
    fetchAndRenderPortfolioMath();
    // Tier 5 live data feeds
    fetchAndRenderLiveFeeds();
    renderBriefing();
    renderConvergenceThesis();
    renderSectorNarratives();
    renderSmartScoreGrid();
    renderWatchlist();
    // Data Terminal panels
    renderSectorHeatmap();
    renderInsiderTable();
    renderCongressTable();
    renderPredictionCards();
    renderActivistTable();
    renderInstitutionalTable();
    renderShortInterestTable();
    renderTimelineChart();
  }

  function updateTimestamp() {
    const el = document.getElementById('last-updated');
    if (el) {
      const now = new Date();
      const prefix = LIVE_MODE ? 'Live · ' : '';
      el.textContent = prefix + 'Updated ' + now.toLocaleTimeString('en-US', {
        hour: '2-digit', minute: '2-digit', hour12: true,
        timeZone: 'America/New_York'
      }) + ' EST';
    }
    const bts = document.getElementById('briefing-timestamp');
    if (bts) {
      const now = new Date();
      bts.textContent = now.toLocaleTimeString('en-US', {
        hour: '2-digit', minute: '2-digit', hour12: true,
        timeZone: 'America/New_York'
      }) + ' EST';
    }
  }


  // =============================================
  // INTELLIGENCE BRIEFING GENERATOR
  // =============================================

  function generateBriefing(data) {
    const convergenceAlerts = [];
    const anomalies = [];
    const sectorNarratives = [];

    // Helper: get metadata for a ticker
    function getMeta(ticker) {
      return (data.tickerMetadata || []).find(t => t.ticker === ticker) || {};
    }

    // 1. CONVERGENCE: Find tickers with 2+ source types
    let convergent = convergenceData.filter(c => c.sourceCount >= 2);
    // v6: Alpha Focus mode — filter AND re-sort by alpha interest
    if (smallCapFocusMode) {
      convergent = convergent.filter(c => c.capTier !== 'mega' && c.capTier !== 'large');
      convergent.sort((a, b) => {
        const aAlpha = computeAlphaInterestScore(a.ticker, a.signalCount, a.sourceCount, a.score, data);
        const bAlpha = computeAlphaInterestScore(b.ticker, b.signalCount, b.sourceCount, b.score, data);
        return bAlpha.alphaScore - aAlpha.alphaScore || b.score - a.score;
      });
    } else {
      convergent.sort((a, b) => b.score - a.score || b.sourceCount - a.sourceCount);
    }

    convergent.slice(0, 6).forEach(item => {
      const parts = [];
      const insiderSigs = item.signals.filter(s => s.source === 'insider' || s.source === 'edgar');
      const congressSigs = item.signals.filter(s => s.source === 'congress');
      const predSigs = item.signals.filter(s => s.source === 'prediction');
      const activistSigs = item.signals.filter(s => s.source === 'activist');
      const instSigs = item.signals.filter(s => s.source === 'institutional');
      const siSigs = item.signals.filter(s => s.source === 'short_interest');

      if (insiderSigs.length > 0) {
        const buys = insiderSigs.filter(s => s.direction === 'bullish');
        const sells = insiderSigs.filter(s => s.direction === 'bearish');
        if (buys.length > 0) {
          const names = buys.map(s => s.insider || s.title || 'insider').slice(0, 3);
          const totalVal = buys.reduce((a, s) => a + (s.amount || 0), 0);
          parts.push(`Insider buying from ${names.join(', ')} totaling ${formatMoney(totalVal)}`);
        }
        if (sells.length > 0 && buys.length === 0) {
          parts.push(`Insider selling (${sells.length} sale${sells.length > 1 ? 's' : ''})`);
        }
      }

      if (congressSigs.length > 0) {
        const lawmakers = [...new Set(congressSigs.map(s => s.lawmaker))];
        if (lawmakers.length >= 2) {
          parts.push(`${lawmakers.length} lawmakers trading (${lawmakers.slice(0, 2).join(', ')})`);
        } else {
          const s = congressSigs[0];
          parts.push(`${s.lawmaker} (${s.party}-${s.chamber}) ${s.direction === 'bullish' ? 'bought' : 'sold'} ${s.amountRange || formatMoney(s.amount)}`);
        }
      }

      if (predSigs.length > 0) {
        const sig = predSigs[0];
        const momentumStr = sig.change7d ? ` (${sig.change7d > 0 ? '+' : ''}${sig.change7d}pp 7d)` : '';
        const platformStr = sig.platform && sig.platform !== 'Polymarket' ? ` [${sig.platform}]` : '';
        parts.push(`Prediction market "${(sig.event || '').slice(0, 60)}${(sig.event || '').length > 60 ? '...' : ''}" at ${sig.probability}%${momentumStr}${platformStr}`);
        if (predSigs.length > 1) {
          parts.push(`${predSigs.length - 1} more prediction event${predSigs.length > 2 ? 's' : ''} linked`);
        }
      }

      if (activistSigs.length > 0) {
        const sig = activistSigs[0];
        parts.push(`${sig.filer} holds ${(sig.ownershipPct || sig.ownership_pct || 0).toFixed(1)}% via ${sig.filingType || sig.filing_type || '13D'}`);
      }

      if (instSigs.length > 0) {
        const names = instSigs.map(s => {
          const change = s.changePct || s.change_pct || 0;
          return `${s.institution} ${change > 0 ? '+' : ''}${change}%`;
        }).slice(0, 3);
        parts.push(`Institutional flow: ${names.join(', ')}`);
      }

      if (siSigs.length > 0) {
        const sig = siSigs[0];
        const pct = sig.shortPctFloat || sig.short_pct_float || 0;
        const change = sig.changePct || sig.change_pct || 0;
        parts.push(`Short interest ${pct.toFixed(1)}% of float (${change > 0 ? '+' : ''}${change}% change)`);
      }

      const dirLabel = item.direction === 'bullish' ? 'bullish' : item.direction === 'bearish' ? 'bearish' : 'mixed';
      const narrative = parts.join('. ') + '.';

      convergenceAlerts.push({
        ticker: item.ticker,
        company: item.company,
        direction: item.direction,
        score: item.score,
        sourceCount: item.sourceCount,
        sources: item.sources,
        narrative,
        dirLabel,
      });
    });

    // 2. ANOMALIES
    // Cluster buys
    const insiderByTicker = {};
    (data.insiderTrades || []).forEach(t => {
      if (!insiderByTicker[t.ticker]) insiderByTicker[t.ticker] = [];
      insiderByTicker[t.ticker].push(t);
    });

    for (const [ticker, trades] of Object.entries(insiderByTicker)) {
      const buys = trades.filter(t => t.direction === 'bullish');
      if (buys.length >= 3) {
        const uniqueInsiders = new Set(buys.map(t => t.insider));
        if (uniqueInsiders.size >= 3) {
          const dates = buys.map(t => new Date(t.date));
          const span = (Math.max(...dates) - Math.min(...dates)) / (1000 * 60 * 60 * 24);
          if (span <= 14) {
            const names = [...uniqueInsiders].slice(0, 4).join(', ');
            anomalies.push({
              type: 'cluster-buy',
              badge: 'Cluster Buy',
              ticker,
              text: `<span class="mono">${ticker}</span> — ${uniqueInsiders.size} insiders buying within ${Math.round(span)} days: ${names}`,
            });
          }
        }
      }
    }

    // C-suite open market purchases (high signal)
    (data.insiderTrades || []).forEach(t => {
      if (t.direction !== 'bullish') return;
      const title = (t.title || '').toUpperCase();
      if ((title.includes('CEO') || title.includes('CFO')) && !(t.type || '').includes('10b5')) {
        anomalies.push({
          type: 'first-buy',
          badge: 'C-Suite Buy',
          ticker: t.ticker,
          text: `<span class="mono">${t.ticker}</span> — ${t.title} ${t.insider} purchased ${formatMoney(t.amount)} on open market`,
        });
      }
    });

    // Outsized congressional trades (>$100K)
    (data.congressionalTrades || []).forEach(t => {
      if ((t.amount || 0) >= 100000) {
        anomalies.push({
          type: 'outsized',
          badge: 'Outsized Trade',
          ticker: t.ticker,
          text: `<span class="mono">${t.ticker}</span> — ${t.lawmaker} (${t.party}) traded ${t.amountRange || formatMoney(t.amount)} on ${t.committee || 'N/A'} committee`,
        });
      }
    });

    // Institutional position change >30%
    (data.institutionalHoldings || []).forEach(t => {
      const change = Math.abs(t.changePct || t.change_pct || 0);
      if (change >= 30) {
        const dir = (t.changePct || t.change_pct || 0) > 0 ? 'increased' : 'reduced';
        anomalies.push({
          type: 'inst-surge',
          badge: 'Inst. Surge',
          ticker: t.ticker,
          text: `<span class="mono">${t.ticker}</span> — ${t.institution} ${dir} position by ${change}% QoQ (${formatMoney(t.value)})`,
        });
      }
    });

    // Routine 10b5-1 (gray, low priority)
    (data.insiderTrades || []).forEach(t => {
      if ((t.type || '').includes('10b5-1')) {
        anomalies.push({
          type: 'routine',
          badge: 'Routine 10b5-1',
          ticker: t.ticker,
          text: `<span class="mono">${t.ticker}</span> — ${t.insider} sold ${formatMoney(t.amount)} under pre-scheduled plan`,
        });
      }
    });

    // 3. SECTOR THEMES
    const sectorMap = {};
    (data.tickerMetadata || []).forEach(tm => {
      if (!tm.sector) return;
      if (!sectorMap[tm.sector]) sectorMap[tm.sector] = { tickers: {}, totalSignals: 0 };
    });

    convergenceData.forEach(item => {
      const meta = getMeta(item.ticker);
      const sector = meta.sector;
      if (!sector || !sectorMap[sector]) return;
      if (!sectorMap[sector].tickers[item.ticker]) {
        sectorMap[sector].tickers[item.ticker] = { direction: item.direction, signalCount: item.signalCount, score: item.score, sources: item.sources };
      }
      sectorMap[sector].totalSignals += item.signalCount;
    });

    for (const [sector, info] of Object.entries(sectorMap)) {
      const tickers = Object.entries(info.tickers);
      if (tickers.length === 0) continue;

      const totalSignals = info.totalSignals;
      const bullish = tickers.filter(([_, t]) => t.direction === 'bullish');
      const bearish = tickers.filter(([_, t]) => t.direction === 'bearish');

      let narrative = `${totalSignals} signals across ${tickers.length} ticker${tickers.length > 1 ? 's' : ''}.`;

      if (bullish.length > 0 && bearish.length > 0) {
        const bullTickers = bullish.map(([t]) => t).slice(0, 4).join(', ');
        const bearTickers = bearish.map(([t]) => t).slice(0, 4).join(', ');
        narrative += ` Mixed signals: bullish flow in ${bullTickers}, while ${bearTickers} show${bearish.length === 1 ? 's' : ''} bearish pressure.`;
      } else if (bullish.length > 0) {
        const top = bullish.sort((a, b) => b[1].score - a[1].score).slice(0, 4).map(([t]) => t).join(', ');
        narrative += ` Bullish consensus led by ${top}.`;
      } else if (bearish.length > 0) {
        const top = bearish.sort((a, b) => b[1].score - a[1].score).slice(0, 4).map(([t]) => t).join(', ');
        narrative += ` Bearish pressure across ${top}.`;
      }

      sectorNarratives.push({
        sector,
        narrative,
        tickerCount: tickers.length,
        totalSignals,
        tickers: tickers.map(([t, info]) => ({ ticker: t, direction: info.direction })),
      });
    }

    sectorNarratives.sort((a, b) => b.totalSignals - a.totalSignals);

    return { convergenceAlerts, anomalies, sectorNarratives };
  }


  // =============================================
  // WATCHLIST TRIGGERS
  // =============================================

  const TRIGGER_TYPES = {
    insider_buy: { label: 'Any insider purchase', check: (ticker, data) => (data.insiderTrades || []).some(t => t.ticker === ticker && t.direction === 'bullish') },
    insider_sell_large: { label: 'Large insider sale (>$10M)', check: (ticker, data) => (data.insiderTrades || []).some(t => t.ticker === ticker && t.direction === 'bearish' && (t.amount || 0) > 10000000) },
    congress_trade: { label: 'Any congressional trade', check: (ticker, data) => (data.congressionalTrades || []).some(t => t.ticker === ticker) },
    institutional_change_20: { label: 'Institutional change >20%', check: (ticker, data) => (data.institutionalHoldings || []).some(t => t.ticker === ticker && Math.abs(t.changePct || t.change_pct || 0) > 20) },
    cluster_buy: { label: 'Cluster buy (3+ insiders)', check: (ticker, data) => {
      const buys = (data.insiderTrades || []).filter(t => t.ticker === ticker && t.direction === 'bullish');
      const unique = new Set(buys.map(t => t.insider));
      return unique.size >= 3;
    }},
    convergence_3: { label: '3+ source convergence', check: (ticker) => {
      const item = convergenceData.find(c => c.ticker === ticker);
      return item && item.sourceCount >= 3;
    }},
  };

  async function loadWatchlistTriggers() {
    try {
      const data = await fetchJSON(`${CGI_BIN}/api.py/triggers`);
      if (data && data.triggers) watchlistTriggers = data.triggers;
    } catch (e) {
      watchlistTriggers = {};
    }
  }

  async function saveWatchlistTriggers() {
    try {
      await fetchJSON(`${CGI_BIN}/api.py/triggers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ triggers: watchlistTriggers }),
      });
    } catch (e) { /* silent — triggers are still in memory */ }
  }

  function checkWatchlistTriggers() {
    const alertsContainer = document.getElementById('watchlist-alerts');
    if (!alertsContainer) return;

    const fired = [];
    for (const [ticker, config] of Object.entries(watchlistTriggers)) {
      if (!watchlistTickers.has(ticker)) continue;
      const triggers = config.triggers || [];
      triggers.forEach(trigId => {
        const trig = TRIGGER_TYPES[trigId];
        if (trig && trig.check(ticker, ACTIVE_DATA)) {
          fired.push({ ticker, trigger: trig.label });
        }
      });
    }

    if (fired.length > 0) {
      alertsContainer.innerHTML = fired.map(f =>
        `<div class="wl-alert-notification">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>
          <strong>${f.ticker}</strong>: ${f.trigger}
        </div>`
      ).join('');
    } else {
      alertsContainer.innerHTML = '';
    }

    return fired;
  }


  // =============================================
  // HISTORY & SCORES
  // =============================================

  async function postScoreHistory() {
    if (convergenceData.length === 0) return;
    const payload = convergenceData.map(c => ({
      ticker: c.ticker,
      score: c.score,
      direction: c.direction,
      source_count: c.sourceCount,
    }));
    try {
      await fetchJSON(`${CGI_BIN}/api.py/history`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    } catch (e) {
      console.warn('Failed to post score history:', e);
    }
  }

  async function logConvergenceSignals() {
    if (convergenceData.length === 0) return;
    const signals = convergenceData
      .filter(c => c.sourceCount >= 2)
      .map(c => {
        // Include smart score + conviction data for richer trade signals
        const ss = smartScoreData?.[c.ticker] || {};
        return {
          ticker: c.ticker,
          smartScore: ss.smartScore || c.score,
          score: c.score,
          direction: c.direction,
          sourceCount: c.sourceCount,
          sources: c.sources,
          capTier: ss.capTier || c.capTier || 'unknown',
          conviction: ss.convictionLabel || c.conviction || 'standard',
          convictionScore: ss.convictionMult || c.srcQualityMult || 1.0,
          rawSmartScore: ss.rawSmartScore || 0,
        };
      });
    if (!signals.length) return;
    try {
      await fetchJSON(`${CGI_BIN}/api.py/backtest/log-signals`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ signals }),
      });
    } catch (e) {
      console.warn('Failed to log convergence signals:', e);
    }
  }

  async function loadPreviousScores() {
    try {
      const data = await fetchJSON(`${CGI_BIN}/api.py/history/latest`);
      if (data && typeof data === 'object') previousScores = data;
    } catch (e) {
      console.warn('Failed to load previous scores:', e);
    }
  }

  function getScoreDelta(ticker, currentScore) {
    const prev = previousScores[ticker];
    if (!prev) return null;
    const delta = currentScore - prev.score;
    if (Math.abs(delta) < 0.05) return null;
    return Math.round(delta * 10) / 10;
  }


  // =============================================
  // WATCHLIST
  // =============================================

  async function loadWatchlist() {
    try {
      const data = await fetchJSON(`${CGI_BIN}/api.py/watchlist`);
      if (data?.watchlist) {
        watchlistTickers = new Set(data.watchlist.map(w => w.ticker));
        renderWatchlist();
      }
    } catch (e) {
      console.warn('Failed to load watchlist:', e);
    }
  }

  async function toggleWatchlist(ticker) {
    const isInWatchlist = watchlistTickers.has(ticker);
    try {
      if (isInWatchlist) {
        await fetchJSON(`${CGI_BIN}/api.py/watchlist?ticker=${encodeURIComponent(ticker)}`, { method: 'DELETE' });
        watchlistTickers.delete(ticker);
        delete watchlistTriggers[ticker];
        saveWatchlistTriggers();
        showToast(`Removed ${ticker} from watchlist`, 'info');
      } else {
        await fetchJSON(`${CGI_BIN}/api.py/watchlist`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ticker }),
        });
        watchlistTickers.add(ticker);
        showToast(`Added ${ticker} to watchlist`, 'success');
      }
      renderWatchlist();
      updateDetailWatchlistBtn();
    } catch (e) {
      showToast('Failed to update watchlist', 'error');
    }
  }

  function updateDetailWatchlistBtn() {
    const btn = document.getElementById('detail-watchlist-btn');
    if (btn && activeTicker) btn.classList.toggle('active', watchlistTickers.has(activeTicker));
  }


  // =============================================
  // SPARKLINE RENDERER — inline SVG price chart (Tufte)
  // =============================================
  // Returns a compact SVG string showing price trajectory.
  // Marker = signal date. Color = bullish/bearish by current vs signal.
  function _sparkline(history, signalIdx = null, width = 140, height = 32) {
    if (!history || history.length < 2) return '';
    const closes = history.map(p => p.close);
    const min = Math.min(...closes);
    const max = Math.max(...closes);
    const range = max - min || 1;
    // Map close[i] → (x, y) in SVG coords
    const points = closes.map((c, i) => {
      const x = (i / (closes.length - 1)) * (width - 4) + 2;
      const y = height - 2 - ((c - min) / range) * (height - 4);
      return [x, y];
    });
    const pathStr = points.map((p, i) => (i === 0 ? 'M' : 'L') + p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' ');
    // Fill area (light tint under the line)
    const fillPath = pathStr + ` L${points[points.length-1][0].toFixed(1)},${height-2} L${points[0][0].toFixed(1)},${height-2} Z`;
    // Color: bullish if current > signal (or first if no signal)
    const startIdx = signalIdx !== null ? signalIdx : 0;
    const isBullish = closes[closes.length - 1] >= closes[startIdx];
    const color = isBullish ? 'var(--color-bullish)' : 'var(--color-bearish)';
    const fillColor = isBullish ? 'rgba(0,209,178,0.12)' : 'rgba(255,82,82,0.12)';

    // Signal marker
    let marker = '';
    if (signalIdx !== null && signalIdx >= 0 && signalIdx < points.length) {
      const [sx, sy] = points[signalIdx];
      marker = `<circle cx="${sx.toFixed(1)}" cy="${sy.toFixed(1)}" r="2.5" fill="var(--color-primary)" stroke="var(--color-surface)" stroke-width="1"/>`;
    }
    // "Now" endpoint marker
    const [ex, ey] = points[points.length - 1];

    return `
      <svg class="sparkline" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" preserveAspectRatio="none" xmlns="http://www.w3.org/2000/svg">
        <path d="${fillPath}" fill="${fillColor}" stroke="none"/>
        <path d="${pathStr}" fill="none" stroke="${color}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
        ${marker}
        <circle cx="${ex.toFixed(1)}" cy="${ey.toFixed(1)}" r="2" fill="${color}"/>
      </svg>
    `;
  }

  // =============================================
  // DAILY OPEN HERO — v15 world-class UX
  // The ONE thing the user sees first. Answers: "what should I do right now?"
  // Synthesizes cascades + exits + picks + portfolio into a single decision surface.
  // =============================================

  async function renderDailyOpen() {
    const el = document.getElementById('daily-open');
    if (!el) return;

    // Pull data in parallel
    const [cascadesData, holdings, portfolio, report] = await Promise.all([
      fetchJSON(`${CGI_BIN}/api.py/signals/cascades`).catch(() => ({cascades: []})),
      fetchJSON(`${CGI_BIN}/api.py/holdings/monitor`).catch(() => ({holdings: []})),
      fetchJSON(`${CGI_BIN}/api.py/paper/portfolio`).catch(() => ({summary: {}})),
      fetchJSON(`${CGI_BIN}/api.py/paper/report`).catch(() => ({summary: {}})),
    ]);

    const now = new Date();
    const dateStr = now.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });

    // Classify "the main thing to do"
    const cascades = (cascadesData.cascades || []).filter(c => c.actionable);
    const hotCascades = cascades.filter(c => c.daysSinceCascade <= 1);
    const warmCascades = cascades.filter(c => c.daysSinceCascade >= 2 && c.daysSinceCascade <= 3);

    const openHoldings = holdings.holdings || [];
    const exitNowCount = openHoldings.filter(h => h.exitSignal === 'EXIT_NOW').length;
    const reviewCount = openHoldings.filter(h => h.exitSignal === 'CONSIDER_EXIT').length;
    const watchCount = openHoldings.filter(h => h.exitSignal === 'WATCH').length;

    const portfolioSummary = portfolio.summary || {};
    const reportSummary = report.summary || {};

    // === Determine the hero headline ===
    let heroType, heroTitle, heroAction, heroDetails = [];
    if (exitNowCount > 0) {
      heroType = 'urgent';
      heroTitle = `⚠ ${exitNowCount} position${exitNowCount > 1 ? 's need' : ' needs'} exit RIGHT NOW`;
      heroAction = 'GO TO HOLDINGS';
      heroDetails = openHoldings.filter(h => h.exitSignal === 'EXIT_NOW').slice(0, 3).map(h => ({
        ticker: h.ticker,
        subtitle: (h.exitReasons || [])[0] || 'Exit triggered',
        price: h.currentPrice,
        move: h.unrealizedPct,
        href: 'holdings',
      }));
    } else if (hotCascades.length > 0) {
      heroType = 'opportunity';
      heroTitle = hotCascades.length === 1
        ? `🎯 ${hotCascades[0].ticker} just broke out — entry window OPEN`
        : `🎯 ${hotCascades.length} cascades just broke out — entry windows OPEN`;
      heroAction = 'ENTER TRADES';
      heroDetails = hotCascades.slice(0, 3).map(c => ({
        ticker: c.ticker,
        subtitle: `Broke out ${c.daysSinceCascade === 0 ? 'today' : 'yesterday'} · ${c.conviction}`,
        price: c.currentPrice,
        move: c.cascadeBreakoutPct,
        entryAvailable: true,
        href: 'trade',
      }));
    } else if (warmCascades.length > 0) {
      heroType = 'opportunity';
      heroTitle = `⏱ ${warmCascades.length} cascade${warmCascades.length > 1 ? 's' : ''} still in entry window`;
      heroAction = 'REVIEW';
      heroDetails = warmCascades.slice(0, 3).map(c => ({
        ticker: c.ticker,
        subtitle: `${3 - c.daysSinceCascade}d left in window · ${c.conviction}`,
        price: c.currentPrice,
        move: c.cascadeBreakoutPct,
        entryAvailable: true,
        href: 'trade',
      }));
    } else if (reviewCount > 0) {
      heroType = 'watch';
      heroTitle = `${reviewCount} position${reviewCount > 1 ? 's need' : ' needs'} review`;
      heroAction = 'REVIEW HOLDINGS';
      heroDetails = openHoldings.filter(h => h.exitSignal === 'CONSIDER_EXIT').slice(0, 3).map(h => ({
        ticker: h.ticker,
        subtitle: (h.exitReasons || [])[0] || 'Consider exit',
        price: h.currentPrice,
        move: h.unrealizedPct,
        href: 'holdings',
      }));
    } else {
      heroType = 'quiet';
      heroTitle = '✓ No urgent actions · Monitoring';
      heroAction = null;
      // Quiet-state: show the top pick as prospect
      const topPick = (convergenceData || [])
        .filter(c => c.sourceCount >= 3 && c.direction === 'bullish')
        .filter(c => !smallCapFocusMode || (c.capTier !== 'mega' && c.capTier !== 'large'))
        .sort((a, b) => b.score - a.score)[0];
      if (topPick) {
        heroDetails = [{
          ticker: topPick.ticker,
          subtitle: `Highest ranked · ${topPick.sourceCount} sources · waiting for cascade`,
          hint: 'No confirmed breakout yet',
          href: 'detail',
        }];
      }
    }

    // === Portfolio snapshot strip ===
    const pfEquity = portfolioSummary.totalEquity || 0;
    const pfCash = portfolioSummary.cash || 0;
    const pfOpen = portfolioSummary.openPositions || 0;
    const pfClosed = portfolioSummary.closedTrades || 0;
    const pfReturn = portfolioSummary.totalReturn || 0;
    const pfReturnClass = pfReturn >= 0 ? 'bullish' : 'bearish';
    const alphaPct = reportSummary.avgAlphaPct;
    const alphaPctNet = reportSummary.avgAlphaPctNet;

    // === Build HTML ===
    const heroClassMap = { urgent: 'hero-urgent', opportunity: 'hero-opp', watch: 'hero-watch', quiet: 'hero-quiet' };
    const heroClass = heroClassMap[heroType] || 'hero-quiet';

    let detailsHtml = heroDetails.map(d => `
      <div class="hero-detail-row" data-ticker="${d.ticker}" data-href="${d.href}">
        <span class="hero-detail-ticker">${d.ticker}</span>
        <span class="hero-detail-subtitle">${d.subtitle}</span>
        ${d.price !== undefined ? `<span class="hero-detail-price">$${d.price?.toFixed(2)}</span>` : ''}
        ${d.move !== undefined ? `<span class="hero-detail-move ${d.move >= 0 ? 'bullish' : 'bearish'}">${d.move >= 0 ? '+' : ''}${d.move?.toFixed(1)}%</span>` : ''}
        ${d.entryAvailable ? `<button class="hero-entry-btn" data-ticker="${d.ticker}">Trade →</button>` : ''}
      </div>
    `).join('');

    el.className = `daily-open ${heroClass}`;
    el.innerHTML = `
      <div class="daily-open-top">
        <div class="daily-open-date">${dateStr.toUpperCase()}</div>
        <div class="daily-open-portfolio">
          <span class="dop-label">Portfolio</span>
          <span class="dop-value">$${pfEquity.toFixed(2)}</span>
          <span class="dop-change ${pfReturnClass}">${pfReturn >= 0 ? '+' : ''}${pfReturn}%</span>
          <span class="dop-sep">·</span>
          <span class="dop-meta">${pfOpen} open · ${pfClosed} closed</span>
          ${alphaPct !== undefined && pfClosed >= 3 ? `
            <span class="dop-sep">·</span>
            <span class="dop-alpha">α ${alphaPct >= 0 ? '+' : ''}${alphaPct}pp <span class="dop-alpha-net">(${alphaPctNet >= 0 ? '+' : ''}${alphaPctNet}pp net)</span></span>
          ` : ''}
        </div>
      </div>
      <div class="daily-open-hero">
        <div class="daily-open-title">${heroTitle}</div>
        ${detailsHtml ? `<div class="daily-open-details">${detailsHtml}</div>` : ''}
        ${heroType === 'quiet' ? `<div class="daily-open-quiet-hint">Check back at market open or wait for a cascade confirmation.</div>` : ''}
      </div>
      ${(watchCount > 0 && heroType !== 'watch') ? `<div class="daily-open-sidenote">+ ${watchCount} position${watchCount > 1 ? 's' : ''} on WATCH · ${cascades.length} cascade${cascades.length > 1 ? 's' : ''} active</div>` : ''}
    `;

    // Wire click handlers
    el.querySelectorAll('.hero-detail-row').forEach(row => {
      row.addEventListener('click', (e) => {
        if (e.target.classList.contains('hero-entry-btn')) return;
        const ticker = row.dataset.ticker;
        const href = row.dataset.href;
        if (href === 'holdings') {
          document.querySelector('[data-view="holdings"]')?.click();
        } else {
          openDetail(ticker);
        }
      });
    });
    el.querySelectorAll('.hero-entry-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        _quickEnterFromCascade(btn.dataset.ticker);
      });
    });
  }


  // =============================================
  // RENDER: TODAY'S PICKS — single source of truth, plain English
  // =============================================

  function _pickPlainEnglish(item) {
    // Generate 1-2 sentence rationale in plain English from the signal mix
    const signals = item.signals || [];
    const insiderSigs    = signals.filter(s => s.source === 'insider' || s.source === 'edgar');
    const congressSigs   = signals.filter(s => s.source === 'congress');
    const activistSigs   = signals.filter(s => s.source === 'activist');
    const instSigs       = signals.filter(s => s.source === 'institutional');
    const predSigs       = signals.filter(s => s.source === 'prediction');
    const siSigs         = signals.filter(s => s.source === 'short_interest');
    const politicalSigs  = signals.filter(s => s.source === 'political');
    const supplyChainSigs= signals.filter(s => s.source === 'supply_chain');
    const uoaSigs        = signals.filter(s => s.source === 'uoa');
    const socialSigs     = signals.filter(s => s.source === 'social_velocity');

    const parts = [];

    // Insider: highlight biggest buy
    if (insiderSigs.length > 0) {
      const biggest = insiderSigs.reduce((a, b) => ((b.amount || 0) > (a.amount || 0) ? b : a));
      const amt = biggest.amount;
      const amtStr = amt ? (amt >= 1e6 ? `$${(amt / 1e6).toFixed(1)}M` : `$${Math.round(amt / 1000)}K`) : '';
      const who = biggest.insider || 'Insider';
      if (amt && amtStr) parts.push(`${who} bought ${amtStr} of stock`);
    }

    // Congress
    if (congressSigs.length > 0) {
      const names = [...new Set(congressSigs.map(s => s.lawmaker || 'a lawmaker'))].slice(0, 2);
      const multiple = congressSigs.length > 1 ? ` (${congressSigs.length} trades)` : '';
      parts.push(`${names.join(' & ')} bought${multiple}`);
    }

    // Activist
    if (activistSigs.length > 0) {
      const filer = activistSigs[0].filer || activistSigs[0].investor || 'An activist';
      parts.push(`${filer} filed a stake`);
    }

    // Institutional
    if (instSigs.length > 0) {
      const inst = instSigs[0].institution || 'A major institution';
      parts.push(`${inst} added to position`);
    }

    // Political / regulatory — strongest of these signals
    if (politicalSigs.length > 0) {
      const strongest = politicalSigs.reduce((a, b) => ((b.strength || 0) > (a.strength || 0) ? b : a));
      const dir = strongest.direction === 'bullish' ? 'tailwind' : 'headwind';
      parts.push(`${strongest.agency || 'policy'} ${dir}: ${strongest.event}`);
    }

    // Supply chain / commodity
    if (supplyChainSigs.length > 0) {
      const strongest = supplyChainSigs.reduce((a, b) => ((b.strength || 0) > (a.strength || 0) ? b : a));
      const dir = strongest.direction === 'bullish' ? 'benefits from' : 'pressured by';
      parts.push(`${dir} ${strongest.event.toLowerCase()}`);
    }

    // Prediction market — only mention if strength is meaningful
    const strongPred = predSigs.find(s => (s.strength || 0) >= 4);
    if (strongPred) {
      parts.push(`prediction markets are pricing in a favorable catalyst`);
    }

    // Short interest — bullish if declining
    if (siSigs.length > 0 && siSigs[0].direction === 'bullish') {
      parts.push(`short interest is declining`);
    }

    // Unusual Options Activity — triangulation signal
    if (uoaSigs.length > 0) {
      const biggest = uoaSigs.reduce((a, b) => ((b.notional || 0) > (a.notional || 0) ? b : a));
      const notional = biggest.notional;
      const nStr = notional >= 1e6 ? `$${(notional/1e6).toFixed(1)}M` : `$${Math.round(notional/1000)}K`;
      const dir = biggest.direction === 'bullish' ? 'call buying' : 'put buying';
      parts.push(`${nStr} in unusual ${dir}`);
    }

    // Social velocity — retail wave forming
    if (socialSigs.length > 0) {
      parts.push(`retail chatter spiking`);
    }

    if (parts.length === 0) return 'Multiple independent signals aligned on this ticker.';
    const joined = parts.join(' · ');
    return joined.charAt(0).toUpperCase() + joined.slice(1);
  }

  // v14: Counter-thesis generator (Kahneman). Forces the system to state why this
  // pick might be wrong — prevents confirmation-bias cascade.
  function _pickCounterThesis(item) {
    const signals = item.signals || [];
    const ticker = item.ticker;
    const now = Date.now();
    const DAY_MS = 86400000;
    const concerns = [];

    // 1. Signal age — stale signals that haven't moved may be priced in
    const ages = signals.map(s => s.date ? (now - new Date(s.date).getTime()) / DAY_MS : null).filter(a => a !== null);
    const medAge = ages.length ? ages.sort((a,b) => a-b)[Math.floor(ages.length / 2)] : null;
    if (medAge !== null && medAge > 30) {
      concerns.push(`median signal is ${Math.round(medAge)}d old — thesis likely already priced in`);
    }

    // 2. Bearish signals in portfolio (even if minority)
    const bearishCount = signals.filter(s => s.direction === 'bearish').length;
    if (bearishCount > 0) {
      concerns.push(`${bearishCount} bearish signal${bearishCount > 1 ? 's' : ''} mixed in — thesis isn't unanimous`);
    }

    // 3. Low direct signal count
    const directCount = item.directSourceCount || 0;
    const srcCount = item.sourceCount || 0;
    if (directCount === 0 && srcCount >= 2) {
      concerns.push(`zero direct company-specific actions — leaning entirely on broadcast events`);
    } else if (directCount === 1 && srcCount >= 4) {
      concerns.push(`only 1 direct signal among ${srcCount} — convergence may be sector-sentiment driven`);
    }

    // 4. Check regime risk
    if (item.capTier === 'unknown' || item.capTier === 'small') {
      concerns.push(`${item.capTier}-cap name — higher volatility, thinner liquidity; stops can skip`);
    }

    // 5. Speculative/short-squeeze conviction
    const c = item.conviction;
    if (c === 'speculative' || c === 'short-squeeze-spec' || c === 'policy-bet') {
      concerns.push(`conviction class "${c}" has historically negative alpha — avoid or short`);
    }

    // 6. Check if any signal amount is suspiciously small (e.g., insider buy <$10K)
    const smallInsider = signals.find(s => (s.source === 'insider' || s.source === 'edgar') && s.amount && s.amount < 25000);
    if (smallInsider) {
      concerns.push(`smallest insider buy was only $${Math.round(smallInsider.amount / 1000)}K — could be routine, not conviction`);
    }

    // 7. Post-signal run-up consumed — computed elsewhere but can reference
    if (item._runUpPct !== undefined && item._runUpPct > 15) {
      concerns.push(`stock already moved +${item._runUpPct.toFixed(1)}% since earliest signal — most of the alpha may be spent`);
    }

    if (concerns.length === 0) {
      return 'No immediate red flags — but always ask: what are the insiders seeing that the analysts aren\'t?';
    }
    return concerns.slice(0, 3).join(' · ');
  }

  function _pickConvictionTier(item) {
    // v14: Tier logic now requires DIRECT signals (company-specific actions) for STRONG BUY.
    // Broadcast events (political/supply chain that affect many tickers) contribute but
    // can't alone justify high conviction — they're triangulating context, not thesis.
    const sc = item.sourceCount || 0;
    const eff = item.effectiveSourceCount || sc;       // specificity-weighted count
    const directCount = item.directSourceCount || 0;   // # of direct (100%-specific) sources
    const c = item.conviction || 'standard';
    const sources = new Set(item.sources || []);

    const DAY_MS = 86400000;
    const now = Date.now();
    const ages = (item.signals || [])
      .map(s => s.date ? (now - new Date(s.date).getTime()) / DAY_MS : null)
      .filter(a => a !== null).sort((a, b) => a - b);
    const medAge = ages.length ? ages[Math.floor(ages.length / 2)] : 0;

    // Hard-block: speculative is an anti-signal in the data
    if (c === 'speculative' || c === 'short-squeeze-spec') {
      return { label: 'AVOID', color: 'var(--color-bearish)', priority: 9, reason: 'anti-signal — negative historical returns' };
    }

    // High-conviction tier: full-convergence or includes activist (both peak at lag 2d, +9.8%/75%)
    const hasActivist = sources.has('activist');
    const hasFresh4Plus = sc >= 4;
    // v14: STRONG BUY requires real direct edge — ≥2 direct signals OR 1 direct + effective ≥ 3.5
    const hasRealEdge = directCount >= 2 || (directCount >= 1 && eff >= 3.5);

    if ((c === 'full-convergence' || hasFresh4Plus || hasActivist) && medAge <= 2 && hasRealEdge) {
      return { label: 'STRONG BUY', color: 'var(--color-bullish)', priority: 0,
               reason: `peak window · ${directCount} direct + ${(eff - directCount).toFixed(1)} broadcast · ${Math.round(medAge)}d old` };
    }
    if ((c === 'full-convergence' || hasFresh4Plus || hasActivist) && medAge <= 2 && !hasRealEdge) {
      return { label: 'WATCH', color: '#ffc107', priority: 2,
               reason: `${sc} sources but only ${directCount} direct — leaning on broadcast events, low specificity` };
    }
    if ((c === 'full-convergence' || hasFresh4Plus || hasActivist) && medAge <= 7 && hasRealEdge) {
      return { label: 'BUY', color: 'var(--color-bullish)', priority: 1,
               reason: `${directCount} direct + ${(eff - directCount).toFixed(1)} broadcast · ${Math.round(medAge)}d old` };
    }
    if ((c === 'full-convergence' || hasFresh4Plus || hasActivist) && medAge <= 7) {
      return { label: 'WATCH', color: '#ffc107', priority: 2,
               reason: `thin direct signals (${directCount}) — needs confirmation before entry` };
    }
    if ((c === 'full-convergence' || hasFresh4Plus || hasActivist)) {
      return { label: 'LATE', color: '#ffc107', priority: 4, reason: `${Math.round(medAge)}d old — alpha window closing` };
    }

    // Standard convergence (2-3 sources, no activist): builds through day 5
    if (sc >= 3 && directCount >= 1 && medAge >= 2 && medAge <= 7) {
      return { label: 'BUY', color: 'var(--color-bullish)', priority: 1,
               reason: `3-source setup · ${directCount} direct · confirmation window (${Math.round(medAge)}d)` };
    }
    if (sc >= 3 && directCount >= 1 && medAge < 2) {
      return { label: 'WATCH', color: '#ffc107', priority: 2, reason: 'fresh — wait 2-3d for confirmation' };
    }
    if (sc >= 3 && directCount === 0) {
      return { label: 'MONITOR', color: 'var(--color-text-muted)', priority: 5,
               reason: `${sc} sources but zero direct — only broadcast events, weak thesis` };
    }
    if (sc >= 3) {
      return { label: 'LATE', color: '#ffc107', priority: 4, reason: `${Math.round(medAge)}d old — past confirmation window` };
    }

    // IC alone — noise at sniper timescales
    if (c === 'insider-congress' && !hasActivist && sc < 4) {
      return { label: 'SKIP', color: 'var(--color-text-muted)', priority: 6, reason: 'IC alone = noise at sniper horizons (45d disclosure lag)' };
    }

    if (sc >= 2 && directCount >= 1 && medAge <= 3) {
      return { label: 'MONITOR', color: 'var(--color-text-muted)', priority: 5, reason: `${sc} sources (${directCount} direct), thin conviction` };
    }
    return { label: 'MONITOR', color: 'var(--color-text-muted)', priority: 5, reason: 'weak setup — needs more direct signals' };
  }

  // =============================================
  // SNIPER FEATURE PACK renderers — Tiers 1, 2, 3
  // =============================================

  async function fetchAndRenderCascadeWatch() {
    try {
      const data = await fetchJSON(`${CGI_BIN}/api.py/signals/cascades`);
      const section = document.getElementById('cascade-watch-section');
      const grid = document.getElementById('cascade-watch-grid');
      const countEl = document.getElementById('cascade-count');
      if (!section || !grid) return;

      // Split cascades into three actionable buckets based on entry-window remaining
      const all = data.cascades || [];
      const justBrokeOut = all.filter(c => c.daysSinceCascade <= 1);         // Act now
      const inWindow     = all.filter(c => c.daysSinceCascade >= 2 && c.daysSinceCascade <= 3);
      const running      = all.filter(c => c.daysSinceCascade >= 4 && c.daysSinceCascade <= 7);

      // Fetch price history for all cards so timeline can be scrubbed (Bret Victor)
      const allVisible = [...justBrokeOut, ...inWindow, ...running];
      await Promise.all(allVisible.map(async (c) => {
        try {
          const span = Math.max(30, c.daysSinceSignal + 5);
          const res = await fetchJSON(`${CGI_BIN}/api.py/prices/${c.ticker}?days=${span}`);
          if (res && res.history) c._priceHistory = res.history;
        } catch (e) { /* silent */ }
      }));

      const totalActionable = justBrokeOut.length + inWindow.length;
      // Always show the section — even with no cascades, explain WHY
      section.style.display = '';
      if (countEl) {
        countEl.innerHTML = totalActionable > 0
          ? `<span style="color:var(--color-bullish);">${totalActionable} actionable NOW</span>`
          : `<span style="color:var(--color-text-muted);">No entry windows open</span>`;
      }

      // Educational header — always visible
      const educHtml = `
        <div class="cascade-educate">
          <strong>What is this?</strong> A "cascade" = a signal has now been CONFIRMED by price action (breakout above signal-date high on volume spike).
          Historically, <strong>+8.0% avg / 73% win rate at 7d</strong> when you enter on a cascade vs <strong>-5.9% avg / 29% WR</strong> on signals that NEVER cascade.
          <a href="#" id="cascade-backtest-link" style="color:var(--color-primary);">See full backtest →</a>
        </div>
      `;

      if (totalActionable === 0 && running.length === 0) {
        grid.innerHTML = educHtml + `
          <div class="cascade-empty">
            <div class="cascade-empty-icon">⏸</div>
            <div class="cascade-empty-title">No cascades right now</div>
            <div class="cascade-empty-desc">Of the ${all.length ? all.length : '?'} tickers we're watching, none have confirmed breakouts in the last 3 days. Check back later — or wait for one of your watchlist signals to confirm.</div>
          </div>
        `;
      } else {
        let html = educHtml;
        if (justBrokeOut.length > 0) {
          html += `<div class="cascade-bucket-header" style="color:var(--color-bullish);">🎯 BROKE OUT TODAY — Act immediately (${justBrokeOut.length})</div>`;
          html += `<div class="cascade-bucket">${justBrokeOut.map(c => _renderCascadeCard(c, 'hot')).join('')}</div>`;
        }
        if (inWindow.length > 0) {
          html += `<div class="cascade-bucket-header" style="color:#ffc107;">⏱ ENTRY WINDOW OPEN (${inWindow.length})</div>`;
          html += `<div class="cascade-bucket">${inWindow.map(c => _renderCascadeCard(c, 'warm')).join('')}</div>`;
        }
        if (running.length > 0) {
          html += `<div class="cascade-bucket-header" style="color:var(--color-text-muted);">↗ Already Running (${running.length}) — track only, entry window closed</div>`;
          html += `<div class="cascade-bucket">${running.map(c => _renderCascadeCard(c, 'running')).join('')}</div>`;
        }
        grid.innerHTML = html;
      }

      // Bind scrub behavior to any cascade timelines rendered with price history
      grid.querySelectorAll('.cascade-scrub-wrapper').forEach(w => {
        // Attach the price history from matching data
        const tk = w.dataset.ticker;
        const match = allVisible.find(x => x.ticker === tk);
        if (match && match._priceHistory) w._priceHistory = match._priceHistory;
        _bindCascadeScrub(w);
      });

      // Wire click handlers
      grid.querySelectorAll('.cascade-card').forEach(card => {
        const enterBtn = card.querySelector('.cascade-btn-enter');
        const detailBtn = card.querySelector('.cascade-btn-detail');
        if (enterBtn) {
          enterBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            _quickEnterFromCascade(card.dataset.ticker);
          });
        }
        if (detailBtn) {
          detailBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            openDetail(card.dataset.ticker);
          });
        }
        // Fallback: clicking the card background opens detail
        card.addEventListener('click', () => openDetail(card.dataset.ticker));
      });

      // Educational backtest link
      const btLink = document.getElementById('cascade-backtest-link');
      if (btLink) {
        btLink.addEventListener('click', (e) => {
          e.preventDefault();
          _showCascadeBacktestInfo();
        });
      }
    } catch (e) {
      console.warn('Cascade watch fetch failed:', e);
    }
  }

  function _renderCascadeCard(c, intensity) {
    // intensity: 'hot' (just broke out, act now) | 'warm' (window open) | 'running' (already moved)
    const postMoveClass = (c.postCascadePct || 0) >= 0 ? 'bullish' : 'bearish';
    const daysLeft = Math.max(0, 3 - c.daysSinceCascade);
    const timelineStr = c.daysSinceSignal === c.daysSinceCascade
      ? `Signal + breakout same day`
      : `Signal ${c.daysSinceSignal}d ago → broke out ${c.daysSinceCascade === 0 ? 'TODAY' : c.daysSinceCascade === 1 ? 'yesterday' : c.daysSinceCascade + 'd ago'}`;

    let actionLabel, actionColor, actionBg;
    if (intensity === 'hot') {
      actionLabel = 'ENTER NOW';
      actionColor = '#000';
      actionBg = 'var(--color-bullish)';
    } else if (intensity === 'warm') {
      actionLabel = daysLeft === 0 ? 'LAST DAY' : `${daysLeft}d LEFT`;
      actionColor = '#000';
      actionBg = '#ffc107';
    } else {
      actionLabel = 'CLOSED';
      actionColor = 'var(--color-text-muted)';
      actionBg = 'var(--color-surface-2)';
    }

    // Progress bar: signal → breakout → now
    const totalDays = Math.max(c.daysSinceSignal, 1);
    const breakoutPct = ((c.daysSinceSignal - c.daysSinceCascade) / totalDays) * 100;

    const isActionable = intensity !== 'running';
    const enterBtnHtml = isActionable
      ? `<button class="cascade-btn-enter" title="Pre-fill paper trade entry form">💰 Paper Trade</button>`
      : '';

    // v16: If underlying signals are old, pre-empt user confusion about "stale" warnings
    const signalsOld = c.daysSinceSignal > 30;
    const cascadeClarification = signalsOld
      ? `<div class="cascade-clarify" title="The cascade IS the fresh signal. Empirical edge: +9.0%/75% WR regardless of original signal age.">ℹ Original signals ${c.daysSinceSignal}d old, but <strong>cascade is fresh</strong> — price action supersedes signal-age decay</div>`
      : '';

    return `<div class="cascade-card cascade-intensity-${intensity}" data-ticker="${c.ticker}">
      <div class="cascade-card-header">
        <div>
          <span class="cascade-ticker">${c.ticker}</span>
          <span class="cascade-conv-badge">${c.conviction}</span>
        </div>
        <span class="cascade-action-badge" style="background:${actionBg};color:${actionColor};">${actionLabel}</span>
      </div>
      ${cascadeClarification}
      <div class="cascade-price-row">
        <span class="cascade-price-current">$${c.currentPrice?.toFixed(2)}</span>
        <span class="cascade-price-move ${postMoveClass}">${c.postCascadePct >= 0 ? '+' : ''}${c.postCascadePct}%<span class="cascade-move-label"> since breakout</span></span>
      </div>
      <div class="cascade-timeline">
        <div class="cascade-timeline-label">${timelineStr} <span class="cascade-scrub-hint">· hover chart to scrub</span></div>
        ${c._priceHistory && c._priceHistory.length > 2 ? `
          <div class="cascade-scrub-wrapper" data-ticker="${c.ticker}">
            ${_cascadeScrubSvg(c)}
            <div class="cascade-scrub-tooltip" style="display:none;"></div>
          </div>
        ` : `
          <div class="cascade-timeline-bar">
            <div class="cascade-timeline-fill" style="width:${breakoutPct}%;"></div>
            <div class="cascade-timeline-marker signal" style="left:0%;" title="Signal fired">●</div>
            <div class="cascade-timeline-marker breakout" style="left:${breakoutPct}%;" title="Price broke out">⚡</div>
            <div class="cascade-timeline-marker now" style="left:100%;" title="Now">●</div>
          </div>
        `}
        <div class="cascade-timeline-axis">
          <span>$${c.signalClose?.toFixed(2)}</span>
          <span>$${c.cascadeClose?.toFixed(2)} (+${c.cascadeBreakoutPct}%)</span>
          <span>$${c.currentPrice?.toFixed(2)}</span>
        </div>
      </div>
      <div class="cascade-card-actions">
        ${enterBtnHtml}
        <button class="cascade-btn-detail">📊 Details</button>
      </div>
    </div>`;
  }

  function _cascadeScrubSvg(c) {
    // Inline SVG price trajectory with signal + breakout markers — scrubbable on hover
    const h = c._priceHistory;
    if (!h || h.length < 2) return '';
    const W = 320, H = 60;
    const closes = h.map(p => p.close);
    const min = Math.min(...closes);
    const max = Math.max(...closes);
    const range = max - min || 1;
    const points = closes.map((cl, i) => {
      const x = (i / (closes.length - 1)) * (W - 6) + 3;
      const y = H - 4 - ((cl - min) / range) * (H - 8);
      return [x, y];
    });
    const pathStr = points.map((p, i) => (i === 0 ? 'M' : 'L') + p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' ');
    const fillPath = pathStr + ` L${points[points.length-1][0].toFixed(1)},${H-2} L${points[0][0].toFixed(1)},${H-2} Z`;
    // Find signal and breakout indices
    const sigIdx = h.findIndex(p => p.date >= c.signalDate);
    const cascIdx = c.cascadeDate ? h.findIndex(p => p.date >= c.cascadeDate) : -1;
    const sigPt = sigIdx >= 0 ? points[sigIdx] : null;
    const cascPt = cascIdx >= 0 ? points[cascIdx] : null;
    const nowPt = points[points.length - 1];
    return `
      <svg class="cascade-scrub-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" xmlns="http://www.w3.org/2000/svg">
        <path d="${fillPath}" fill="rgba(0,209,178,0.1)" stroke="none"/>
        <path d="${pathStr}" fill="none" stroke="var(--color-bullish)" stroke-width="1.5"/>
        ${sigPt ? `<line x1="${sigPt[0].toFixed(1)}" y1="0" x2="${sigPt[0].toFixed(1)}" y2="${H}" stroke="var(--color-primary)" stroke-width="1" stroke-dasharray="2,2" opacity="0.6"/><circle cx="${sigPt[0].toFixed(1)}" cy="${sigPt[1].toFixed(1)}" r="4" fill="var(--color-primary)"/>` : ''}
        ${cascPt ? `<line x1="${cascPt[0].toFixed(1)}" y1="0" x2="${cascPt[0].toFixed(1)}" y2="${H}" stroke="var(--color-bullish)" stroke-width="1" stroke-dasharray="2,2" opacity="0.8"/><circle cx="${cascPt[0].toFixed(1)}" cy="${cascPt[1].toFixed(1)}" r="4.5" fill="var(--color-bullish)" stroke="#000" stroke-width="1"/>` : ''}
        <circle cx="${nowPt[0].toFixed(1)}" cy="${nowPt[1].toFixed(1)}" r="3" fill="var(--color-text)"/>
        <line class="cascade-scrub-cursor" x1="0" y1="0" x2="0" y2="${H}" stroke="var(--color-text)" stroke-width="1" opacity="0" pointer-events="none"/>
        <circle class="cascade-scrub-cursor-dot" cx="0" cy="0" r="4" fill="var(--color-text)" stroke="var(--color-surface)" stroke-width="2" opacity="0" pointer-events="none"/>
      </svg>
    `;
  }

  function _bindCascadeScrub(wrapper) {
    if (!wrapper) return;
    const svg = wrapper.querySelector('.cascade-scrub-svg');
    const tooltip = wrapper.querySelector('.cascade-scrub-tooltip');
    const cursor = svg?.querySelector('.cascade-scrub-cursor');
    const cursorDot = svg?.querySelector('.cascade-scrub-cursor-dot');
    if (!svg || !tooltip || !cursor || !cursorDot) return;
    const ticker = wrapper.dataset.ticker;

    svg.addEventListener('mousemove', (e) => {
      const rect = svg.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const pct = x / rect.width;
      // Walk prices via data stored on wrapper
      const history = wrapper._priceHistory;
      if (!history || history.length === 0) return;
      const idx = Math.max(0, Math.min(history.length - 1, Math.round(pct * (history.length - 1))));
      const bar = history[idx];
      if (!bar) return;
      // Compute x/y in SVG coords to position cursor line + dot
      const W = 320, H = 60;
      const closes = history.map(p => p.close);
      const min = Math.min(...closes), max = Math.max(...closes), range = max - min || 1;
      const cx = (idx / (history.length - 1)) * (W - 6) + 3;
      const cy = H - 4 - ((bar.close - min) / range) * (H - 8);
      cursor.setAttribute('x1', cx); cursor.setAttribute('x2', cx); cursor.setAttribute('opacity', '0.5');
      cursorDot.setAttribute('cx', cx); cursorDot.setAttribute('cy', cy); cursorDot.setAttribute('opacity', '1');

      tooltip.style.display = 'block';
      tooltip.style.left = (x + 10) + 'px';
      tooltip.innerHTML = `<strong>${bar.date}</strong><br/>$${bar.close.toFixed(2)}`;
    });
    svg.addEventListener('mouseleave', () => {
      tooltip.style.display = 'none';
      cursor.setAttribute('opacity', '0');
      cursorDot.setAttribute('opacity', '0');
    });
  }

  function _quickEnterFromCascade(ticker) {
    // Switch to Holdings tab and pre-fill the entry form
    const holdingsBtn = document.querySelector('[data-view="holdings"]');
    if (holdingsBtn) holdingsBtn.click();
    setTimeout(() => {
      const addBtn = document.getElementById('btn-paper-add');
      if (addBtn) addBtn.click();
      setTimeout(() => {
        const tickerInput = document.getElementById('entry-ticker');
        if (tickerInput) {
          tickerInput.value = ticker;
          tickerInput.dispatchEvent(new Event('change'));
        }
        // Auto-fetch live price
        const fetchBtn = document.getElementById('btn-entry-fetch');
        if (fetchBtn) fetchBtn.click();
        showToast(`Paper trade entry pre-filled for ${ticker} — adjust size/stops and click Enter`, 'info');
      }, 250);
    }, 250);
  }

  function _showCascadeBacktestInfo() {
    showToast(
      'Cascade filter backtest: 75 historical signals. 37 cascaded (+8.0%/73%WR at 7d). 38 never cascaded (-5.9%/29%WR at 7d). Filter = +14pp alpha vs unfiltered. See advanced section for details.',
      'info'
    );
  }

  async function fetchAndRenderShortCandidates() {
    try {
      const data = await fetchJSON(`${CGI_BIN}/api.py/signals/shorts`);
      const section = document.getElementById('short-candidates-section');
      const grid = document.getElementById('short-candidates-grid');
      const countEl = document.getElementById('short-count');
      if (!section || !grid) return;
      const shorts = data.shortCandidates || [];
      if (shorts.length === 0) {
        section.style.display = 'none';
        return;
      }
      section.style.display = '';
      if (countEl) countEl.textContent = `${shorts.length}`;
      grid.innerHTML = shorts.map(s => {
        const convColor = s.shortConviction === 'STRONG_SHORT' ? 'var(--color-bearish)' :
                          s.shortConviction === 'SHORT' ? '#ffc107' : 'var(--color-text-muted)';
        const reasons = s.signals.slice(0, 3).map(sig => `<li>${sig.detail}</li>`).join('');
        return `<div class="short-card" style="border-left:4px solid ${convColor};" data-ticker="${s.ticker}">
          <div class="short-top">
            <span class="short-ticker">${s.ticker}</span>
            <span class="short-conv-badge" style="background:${convColor};color:#000;">${s.shortConviction.replace('_', ' ')}</span>
          </div>
          <div class="short-meta">${s.sourceCount} bearish sources · strength ${s.totalStrength}</div>
          <ul class="short-reasons">${reasons}</ul>
        </div>`;
      }).join('');
      grid.querySelectorAll('.short-card').forEach(card => {
        card.addEventListener('click', () => openDetail(card.dataset.ticker));
      });
    } catch (e) {
      console.warn('Short candidates fetch failed:', e);
    }
  }

  async function fetchAndRenderCatalystCalendar() {
    try {
      const data = await fetchJSON(`${CGI_BIN}/api.py/catalysts/upcoming`);
      const section = document.getElementById('catalyst-calendar-section');
      const grid = document.getElementById('catalyst-grid');
      if (!section || !grid) return;
      const upcoming = (data.upcoming || []).slice(0, 10);
      if (upcoming.length === 0) {
        section.style.display = 'none';
        return;
      }
      section.style.display = '';
      grid.innerHTML = upcoming.map(c => {
        const days = c.daysTo;
        const urgencyColor = days <= 7 ? 'var(--color-bearish)' : days <= 21 ? '#ffc107' : 'var(--color-primary)';
        const impactBadge = {binary: 'BINARY', high: 'HIGH', medium: 'MEDIUM'}[c.impact] || c.impact;
        const impactBadgeColor = c.impact === 'binary' ? 'var(--color-bearish)' : c.impact === 'high' ? '#ffc107' : 'var(--color-text-muted)';
        return `<div class="catalyst-card" data-ticker="${c.ticker}">
          <div class="catalyst-row">
            <span class="catalyst-ticker">${c.ticker}</span>
            <span class="catalyst-badge" style="background:${impactBadgeColor};color:#000;">${impactBadge}</span>
            <span class="catalyst-days" style="color:${urgencyColor}">${days === 0 ? 'TODAY' : days === 1 ? '1 day' : days + ' days'}</span>
          </div>
          <div class="catalyst-event">${c.event}</div>
          <div class="catalyst-meta">${c.date} · ${c.type}</div>
        </div>`;
      }).join('');
      grid.querySelectorAll('.catalyst-card').forEach(card => {
        card.addEventListener('click', () => {
          if (card.dataset.ticker !== 'MARKET') openDetail(card.dataset.ticker);
        });
      });
    } catch (e) { console.warn('Catalyst fetch failed:', e); }
  }

  // Helper: compute staleness badge for a cached feed.
  // Returns {html: string, cls: 'fresh'|'aging'|'stale', minutes: N}
  function _stalenessBadge(cachedAt, freshMinutes = 30, staleMinutes = 180) {
    if (!cachedAt) return { html: '<span class="feed-badge feed-unknown" title="No timestamp">? time</span>', cls: 'unknown', minutes: null };
    const fetched = new Date(cachedAt);
    if (isNaN(fetched.getTime())) return { html: '<span class="feed-badge feed-unknown">? time</span>', cls: 'unknown', minutes: null };
    const mins = Math.floor((Date.now() - fetched.getTime()) / 60000);
    let cls, label, icon;
    if (mins < freshMinutes)       { cls = 'fresh';  icon = '🟢'; label = mins < 2 ? 'just now' : `${mins}m ago`; }
    else if (mins < staleMinutes)  { cls = 'aging';  icon = '🟡'; label = `${mins}m ago`; }
    else if (mins < 24 * 60)       { cls = 'stale';  icon = '🔴'; label = `${Math.floor(mins/60)}h ago — STALE`; }
    else                            { cls = 'dead';   icon = '⛔'; label = `${Math.floor(mins/1440)}d ago — FEED DEAD`; }
    return {
      html: `<span class="feed-badge feed-${cls}" title="Fetched ${fetched.toLocaleString()}">${icon} ${label}</span>`,
      cls, minutes: mins,
    };
  }

  async function fetchAndRenderLiveFeeds() {
    try {
      const [prs, finra, edgar] = await Promise.all([
        fetchJSON(`${CGI_BIN}/api.py/news/press-releases`).catch(() => ({items:[]})),
        fetchJSON(`${CGI_BIN}/api.py/market/dark-pool`).catch(() => ({items:[]})),
        fetchJSON(`${CGI_BIN}/api.py/edgar/realtime`).catch(() => ({filings:[]})),
      ]);

      // PRESS RELEASES
      const prEl = document.getElementById('press-release-panel');
      if (prEl) {
        const items = (prs.items || []).slice(0, 8);
        const prStale = _stalenessBadge(prs.cachedAt, 30, 180);  // fresh ≤30min, stale >3h
        let html = `<div class="lf-title">📰 Press Releases & News <span class="lf-source">Yahoo RSS · ${prs.tickersChecked || 0} tickers · ${prStale.html}</span></div>`;
        if (items.length === 0) {
          html += `<div class="lf-empty">No news items yet — refreshes every 15 min</div>`;
        } else {
          html += `<div class="lf-list">` + items.map(i => {
            const dateShort = (i.date || '').split(' ').slice(1, 4).join(' ');
            return `<a href="${i.url || '#'}" target="_blank" rel="noopener" class="lf-row">
              <span class="lf-ticker">${i.ticker}</span>
              <span class="lf-headline">${i.headline}</span>
              <span class="lf-date">${dateShort}</span>
            </a>`;
          }).join('') + `</div>`;
        }
        prEl.innerHTML = html;
      }

      // FINRA SHORT VOLUME
      const finraEl = document.getElementById('finra-short-panel');
      if (finraEl) {
        const items = (finra.items || []).slice(0, 10);
        const finraStale = _stalenessBadge(finra.cachedAt, 120, 48 * 60);  // FINRA publishes daily, allow 2h fresh, 2d stale
        let html = `<div class="lf-title">🏛 FINRA Short Volume <span class="lf-source">${finra.date || 'N/A'} · ${finraStale.html}</span></div>`;
        if (items.length === 0) {
          html += `<div class="lf-empty">No FINRA data for tracked tickers</div>`;
        } else {
          html += `<table class="lf-finra-table"><thead><tr><th>Ticker</th><th>Short %</th><th>vs Prior</th><th>Flag</th></tr></thead><tbody>`;
          items.forEach(i => {
            const shortColor = i.shortPct >= 60 ? 'var(--color-bearish)' : i.shortPct >= 40 ? '#ffc107' : 'var(--color-text)';
            const vsTxt = i.vsPriorDayPct !== null && i.vsPriorDayPct !== undefined ? `${i.vsPriorDayPct >= 0 ? '+' : ''}${i.vsPriorDayPct}%` : '—';
            const vsColor = (i.vsPriorDayPct || 0) > 50 ? 'var(--color-bearish)' : (i.vsPriorDayPct || 0) < -20 ? 'var(--color-bullish)' : '';
            const flagTxt = i.flag ? `<span class="lf-flag">${i.flag.replace(/_/g, ' ')}</span>` : '';
            html += `<tr data-ticker="${i.ticker}" class="lf-finra-row">
              <td class="lf-ticker">${i.ticker}</td>
              <td style="color:${shortColor};font-weight:700;">${i.shortPct}%</td>
              <td style="color:${vsColor};">${vsTxt}</td>
              <td>${flagTxt}</td>
            </tr>`;
          });
          html += `</tbody></table>`;
        }
        finraEl.innerHTML = html;
        finraEl.querySelectorAll('.lf-finra-row').forEach(row => {
          row.addEventListener('click', () => openDetail(row.dataset.ticker));
        });
      }

      // EDGAR REAL-TIME FILINGS
      const edgarEl = document.getElementById('edgar-realtime-panel');
      if (edgarEl) {
        const filings = (edgar.filings || []).slice(0, 10);
        const edgarStale = _stalenessBadge(edgar.cachedAt, 10, 60);  // 10min fresh, 1h stale (real-time feed)
        let html = `<div class="lf-title">📑 EDGAR Real-Time Filings <span class="lf-source">${edgar.tickersChecked || 0} tickers · ${edgarStale.html}</span></div>`;
        if (filings.length === 0) {
          html += `<div class="lf-empty">No recent filings</div>`;
        } else {
          html += `<div class="lf-list">` + filings.map(f => {
            const formShort = (f.form || '?').split(' ')[0];
            const formColor = formShort.includes('4') ? 'var(--color-bullish)' :
                              formShort.includes('13') ? '#e67e22' :
                              formShort.includes('8-K') ? '#ffc107' :
                              'var(--color-text-muted)';
            return `<a href="${f.url}" target="_blank" rel="noopener" class="lf-row">
              <span class="lf-ticker">${f.ticker}</span>
              <span class="lf-form" style="color:${formColor};">${formShort}</span>
              <span class="lf-headline">${(f.title || '').split(' - ').slice(1).join(' - ').substring(0, 50)}</span>
              <span class="lf-date">${(f.filedAt || '').substring(0, 10)}</span>
            </a>`;
          }).join('') + `</div>`;
        }
        edgarEl.innerHTML = html;
      }

      // Update "updated" indicator
      const statusEl = document.getElementById('live-feeds-updated');
      if (statusEl) {
        const now = new Date().toLocaleTimeString('en-US', {hour: '2-digit', minute: '2-digit'});
        statusEl.textContent = `Last updated ${now} · auto-refresh every 5 min`;
      }
    } catch (e) {
      console.warn('Live feeds fetch failed:', e);
    }
  }

  async function fetchAndRenderPortfolioMath() {
    try {
      const [conc, kelly] = await Promise.all([
        fetchJSON(`${CGI_BIN}/api.py/portfolio/concentration`),
        fetchJSON(`${CGI_BIN}/api.py/portfolio/kelly`),
      ]);
      const section = document.getElementById('portfolio-math-section');
      const concEl = document.getElementById('concentration-panel');
      const kellyEl = document.getElementById('kelly-panel');
      if (!section || !concEl || !kellyEl) return;

      if ((conc.positionCount || 0) === 0) {
        section.style.display = 'none';
        return;
      }
      section.style.display = '';

      // Concentration panel
      const warnings = conc.warnings || [];
      const byTheme = conc.concentration?.byTheme || {};
      let concHtml = `<div class="pm-card-title">Theme Concentration</div>`;
      if (warnings.length) {
        concHtml += warnings.map(w => `<div class="pm-warning pm-${w.level.toLowerCase()}">${w.level}: ${w.message}</div>`).join('');
      } else {
        concHtml += `<div class="pm-ok">✓ No concentration warnings</div>`;
      }
      concHtml += `<div class="pm-theme-list">`;
      Object.entries(byTheme).sort((a, b) => b[1].pct - a[1].pct).forEach(([theme, d]) => {
        const color = d.pct >= 50 ? 'var(--color-bearish)' : d.pct >= 40 ? '#ffc107' : 'var(--color-primary)';
        concHtml += `<div class="pm-theme-row">
          <span class="pm-theme-name">${theme}</span>
          <div class="pm-theme-bar-wrapper"><div class="pm-theme-bar" style="width:${Math.min(100, d.pct)}%;background:${color}"></div></div>
          <span class="pm-theme-pct" style="color:${color}">${d.pct}%</span>
        </div>`;
      });
      concHtml += `</div>`;
      concEl.innerHTML = concHtml;

      // Kelly panel
      let kellyHtml = `<div class="pm-card-title">Kelly-Optimal Sizing</div>`;
      if (kelly.status === 'insufficient_data') {
        kellyHtml += `<div class="pm-placeholder">${kelly.message}</div>`;
      } else {
        const tiers = Object.entries(kelly.byTier || {});
        if (tiers.length === 0) {
          kellyHtml += `<div class="pm-placeholder">Not enough per-tier data yet</div>`;
        } else {
          kellyHtml += `<table class="pm-kelly-table"><thead><tr><th>Tier</th><th>n</th><th>WR</th><th>R:R</th><th>¼-Kelly</th></tr></thead><tbody>`;
          tiers.forEach(([tier, d]) => {
            if (d.status === 'too_few_trades') {
              kellyHtml += `<tr><td>${tier}</td><td>${d.n}</td><td colspan="3" style="color:var(--color-text-muted);">need 3+</td></tr>`;
              return;
            }
            const kellyColor = d.quarterKelly <= 0 ? 'var(--color-bearish)' : d.quarterKelly >= 15 ? 'var(--color-bullish)' : 'var(--color-text)';
            kellyHtml += `<tr><td>${tier}</td><td>${d.n}</td><td>${d.winRate}%</td><td>${d.rewardRisk || '—'}</td><td style="color:${kellyColor};font-weight:700;">${d.quarterKelly}%</td></tr>`;
          });
          kellyHtml += `</tbody></table>`;
          kellyHtml += `<div class="pm-kelly-note">${kelly.note}</div>`;
        }
      }
      kellyEl.innerHTML = kellyHtml;
    } catch (e) { console.warn('Portfolio math fetch failed:', e); }
  }


  async function renderTodaysPicks() {
    const grid = document.getElementById('todays-picks-grid');
    const countEl = document.getElementById('todays-picks-count');
    if (!grid) return;

    // Use the SAME convergenceData the rest of the app uses — no separate filter logic
    let picks = [...(convergenceData || [])].filter(c => c.sourceCount >= 2 && c.direction === 'bullish');

    // Apply the same Alpha Focus filter as the other sections (now simplified: just cap-tier, no well-known list)
    if (smallCapFocusMode) {
      picks = picks.filter(c => c.capTier !== 'mega' && c.capTier !== 'large');
    }

    // Enrich each pick with tier + reasoning + counter-thesis
    picks = picks.map(p => {
      const tier = _pickConvictionTier(p);
      return { ...p, _tier: tier, _rationale: _pickPlainEnglish(p), _counter: _pickCounterThesis(p) };
    });

    // Sort: conviction priority first, then by score
    picks.sort((a, b) => a._tier.priority - b._tier.priority || b.score - a.score);

    // v15: Progressive disclosure (Zhuo) — show top 3 by default
    const DEFAULT_VISIBLE = 3;
    const expanded = grid.dataset.expanded === 'true';
    const maxPicks = Math.min(picks.length, 10);
    const visible = expanded ? maxPicks : DEFAULT_VISIBLE;
    const top = picks.slice(0, visible);
    const hiddenCount = maxPicks - visible;

    if (countEl) countEl.textContent = picks.length ? `Showing ${top.length} of ${maxPicks}` : '';

    if (picks.length === 0) {
      grid.innerHTML = '<div class="picks-empty">No picks meet the threshold today. Either raw signals are sparse or filters (Alpha Focus) are excluding candidates. Try toggling Alpha Focus in the header.</div>';
      return;
    }

    // --- Enrich picks with "post-signal price run-up" + price history for sparklines ---
    await Promise.all(top.map(async (p) => {
      try {
        const signalDates = (p.signals || []).map(s => s.date).filter(Boolean).sort();
        if (signalDates.length === 0) return;
        const earliestSignal = signalDates[0];
        const DAY_MS = 24 * 60 * 60 * 1000;
        const daysSince = Math.max(0, Math.round((Date.now() - new Date(earliestSignal).getTime()) / DAY_MS));
        const daysSpan = Math.max(30, daysSince + 5);
        const res = await fetchJSON(`${CGI_BIN}/api.py/prices/${p.ticker}?days=${daysSpan}`);
        if (!res || !res.history || res.history.length === 0) return;
        // Find price on or after earliestSignal
        let signalPrice = null, signalIdx = null;
        for (let i = 0; i < res.history.length; i++) {
          if (res.history[i].date >= earliestSignal) { signalPrice = res.history[i].close; signalIdx = i; break; }
        }
        if (!signalPrice) return;
        const currentPrice = res.history[res.history.length - 1].close;
        const runUpPct = ((currentPrice - signalPrice) / signalPrice) * 100;
        p._runUpPct = runUpPct;
        p._signalPrice = signalPrice;
        p._currentPrice = currentPrice;
        p._daysSinceSignal = daysSince;
        p._priceHistory = res.history;    // keep full history for sparkline
        p._signalIdx = signalIdx;
      } catch (e) {
        // Silent fail — card will just render without run-up data
      }
    }));

    grid.innerHTML = top.map(p => {
      const tier = p._tier;
      const capLabel = { mega: 'Mega', large: 'Large', mid: 'Mid', small: 'Small', unknown: 'OTC' }[p.capTier] || p.capTier;
      const sourceChips = (p.sources || []).map(s => {
        const labels = { insider: 'Insider', edgar: 'Insider', congress: 'Congress', activist: 'Activist', institutional: 'Institutional', prediction: 'Market', short_interest: 'Short Int.', political: 'Policy', supply_chain: 'Supply', uoa: 'UOA', social_velocity: 'Social' };
        const spec = (p.specBySource || {})[s];
        // v14: mark low-specificity sources with a tilde (~) prefix
        const isDirect = spec !== undefined && spec >= 0.85;
        const isBroadcast = spec !== undefined && spec < 0.6;
        const cls = `pick-source-chip ${s}` + (isDirect ? ' spec-direct' : '') + (isBroadcast ? ' spec-broadcast' : '');
        const title = spec !== undefined ? `Specificity to ${p.ticker}: ${Math.round(spec * 100)}%` : '';
        const prefix = isDirect ? '●' : isBroadcast ? '○' : '';
        return `<span class="${cls}" title="${title}">${prefix}${prefix ? ' ' : ''}${labels[s] || s}</span>`;
      }).join('');

      // Post-signal run-up banner — SNIPER-TIGHTENED: >10% = gone, >5% = partially consumed
      let runUpBanner = '';
      if (p._runUpPct !== undefined) {
        const r = p._runUpPct;
        let color = 'var(--color-bullish)', emoji = '✓', label = 'Fresh — move not yet consumed';
        if (r >= 15)       { color = 'var(--color-bearish)'; emoji = '🚫'; label = 'Already ran — alpha consumed'; }
        else if (r >= 10)  { color = 'var(--color-bearish)'; emoji = '⚠';  label = 'Most of the move already priced in'; }
        else if (r >= 5)   { color = '#ffc107';              emoji = '⚠';  label = 'Partial move consumed — late entry'; }
        else if (r >= 2)   { color = '#ffc107';              emoji = '·';  label = 'Early move starting'; }
        else if (r <= -5)  { color = 'var(--color-bullish)'; emoji = '↓';  label = 'Dipped post-signal — entry window open'; }
        const sign = r >= 0 ? '+' : '';
        runUpBanner = `
          <div class="pick-runup" style="color:${color};">
            <span class="pick-runup-emoji">${emoji}</span>
            <span class="pick-runup-pct">${sign}${r.toFixed(1)}%</span>
            <span class="pick-runup-label">${label} — since signal ${p._daysSinceSignal}d ago</span>
          </div>
        `;
      }

      return `
        <div class="pick-card" style="border-left:4px solid ${tier.color};" data-ticker="${p.ticker}" role="button" tabindex="0">
          <div class="pick-top">
            <div class="pick-ticker-block">
              <span class="pick-ticker">${p.ticker}</span>
              <span class="pick-cap-tag">${capLabel}-cap</span>
            </div>
            <span class="pick-tier-badge" style="background:${tier.color};color:#000;">${tier.label}</span>
          </div>
          <div class="pick-company">${p.company}</div>
          ${p._priceHistory ? `<div class="pick-sparkline-row"><div class="pick-sparkline">${_sparkline(p._priceHistory, p._signalIdx)}</div><div class="pick-sparkline-axis"><span>${p._daysSinceSignal}d ago</span><span>$${p._currentPrice?.toFixed(2)}</span></div></div>` : ''}
          ${runUpBanner}
          <div class="pick-rationale">${p._rationale}</div>
          <div class="pick-counter" title="Counter-thesis (Kahneman): why this might be wrong"><span class="pick-counter-label">⚖ Counter:</span> ${p._counter}</div>
          <div class="pick-sources">${sourceChips}</div>
          <div class="pick-meta">
            <span title="Nominal count (may include broadcast events)">${p.sourceCount} src</span>
            <span>·</span>
            <span title="Specificity-weighted effective source count (1.0 = direct signal on this ticker, <1.0 = broadcast event diluted across N tickers)" style="color:var(--color-primary);">${(p.effectiveSourceCount || p.sourceCount).toFixed(1)} eff</span>
            <span>·</span>
            <span title="Direct signals — company-specific actions like Form 4, 13D, Congress trade" style="${p.directSourceCount >= 2 ? 'color:var(--color-bullish);font-weight:600;' : p.directSourceCount === 0 ? 'color:var(--color-bearish);' : ''}">${p.directSourceCount || 0} direct</span>
            <span>·</span>
            <span>Score ${p.score?.toFixed(1)}</span>
            <span>·</span>
            <span style="color:var(--color-text-muted);">${tier.reason}</span>
          </div>
        </div>
      `;
    }).join('') + (hiddenCount > 0 || expanded ? `
      <div class="picks-show-more-row">
        <button class="picks-show-more-btn" data-action="${expanded ? 'collapse' : 'expand'}">
          ${expanded ? 'Show less' : `Show ${hiddenCount} more →`}
        </button>
      </div>
    ` : '');

    // v15: Click to EXPAND inline (Zhuo). "See full detail" button opens the full detail page.
    // Delegate clicks on expanded-content buttons + full-detail links
    grid.addEventListener('click', (e) => {
      const fullLink = e.target.closest('.pick-exp-full-link');
      if (fullLink) {
        e.preventDefault();
        e.stopPropagation();
        openDetail(fullLink.dataset.ticker);
        return;
      }
      const tradeBtn = e.target.closest('.pick-exp-trade-btn');
      if (tradeBtn) {
        e.stopPropagation();
        _quickEnterFromCascade(tradeBtn.dataset.ticker);
      }
    });
    grid.querySelectorAll('.pick-card').forEach(card => {
      card.addEventListener('click', (e) => {
        // Ignore clicks on links/buttons inside the card
        if (e.target.closest('a, button')) return;
        // Toggle expanded state
        const expanded = card.dataset.expanded === 'true';
        card.dataset.expanded = expanded ? 'false' : 'true';
        const pickData = top.find(p => p.ticker === card.dataset.ticker);
        if (!pickData) return;
        // Inject inline expansion content if expanding
        let inner = card.querySelector('.pick-expanded');
        if (!expanded) {
          if (!inner) {
            inner = document.createElement('div');
            inner.className = 'pick-expanded';
            inner.innerHTML = _buildPickExpandedHtml(pickData);
            card.appendChild(inner);
          } else {
            inner.style.display = '';
          }
          card.classList.add('pick-card-expanded');
        } else {
          if (inner) inner.style.display = 'none';
          card.classList.remove('pick-card-expanded');
        }
      });
    });
    // Show more/less toggle
    const moreBtn = grid.querySelector('.picks-show-more-btn');
    if (moreBtn) {
      moreBtn.addEventListener('click', () => {
        grid.dataset.expanded = (moreBtn.dataset.action === 'expand') ? 'true' : 'false';
        renderTodaysPicks();
      });
    }
  }

  function _buildPickExpandedHtml(p) {
    // Group signals by source for a clean inline display
    const bySource = {};
    (p.signals || []).forEach(s => {
      if (!bySource[s.source]) bySource[s.source] = [];
      bySource[s.source].push(s);
    });
    const sourceLabels = {
      insider: 'Insider', edgar: 'Insider (EDGAR)', congress: 'Congress',
      activist: 'Activist', institutional: 'Institutional', prediction: 'Prediction Market',
      short_interest: 'Short Interest', political: 'Policy/Regulatory',
      supply_chain: 'Supply Chain', uoa: 'Unusual Options', social_velocity: 'Social Velocity',
    };

    let sigHtml = '';
    Object.entries(bySource).forEach(([src, sigs]) => {
      sigHtml += `<div class="pick-exp-src-group">
        <div class="pick-exp-src-label">${sourceLabels[src] || src} <span class="pick-exp-src-count">(${sigs.length})</span></div>
        ${sigs.slice(0, 3).map(s => `<div class="pick-exp-signal"><span class="pick-exp-date">${s.date || '—'}</span><span class="pick-exp-detail">${s.detail || (s.event || 'signal')}</span></div>`).join('')}
      </div>`;
    });

    return `
      <div class="pick-exp-header">
        <span class="pick-exp-score">Score ${p.score?.toFixed(1)} · ${p.effectiveSourceCount?.toFixed(1) || p.sourceCount} effective / ${p.directSourceCount || 0} direct</span>
        <a href="#" class="pick-exp-full-link" data-ticker="${p.ticker}">View full detail →</a>
      </div>
      <div class="pick-exp-signals">${sigHtml}</div>
      <div class="pick-exp-actions">
        <button class="pick-exp-trade-btn" data-ticker="${p.ticker}">💰 Paper Trade ${p.ticker}</button>
      </div>
    `;
  }


  // =============================================
  // RENDER: STATS BAR
  // =============================================

  function renderStatsBar() {
    const container = document.getElementById('stats-bar');
    if (!container) return;

    const totalSignals = (ACTIVE_DATA.insiderTrades || []).length +
      (ACTIVE_DATA.congressionalTrades || []).length +
      (ACTIVE_DATA.predictionMarketSignals || []).length +
      (ACTIVE_DATA.activistFilings || []).length +
      (ACTIVE_DATA.institutionalHoldings || []).length +
      (ACTIVE_DATA.shortInterest || []).length;

    const convergentTickers = convergenceData.filter(c => c.sourceCount >= 2).length;
    const anomalyCount = generateBriefing(ACTIVE_DATA).anomalies.filter(a => a.type !== 'routine').length;

    const bullishCount = convergenceData.filter(c => c.direction === 'bullish').length;
    const bearishCount = convergenceData.filter(c => c.direction === 'bearish').length;
    const totalDir = bullishCount + bearishCount || 1;
    const bullishPct = Math.round((bullishCount / totalDir) * 100);

    container.innerHTML = `
      <div class="stat-card" role="button" tabindex="0" data-stat="total">
        <span class="stat-label">Total Signals</span>
        <span class="stat-value">${totalSignals}</span>
        <span class="stat-sub">across 6 sources</span>
      </div>
      <div class="stat-card" role="button" tabindex="0" data-stat="convergences">
        <span class="stat-label">Convergences</span>
        <span class="stat-value">${convergentTickers}</span>
        <span class="stat-sub">2+ sources aligned</span>
      </div>
      <div class="stat-card" role="button" tabindex="0" data-stat="anomalies">
        <span class="stat-label">Anomalies</span>
        <span class="stat-value">${anomalyCount}</span>
        <span class="stat-sub">flagged patterns</span>
      </div>
      <div class="stat-card" role="button" tabindex="0" data-stat="bias">
        <span class="stat-label">Bull / Bear</span>
        <span class="stat-value">${bullishCount} / ${bearishCount}</span>
        <div class="stat-ratio-bar"><div class="stat-ratio-fill" style="width: ${bullishPct}%"></div></div>
      </div>
    `;
  }


  // =============================================
  // RENDER: TRADE SIGNALS PANEL
  // =============================================

  let tradeSignalsData = null;

  async function fetchTradeSignals() {
    try {
      // POST live convergence data so server enriches with prices, not stale log
      const liveSignals = convergenceData
        .filter(c => c.sourceCount >= 2)
        .map(c => {
          const ss = smartScoreData?.[c.ticker] || {};
          return {
            ticker: c.ticker,
            smartScore: ss.smartScore || c.score,
            score: c.score,
            direction: c.direction,
            sourceCount: c.sourceCount,
            sources: c.sources,
            capTier: ss.capTier || c.capTier || 'unknown',
            conviction: ss.convictionLabel || c.conviction || 'standard',
            convictionScore: ss.convictionMult || c.srcQualityMult || 1.0,
            rawSmartScore: ss.rawSmartScore || 0,
          };
        });

      const data = await fetchJSON(`${CGI_BIN}/api.py/trade-signals`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ signals: liveSignals }),
      });
      if (data && Array.isArray(data)) {
        tradeSignalsData = data;
        renderTradeSignals();
      }
    } catch (e) {
      console.warn('Failed to fetch trade signals:', e);
    }
  }

  function renderTradeSignals() {
    const grid = document.getElementById('trade-signals-grid');
    const countEl = document.getElementById('trade-signals-count');
    if (!grid) return;

    if (!tradeSignalsData || tradeSignalsData.length === 0) {
      grid.innerHTML = '<div style="color:var(--color-text-muted);padding:var(--space-4);font-family:var(--font-mono);font-size:12px;">No actionable trade signals currently meet threshold criteria.</div>';
      if (countEl) countEl.textContent = '0 signals';
      return;
    }

    const passing = tradeSignalsData.filter(s => s.passesFilter);
    const filtered = tradeSignalsData.filter(s => !s.passesFilter);
    if (countEl) countEl.textContent = `${passing.length} actionable · ${filtered.length} filtered`;

    grid.innerHTML = [...passing, ...filtered].map(sig => {
      const isFiltered = !sig.passesFilter;
      const statusClass = sig.status.toLowerCase();
      const ez = sig.entryZone || {};
      const lv = sig.levels || {};
      const sz = sig.sizing || {};

      // Movement color
      const movePct = ez.pctMoved || 0;
      const moveColor = Math.abs(movePct) < 5 ? 'var(--color-bullish)' :
                         Math.abs(movePct) < 10 ? '#b8860b' : 'var(--color-bearish)';
      const moveSign = movePct >= 0 ? '+' : '';

      // Score bar color
      const scoreNorm = Math.min(sig.score / 10, 1);
      const scoreColor = scoreNorm >= 0.7 ? 'var(--color-bullish)' :
                          scoreNorm >= 0.5 ? '#b8860b' : 'var(--color-bearish)';

      // R:R display
      const rrClass = lv.riskRewardRatio >= 1.5 ? 'color:var(--color-bullish);font-weight:700' : '';

      // Source tags
      const sourceTags = (sig.sources || []).map(src => {
        return `<span class="signal-tag ${src}">${src}</span>`;
      }).join('');

      return `
        <div class="trade-signal-card${isFiltered ? ' filtered' : ''}">
          <div class="trade-signal-header">
            <div>
              <span class="trade-signal-ticker">${sig.ticker}</span>
              <span style="color:var(--color-text-muted);font-size:10px;margin-left:6px;">${sig.direction === 'bullish' ? '\u2191' : sig.direction === 'bearish' ? '\u2193' : '\u25C7'}</span>
            </div>
            <div style="display:flex;align-items:center;gap:6px;">
              <span class="trade-signal-status ${statusClass}">${sig.status}</span>
              <span style="font-weight:700;font-size:14px;">${sig.score.toFixed(1)}</span>
            </div>
          </div>
          <div class="trade-signal-conviction">${sig.conviction} · ${sig.sourceCount} sources · ${sig.signalAge}d old</div>
          <div class="trade-signal-score-bar">
            <div class="trade-signal-score-fill" style="width:${scoreNorm * 100}%;background:${scoreColor};"></div>
          </div>

          <div class="trade-signal-levels">
            <span class="label">Entry</span>
            <span class="value">$${lv.entry?.toFixed(2)} <span style="color:${moveColor};font-size:10px;">(${moveSign}${movePct.toFixed(1)}%)</span></span>
            <span class="label">Stop</span>
            <span class="value" style="color:var(--color-bearish);">$${lv.stopLoss?.toFixed(2)} (${lv.stopPct}%)</span>
            <span class="label">Target</span>
            <span class="value" style="color:var(--color-bullish);">$${lv.takeProfit?.toFixed(2)} (+${lv.targetPct}%)</span>
            <span class="label">R:R</span>
            <span class="value" style="${rrClass}">${lv.riskRewardRatio}x</span>
          </div>

          <div class="trade-signal-sizing">
            Size: ${sz.positionPct}% · $${(sz.dollarAmount || 0).toLocaleString()} · ${sz.shares} shares
          </div>

          <div class="trade-signal-sources">${sourceTags}</div>

          ${isFiltered ? `<div class="trade-signal-filter-reason">\u26A0 ${sig.filterReason}</div>` : ''}
          ${!isFiltered ? `<button class="btn-paper-trade" onclick="window._paperEnter('${sig.ticker}','${sig.direction}',${sig.score},'${sig.conviction}','${(sig.sources||[]).join(',')}',${lv.entry},${sz.shares},${sz.positionPct})">Paper Trade \u2192 ${sz.shares} shares @ $${lv.entry?.toFixed(2)}</button>` : ''}
        </div>
      `;
    }).join('');
  }


  // =============================================
  // PAPER TRADING
  // =============================================

  // Expose paper trade entry to global scope for onclick handlers
  window._paperEnter = async function(ticker, direction, score, conviction, sourcesCsv, entryPrice, shares, positionPct) {
    try {
      const sources = typeof sourcesCsv === 'string' ? sourcesCsv.split(',').filter(Boolean) : sourcesCsv;
      const res = await fetchJSON(`${CGI_BIN}/api.py/paper/enter`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticker, direction, score, conviction, sources, entryPrice, shares, positionPct }),
      });
      if (res && res.error) {
        showToast(res.error, 'error');
      } else if (res && res.status === 'ok') {
        showToast(`Paper trade: ENTERED ${shares} shares of ${ticker} @ $${entryPrice.toFixed(2)}`, 'success');
        fetchPaperPortfolio();
        fetchPerformanceReport();
        fetchHoldingsMonitor();
        fetchAndRenderPortfolioMath();
      }
    } catch (e) {
      showToast('Paper trade failed: ' + e.message, 'error');
    }
  };

  window._paperExit = async function(positionId) {
    try {
      const res = await fetchJSON(`${CGI_BIN}/api.py/paper/exit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ positionId, reason: 'manual' }),
      });
      if (res && res.error) {
        showToast(res.error, 'error');
      } else if (res && res.status === 'ok') {
        const alphaMsg = res.alphaPct !== null && res.alphaPct !== undefined
          ? ` | Alpha: ${res.alphaPct >= 0 ? '+' : ''}${res.alphaPct}pp vs SPY`
          : '';
        showToast(`Paper trade: CLOSED ${res.trade?.ticker} | ${res.returnPct >= 0 ? '+' : ''}${res.returnPct}%${alphaMsg} | P&L: $${res.pnl}`, res.pnl >= 0 ? 'success' : 'error');
        fetchPaperPortfolio();
        fetchPerformanceReport();
        fetchHoldingsMonitor();
        fetchAndRenderPortfolioMath();
      }
    } catch (e) {
      showToast('Exit failed: ' + e.message, 'error');
    }
  };

  async function fetchPaperPortfolio() {
    try {
      const data = await fetchJSON(`${CGI_BIN}/api.py/paper/portfolio`);
      if (data && data.summary) {
        renderPaperPortfolio(data);
      } else {
        renderPaperPortfolio({ summary: { totalEquity: 1000, cash: 1000, totalReturn: 0, realizedPnl: 0, unrealizedPnl: 0, openPositions: 0, closedTrades: 0, winRate: 0 }, positions: [], closedTrades: [] });
      }
      // Also check backups — if portfolio is empty BUT backups exist, show a restore prompt
      await checkForBackupRestore(data);
    } catch (e) {
      console.warn('Paper portfolio fetch failed:', e);
      renderPaperPortfolio({ summary: { totalEquity: 1000, cash: 1000, totalReturn: 0, realizedPnl: 0, unrealizedPnl: 0, openPositions: 0, closedTrades: 0, winRate: 0 }, positions: [], closedTrades: [] });
    }
  }

  async function checkForBackupRestore(portfolio) {
    // Only show prompt if portfolio looks like a fresh reset (no positions, no closed trades)
    // AND there are backups with open positions available
    const s = (portfolio && portfolio.summary) || {};
    const isEmpty = (s.openPositions || 0) === 0 && (s.closedTrades || 0) === 0;
    if (!isEmpty) {
      // Hide any previously-shown banner
      const existing = document.getElementById('backup-restore-banner');
      if (existing) existing.remove();
      return;
    }
    try {
      const res = await fetchJSON(`${CGI_BIN}/api.py/paper/backups`);
      const backups = (res && res.backups) || [];
      // Find the most recent backup with non-empty open positions
      const restorable = backups.find(b => (b.openPositions || []).length > 0);
      if (!restorable) return;
      _renderBackupRestoreBanner(restorable);
    } catch (e) {
      // Silent fail
    }
  }

  function _renderBackupRestoreBanner(backup) {
    const section = document.getElementById('paper-portfolio-section');
    if (!section) return;
    // Remove any existing banner
    const existing = document.getElementById('backup-restore-banner');
    if (existing) existing.remove();

    const banner = document.createElement('div');
    banner.id = 'backup-restore-banner';
    banner.className = 'backup-restore-banner';
    const posList = backup.openPositions.map(p => `${p.ticker} (${p.shares}sh @ $${p.entryPrice?.toFixed(2)})`).join(', ');
    banner.innerHTML = `
      <div class="brb-content">
        <div class="brb-title">⚠ Previous portfolio detected — not restored</div>
        <div class="brb-detail">
          Backup from <strong>${new Date(backup.mtime).toLocaleString()}</strong>
          has <strong>${backup.openPositions.length} open position${backup.openPositions.length === 1 ? '' : 's'}</strong>:
          <em>${posList}</em>
        </div>
      </div>
      <div class="brb-actions">
        <button class="btn-brb-restore" id="btn-brb-restore" data-filename="${backup.filename}">Restore</button>
        <button class="btn-brb-dismiss" id="btn-brb-dismiss">Ignore</button>
      </div>
    `;
    section.insertBefore(banner, section.firstChild.nextSibling);

    document.getElementById('btn-brb-restore').addEventListener('click', async () => {
      try {
        await fetchJSON(`${CGI_BIN}/api.py/paper/restore`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filename: backup.filename }),
        });
        showToast('Portfolio restored from backup', 'success');
        banner.remove();
        await fetchPaperPortfolio();
        await fetchHoldingsMonitor();
        await fetchPerformanceReport();
      } catch (e) {
        showToast('Restore failed: ' + e.message, 'error');
      }
    });
    document.getElementById('btn-brb-dismiss').addEventListener('click', () => banner.remove());
  }

  function renderPaperPortfolio(data) {
    const section = document.getElementById('paper-portfolio-section');
    const statsEl = document.getElementById('paper-portfolio-stats');
    const posEl = document.getElementById('paper-portfolio-positions');
    const closedEl = document.getElementById('paper-portfolio-closed');
    const hintEl = document.getElementById('paper-portfolio-hint');
    if (!section || !statsEl || !posEl) return;

    const s = data.summary || {};
    const positions = data.positions || [];
    const closed = data.closedTrades || [];

    // Always visible
    section.style.display = '';

    if (hintEl) hintEl.textContent = `${s.openPositions || 0} open · ${s.closedTrades || 0} closed`;

    const retClass = (s.totalReturn || 0) >= 0 ? 'bullish' : 'bearish';
    const unrealClass = (s.unrealizedPnl || 0) >= 0 ? 'bullish' : 'bearish';
    const realClass = (s.realizedPnl || 0) >= 0 ? 'bullish' : 'bearish';
    const wrClass = (s.winRate || 0) >= 55 ? 'bullish' : (s.winRate || 0) < 45 && s.closedTrades > 0 ? 'bearish' : '';

    const fmtSigned$ = v => (v >= 0 ? '+' : '−') + '$' + Math.abs(v || 0).toFixed(2);
    const fmt$ = v => '$' + (v || 0).toFixed(2);
    const fmtShares = n => n >= 1 ? (Number.isInteger(n) ? n.toString() : n.toFixed(2)) : n.toFixed(4);

    statsEl.innerHTML = `
      <div class="paper-stat"><div class="stat-value">${fmt$(s.totalEquity)}</div><div class="stat-label">Total Equity</div></div>
      <div class="paper-stat"><div class="stat-value ${retClass}">${(s.totalReturn || 0) >= 0 ? '+' : ''}${s.totalReturn || 0}%</div><div class="stat-label">Total Return</div></div>
      <div class="paper-stat"><div class="stat-value ${unrealClass}">${fmtSigned$(s.unrealizedPnl)}</div><div class="stat-label">Unrealized P&L</div></div>
      <div class="paper-stat"><div class="stat-value ${realClass}">${fmtSigned$(s.realizedPnl)}</div><div class="stat-label">Realized P&L</div></div>
      <div class="paper-stat"><div class="stat-value">${fmt$(s.cash)}</div><div class="stat-label">Cash</div></div>
      <div class="paper-stat"><div class="stat-value">${s.openPositions || 0}</div><div class="stat-label">Open</div></div>
      <div class="paper-stat"><div class="stat-value ${wrClass}">${s.closedTrades > 0 ? (s.winRate || 0) + '%' : '—'}</div><div class="stat-label">Win Rate</div></div>
      <div class="paper-stat"><div class="stat-value">${s.closedTrades || 0}</div><div class="stat-label">Closed</div></div>
    `;

    // Open positions
    if (positions.length === 0) {
      posEl.innerHTML = '<div class="paper-empty-hint">No open positions. Click <strong>+ Add Trade</strong> above to enter your first trade, or paper-trade a signal from the Active Trade Signals section below.</div>';
    } else {
      posEl.innerHTML = '<div class="paper-positions-grid">' + positions.map(p => {
        const pnlClass = (p.unrealizedPnl || 0) >= 0 ? 'bullish' : 'bearish';
        const stopDist = p.entryPrice && p.currentPrice ? ((p.stopLoss - p.currentPrice) / p.currentPrice * 100).toFixed(1) : '?';
        const targetDist = p.entryPrice && p.currentPrice ? ((p.takeProfit - p.currentPrice) / p.currentPrice * 100).toFixed(1) : '?';
        return `
          <div class="paper-position-card">
            <div class="pos-header">
              <span class="pos-ticker">${p.ticker}${p.direction === 'bearish' ? ' <span style="color:var(--color-bearish);font-size:10px;">SHORT</span>' : ''}</span>
              <span class="pos-pnl ${pnlClass}">${(p.unrealizedPnl || 0) >= 0 ? '+' : ''}$${Math.abs(p.unrealizedPnl || 0).toFixed(2)} (${(p.unrealizedPct || 0) >= 0 ? '+' : ''}${(p.unrealizedPct || 0)}%)</span>
            </div>
            <div style="color:var(--color-text-muted);font-size:11px;line-height:1.7;">
              <div>${fmtShares(p.shares)} shares @ $${p.entryPrice?.toFixed(2)} \u2192 $${(p.currentPrice || p.entryPrice)?.toFixed(2)}</div>
              <div>Stop: $${p.stopLoss?.toFixed(2)} (${stopDist}%) · Target: $${p.takeProfit?.toFixed(2)} (+${targetDist}%)</div>
              <div style="color:${p.stopHit ? 'var(--color-bearish)' : p.targetHit ? 'var(--color-bullish)' : 'var(--color-text-muted)'};">
                ${p.stopHit ? '\u26A0 STOP HIT \u2014 consider exiting' : p.targetHit ? '\u2705 TARGET HIT \u2014 consider taking profit' : `Entered ${p.entryDate}${p.conviction ? ' · ' + p.conviction : ''}`}
              </div>
            </div>
            <button class="btn-paper-exit" onclick="window._paperExit('${p.id}')">Close Position</button>
          </div>
        `;
      }).join('') + '</div>';
    }

    // Closed trades table
    if (closedEl) {
      if (closed.length === 0) {
        closedEl.innerHTML = '';
      } else {
        const sorted = [...closed].sort((a, b) => (b.exitDate || '').localeCompare(a.exitDate || ''));
        closedEl.innerHTML = `
          <div class="paper-closed-header">
            <span>Closed Trades</span>
            <span style="color:var(--color-text-muted);font-size:10px;">Most recent first</span>
          </div>
          <div class="backtest-chart-card" style="max-width:100%;overflow-x:auto;padding:var(--space-2);">
            <table class="data-table paper-closed-table">
              <thead><tr>
                <th>Ticker</th><th>Entry</th><th>Exit</th><th>Days</th>
                <th>Entry $</th><th>Exit $</th><th>Shares</th>
                <th>Return</th><th>P&L</th><th>Reason</th>
              </tr></thead>
              <tbody>${sorted.map(t => {
                const retC = (t.returnPct || 0) >= 0 ? 'bullish' : 'bearish';
                const pnlC = (t.pnl || 0) >= 0 ? 'bullish' : 'bearish';
                return `<tr>
                  <td style="font-weight:700;font-family:var(--font-mono);">${t.ticker}${t.direction === 'bearish' ? ' <span style="color:var(--color-bearish);font-size:9px;">S</span>' : ''}</td>
                  <td style="font-size:11px;">${t.entryDate}</td>
                  <td style="font-size:11px;">${t.exitDate}</td>
                  <td>${t.daysHeld || 0}</td>
                  <td>$${t.entryPrice?.toFixed(2)}</td>
                  <td>$${t.exitPrice?.toFixed(2)}</td>
                  <td>${fmtShares(t.shares || 0)}</td>
                  <td class="${retC}" style="font-weight:600;">${(t.returnPct || 0) >= 0 ? '+' : ''}${t.returnPct}%</td>
                  <td class="${pnlC}" style="font-weight:600;">${(t.pnl || 0) >= 0 ? '+' : ''}$${Math.abs(t.pnl || 0).toFixed(2)}</td>
                  <td style="font-size:11px;color:var(--color-text-muted);">${t.exitReason || 'manual'}</td>
                </tr>`;
              }).join('')}</tbody>
            </table>
          </div>
        `;
      }
    }
  }

  // =============================================
  // PAPER PORTFOLIO — MANUAL TRADE ENTRY
  // =============================================

  function wirePaperPortfolioControls() {
    const addBtn = document.getElementById('btn-paper-add');
    const resetBtn = document.getElementById('btn-paper-reset');
    const form = document.getElementById('paper-entry-form');
    const cancelBtn = document.getElementById('btn-entry-cancel');
    const fetchBtn = document.getElementById('btn-entry-fetch');
    const submitBtn = document.getElementById('btn-entry-submit');

    if (!addBtn || addBtn._wired) return;
    addBtn._wired = true;

    addBtn.addEventListener('click', () => {
      if (!form) return;
      const visible = form.style.display !== 'none';
      form.style.display = visible ? 'none' : '';
      if (!visible) {
        const t = document.getElementById('entry-ticker');
        if (t) setTimeout(() => t.focus(), 50);
      }
    });

    if (cancelBtn) cancelBtn.addEventListener('click', () => {
      if (form) form.style.display = 'none';
      _clearEntryForm();
    });

    if (fetchBtn) fetchBtn.addEventListener('click', async () => {
      const ticker = (document.getElementById('entry-ticker').value || '').trim().toUpperCase();
      if (!ticker) { showToast('Enter a ticker first', 'warning'); return; }
      fetchBtn.disabled = true; fetchBtn.textContent = 'Fetching...';
      try {
        const px = await fetchJSON(`${CGI_BIN}/api.py/price/${ticker}`);
        if (px && px.price) {
          document.getElementById('entry-price').value = px.price.toFixed(2);
          _autoFillStopTarget(px.price);
          document.getElementById('entry-form-hint').textContent = `Live price for ${ticker}: $${px.price.toFixed(2)} (${px.date || 'recent close'})`;
        } else {
          showToast(`No price data for ${ticker}`, 'warning');
        }
      } catch (e) {
        showToast('Price fetch failed: ' + e.message, 'error');
      } finally {
        fetchBtn.disabled = false; fetchBtn.textContent = 'Get Live Price';
      }
    });

    // Auto-fill stop/target when price or conviction changes
    const priceInput = document.getElementById('entry-price');
    const convInput = document.getElementById('entry-conviction');
    const dirInput = document.getElementById('entry-direction');
    [priceInput, convInput, dirInput].forEach(el => {
      if (el) el.addEventListener('change', () => {
        const p = parseFloat(priceInput.value);
        if (p > 0) _autoFillStopTarget(p);
      });
    });

    if (submitBtn) submitBtn.addEventListener('click', async () => {
      const ticker = (document.getElementById('entry-ticker').value || '').trim().toUpperCase();
      if (!ticker) { showToast('Ticker required', 'warning'); return; }

      // v14: Enforce pre-commitment exit plan (Kahneman)
      const exitPlan = (document.getElementById('entry-exit-plan').value || '').trim();
      if (exitPlan.length < 20) {
        showToast('Exit plan required (min 20 chars). State concrete conditions that trigger exit.', 'warning');
        document.getElementById('entry-exit-plan').focus();
        return;
      }

      const direction = document.getElementById('entry-direction').value;
      const shares = parseFloat(document.getElementById('entry-shares').value) || null;
      const price = parseFloat(document.getElementById('entry-price').value) || null;
      const conviction = document.getElementById('entry-conviction').value;
      const positionPct = parseFloat(document.getElementById('entry-pct').value) || null;

      submitBtn.disabled = true; submitBtn.textContent = 'Entering...';
      try {
        const res = await fetchJSON(`${CGI_BIN}/api.py/paper/enter`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ticker, direction, score: 0, conviction, sources: ['manual'],
            entryPrice: price, shares, positionPct, exitPlan
          }),
        });
        if (res && res.error) {
          showToast(res.error, 'error');
        } else if (res && res.position) {
          showToast(`Entered ${res.position.shares} ${ticker} @ $${res.position.entryPrice.toFixed(2)}`, 'success');
          if (form) form.style.display = 'none';
          _clearEntryForm();
          await fetchPaperPortfolio();
          await fetchPerformanceReport();
          await fetchHoldingsMonitor();
        }
      } catch (e) {
        showToast('Entry failed: ' + e.message, 'error');
      } finally {
        submitBtn.disabled = false; submitBtn.textContent = 'Enter Trade';
      }
    });

    if (resetBtn) resetBtn.addEventListener('click', async () => {
      if (!confirm('Reset paper portfolio? All open positions, closed trades, and P&L history will be cleared. Capital resets to $1,000.')) return;
      resetBtn.disabled = true; resetBtn.textContent = 'Resetting...';
      try {
        await fetchJSON(`${CGI_BIN}/api.py/paper/reset`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        showToast('Paper portfolio reset to $1,000 cash', 'success');
        // Reset notification cache so fresh alerts will fire again
        _notifiedExitIds.clear();
        await fetchPaperPortfolio();
        await fetchPerformanceReport();
        await fetchHoldingsMonitor();
      } catch (e) {
        showToast('Reset failed: ' + e.message, 'error');
      } finally {
        resetBtn.disabled = false; resetBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/></svg> Reset';
      }
    });
  }

  function _autoFillStopTarget(entryPrice) {
    if (!entryPrice || entryPrice <= 0) return;
    const conv = document.getElementById('entry-conviction').value;
    const direction = document.getElementById('entry-direction').value;
    // Conviction-based stop/target defaults matching server.py CONVICTION_EXIT_PROFILES
    const profiles = {
      'full-convergence':          { stop: -20, target: 35 },
      'insider-congress':          { stop: -12, target: 30 },
      'insider-activist':          { stop: -14, target: 28 },
      'insider-congress-activist': { stop: -18, target: 33 },
      'standard':                  { stop: -12, target: 25 },
    };
    const p = profiles[conv] || profiles.standard;
    const stopEl = document.getElementById('entry-stop');
    const targetEl = document.getElementById('entry-target');
    if (stopEl && !stopEl._userEdited) {
      const stopPx = direction === 'bullish'
        ? entryPrice * (1 + p.stop / 100)
        : entryPrice * (1 - p.stop / 100);  // short: stop above entry
      stopEl.value = stopPx.toFixed(2);
    }
    if (targetEl && !targetEl._userEdited) {
      const targetPx = direction === 'bullish'
        ? entryPrice * (1 + p.target / 100)
        : entryPrice * (1 - p.target / 100);
      targetEl.value = targetPx.toFixed(2);
    }
  }

  // =============================================
  // LAYOUT RESTRUCTURE — move portfolio analysis to Holdings tab, clean Intelligence
  // =============================================

  function _relocateHoldingsSections() {
    const holdingsSlot = document.getElementById('holdings-view-sections');
    if (!holdingsSlot) return;
    // Move these sections from Intelligence view → Holdings tab, in this order
    const idsToMove = ['portfolio-math-section', 'paper-portfolio-section', 'performance-analysis-section'];
    idsToMove.forEach(id => {
      const el = document.getElementById(id);
      if (el) {
        holdingsSlot.appendChild(el);
      }
    });
  }

  function _reorderIntelligenceSections() {
    // Intelligence view final order:
    //  1. Stats bar
    //  2. Holdings compact (shortcut to Holdings tab)
    //  3. Cascade Watch (top-priority actionable)
    //  4. Catalyst Calendar
    //  5. Today's Top Picks
    //  6. Short Candidates
    //  7. Briefing
    //  8. Trade Signals
    //  9. Live Data Feeds
    // 10. Advanced toggle → (Convergence, Sectors, Smart Score)
    const view = document.getElementById('view-intelligence');
    if (!view) return;
    const order = [
      'stats-bar',
      'holdings-compact',
      'cascade-watch-section',
      'catalyst-calendar-section',
      'todays-picks-section',
      'short-candidates-section',
      'briefing-section',
      'trade-signals-section',
      'live-feeds-section',
    ];
    // Append in order — skips any missing. Anything not in this list stays where it is
    // (e.g. advanced-sections-toggle + advanced-sections sit at the bottom already).
    order.forEach(id => {
      const el = document.getElementById(id);
      if (el && el.parentElement === view) {
        view.appendChild(el);  // re-appending moves to end
      }
    });
    // Then move the advanced toggle + advanced-sections to the very bottom
    const toggle = document.querySelector('.advanced-sections-toggle');
    const adv = document.getElementById('advanced-sections');
    if (toggle) view.appendChild(toggle);
    if (adv) view.appendChild(adv);
  }


  // =============================================
  // BROWSER NOTIFICATIONS — push alerts for critical events
  // =============================================
  const _notifiedAlerts = new Set();  // dedup key per session

  // =============================================
  // KEYBOARD SHORTCUTS — power-user accelerators
  // =============================================
  function initLiveFeedTabs() {
    const tabs = document.querySelectorAll('.lf-tab');
    const panels = document.querySelectorAll('.lf-tabpanel');
    tabs.forEach(tab => {
      tab.addEventListener('click', () => {
        const target = tab.dataset.tab;
        tabs.forEach(t => t.classList.toggle('active', t === tab));
        panels.forEach(p => {
          const match = p.dataset.tabpanel === target;
          p.style.display = match ? '' : 'none';
          p.classList.toggle('active', match);
        });
      });
    });
  }

  function initKeyboardShortcuts() {
    document.addEventListener('keydown', (e) => {
      // Ignore if user is typing in an input, textarea, or contenteditable
      const tag = (e.target.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target.isContentEditable) {
        // Exception: Escape always works
        if (e.key === 'Escape') e.target.blur();
        return;
      }
      // Ignore with modifiers (leave cmd/ctrl+shortcuts for browser)
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      const key = e.key.toLowerCase();
      switch (key) {
        case 'i':  // Intelligence tab
          e.preventDefault();
          document.querySelector('[data-view="intelligence"]')?.click();
          showToast('→ Intelligence', 'info');
          break;
        case 'h':  // Holdings tab
          e.preventDefault();
          document.querySelector('[data-view="holdings"]')?.click();
          showToast('→ Holdings', 'info');
          break;
        case 'a':  // Alpha Edge tab
          e.preventDefault();
          document.querySelector('[data-view="alpha-edge"]')?.click();
          showToast('→ Alpha Edge', 'info');
          break;
        case 'b':  // Backtest tab
          e.preventDefault();
          document.querySelector('[data-view="backtest"]')?.click();
          showToast('→ Backtest', 'info');
          break;
        case 'e':  // Enter trade — open entry form on Holdings
          e.preventDefault();
          document.querySelector('[data-view="holdings"]')?.click();
          setTimeout(() => {
            const addBtn = document.getElementById('btn-paper-add');
            if (addBtn) addBtn.click();
            setTimeout(() => {
              document.getElementById('entry-ticker')?.focus();
            }, 200);
          }, 200);
          break;
        case 'r':  // Refresh live data
          e.preventDefault();
          const refreshBtn = document.getElementById('btn-refresh');
          if (refreshBtn) refreshBtn.click();
          break;
        case 'escape':  // Close detail page, modals, cancel forms
          e.preventDefault();
          // Close detail page if open
          const detailPage = document.getElementById('detail-page');
          if (detailPage && detailPage.style.display !== 'none') {
            document.getElementById('detail-back-btn')?.click();
            return;
          }
          // Close modals if open
          const openModals = document.querySelectorAll('.modal.open, .modal-backdrop.open');
          if (openModals.length > 0) {
            openModals.forEach(m => m.classList.remove('open'));
            return;
          }
          // Cancel entry form if open
          const entryForm = document.getElementById('paper-entry-form');
          if (entryForm && entryForm.style.display !== 'none') {
            document.getElementById('btn-entry-cancel')?.click();
            return;
          }
          break;
        case '?':  // Show keyboard shortcut cheat sheet
          e.preventDefault();
          _showKeyboardCheatsheet();
          break;
      }
    });
  }

  function _showKeyboardCheatsheet() {
    // Create/show a simple modal with the shortcut list
    let modal = document.getElementById('kbd-cheatsheet');
    if (modal) { modal.classList.add('open'); return; }
    modal = document.createElement('div');
    modal.id = 'kbd-cheatsheet';
    modal.className = 'kbd-cheatsheet open';
    modal.innerHTML = `
      <div class="kbd-cheatsheet-content">
        <h3>Keyboard Shortcuts</h3>
        <div class="kbd-rows">
          <div><kbd>i</kbd> <span>Intelligence view</span></div>
          <div><kbd>h</kbd> <span>Holdings view</span></div>
          <div><kbd>a</kbd> <span>Alpha Edge view</span></div>
          <div><kbd>b</kbd> <span>Backtest view</span></div>
          <div><kbd>e</kbd> <span>Enter new trade</span></div>
          <div><kbd>r</kbd> <span>Refresh live data</span></div>
          <div><kbd>esc</kbd> <span>Close / cancel</span></div>
          <div><kbd>?</kbd> <span>Show this list</span></div>
        </div>
        <button class="kbd-close-btn" onclick="document.getElementById('kbd-cheatsheet').classList.remove('open')">Got it</button>
      </div>
    `;
    document.body.appendChild(modal);
    modal.addEventListener('click', (e) => { if (e.target === modal) modal.classList.remove('open'); });
  }

  async function initNotifications() {
    if (!('Notification' in window)) {
      console.info('Browser does not support notifications');
      return;
    }
    // Don't auto-prompt — show a subtle enable button first
    _renderNotificationPrompt();
  }

  function _renderNotificationPrompt() {
    if (Notification.permission === 'granted') return;
    if (Notification.permission === 'denied') return;  // user already said no
    // Add prompt banner above stats bar
    const header = document.querySelector('.dashboard-header');
    if (!header || document.getElementById('notif-prompt')) return;
    const prompt = document.createElement('div');
    prompt.id = 'notif-prompt';
    prompt.className = 'notif-prompt';
    prompt.innerHTML = `
      <span>🔔 Enable desktop notifications for Exit alerts, Cascade confirmations, and Binary catalysts</span>
      <button id="notif-enable">Enable</button>
      <button id="notif-dismiss">Not now</button>
    `;
    document.body.appendChild(prompt);
    document.getElementById('notif-enable').addEventListener('click', async () => {
      const perm = await Notification.requestPermission();
      prompt.remove();
      if (perm === 'granted') {
        showToast('Notifications enabled — you\'ll get alerts on exit signals + cascades', 'success');
        // Fire test notification
        _pushNotification('Notifications enabled', 'You\'ll be alerted on EXIT_NOW, CASCADE_CONFIRMED, and binary catalysts within 7 days.');
      }
    });
    document.getElementById('notif-dismiss').addEventListener('click', () => prompt.remove());
  }

  function _pushNotification(title, body, options = {}) {
    if (!('Notification' in window) || Notification.permission !== 'granted') {
      // Fallback: in-page toast
      showToast(`${title}: ${body}`, options.level || 'warning');
      return;
    }
    const notif = new Notification(title, {
      body: body,
      icon: options.icon || '/favicon.ico',
      tag: options.tag,  // Same tag = replaces previous
      requireInteraction: options.requireInteraction || false,
    });
    notif.onclick = () => {
      window.focus();
      if (options.onClick) options.onClick();
      notif.close();
    };
    // Auto-close after 10s unless sticky
    if (!options.requireInteraction) {
      setTimeout(() => notif.close(), 10000);
    }
  }

  // Monitor holdings for exit alerts and push notifications
  function _checkExitAlerts(holdings) {
    holdings.forEach(h => {
      const key = `exit_${h.id}_${h.exitSignal}`;
      if (h.exitSignal === 'EXIT_NOW' && !_notifiedAlerts.has(key)) {
        _notifiedAlerts.add(key);
        const reason = (h.exitReasons || [])[0] || 'Exit triggered';
        _pushNotification(
          `🚨 ${h.ticker}: EXIT NOW`,
          reason,
          { tag: 'exit_' + h.ticker, level: 'error', requireInteraction: true,
            onClick: () => document.querySelector('[data-view="holdings"]')?.click() }
        );
      } else if (h.exitSignal === 'CONSIDER_EXIT' && !_notifiedAlerts.has(key)) {
        _notifiedAlerts.add(key);
        _pushNotification(
          `⚠️ ${h.ticker}: Review exit`,
          (h.exitReasons || [])[0] || 'Review position',
          { tag: 'review_' + h.ticker, level: 'warning',
            onClick: () => document.querySelector('[data-view="holdings"]')?.click() }
        );
      }
    });
  }

  // Monitor cascade watch — notify when a new CASCADE_CONFIRMED ticker appears
  async function _checkCascadeAlerts() {
    try {
      const data = await fetchJSON(`${CGI_BIN}/api.py/signals/cascades`);
      const cascades = (data.cascades || []).filter(c => c.status === 'CASCADE_CONFIRMED' && c.actionable);
      cascades.forEach(c => {
        const key = `cascade_${c.ticker}_${c.cascadeDate}`;
        if (!_notifiedAlerts.has(key)) {
          _notifiedAlerts.add(key);
          _pushNotification(
            `🎯 ${c.ticker}: Cascade CONFIRMED`,
            `Entry window open — price broke out to $${c.cascadeClose} (+${c.cascadeBreakoutPct}%). Act within 3 days.`,
            { tag: 'cascade_' + c.ticker, level: 'success' }
          );
        }
      });
    } catch (e) { /* silent */ }
  }

  // Monitor upcoming binary catalysts on open positions
  async function _checkCatalystAlerts() {
    try {
      const data = await fetchJSON(`${CGI_BIN}/api.py/catalysts/upcoming`);
      const byPos = data.byOpenPosition || {};
      Object.entries(byPos).forEach(([ticker, catalysts]) => {
        catalysts.forEach(c => {
          if (c.impact === 'binary' && c.daysTo <= 7 && c.daysTo >= 0) {
            const key = `cat_${ticker}_${c.id}_day${c.daysTo}`;
            // Fire once per day-threshold (7,3,1,0)
            const threshold = c.daysTo === 0 ? 'today' : c.daysTo <= 1 ? '1d' : c.daysTo <= 3 ? '3d' : '7d';
            const dedupKey = `cat_${ticker}_${c.id}_${threshold}`;
            if (!_notifiedAlerts.has(dedupKey)) {
              _notifiedAlerts.add(dedupKey);
              _pushNotification(
                `📅 ${ticker}: Binary catalyst ${c.daysTo === 0 ? 'TODAY' : `in ${c.daysTo}d`}`,
                c.event,
                { tag: 'cat_' + ticker, level: 'warning' }
              );
            }
          }
        });
      });
    } catch (e) { /* silent */ }
  }

  function wireAdvancedSectionsToggle() {
    const btn = document.getElementById('btn-toggle-advanced');
    const panel = document.getElementById('advanced-sections');
    if (!btn || !panel || btn._wired) return;
    btn._wired = true;
    btn.addEventListener('click', () => {
      const isVisible = panel.style.display !== 'none';
      panel.style.display = isVisible ? 'none' : '';
      btn.setAttribute('aria-expanded', String(!isVisible));
      btn.querySelector('.toggle-label').textContent = isVisible ? 'Show advanced analysis' : 'Hide advanced analysis';
      btn.querySelector('.toggle-chevron').style.transform = isVisible ? '' : 'rotate(180deg)';
      // Lazy-load decay calibration when section is expanded for the first time
      if (!isVisible && !panel._decayLoaded) {
        panel._decayLoaded = true;
        fetchAndRenderDecayCalibration();
      }
    });
  }

  async function fetchAndRenderDecayCalibration() {
    const el = document.getElementById('decay-calibration-content');
    if (!el) return;
    try {
      const data = await fetchJSON(`${CGI_BIN}/api.py/signals/decay-analysis`);
      if (!data || data.error) {
        el.innerHTML = `<div style="color:var(--color-bearish);padding:var(--space-4);">Error: ${data?.error || 'failed to load'}</div>`;
        return;
      }
      _renderDecayCalibrationPanel(data, el);
    } catch (e) {
      el.innerHTML = `<div style="color:var(--color-bearish);padding:var(--space-4);">Error: ${e.message}</div>`;
    }
  }

  function _renderDecayCalibrationPanel(data, el) {
    const m = data.methodology || {};
    const overall = data.overallMatrix || {};
    const byConv = data.byConviction || {};
    const bySource = data.bySource || {};
    const rec = data.recommendedCurves || {};
    const curr = data.currentCurves || {};
    const optimal = data.optimalEntryByTier || {};
    const liveCal = data.liveCalibration || {};

    const entryLags = m.entryLags || [0, 1, 2, 3, 5, 7, 10, 14];

    // Format a cell: "mean% ± CI_width"
    const fmtCell = (cell) => {
      if (!cell || cell.n === undefined) return '<td class="dc-empty">—</td>';
      const mean = cell.mean;
      const ci = (cell.ciLo !== null && cell.ciHi !== null) ? `${cell.ciLo}/${cell.ciHi}` : '';
      const sign = mean >= 0 ? '+' : '';
      const cls = mean >= 5 ? 'dc-pos-strong' : mean >= 0 ? 'dc-pos' : mean >= -5 ? 'dc-neg' : 'dc-neg-strong';
      return `<td class="${cls}" title="CI 95%: [${ci}], n=${cell.n}, WR ${cell.winRate}%">${sign}${mean}<span class="dc-wr"> ${cell.winRate}%</span></td>`;
    };

    // Build the overall table
    const liveBadge = liveCal.liveCount > 0
      ? `<span style="background:var(--color-bullish);color:#000;padding:2px 8px;border-radius:8px;font-size:10px;font-weight:700;">LIVE: ${liveCal.liveCount}</span>`
      : `<span style="background:var(--color-surface-2);color:var(--color-text-muted);padding:2px 8px;border-radius:8px;font-size:10px;font-weight:700;">SEEDED ONLY</span>`;

    let html = `
      <div class="decay-body">
        <div class="decay-methodology">
          <strong>Methodology:</strong> Forward-return analysis on ${m.signalsAnalyzed} signals. Measures the
          return available if the trader enters at lag N days after signal and holds for 1/3/5/7/14 days —
          the sniper-fund timescale. 95% bootstrap CI (300 resamples). Small samples (n&lt;10) flagged.
        </div>

        <div class="decay-live-status">
          ${liveBadge}
          <span style="color:var(--color-text);font-size:12px;margin-left:8px;">${liveCal.calibrationMaturity || ''}</span>
          ${liveCal.liveCount > 0 ? `<span style="color:var(--color-text-muted);font-size:11px;margin-left:12px;">${liveCal.liveCount} live · ${liveCal.seededCount} seeded · ${liveCal.liveWeight}% live-weighted</span>` : ''}
        </div>

        <div class="decay-section-title">1. Overall forward-return matrix (all signals, 30-day hold)</div>
        <table class="decay-matrix">
          <thead><tr><th>Entry Lag</th>${entryLags.map(l => `<th>${l}d</th>`).join('')}</tr></thead>
          <tbody>
            <tr>
              <td class="dc-rowhead">Mean 30d return · <span style="color:var(--color-text-muted);">Win rate</span></td>
              ${entryLags.map(l => fmtCell(overall[String(l)] ? overall[String(l)]['30'] : null)).join('')}
            </tr>
          </tbody>
        </table>

        <div class="decay-section-title">2. By Conviction Tier (7d forward return — sniper horizon)</div>
        <table class="decay-matrix">
          <thead><tr><th>Tier</th><th>n (live/seed)</th><th>Avg peak</th><th>Peak day</th>${entryLags.map(l => `<th>${l}d</th>`).join('')}</tr></thead>
          <tbody>
    `;
    const tierOrder = ['full-convergence', 'insider-congress', 'insider-activist', 'insider-congress-activist', 'standard', 'speculative'];
    Object.entries(byConv)
      .sort((a, b) => {
        const ai = tierOrder.indexOf(a[0]); const bi = tierOrder.indexOf(b[0]);
        return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
      })
      .forEach(([tier, tData]) => {
        const warn = tData.n < 10 ? '<span class="dc-n-warn" title="Small sample — directional only">⚠</span>' : '';
        const nSplit = tData.liveCount > 0
          ? `<span style="color:var(--color-bullish)">${tData.liveCount}</span>/<span style="color:var(--color-text-muted)">${tData.seededCount}</span>`
          : `${tData.n}`;
        html += `<tr>
          <td class="dc-tier">${tier}${warn}</td>
          <td>${nSplit}</td>
          <td>${tData.avgPeak !== null ? tData.avgPeak + '%' : '—'}</td>
          <td>${tData.medianPeakDay !== null ? tData.medianPeakDay + 'd' : '—'}</td>
          ${entryLags.map(l => fmtCell(tData.matrix[String(l)] ? tData.matrix[String(l)]['7'] : null)).join('')}
        </tr>`;
      });
    html += `</tbody></table>`;

    html += `<div class="decay-section-title">3. Per-Source Attribution (7d forward return)</div>
      <table class="decay-matrix">
        <thead><tr><th>Source</th><th>n</th>${entryLags.map(l => `<th>${l}d</th>`).join('')}</tr></thead><tbody>`;
    Object.entries(bySource).sort((a, b) => b[1].n - a[1].n).forEach(([src, sData]) => {
      html += `<tr>
        <td class="dc-tier">${src}</td>
        <td>${sData.n}</td>
        ${entryLags.map(l => fmtCell(sData.matrix[String(l)] ? sData.matrix[String(l)]['7'] : null)).join('')}
      </tr>`;
    });
    html += `</tbody></table>`;

    // Optimal entry lag
    if (Object.keys(optimal).length > 0) {
      html += `<div class="decay-section-title">4. Optimal Entry Lag per Tier (7d hold)</div><div class="decay-optimal">`;
      Object.entries(optimal).forEach(([tier, opt]) => {
        const ret = opt.mean7d !== undefined ? opt.mean7d : opt.mean30d;
        html += `<div class="decay-optimal-row">
          <span class="dc-tier">${tier}</span>
          <span class="dc-optimal-lag">Wait <strong>${opt.lag}d</strong> → ${ret}% expected 7d return</span>
          <span class="dc-optimal-interp">${opt.interpretation}</span>
        </div>`;
      });
      html += `</div>`;
    }

    // Current vs Recommended comparison
    html += `<div class="decay-section-title">5. Current vs Data-Recommended Decay Curves</div>
      <table class="decay-matrix">
        <thead><tr><th>Tier</th><th>Curve</th>${entryLags.map(l => `<th>${l}d</th>`).join('')}</tr></thead>
        <tbody>`;
    const tiersShown = [...new Set([...Object.keys(curr), ...Object.keys(rec)])].filter(t => tierOrder.indexOf(t) !== -1);
    tiersShown.sort((a, b) => tierOrder.indexOf(a) - tierOrder.indexOf(b));
    tiersShown.forEach(tier => {
      const cCurve = curr[tier];
      const rCurve = rec[tier];
      if (cCurve) {
        html += `<tr><td class="dc-tier" rowspan="${rCurve ? 2 : 1}">${tier}</td>
          <td>Current (applied)</td>
          ${entryLags.map(l => {
            const v = cCurve[String(l)] !== undefined ? cCurve[String(l)] : cCurve[l];
            return `<td>${v !== undefined ? v : '—'}</td>`;
          }).join('')}
        </tr>`;
      }
      if (rCurve) {
        html += `<tr><td style="color:var(--color-primary)">Recommended (data)</td>
          ${entryLags.map(l => {
            const v = rCurve[String(l)] !== undefined ? rCurve[String(l)] : rCurve[l];
            const cv = cCurve ? (cCurve[String(l)] !== undefined ? cCurve[String(l)] : cCurve[l]) : null;
            const drift = (v !== undefined && cv !== undefined) ? (v - cv).toFixed(2) : null;
            const title = drift ? `Delta from current: ${drift > 0 ? '+' : ''}${drift}` : '';
            return `<td class="dc-rec" title="${title}">${v !== undefined ? v : '—'}</td>`;
          }).join('')}
        </tr>`;
      }
    });
    html += `</tbody></table>`;

    html += `<div class="decay-footer">
      <strong>Interpretation:</strong><br>
      • Green cells = positive forward return · Red = negative<br>
      • ⚠ marks small-sample tiers where CI is wide<br>
      • "Current" is the curve used right now in the score breakdown<br>
      • "Recommended" is derived directly from the data: <code>decay(lag) = fwdReturn(lag) / fwdReturn(0)</code>
    </div>`;

    html += `</div>`;
    el.innerHTML = html;
  }

  function _clearEntryForm() {
    ['entry-ticker', 'entry-shares', 'entry-price', 'entry-stop', 'entry-target', 'entry-pct', 'entry-exit-plan'].forEach(id => {
      const el = document.getElementById(id);
      if (el) { el.value = ''; el._userEdited = false; }
    });
    document.getElementById('entry-direction').value = 'bullish';
    document.getElementById('entry-conviction').value = 'full-convergence';
    const hint = document.getElementById('entry-form-hint');
    if (hint) hint.textContent = 'Leave blanks for auto: live price, ATR-based stop/target, config position size. Exit plan is mandatory.';
  }


  // =============================================
  // PERFORMANCE ANALYSIS — 90-day alpha experiment
  // =============================================

  let alphaEquityChart = null;

  async function fetchPerformanceReport() {
    try {
      const data = await fetchJSON(`${CGI_BIN}/api.py/paper/report`);
      if (data && data.summary) renderPerformanceReport(data);
    } catch (e) {
      console.warn('Performance report fetch failed:', e);
    }
  }

  function renderPerformanceReport(report) {
    const section = document.getElementById('performance-analysis-section');
    if (!section) return;

    const s = report.summary || {};
    const stat = report.statistics || {};
    const attr = report.attribution || {};
    const progressEl = document.getElementById('experiment-progress');

    // Hide entire section if there are no trades AT ALL (open or closed)
    const hasAnyActivity = (s.tradesClosed || 0) > 0 || (s.tradesOpen || 0) > 0;
    section.style.display = hasAnyActivity ? '' : 'none';
    if (!hasAnyActivity) return;

    if (progressEl) {
      if (s.startDate) {
        progressEl.textContent = `Day ${s.daysIntoExperiment}/90 · ${s.daysRemaining} days remaining · started ${s.startDate}`;
      } else {
        progressEl.textContent = '— no trades yet';
      }
    }

    // --- Headline ---
    _renderAlphaHeadline(s, stat);

    // --- Equity curve ---
    _renderAlphaEquityChart(report.equityCurve || []);

    // --- Statistics panel ---
    _renderAlphaStatistics(s, stat);

    // --- Attribution tables ---
    _renderAttributionTable('alpha-by-conviction', attr.byConviction, {keyLabel: 'Conviction'});
    _renderAttributionTable('alpha-by-sources',    attr.bySources,    {keyLabel: 'Source Mix'});
    _renderAttributionTable('alpha-by-regime',     attr.byRegime,     {keyLabel: 'Regime'});
    _renderAttributionTable('alpha-by-cap',        attr.byCapTier,    {keyLabel: 'Cap Tier'});

    // --- Best/worst alpha trades ---
    _renderAlphaTradeList('alpha-best-trades', report.bestTrades || [], 'Highest alpha');
    _renderAlphaTradeList('alpha-worst-trades', report.worstTrades || [], 'Lowest alpha');

    // --- Open position live alpha ---
    _renderOpenAlpha(report.openPositions || []);
  }

  function _renderAlphaHeadline(s, stat) {
    const el = document.getElementById('alpha-headline');
    if (!el) return;
    const alphaClass = (s.avgAlphaPct || 0) >= 0 ? 'bullish' : 'bearish';
    const cumAlphaClass = (s.cumulativeAlphaPP || 0) >= 0 ? 'bullish' : 'bearish';
    const returnClass = (s.totalReturnPct || 0) >= 0 ? 'bullish' : 'bearish';
    const sharpeClass = (s.sharpe || 0) >= 1 ? 'bullish' : (s.sharpe || 0) < 0 ? 'bearish' : '';

    // Signal-light color based on statistical confidence
    const pVal = stat.pApprox;
    const nSamples = stat.n || 0;
    let conf = { color: 'var(--color-text-muted)', label: 'Not enough data', tooltip: 'Need more closed trades for significance testing' };
    if (nSamples >= 10 && pVal !== null && pVal !== undefined) {
      if (pVal < 0.05 && (s.avgAlphaPct || 0) > 0)       conf = { color: 'var(--color-bullish)', label: 'Significant alpha', tooltip: `p=${pVal.toFixed(3)}, n=${nSamples}` };
      else if (pVal < 0.10 && (s.avgAlphaPct || 0) > 0)  conf = { color: '#ffc107',             label: 'Marginal alpha',    tooltip: `p=${pVal.toFixed(3)}, n=${nSamples}` };
      else if ((s.avgAlphaPct || 0) > 0)                 conf = { color: 'var(--color-text-muted)', label: 'Indistinguishable from luck', tooltip: `p=${pVal.toFixed(3)}, n=${nSamples}` };
      else                                                conf = { color: 'var(--color-bearish)', label: 'Negative alpha',   tooltip: `p=${pVal.toFixed(3)}, n=${nSamples}` };
    }

    el.innerHTML = `
      <div class="alpha-headline-grid">
        <div class="alpha-headline-card alpha-primary">
          <div class="alpha-confidence-dot" style="background:${conf.color}" title="${conf.tooltip}"></div>
          <div class="alpha-label">Alpha per Trade (Gross · <span style="color:var(--color-bearish)">Net of 50bps</span>)</div>
          <div class="alpha-value ${alphaClass}">${(s.avgAlphaPct || 0) >= 0 ? '+' : ''}${s.avgAlphaPct || 0}<span class="alpha-unit">pp</span> · <span style="font-size:60%;color:var(--color-bearish);">${(s.avgAlphaPctNet !== undefined ? (s.avgAlphaPctNet >= 0 ? '+' : '') + s.avgAlphaPctNet : '—')}pp</span></div>
          <div class="alpha-sublabel" style="color:${conf.color}">${conf.label} · costs: -0.5pp round-trip (PTJ-standard friction)</div>
        </div>
        <div class="alpha-headline-card">
          <div class="alpha-label">Cumulative Alpha</div>
          <div class="alpha-value ${cumAlphaClass}">${(s.cumulativeAlphaPP || 0) >= 0 ? '+' : ''}${s.cumulativeAlphaPP || 0}<span class="alpha-unit">pp</span></div>
          <div class="alpha-sublabel">Sum of per-trade alphas</div>
        </div>
        <div class="alpha-headline-card">
          <div class="alpha-label">Total Return</div>
          <div class="alpha-value ${returnClass}">${(s.totalReturnPct || 0) >= 0 ? '+' : ''}${s.totalReturnPct || 0}%</div>
          <div class="alpha-sublabel">Trade + SPY beat: ${s.avgReturnPct || 0}% vs ${s.avgSpyPct || 0}%</div>
        </div>
        <div class="alpha-headline-card">
          <div class="alpha-label">Alpha Hit Rate</div>
          <div class="alpha-value">${s.alphaHitRate || 0}<span class="alpha-unit">%</span></div>
          <div class="alpha-sublabel">Trades beating SPY · ${s.hitRate || 0}% won absolute</div>
        </div>
        <div class="alpha-headline-card">
          <div class="alpha-label">Sharpe (annualized)</div>
          <div class="alpha-value ${sharpeClass}">${s.sharpe !== null && s.sharpe !== undefined ? s.sharpe : '—'}</div>
          <div class="alpha-sublabel">Sortino: ${s.sortino !== null && s.sortino !== undefined ? s.sortino : '—'}</div>
        </div>
        <div class="alpha-headline-card">
          <div class="alpha-label">Trades</div>
          <div class="alpha-value">${s.tradesClosed || 0}<span class="alpha-unit">c</span> / ${s.tradesOpen || 0}<span class="alpha-unit">o</span></div>
          <div class="alpha-sublabel">Avg hold: ${s.avgDaysHeld || 0}d</div>
        </div>
      </div>
    `;
  }

  function _renderAlphaEquityChart(curve) {
    const canvas = document.getElementById('alpha-equity-chart');
    if (!canvas) return;
    if (alphaEquityChart) { alphaEquityChart.destroy(); alphaEquityChart = null; }
    if (!curve.length) {
      const ctx = canvas.getContext('2d');
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.font = '12px JetBrains Mono';
      ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--color-text-muted').trim() || '#888';
      ctx.textAlign = 'center';
      ctx.fillText('Curve appears after first closed trade', canvas.width / 2, canvas.height / 2);
      return;
    }

    const colors = getChartColors();
    alphaEquityChart = new Chart(canvas, {
      type: 'line',
      data: {
        labels: curve.map(p => p.date),
        datasets: [
          { label: 'Strategy', data: curve.map(p => p.strategyPct), borderColor: colors.insider, backgroundColor: colors.insider + '15', fill: true, tension: 0.25, pointRadius: 3, borderWidth: 2 },
          { label: 'SPY Benchmark', data: curve.map(p => p.spyPct), borderColor: '#999', backgroundColor: 'transparent', borderDash: [4, 4], fill: false, tension: 0.25, pointRadius: 2, borderWidth: 1.5 },
        ],
      },
      options: {
        responsive: true, maintainAspectRatio: false,
        plugins: {
          legend: { display: true, position: 'top', align: 'end', labels: { color: colors.text, font: { size: 10, family: "'Inter', sans-serif" }, boxWidth: 10, boxHeight: 2, padding: 10 } },
          tooltip: {
            callbacks: {
              label: ctx => `${ctx.dataset.label}: ${ctx.parsed.y >= 0 ? '+' : ''}${ctx.parsed.y}%`,
              afterBody: items => {
                const i = items[0].dataIndex;
                const a = curve[i]?.alphaPct;
                return a !== undefined ? `Alpha: ${a >= 0 ? '+' : ''}${a}pp` : '';
              }
            }
          },
        },
        scales: {
          x: { grid: { color: colors.grid + '40' }, ticks: { color: colors.text, font: { size: 10, family: "'JetBrains Mono', monospace" }, maxTicksLimit: 10 } },
          y: { grid: { color: colors.grid + '40' }, ticks: { color: colors.text, font: { size: 10, family: "'JetBrains Mono', monospace" }, callback: v => (v >= 0 ? '+' : '') + v + '%' } },
        },
      },
    });
  }

  function _renderAlphaStatistics(s, stat) {
    const el = document.getElementById('alpha-statistics');
    if (!el) return;
    const ciText = (stat.confidence95Low !== null && stat.confidence95Low !== undefined)
      ? `${stat.confidence95Low}pp to ${stat.confidence95High}pp`
      : '—';
    el.innerHTML = `
      <div class="stat-row"><span class="stat-key">Sample size (n)</span><span class="stat-val">${stat.n || 0}</span></div>
      <div class="stat-row"><span class="stat-key">Mean alpha</span><span class="stat-val">${(stat.mean || 0) >= 0 ? '+' : ''}${stat.mean || 0}pp</span></div>
      <div class="stat-row"><span class="stat-key">Std. deviation</span><span class="stat-val">${stat.stdDev || 0}pp</span></div>
      <div class="stat-row"><span class="stat-key">t-statistic</span><span class="stat-val">${stat.tStat || 0}</span></div>
      <div class="stat-row"><span class="stat-key">p-value (two-tailed)</span><span class="stat-val">${stat.pApprox !== null && stat.pApprox !== undefined ? stat.pApprox : '—'}</span></div>
      <div class="stat-row"><span class="stat-key">95% CI</span><span class="stat-val" style="font-size:10px;">${ciText}</span></div>
      <div class="stat-interpretation">${stat.interpretation || ''}</div>
    `;
  }

  function _renderAttributionTable(elId, groups, { keyLabel }) {
    const el = document.getElementById(elId);
    if (!el) return;
    if (!groups || Object.keys(groups).length === 0) {
      el.innerHTML = '<div class="attribution-empty">No trades closed yet</div>';
      return;
    }
    // Sort by trade count descending
    const entries = Object.entries(groups).sort((a, b) => b[1].trades - a[1].trades);
    let html = `<table class="data-table attribution-table"><thead><tr>
      <th>${keyLabel}</th><th>N</th><th>Hit%</th><th>Avg Ret</th><th>Avg SPY</th><th>Avg Alpha</th>
    </tr></thead><tbody>`;
    entries.forEach(([k, g]) => {
      const alphaClass = g.avgAlpha >= 0 ? 'bullish' : 'bearish';
      const retClass = g.avgReturn >= 0 ? 'bullish' : 'bearish';
      html += `<tr>
        <td style="font-family:var(--font-mono);font-size:10px;font-weight:600;">${k}</td>
        <td>${g.trades}</td>
        <td>${g.winRate}%</td>
        <td class="${retClass}">${g.avgReturn >= 0 ? '+' : ''}${g.avgReturn}%</td>
        <td>${g.avgSpy >= 0 ? '+' : ''}${g.avgSpy}%</td>
        <td class="${alphaClass}" style="font-weight:700;">${g.avgAlpha >= 0 ? '+' : ''}${g.avgAlpha}pp</td>
      </tr>`;
    });
    html += '</tbody></table>';
    el.innerHTML = html;
  }

  function _renderAlphaTradeList(elId, trades, title) {
    const el = document.getElementById(elId);
    if (!el) return;
    if (!trades.length) {
      el.innerHTML = '<div class="attribution-empty">No closed trades yet</div>';
      return;
    }
    el.innerHTML = '<div class="alpha-trade-list">' + trades.map(t => {
      const alphaClass = (t.alphaPct || 0) >= 0 ? 'bullish' : 'bearish';
      return `<div class="alpha-trade-row">
        <div class="alpha-trade-top">
          <span class="alpha-trade-ticker">${t.ticker}${t.direction === 'bearish' ? ' <span style="color:var(--color-bearish);font-size:9px;">S</span>' : ''}</span>
          <span class="alpha-trade-alpha ${alphaClass}">${(t.alphaPct || 0) >= 0 ? '+' : ''}${t.alphaPct || 0}pp</span>
        </div>
        <div class="alpha-trade-detail">
          ${t.returnPct >= 0 ? '+' : ''}${t.returnPct}% vs SPY ${(t.spyReturnPct || 0) >= 0 ? '+' : ''}${t.spyReturnPct || 0}%
          · ${t.daysHeld}d · ${t.conviction || 'standard'}
        </div>
      </div>`;
    }).join('') + '</div>';
  }

  function _renderOpenAlpha(positions) {
    const el = document.getElementById('alpha-open-positions');
    if (!el) return;
    if (!positions.length) {
      el.innerHTML = '';
      return;
    }
    let html = `<div class="alpha-open-header">Open Positions — Live Alpha</div>
      <div class="backtest-chart-card" style="padding:var(--space-2);">
      <table class="data-table attribution-table"><thead><tr>
        <th>Ticker</th><th>Entered</th><th>Conviction</th><th>Return</th><th>SPY</th><th>Live Alpha</th>
      </tr></thead><tbody>`;
    positions.forEach(p => {
      const aClass = (p.unrealizedAlphaPct || 0) >= 0 ? 'bullish' : 'bearish';
      const rClass = (p.unrealizedPct || 0) >= 0 ? 'bullish' : 'bearish';
      html += `<tr>
        <td style="font-weight:700;font-family:var(--font-mono);">${p.ticker}${p.direction === 'bearish' ? ' <span style="color:var(--color-bearish);font-size:9px;">S</span>' : ''}</td>
        <td style="font-size:11px;">${p.entryDate}</td>
        <td style="font-family:var(--font-mono);font-size:10px;">${p.conviction || 'standard'}</td>
        <td class="${rClass}">${(p.unrealizedPct || 0) >= 0 ? '+' : ''}${p.unrealizedPct}%</td>
        <td>${p.unrealizedSpyPct !== undefined ? ((p.unrealizedSpyPct || 0) >= 0 ? '+' : '') + p.unrealizedSpyPct + '%' : '—'}</td>
        <td class="${aClass}" style="font-weight:700;">${p.unrealizedAlphaPct !== undefined && p.unrealizedAlphaPct !== null ? ((p.unrealizedAlphaPct || 0) >= 0 ? '+' : '') + p.unrealizedAlphaPct + 'pp' : '—'}</td>
      </tr>`;
    });
    html += '</tbody></table></div>';
    el.innerHTML = html;
  }


  // =============================================
  // HOLDINGS MONITOR — exit-rules engine for open positions
  // =============================================

  // Remember which exit alerts we've already toasted so we don't spam the user
  const _notifiedExitIds = new Set();

  async function fetchHoldingsMonitor() {
    try {
      const data = await fetchJSON(`${CGI_BIN}/api.py/holdings/monitor`);
      if (data && data.holdings !== undefined) {
        renderHoldingsMonitor(data);
      }
    } catch (e) {
      console.warn('Holdings monitor fetch failed:', e);
    }
  }

  function renderHoldingsMonitor(data) {
    const holdings = data.holdings || [];
    const s = data.summary || {};

    // --- Intelligence view: compact indicator ---
    const compact = document.getElementById('holdings-compact');
    const badge = document.getElementById('holdings-summary-badge');
    const regimeHint = document.getElementById('holdings-regime-hint');
    // --- Holdings tab: full grid + totals + empty state ---
    const viewGrid = document.getElementById('holdings-view-grid');
    const viewTotals = document.getElementById('holdings-view-totals');
    const viewEmpty = document.getElementById('holdings-view-empty');
    const viewRegime = document.getElementById('holdings-view-regime');
    const viewSummary = document.getElementById('holdings-view-summary');
    const viewBtnBadge = document.getElementById('view-holdings-badge');

    // Summary badge chips
    const parts = [];
    if (s.exitNow > 0)      parts.push(`<span class="badge-chip exit-now">${s.exitNow} EXIT</span>`);
    if (s.considerExit > 0) parts.push(`<span class="badge-chip consider-exit">${s.considerExit} REVIEW</span>`);
    if (s.watch > 0)        parts.push(`<span class="badge-chip watch">${s.watch} WATCH</span>`);
    if (s.hold > 0)         parts.push(`<span class="badge-chip hold">${s.hold} HOLD</span>`);
    const badgeHtml = parts.join(' ');

    const regimeColor = { bull: 'var(--color-bullish)', caution: '#ffc107', bear: 'var(--color-bearish)' }[s.regime] || 'var(--color-text-muted)';
    const regimeHtml = `<span style="color:${regimeColor}">● ${(s.regime || 'unknown').toUpperCase()}</span> market regime`;

    // Nav-button count badge: show critical counts
    if (viewBtnBadge) {
      if (holdings.length === 0) {
        viewBtnBadge.textContent = '';
        viewBtnBadge.style.display = 'none';
      } else {
        viewBtnBadge.style.display = '';
        if (s.exitNow > 0)       viewBtnBadge.innerHTML = `<span class="nav-badge critical">${s.exitNow}!</span>`;
        else if (s.considerExit) viewBtnBadge.innerHTML = `<span class="nav-badge warn">${holdings.length}</span>`;
        else                     viewBtnBadge.innerHTML = `<span class="nav-badge">${holdings.length}</span>`;
      }
    }

    // Intelligence-view compact indicator
    if (compact) {
      if (holdings.length === 0) {
        compact.style.display = 'none';
      } else {
        compact.style.display = '';
        if (badge) badge.innerHTML = badgeHtml;
        if (regimeHint) regimeHint.innerHTML = regimeHtml;
      }
    }

    // Holdings-tab header
    if (viewRegime) viewRegime.innerHTML = regimeHtml;
    if (viewSummary) viewSummary.innerHTML = holdings.length
      ? `${holdings.length} open · ${badgeHtml}`
      : 'No open positions';

    // Empty state vs full grid
    if (viewGrid && viewEmpty) {
      if (holdings.length === 0) {
        viewGrid.innerHTML = '';
        viewEmpty.style.display = '';
        if (viewTotals) viewTotals.innerHTML = '';
      } else {
        viewEmpty.style.display = 'none';
        // Totals strip across all holdings
        const totalUnreal = holdings.reduce((a, h) => a + (h.unrealizedPnl || 0), 0);
        const totalValue  = holdings.reduce((a, h) => a + ((h.currentPrice || h.entryPrice || 0) * (h.shares || 0)), 0);
        const totalCost   = holdings.reduce((a, h) => a + ((h.entryPrice || 0) * (h.shares || 0)), 0);
        const portReturn  = totalCost > 0 ? (totalUnreal / totalCost) * 100 : 0;
        const retCls  = totalUnreal >= 0 ? 'bullish' : 'bearish';
        if (viewTotals) {
          viewTotals.innerHTML = `
            <div class="hv-total-card"><div class="hv-total-label">Positions</div><div class="hv-total-value">${holdings.length}</div></div>
            <div class="hv-total-card"><div class="hv-total-label">Cost basis</div><div class="hv-total-value">$${totalCost.toFixed(2)}</div></div>
            <div class="hv-total-card"><div class="hv-total-label">Current value</div><div class="hv-total-value">$${totalValue.toFixed(2)}</div></div>
            <div class="hv-total-card"><div class="hv-total-label">Unrealized P&L</div><div class="hv-total-value ${retCls}">${totalUnreal >= 0 ? '+' : ''}$${Math.abs(totalUnreal).toFixed(2)}</div></div>
            <div class="hv-total-card"><div class="hv-total-label">Return</div><div class="hv-total-value ${retCls}">${portReturn >= 0 ? '+' : ''}${portReturn.toFixed(2)}%</div></div>
          `;
        }
        viewGrid.innerHTML = holdings.map(h => _renderHoldingCard(h)).join('');
        // Make each holding card clickable to open the ticker detail (research + news)
        viewGrid.querySelectorAll('.holding-card').forEach((card, idx) => {
          const h = holdings[idx];
          if (!h || !h.ticker) return;
          card.style.cursor = 'pointer';
          card.setAttribute('data-ticker', h.ticker);
          card.addEventListener('click', (e) => {
            // Ignore clicks on the Close Position button / links inside the card
            if (e.target.closest('button, a')) return;
            openDetailByTicker(h.ticker);
          });
        });
      }
    }

    // Fire browser notifications + toasts for EXIT_NOW and CONSIDER_EXIT
    _checkExitAlerts(holdings);
  }

  function _renderHoldingCard(h) {
    const signalConfig = {
      'EXIT_NOW':      { label: 'EXIT NOW',      color: 'var(--color-bearish)', bg: 'rgba(255,82,82,0.12)' },
      'CONSIDER_EXIT': { label: 'REVIEW',        color: '#ffc107',               bg: 'rgba(255,193,7,0.1)' },
      'WATCH':         { label: 'WATCH',         color: '#ffc107',               bg: 'rgba(255,193,7,0.05)' },
      'HOLD':          { label: 'HOLD',          color: 'var(--color-bullish)', bg: 'rgba(0,209,178,0.05)' },
    };
    const sig = signalConfig[h.exitSignal] || signalConfig.HOLD;
    const retClass = (h.unrealizedPct || 0) >= 0 ? 'bullish' : 'bearish';
    const alphaClass = (h.alphaPct || 0) >= 0 ? 'bullish' : 'bearish';
    const dailyClass = (h.dailyChangePct || 0) >= 0 ? 'bullish' : 'bearish';

    const distStopPct = h.distanceToStopPct;
    const distTargetPct = h.distanceToTargetPct;
    // Color-code the distance bars
    const stopBarColor = distStopPct !== null && distStopPct <= 3 ? 'var(--color-bearish)' : 'var(--color-text-muted)';
    const targetBarColor = distTargetPct !== null && distTargetPct <= 3 ? 'var(--color-bullish)' : 'var(--color-text-muted)';

    // Age progress
    const agePct = h.maxHoldDays > 0 ? Math.min(100, (h.ageDays / h.maxHoldDays) * 100) : 0;
    const ageBarColor = agePct >= 80 ? 'var(--color-bearish)' : agePct >= 60 ? '#ffc107' : 'var(--color-text-muted)';

    const freshnessColor = { fresh: 'var(--color-bullish)', aging: '#ffc107', stale: 'var(--color-bearish)' }[h.signalFreshness] || 'var(--color-text-muted)';

    const newSigParts = [];
    if (h.newSignalsBullish > 0) newSigParts.push(`<span style="color:var(--color-bullish)">+${h.newSignalsBullish} bull</span>`);
    if (h.newSignalsBearish > 0) newSigParts.push(`<span style="color:var(--color-bearish)">+${h.newSignalsBearish} bear</span>`);
    if (!newSigParts.length) newSigParts.push('<span style="color:var(--color-text-muted)">none</span>');

    const reasonsHtml = (h.exitReasons || []).map(r => `<li>${r}</li>`).join('');

    // Entry timestamp — combine date + time if available
    let entryTimestamp = h.entryDate || '—';
    if (h.entryTime) {
      // Format HH:MM:SS → HH:MM for display
      const timeShort = h.entryTime.substring(0, 5);
      entryTimestamp = `${h.entryDate} · ${timeShort}`;
    }
    // Entry → current price delta for the prices row
    const priceDelta = (h.currentPrice != null && h.entryPrice)
      ? (((h.currentPrice - h.entryPrice) / h.entryPrice) * 100)
      : null;
    const deltaSign = (h.direction === 'bearish') ? -1 : 1;  // show directionally correct
    const sharesDisplay = h.shares >= 1
      ? (Number.isInteger(h.shares) ? h.shares.toString() : h.shares.toFixed(2))
      : (h.shares || 0).toFixed(4);

    return `
      <div class="holding-card" style="border-left:4px solid ${sig.color}; background:${sig.bg};">
        <div class="holding-header">
          <div class="holding-top">
            <span class="holding-ticker">${h.ticker}${h.direction === 'bearish' ? ' <span style="color:var(--color-bearish);font-size:10px;">SHORT</span>' : ''}</span>
            <span class="holding-signal-badge" style="background:${sig.color};color:#000;">${sig.label}</span>
          </div>

          <!-- PROMINENT ENTRY → NOW PRICE BLOCK -->
          <div class="holding-prices-block">
            <div class="hpb-col hpb-entry">
              <div class="hpb-label">Entry</div>
              <div class="hpb-price">$${h.entryPrice?.toFixed(2) || '—'}</div>
              <div class="hpb-meta">${sharesDisplay} sh · ${entryTimestamp}</div>
            </div>
            <div class="hpb-arrow">
              <span style="color:${priceDelta !== null && priceDelta * deltaSign >= 0 ? 'var(--color-bullish)' : 'var(--color-bearish)'}">
                ${priceDelta !== null ? (priceDelta >= 0 ? '▲' : '▼') : '→'}
              </span>
            </div>
            <div class="hpb-col hpb-current">
              <div class="hpb-label">Now</div>
              <div class="hpb-price">$${h.currentPrice?.toFixed(2) || '—'}</div>
              <div class="hpb-meta ${dailyClass}">
                ${h.dailyChangePct !== null && h.dailyChangePct !== undefined
                  ? `${h.dailyChangePct >= 0 ? '+' : ''}${h.dailyChangePct}% today`
                  : (priceDelta !== null ? `${priceDelta >= 0 ? '+' : ''}${priceDelta.toFixed(2)}% vs entry` : '—')}
              </div>
            </div>
          </div>

          <div class="holding-pnl-row">
            <span class="holding-return ${retClass}">${(h.unrealizedPct || 0) >= 0 ? '+' : ''}${h.unrealizedPct}%</span>
            <span class="holding-pnl ${retClass}">${(h.unrealizedPnl || 0) >= 0 ? '+' : ''}$${Math.abs(h.unrealizedPnl || 0).toFixed(2)}</span>
            <span class="holding-alpha-badge ${alphaClass}" title="Alpha vs SPY since entry">α ${(h.alphaPct || 0) >= 0 ? '+' : ''}${h.alphaPct !== null ? h.alphaPct : '—'}pp</span>
          </div>
        </div>

        <div class="holding-metrics">
          <div class="holding-metric">
            <div class="metric-label">Stop</div>
            <div class="metric-value" style="color:${stopBarColor}">${distStopPct !== null ? (distStopPct >= 0 ? distStopPct.toFixed(1) + '%' : 'HIT') : '—'}</div>
            <div class="metric-sub">$${h.stopLoss?.toFixed(2)}</div>
          </div>
          <div class="holding-metric">
            <div class="metric-label">Target</div>
            <div class="metric-value" style="color:${targetBarColor}">${distTargetPct !== null ? (distTargetPct >= 0 ? distTargetPct.toFixed(1) + '%' : 'HIT') : '—'}</div>
            <div class="metric-sub">$${h.takeProfit?.toFixed(2)}</div>
          </div>
          <div class="holding-metric">
            <div class="metric-label">Age</div>
            <div class="metric-value" style="color:${ageBarColor}">${h.ageDays}d</div>
            <div class="metric-sub">max ${h.maxHoldDays}d</div>
          </div>
          <div class="holding-metric">
            <div class="metric-label">Signals</div>
            <div class="metric-value" style="color:${freshnessColor};font-size:11px;text-transform:uppercase;">${h.signalFreshness}</div>
            <div class="metric-sub">${newSigParts.join(' · ')} new</div>
          </div>
        </div>

        <div class="holding-conviction-row">
          <span class="holding-conviction">${h.conviction || 'standard'}</span>
          <span class="holding-regime" title="Regime at entry → now">${h.regimeAtEntry} → ${h.regimeNow}${h.regimeDeteriorated ? ' ⚠' : ''}</span>
          ${h.stopMethod === 'ATR' ? '<span class="holding-atr-tag" title="Stop/target computed from 14-day ATR (volatility-adjusted)">ATR stops</span>' : ''}
        </div>

        ${h.exitPlan ? `<div class="holding-exit-plan" title="Your pre-committed exit plan from entry"><span class="plan-label">Your exit plan:</span> "${h.exitPlan}"</div>` : ''}

        <div class="holding-reasons">
          <div class="reasons-header">Why ${sig.label}:</div>
          <ul class="reasons-list">${reasonsHtml}</ul>
        </div>

        <div class="holding-actions">
          <button class="btn-holding-exit" onclick="window._paperExit('${h.id}')" style="background:${h.exitSignal === 'EXIT_NOW' ? 'var(--color-bearish)' : 'transparent'};color:${h.exitSignal === 'EXIT_NOW' ? '#000' : 'var(--color-bearish)'};">Close Position</button>
        </div>
      </div>
    `;
  }


  // =============================================
  // RENDER: INTELLIGENCE BRIEFING
  // =============================================

  function renderBriefing() {
    const panel = document.getElementById('briefing-panel');
    if (!panel) return;

    const briefing = generateBriefing(ACTIVE_DATA);
    const { convergenceAlerts, anomalies, sectorNarratives } = briefing;

    let html = '';

    // Convergence Alerts
    if (convergenceAlerts.length > 0) {
      html += `<div class="briefing-block">
        <div class="briefing-block-title">Convergence Alerts <span class="count-badge">${convergenceAlerts.length}</span></div>`;
      convergenceAlerts.forEach(alert => {
        const borderClass = alert.direction === 'bearish' ? 'bearish-border' : alert.direction !== 'bullish' ? 'mixed-border' : '';
        html += `<div class="briefing-convergence-item ${borderClass}" data-ticker="${alert.ticker}" role="button" tabindex="0" style="cursor:pointer">
          <div class="briefing-convergence-ticker">${alert.ticker} — ${alert.company}</div>
          <div class="briefing-convergence-narrative">${alert.narrative}</div>
          <div class="briefing-convergence-sources">
            ${alert.sources.map(s => `<span class="signal-tag ${s}">${sourceLabel(s)}</span>`).join('')}
            <span class="thesis-meta">${alert.sourceCount} sources · Score ${alert.score.toFixed(1)}</span>
          </div>
        </div>`;
      });
      html += '</div>';
    }

    // Smart Catalysts — prediction market + congressional trade alignment
    const catalysts = (ACTIVE_DATA.smartCatalysts || []).slice(0, 5);
    if (catalysts.length > 0) {
      html += `<div class="briefing-block">
        <div class="briefing-block-title" style="color: var(--color-bull);">Smart Catalysts <span class="count-badge" style="background: var(--color-bull);">${catalysts.length}</span></div>`;
      catalysts.forEach(c => {
        const strengthBar = '|'.repeat(Math.min(10, c.catalyst_strength || 0));
        const strengthEmpty = '|'.repeat(Math.max(0, 10 - (c.catalyst_strength || 0)));
        const alignIcon = c.direction_aligned ? 'ALIGNED' : 'DIVERGENT';
        const alignClass = c.direction_aligned ? 'color: var(--color-bull)' : 'color: var(--color-bear)';
        html += `<div class="briefing-anomaly-item" data-ticker="${c.ticker}" role="button" tabindex="0" style="cursor:pointer; border-left: 3px solid var(--color-bull);">
          <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px;">
            <span style="font-weight: 700; font-family: var(--font-mono); font-size: var(--text-sm);">${c.ticker}</span>
            <span style="font-size: var(--text-xs); ${alignClass}; font-weight: 600;">${alignIcon}</span>
          </div>
          <div style="font-size: var(--text-sm); color: var(--color-text-secondary); margin-bottom: 4px;">${c.narrative || ''}</div>
          <div style="font-size: var(--text-xs); color: var(--color-text-faint); display: flex; gap: 12px;">
            <span>${c.platform || 'Prediction'} ${c.probability}% (${c.prob_change7d > 0 ? '+' : ''}${c.prob_change7d}pp)</span>
            <span style="font-family: var(--font-mono); color: var(--color-bull);">${strengthBar}</span><span style="font-family: var(--font-mono); color: var(--color-text-faint);">${strengthEmpty}</span>
          </div>
        </div>`;
      });
      html += '</div>';
    }

    // Anomalies
    const notableAnomalies = anomalies.filter(a => a.type !== 'routine');
    const routineAnomalies = anomalies.filter(a => a.type === 'routine');

    if (notableAnomalies.length > 0) {
      html += `<div class="briefing-block">
        <div class="briefing-block-title">Anomaly Flags <span class="count-badge">${notableAnomalies.length}</span></div>`;
      notableAnomalies.forEach(a => {
        html += `<div class="briefing-anomaly-item" data-ticker="${a.ticker}" role="button" tabindex="0" style="cursor:pointer">
          <span class="anomaly-badge ${a.type}">${a.badge}</span>
          <span class="anomaly-text">${a.text}</span>
        </div>`;
      });
      if (routineAnomalies.length > 0) {
        html += `<div style="margin-top: var(--space-2); font-size: var(--text-xs); color: var(--color-text-faint);">${routineAnomalies.length} routine 10b5-1 sale${routineAnomalies.length > 1 ? 's' : ''} (not flagged)</div>`;
      }
      html += '</div>';
    }

    // Sector Narratives (summary)
    const topSectors = sectorNarratives.filter(s => s.totalSignals >= 2).slice(0, 4);
    if (topSectors.length > 0) {
      html += `<div class="briefing-block">
        <div class="briefing-block-title">Sector Themes <span class="count-badge">${topSectors.length}</span></div>`;
      topSectors.forEach(s => {
        html += `<div class="briefing-sector-item">
          <div class="briefing-sector-name">${s.sector}</div>
          <div class="briefing-sector-narrative">${s.narrative}</div>
          <div class="briefing-sector-tickers">
            ${s.tickers.slice(0, 8).map(t => `<span class="ticker-tag ${t.direction}" data-ticker="${t.ticker}" role="button" tabindex="0">${t.ticker}</span>`).join('')}
          </div>
        </div>`;
      });
      html += '</div>';
    }

    if (html === '') {
      html = '<div style="color: var(--color-text-faint); font-size: var(--text-sm);">No convergence signals detected. Waiting for data...</div>';
    }

    panel.innerHTML = html;
  }

  function sourceLabel(source) {
    const labels = {
      insider: 'Insider', congress: 'Congress', prediction: 'Prediction',
      activist: 'Activist', institutional: 'Institutional', short_interest: 'Short Int.', edgar: 'EDGAR',
    };
    return labels[source] || source;
  }


  // =============================================
  // RENDER: CONVERGENCE THESIS CARDS
  // =============================================

  function renderConvergenceThesis() {
    const grid = document.getElementById('convergence-grid');
    if (!grid) return;

    let convergenceFiltered = convergenceData.filter(c => c.sourceCount >= 1);
    // v6: Alpha Focus mode — hide mega-caps from convergence thesis
    if (smallCapFocusMode) {
      convergenceFiltered = convergenceFiltered.filter(c => c.capTier !== 'mega' && c.capTier !== 'large');
    }
    const top = convergenceFiltered.slice(0, 8);

    if (top.length === 0) {
      grid.innerHTML = '<div style="padding: var(--space-4); color: var(--color-text-faint); font-size: var(--text-sm);">No convergence signals found.</div>';
      return;
    }

    grid.innerHTML = top.map((item, i) => {
      const dirClass = item.direction === 'bearish' ? 'bearish' :
                       item.signals.some(s => s.direction !== item.direction && s.direction !== 'neutral') ? 'mixed' : '';
      const scoreClass = item.score >= 7 ? 'high' : item.score >= 4 ? 'mid' : 'low';
      const isWatching = watchlistTickers.has(item.ticker);

      // Build thesis narrative
      const thesis = buildThesisNarrative(item);

      return `
        <div class="thesis-card ${dirClass} stagger-in" data-ticker="${item.ticker}" style="animation-delay: ${i * 40}ms" role="button" tabindex="0">
          <button class="thesis-star-btn ${isWatching ? 'active' : ''}" data-ticker="${item.ticker}" aria-label="Toggle watchlist">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="${isWatching ? 'var(--color-neutral-signal)' : 'none'}" stroke="${isWatching ? 'var(--color-neutral-signal)' : 'currentColor'}" stroke-width="2">
              <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>
            </svg>
          </button>
          <div class="thesis-card-top">
            <span class="thesis-ticker">${item.ticker}</span>
            <span class="thesis-score ${scoreClass}">${item.score.toFixed(1)}</span>
          </div>
          <div class="thesis-company">${item.company}</div>
          <div class="thesis-narrative">${thesis}</div>
          <div class="thesis-signals">
            ${item.sources.map(s => `<span class="signal-tag ${s}">${sourceLabel(s)}</span>`).join('')}
          </div>
          <div class="thesis-meta">${item.sourceCount} sources · ${item.signalCount} signals</div>
        </div>
      `;
    }).join('');
  }

  function buildThesisNarrative(item) {
    const parts = [];
    const dir = item.direction === 'bullish' ? 'bullish' : 'bearish';

    const insiderSigs = item.signals.filter(s => s.source === 'insider' || s.source === 'edgar');
    const buys = insiderSigs.filter(s => s.direction === 'bullish');
    const sells = insiderSigs.filter(s => s.direction === 'bearish');

    if (buys.length > 0) {
      const cSuite = buys.filter(s => {
        const t = (s.title || '').toUpperCase();
        return t.includes('CEO') || t.includes('CFO') || t.includes('CTO');
      });
      if (cSuite.length > 0) {
        parts.push(`${cSuite[0].title} buying ${formatMoney(cSuite[0].amount)}`);
      } else {
        parts.push(`${buys.length} insider buy${buys.length > 1 ? 's' : ''}`);
      }
    }
    if (sells.length > 0 && buys.length === 0) {
      parts.push(`${sells.length} insider sale${sells.length > 1 ? 's' : ''}`);
    }

    const congressSigs = item.signals.filter(s => s.source === 'congress');
    if (congressSigs.length > 0) {
      parts.push(`congressional ${congressSigs[0].direction === 'bullish' ? 'buying' : 'selling'}`);
    }

    const predSigs = item.signals.filter(s => s.source === 'prediction');
    if (predSigs.length > 0) {
      parts.push(`prediction market signal`);
    }

    const activistSigs = item.signals.filter(s => s.source === 'activist');
    if (activistSigs.length > 0) {
      parts.push(`activist pressure (${activistSigs[0].filer || 'hedge fund'})`);
    }

    const instSigs = item.signals.filter(s => s.source === 'institutional');
    if (instSigs.length > 0) {
      parts.push(`institutional flow`);
    }

    const siSigs = item.signals.filter(s => s.source === 'short_interest');
    if (siSigs.length > 0) {
      const si = siSigs[0];
      const change = si.changePct || si.change_pct || 0;
      parts.push(`short interest ${change < 0 ? 'declining' : 'rising'}`);
    }

    if (parts.length === 0) return 'Signal detected.';

    const joined = parts.join(', ');
    return joined.charAt(0).toUpperCase() + joined.slice(1) + ` — ${dir} convergence.`;
  }


  // =============================================
  // RENDER: SECTOR NARRATIVES
  // =============================================

  function renderSectorNarratives() {
    const grid = document.getElementById('sector-narrative-grid');
    if (!grid) return;

    const briefing = generateBriefing(ACTIVE_DATA);
    const sectors = briefing.sectorNarratives.filter(s => s.totalSignals >= 1).slice(0, 8);

    if (sectors.length === 0) {
      grid.innerHTML = '<div style="padding: var(--space-4); color: var(--color-text-faint); font-size: var(--text-sm);">No sector data available.</div>';
      return;
    }

    grid.innerHTML = sectors.map(s => `
      <div class="sector-narrative-card">
        <div class="sector-card-header">
          <span class="sector-card-name">${s.sector}</span>
          <span class="sector-card-stats">${s.totalSignals} signals · ${s.tickerCount} tickers</span>
        </div>
        <div class="sector-card-narrative">${s.narrative}</div>
        <div class="sector-card-tickers">
          ${s.tickers.slice(0, 10).map(t => `<span class="ticker-tag ${t.direction}" data-ticker="${t.ticker}" role="button" tabindex="0">${t.ticker}</span>`).join('')}
        </div>
      </div>
    `).join('');
  }


  // =============================================
  // RENDER: WATCHLIST
  // =============================================

  function renderWatchlist() {
    const section = document.getElementById('watchlist-section');
    const grid = document.getElementById('watchlist-grid');
    const countEl = document.getElementById('watchlist-count');
    if (!section || !grid) return;

    if (watchlistTickers.size === 0) { section.style.display = 'none'; return; }

    section.style.display = 'block';
    if (countEl) countEl.textContent = watchlistTickers.size;

    const fired = checkWatchlistTriggers() || [];
    const firedMap = {};
    fired.forEach(f => {
      if (!firedMap[f.ticker]) firedMap[f.ticker] = [];
      firedMap[f.ticker].push(f.trigger);
    });

    const watchlistItems = [];
    watchlistTickers.forEach(ticker => {
      const item = convergenceData.find(c => c.ticker === ticker);
      if (item) watchlistItems.push(item);
      else watchlistItems.push({ ticker, company: DEMO_DATA.COMPANY_MAP[ticker] || ticker, score: 0, direction: 'neutral', sourceCount: 0, sources: [], signals: [], signalCount: 0 });
    });

    grid.innerHTML = watchlistItems.map(item => {
      const score = item.score || 0;
      const triggers = watchlistTriggers[item.ticker]?.triggers || [];
      const tickerFired = firedMap[item.ticker] || [];

      return `
        <div class="watchlist-card" data-ticker="${item.ticker}" role="button" tabindex="0">
          <button class="wl-remove-btn" data-ticker="${item.ticker}" aria-label="Remove from watchlist">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6L6 18M6 6l12 12"/></svg>
          </button>
          <div class="wl-card-top">
            <span class="wl-ticker">${item.ticker}</span>
            <span class="wl-score" style="color: ${score >= 7 ? 'var(--color-bullish-text)' : score >= 4 ? 'var(--color-neutral-text)' : 'var(--color-text-faint)'}">
              ${score.toFixed(1)}
            </span>
          </div>
          <div class="wl-company">${item.company}</div>
          ${tickerFired.length > 0 ? `<div class="wl-alert-badge">${tickerFired.length} alert${tickerFired.length > 1 ? 's' : ''}</div>` : ''}
          ${triggers.length > 0 ? `<div class="wl-triggers">
            ${triggers.map(tr => {
              const isFired = tickerFired.some(f => f === (TRIGGER_TYPES[tr]?.label || tr));
              return `<span class="wl-trigger-tag ${isFired ? 'fired' : ''}">${TRIGGER_TYPES[tr]?.label || tr}</span>`;
            }).join('')}
          </div>` : ''}
        </div>
      `;
    }).join('');
  }


  // =============================================
  // RENDER: SMART SCORE LEADERBOARD
  // =============================================

  function renderSmartScoreGrid() {
    const grid = document.getElementById('smart-score-grid');
    if (!grid) return;

    let filtered = [...smartScoreData];
    if (activeScoreFilter === 'bullish') filtered = filtered.filter(s => s.direction === 'bullish');
    else if (activeScoreFilter === 'bearish') filtered = filtered.filter(s => s.direction === 'bearish');

    // v6: Alpha Focus mode — filter + re-sort by obscurity/alpha interest
    if (smallCapFocusMode) {
      filtered = filtered.filter(s => s.capTier !== 'mega' && s.capTier !== 'large');
      filtered.sort((a, b) => (b.alphaScore || 0) - (a.alphaScore || 0));
    }

    const top = filtered.slice(0, 20);

    if (top.length === 0) {
      grid.innerHTML = '<div style="padding: var(--space-4); color: var(--color-text-faint); font-size: var(--text-sm);">No scores to display.</div>';
      return;
    }

    const compColors = {
      insider: 'seg-insider', congress: 'seg-congress', prediction: 'seg-prediction',
      activist: 'seg-activist', institutional: 'seg-institutional', shortInterest: 'seg-shortInterest',
    };

    const compLabels = {
      insider: 'Ins', congress: 'Cng', prediction: 'Prd',
      activist: 'Act', institutional: 'Inst', shortInterest: 'SI',
    };

    grid.innerHTML = top.map((item, i) => {
      const scoreClass = item.smartScore >= 70 ? 'score-high' : item.smartScore >= 40 ? 'score-mid' : 'score-low';
      const dirArrow = item.direction === 'bullish' ? '▲ bullish' : item.direction === 'bearish' ? '▼ bearish' : '● neutral';

      const total = Object.values(item.components).reduce((a, v) => a + v, 0) || 1;
      const barSegments = Object.entries(item.components)
        .filter(([_, v]) => v > 0)
        .map(([comp, val]) => `<div class="ssc-bar-segment ${compColors[comp]}" style="width: ${(val / total * 100).toFixed(1)}%"></div>`)
        .join('');

      const compText = Object.entries(item.components)
        .filter(([_, v]) => v > 0)
        .map(([comp, val]) => `<span class="ssc-comp-item"><span class="ssc-comp-dot" style="background:${getCompColor(comp)};width:6px;height:6px;border-radius:50%;display:inline-block"></span>${compLabels[comp]}:${val}</span>`)
        .join('');

      const tier = item.capTier || 'unknown';
      const boostPct = item.capMultiplier ? Math.round((item.capMultiplier - 1) * 100) : 0;
      const boostTag = boostPct > 0 ? `<span class="ssc-boost">+${boostPct}%</span>` : boostPct < 0 ? `<span class="ssc-penalty">${boostPct}%</span>` : '';

      return `
        <div class="smart-score-card stagger-in" data-ticker="${item.ticker}" style="animation-delay: ${i * 40}ms" role="button" tabindex="0">
          <div class="ssc-top">
            <span class="ssc-ticker">${item.ticker}</span>
            <span class="ssc-cap-badge ${capTierClass(tier)}">${capTierLabel(tier)}</span>
            <span class="ssc-score ${scoreClass}">★ ${item.smartScore}${boostTag}</span>
          </div>
          <div class="ssc-company">
            <span>${item.company}</span>
            <span class="ssc-direction ${item.direction}">${dirArrow}</span>
          </div>
          <div class="ssc-bar-container">
            <div class="ssc-component-bar">${barSegments}</div>
          </div>
          <div class="ssc-meta">${item.sourceCount} sources · ${item.signalCount} signals${smallCapFocusMode && item.alphaScore ? ` · <span class="ssc-alpha-score">α${item.alphaScore}</span>` : ''}</div>
          <div class="ssc-components">${compText}</div>
        </div>
      `;
    }).join('');
  }

  function getCompColor(comp) {
    const map = { insider: '#22c55e', congress: '#f59e0b', prediction: '#a78bfa', activist: '#e67e22', institutional: '#9b59b6', shortInterest: '#e74c3c' };
    return map[comp] || '#888';
  }


  // =============================================
  // RENDER: SECTOR HEATMAP (Data Terminal)
  // =============================================

  function renderSectorHeatmap() {
    const grid = document.getElementById('sector-grid');
    if (!grid) return;

    const metadata = ACTIVE_DATA.tickerMetadata || [];
    if (metadata.length === 0) {
      grid.innerHTML = '<div style="padding: var(--space-4); color: var(--color-text-faint); font-size: var(--text-sm);">No sector data.</div>';
      return;
    }

    const sectors = {};
    metadata.forEach(tm => {
      if (!tm.sector) return;
      if (activeCapFilter !== 'all' && tm.marketCapTier !== activeCapFilter) return;
      if (!sectors[tm.sector]) sectors[tm.sector] = { tickers: [], signals: 0, totalScore: 0, count: 0 };
      const s = sectors[tm.sector];
      s.tickers.push(tm.ticker);
      const conv = convergenceData.find(c => c.ticker === tm.ticker);
      if (conv) {
        s.signals += conv.signalCount;
        const ss = smartScoreData.find(sc => sc.ticker === tm.ticker);
        if (ss) { s.totalScore += ss.smartScore; s.count++; }
      }
    });

    const sectorList = Object.entries(sectors)
      .map(([name, data]) => ({
        name,
        avgScore: data.count > 0 ? Math.round(data.totalScore / data.count) : 0,
        signals: data.signals,
        tickerCount: data.tickers.length,
        topTickers: data.tickers
          .map(t => ({ ticker: t, score: (smartScoreData.find(s => s.ticker === t) || {}).smartScore || 0 }))
          .sort((a, b) => b.score - a.score)
          .slice(0, 3),
      }))
      .filter(s => s.signals > 0 || s.tickerCount > 0)
      .sort((a, b) => b.avgScore - a.avgScore || b.signals - a.signals);

    if (sectorList.length === 0) {
      grid.innerHTML = '<div style="padding: var(--space-4); color: var(--color-text-faint); font-size: var(--text-sm);">No sectors match this filter.</div>';
      return;
    }

    grid.innerHTML = sectorList.map(sector => {
      const scorePct = sector.avgScore;
      let fillColor;
      if (scorePct >= 60) fillColor = 'var(--color-bullish)';
      else if (scorePct <= 40) fillColor = 'var(--color-bearish)';
      else fillColor = 'var(--color-neutral-signal)';
      const scoreClass = scorePct >= 60 ? 'color: var(--color-bullish-text)' : scorePct <= 40 ? 'color: var(--color-bearish-text)' : 'color: var(--color-neutral-text)';
      const topStr = sector.topTickers.map(t => `<span class="sector-top-ticker" data-ticker="${t.ticker}">${t.ticker}</span> (${t.score})`).join(' · ');

      return `
        <div class="sector-tile">
          <div class="sector-tile-name">${sector.name}</div>
          <div class="sector-score-bar">
            <div class="sector-score-fill" style="width: ${scorePct}%; background: ${fillColor}"></div>
          </div>
          <div class="sector-meta">
            <span>${sector.signals} signals · ${sector.tickerCount} tickers</span>
            <span class="sector-score-value" style="${scoreClass}">Avg: ${sector.avgScore}</span>
          </div>
          <div class="sector-tickers">Top: ${topStr || '—'}</div>
        </div>
      `;
    }).join('');
  }


  // =============================================
  // RENDER: DATA TABLES (Insider, Congress, etc.)
  // =============================================

  function getCurrentInsiderTrades() {
    if (searchTicker) {
      const allInsider = [];
      convergenceData.forEach(c => {
        c.signals.filter(s => s.source === 'insider').forEach(s => {
          if (!allInsider.find(x => x.id === s.id)) allInsider.push(s);
        });
      });
      return allInsider.length > 0 ? allInsider : ACTIVE_DATA.insiderTrades.filter(t => t.ticker === searchTicker);
    }
    return ACTIVE_DATA.insiderTrades;
  }

  function getFilteredInsiderTrades() {
    let trades = [...getCurrentInsiderTrades()];
    const f = activeFilters.insider;
    if (f.type === 'buy') trades = trades.filter(t => t.direction === 'bullish');
    if (f.type === 'sell') trades = trades.filter(t => t.direction === 'bearish');
    if (f.type === 'ceo') trades = trades.filter(t => t.title.includes('CEO') || t.title.includes('CFO'));
    const { col, dir } = sortState.insider;
    trades.sort((a, b) => {
      let va, vb;
      switch (col) {
        case 'date': va = a.date; vb = b.date; break;
        case 'ticker': va = a.ticker; vb = b.ticker; break;
        case 'value': va = a.amount; vb = b.amount; break;
        case 'strength': va = a.strength; vb = b.strength; break;
        default: va = a.date; vb = b.date;
      }
      if (va < vb) return dir === 'asc' ? -1 : 1;
      if (va > vb) return dir === 'asc' ? 1 : -1;
      return 0;
    });
    return trades;
  }

  function renderInsiderTable() {
    const tbody = document.getElementById('insider-tbody');
    if (!tbody) return;
    const trades = getFilteredInsiderTrades();
    const count = document.getElementById('insider-count');
    if (count) count.textContent = trades.length;
    if (trades.length === 0) {
      tbody.innerHTML = '<tr><td colspan="6" style="padding: var(--space-4); color: var(--color-text-faint); text-align: center;">No insider trades found</td></tr>';
      return;
    }
    tbody.innerHTML = trades.map(t => {
      const rowClass = t.direction === 'bullish' ? 'row-bullish' : t.direction === 'bearish' ? 'row-bearish' : '';
      const badgeClass = (t.type || '').includes('Buy') ? 'badge-buy' : 'badge-sell';
      return `
        <tr class="${rowClass}" data-ticker="${t.ticker}">
          <td class="cell-mono">${formatDate(t.date)}</td>
          <td class="cell-ticker">${t.ticker}</td>
          <td class="cell-name" title="${t.insider}, ${t.title}">${t.insider}</td>
          <td><span class="badge ${badgeClass}">${(t.type || '').includes('Buy') ? 'BUY' : 'SELL'}</span></td>
          <td class="cell-mono">${formatMoney(t.amount)}</td>
          <td><div class="strength-bar">${renderStrengthPips(t.strength)}</div></td>
        </tr>
      `;
    }).join('');
  }

  function getCurrentCongressTrades() {
    if (searchTicker) {
      const all = [];
      convergenceData.forEach(c => {
        c.signals.filter(s => s.source === 'congress').forEach(s => {
          if (!all.find(x => x.id === s.id)) all.push(s);
        });
      });
      return all.length > 0 ? all : ACTIVE_DATA.congressionalTrades.filter(t => t.ticker === searchTicker);
    }
    return ACTIVE_DATA.congressionalTrades;
  }

  function getFilteredCongressTrades() {
    let trades = [...getCurrentCongressTrades()];
    const f = activeFilters.congress;
    if (f.type === 'buy') trades = trades.filter(t => t.direction === 'bullish');
    if (f.type === 'sell') trades = trades.filter(t => t.direction === 'bearish');
    if (f.party === 'D') trades = trades.filter(t => t.party === 'D');
    if (f.party === 'R') trades = trades.filter(t => t.party === 'R');
    if (f.chamber === 'Senate') trades = trades.filter(t => t.chamber === 'Senate');
    if (f.chamber === 'House') trades = trades.filter(t => t.chamber === 'House');
    const { col, dir } = sortState.congress;
    trades.sort((a, b) => {
      let va, vb;
      switch (col) {
        case 'date': va = a.date; vb = b.date; break;
        case 'ticker': va = a.ticker; vb = b.ticker; break;
        case 'delay': va = a.filingDelay; vb = b.filingDelay; break;
        case 'strength': va = a.strength; vb = b.strength; break;
        default: va = a.date; vb = b.date;
      }
      if (va < vb) return dir === 'asc' ? -1 : 1;
      if (va > vb) return dir === 'asc' ? 1 : -1;
      return 0;
    });
    return trades;
  }

  function renderCongressTable() {
    const tbody = document.getElementById('congress-tbody');
    if (!tbody) return;
    const trades = getFilteredCongressTrades();
    const count = document.getElementById('congress-count');
    if (count) count.textContent = trades.length;
    if (trades.length === 0) {
      tbody.innerHTML = '<tr><td colspan="7" style="padding: var(--space-4); color: var(--color-text-faint); text-align: center;">No congressional trades found</td></tr>';
      return;
    }
    tbody.innerHTML = trades.map(t => {
      const rowClass = t.direction === 'bullish' ? 'row-bullish' : t.direction === 'bearish' ? 'row-bearish' : '';
      const partyBadge = t.party === 'D' ? 'badge-dem' : 'badge-rep';
      const delayClass = (t.filingDelay || 0) > 30 ? 'late' : '';
      return `
        <tr class="${rowClass}" data-ticker="${t.ticker}">
          <td class="cell-mono">${formatDate(t.date)}</td>
          <td class="cell-ticker">${t.ticker}</td>
          <td class="cell-name" title="${t.lawmaker}">${t.lawmaker}</td>
          <td><span class="badge ${partyBadge}">${t.party}</span></td>
          <td class="cell-mono">${t.amountRange || formatMoney(t.amount)}</td>
          <td class="filing-delay ${delayClass}">${t.filingDelay || 0}d</td>
          <td><div class="strength-bar">${renderStrengthPips(t.strength)}</div></td>
        </tr>
      `;
    }).join('');
  }

  function getCurrentPredictionSignals() {
    if (searchTicker) {
      const all = [];
      convergenceData.forEach(c => {
        c.signals.filter(s => s.source === 'prediction').forEach(s => {
          if (!all.find(x => x.id === s.id || x.event === s.event)) all.push(s);
        });
      });
      return all.length > 0 ? all : ACTIVE_DATA.predictionMarketSignals.filter(s => s.affectedTickers?.includes(searchTicker) || s.ticker === searchTicker);
    }
    return ACTIVE_DATA.predictionMarketSignals;
  }

  function renderPredictionCards() {
    const container = document.getElementById('prediction-list');
    if (!container) return;
    const signals = getCurrentPredictionSignals();
    const count = document.getElementById('prediction-count');
    if (count) count.textContent = signals.length;
    if (signals.length === 0) {
      container.innerHTML = '<div style="padding: var(--space-4); color: var(--color-text-faint); font-size: var(--text-sm); text-align: center;">No prediction market signals</div>';
      return;
    }
    container.innerHTML = signals.map(s => {
      const changeClass = s.change7d > 0 ? 'positive' : s.change7d < 0 ? 'negative' : '';
      const changePrefix = s.change7d > 0 ? '+' : '';
      const tickers = s.affectedTickers || [s.ticker];
      return `
        <div class="prediction-card" data-tickers="${tickers.join(',')}">
          <div class="pred-title">${s.event}</div>
          <div class="pred-prob-row">
            <span class="pred-prob">${s.probability}%</span>
            <span class="pred-change ${changeClass}">${changePrefix}${s.change7d}% 7d</span>
            <div class="pred-strength"><div class="strength-bar">${renderStrengthPips(s.strength)}</div></div>
          </div>
          <div class="pred-bar"><div class="pred-bar-fill" style="width: ${s.probability}%"></div></div>
          <div class="pred-meta">
            <div class="pred-tickers">${tickers.map(t => `<span class="pred-ticker-tag">${t}</span>`).join('')}</div>
            <span class="pred-source">${s.platform || 'Polymarket'} · ${s.volume || ''}</span>
          </div>
        </div>
      `;
    }).join('');
  }

  function renderActivistTable() {
    const tbody = document.getElementById('activist-tbody');
    if (!tbody) return;
    const data = ACTIVE_DATA.activistFilings || [];
    const count = document.getElementById('activist-count');
    if (count) count.textContent = data.length;
    if (data.length === 0) {
      tbody.innerHTML = '<tr><td colspan="6" style="padding: var(--space-4); color: var(--color-text-faint); text-align: center;">No activist filings</td></tr>';
      return;
    }
    tbody.innerHTML = data.map(t => {
      const rowClass = t.direction === 'bullish' ? 'row-bullish' : t.direction === 'bearish' ? 'row-bearish' : '';
      const pct = t.ownershipPct || t.ownership_pct || 0;
      return `
        <tr class="${rowClass}" data-ticker="${t.ticker}">
          <td class="cell-mono">${formatDate(t.date)}</td>
          <td class="cell-ticker">${t.ticker}</td>
          <td class="cell-name" title="${t.filer}">${t.filer}</td>
          <td><span class="badge badge-watch">${t.filingType || t.filing_type || '13D'}</span></td>
          <td class="cell-mono">${pct.toFixed(1)}%</td>
          <td><div class="strength-bar">${renderStrengthPips(t.strength)}</div></td>
        </tr>
      `;
    }).join('');
  }

  function renderInstitutionalTable() {
    const tbody = document.getElementById('institutional-tbody');
    if (!tbody) return;
    const data = ACTIVE_DATA.institutionalHoldings || [];
    const count = document.getElementById('institutional-count');
    if (count) count.textContent = data.length;
    if (data.length === 0) {
      tbody.innerHTML = '<tr><td colspan="6" style="padding: var(--space-4); color: var(--color-text-faint); text-align: center;">No institutional data</td></tr>';
      return;
    }
    tbody.innerHTML = data.map(t => {
      const rowClass = t.direction === 'bullish' ? 'row-bullish' : t.direction === 'bearish' ? 'row-bearish' : '';
      const changePct = t.changePct || t.change_pct || 0;
      const changeClass = changePct > 0 ? 'color: var(--color-bullish-text)' : changePct < 0 ? 'color: var(--color-bearish-text)' : '';
      const changePrefix = changePct > 0 ? '+' : '';
      return `
        <tr class="${rowClass}" data-ticker="${t.ticker}">
          <td class="cell-mono">${formatDate(t.date)}</td>
          <td class="cell-ticker">${t.ticker}</td>
          <td class="cell-name" title="${t.institution}">${t.institution}</td>
          <td class="cell-mono" style="${changeClass}">${changePrefix}${changePct}%</td>
          <td class="cell-mono">${formatMoney(t.value)}</td>
          <td><div class="strength-bar">${renderStrengthPips(t.strength)}</div></td>
        </tr>
      `;
    }).join('');
  }

  function renderShortInterestTable() {
    const tbody = document.getElementById('short-interest-tbody');
    if (!tbody) return;
    const data = ACTIVE_DATA.shortInterest || [];
    const count = document.getElementById('short-interest-count');
    if (count) count.textContent = data.length;
    if (data.length === 0) {
      tbody.innerHTML = '<tr><td colspan="6" style="padding: var(--space-4); color: var(--color-text-faint); text-align: center;">No short interest data</td></tr>';
      return;
    }
    tbody.innerHTML = data.map(t => {
      const rowClass = t.direction === 'bullish' ? 'row-bullish' : t.direction === 'bearish' ? 'row-bearish' : '';
      const siPct = t.shortPctFloat || t.short_pct_float || 0;
      const changePct = t.changePct || t.change_pct || 0;
      const dtc = t.daysToCover || t.days_to_cover || 0;
      const changeClass = changePct > 0 ? 'color: var(--color-bearish-text)' : changePct < 0 ? 'color: var(--color-bullish-text)' : '';
      const changePrefix = changePct > 0 ? '+' : '';
      return `
        <tr class="${rowClass}" data-ticker="${t.ticker}">
          <td class="cell-mono">${formatDate(t.date)}</td>
          <td class="cell-ticker">${t.ticker}</td>
          <td class="cell-mono" style="${siPct > 15 ? 'color: var(--color-bearish-text)' : ''}">${siPct.toFixed(1)}%</td>
          <td class="cell-mono" style="${changeClass}">${changePrefix}${changePct}%</td>
          <td class="cell-mono">${dtc.toFixed(1)}d</td>
          <td><div class="strength-bar">${renderStrengthPips(t.strength)}</div></td>
        </tr>
      `;
    }).join('');
  }


  // =============================================
  // SIGNAL TIMELINE CHART
  // =============================================

  function getChartColors() {
    const cs = getComputedStyle(document.documentElement);
    return {
      insider: cs.getPropertyValue('--color-bullish').trim() || '#22c55e',
      congress: cs.getPropertyValue('--color-neutral-signal').trim() || '#f59e0b',
      prediction: cs.getPropertyValue('--color-prediction').trim() || '#a78bfa',
      activist: '#e67e22',
      institutional: '#9b59b6',
      shortInterest: '#e74c3c',
      grid: cs.getPropertyValue('--color-divider').trim() || '#2a2a38',
      text: cs.getPropertyValue('--color-text-faint').trim() || '#55556a',
    };
  }

  function renderTimelineChart() {
    const canvas = document.getElementById('timeline-chart');
    if (!canvas) return;

    const colors = getChartColors();
    const allSignals = [
      ...(ACTIVE_DATA.insiderTrades || []).map(s => ({ ...s, source: 'insider' })),
      ...(ACTIVE_DATA.congressionalTrades || []).map(s => ({ ...s, source: 'congress' })),
      ...(ACTIVE_DATA.predictionMarketSignals || []).map(s => ({ ...s, source: 'prediction' })),
      ...(ACTIVE_DATA.activistFilings || []).map(s => ({ ...s, source: 'activist' })),
      ...(ACTIVE_DATA.institutionalHoldings || []).map(s => ({ ...s, source: 'institutional' })),
      ...(ACTIVE_DATA.shortInterest || []).map(s => ({ ...s, source: 'shortInterest' })),
    ].filter(s => s.date);

    const now = new Date();
    const cutoff = new Date(now);
    cutoff.setDate(cutoff.getDate() - timelineRange);
    const cutoffStr = cutoff.toISOString().split('T')[0];
    const filtered = allSignals.filter(s => s.date >= cutoffStr);
    const mkPoints = (src) => filtered.filter(s => s.source === src).map(s => ({ x: s.date, y: s.strength, r: s.strength * 2 + 2 }));

    if (timelineChart) timelineChart.destroy();

    timelineChart = new Chart(canvas, {
      type: 'bubble',
      data: {
        datasets: [
          { label: 'Insider', data: mkPoints('insider'), backgroundColor: colors.insider + '80', borderColor: colors.insider, borderWidth: 1 },
          { label: 'Congress', data: mkPoints('congress'), backgroundColor: colors.congress + '80', borderColor: colors.congress, borderWidth: 1 },
          { label: 'Prediction', data: mkPoints('prediction'), backgroundColor: colors.prediction + '80', borderColor: colors.prediction, borderWidth: 1 },
          { label: 'Activist', data: mkPoints('activist'), backgroundColor: colors.activist + '80', borderColor: colors.activist, borderWidth: 1 },
          { label: 'Instit.', data: mkPoints('institutional'), backgroundColor: colors.institutional + '80', borderColor: colors.institutional, borderWidth: 1 },
          { label: 'Short Int.', data: mkPoints('shortInterest'), backgroundColor: colors.shortInterest + '80', borderColor: colors.shortInterest, borderWidth: 1 },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: {
            display: true, position: 'top',
            labels: {
              color: colors.text, font: { family: "'Inter', sans-serif", size: 11 },
              boxWidth: 8, boxHeight: 8, useBorderRadius: true, borderRadius: 4, padding: 12,
            },
          },
          tooltip: {
            backgroundColor: 'rgba(16, 16, 24, 0.95)',
            titleFont: { family: "'JetBrains Mono', monospace", size: 11 },
            bodyFont: { family: "'Inter', sans-serif", size: 11 },
            padding: 10, cornerRadius: 6,
            callbacks: {
              label: function(ctx) {
                const d = ctx.raw;
                return `${ctx.dataset.label}: Strength ${d.y} on ${d.x}`;
              },
            },
          },
        },
        scales: {
          x: {
            type: 'category',
            labels: (() => {
              const labels = new Set();
              filtered.forEach(s => labels.add(s.date));
              return Array.from(labels).sort();
            })(),
            grid: { color: colors.grid + '40' },
            ticks: {
              color: colors.text, font: { family: "'JetBrains Mono', monospace", size: 10 },
              maxRotation: 45,
              callback: function(val) {
                const label = this.getLabelForValue(val);
                const d = new Date(label + 'T00:00:00');
                return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
              },
            },
          },
          y: {
            min: 0, max: 6,
            grid: { color: colors.grid + '40' },
            ticks: { color: colors.text, font: { family: "'JetBrains Mono', monospace", size: 10 }, stepSize: 1 },
            title: { display: true, text: 'Signal Strength', color: colors.text, font: { family: "'Inter', sans-serif", size: 11 } },
          },
        },
      },
    });
  }


  // =============================================
  // FULL DETAIL PAGE
  // =============================================

  // Open detail for a ticker that may or may not be in the current convergence list.
  // Used by holdings cards (holdings can outlive the signal window).
  function openDetailByTicker(ticker) {
    const existing = convergenceData.find(c => c.ticker === ticker);
    if (existing) { openDetail(ticker); return; }
    // Synthesize a minimal item so the detail page still renders research + news
    const meta = (ACTIVE_DATA.tickerMetadata || []).find(m => m.ticker === ticker) || {};
    const stub = {
      ticker,
      company: meta.companyName || ticker,
      score: 0,
      signals: [],
      sourceCount: 0,
      effectiveSourceCount: 0,
      directSourceCount: 0,
      conviction: 'none',
    };
    // Temporarily push into convergenceData so openDetail finds it, then open.
    convergenceData.push(stub);
    openDetail(ticker);
  }
  window.openDetailByTicker = openDetailByTicker;

  function openDetail(ticker) {
    const item = convergenceData.find(c => c.ticker === ticker);
    if (!item) return;

    activeTicker = ticker;

    document.getElementById('detail-page-ticker').textContent = ticker;
    document.getElementById('detail-page-company').textContent = item.company;
    document.getElementById('detail-page-score').textContent = item.score.toFixed(1);

    const deltaEl = document.getElementById('detail-page-delta');
    const delta = getScoreDelta(ticker, item.score);
    if (delta !== null && deltaEl) {
      deltaEl.textContent = `${delta > 0 ? '↑' : '↓'} ${Math.abs(delta).toFixed(1)}`;
      deltaEl.className = `detail-page-delta ${delta > 0 ? 'delta-up' : 'delta-down'}`;
      deltaEl.style.display = '';
    } else if (deltaEl) {
      deltaEl.style.display = 'none';
    }

    const watchBtn = document.getElementById('detail-watchlist-btn');
    if (watchBtn) watchBtn.classList.toggle('active', watchlistTickers.has(ticker));

    const bySource = { insider: [], congress: [], prediction: [], activist: [], institutional: [], short_interest: [], edgar: [], political: [], supply_chain: [], uoa: [], social_velocity: [] };
    item.signals.forEach(s => {
      if (bySource[s.source]) bySource[s.source].push(s);
    });

    // Render score breakdown panel (explains how the badge score was computed + age staleness)
    _renderScoreBreakdown(item, bySource);

    const body = document.getElementById('detail-page-signals');
    body.innerHTML = '';

    const sourceConfig = {
      insider: { label: 'Insider Trades', dotClass: 'insider' },
      congress: { label: 'Congressional Trades', dotClass: 'congress' },
      prediction: { label: 'Prediction Markets', dotClass: 'prediction' },
      activist: { label: 'Activist Filings', dotClass: 'activist' },
      institutional: { label: 'Institutional Flow', dotClass: 'institutional' },
      short_interest: { label: 'Short Interest', dotClass: 'short-interest' },
      edgar: { label: 'EDGAR Form 4', dotClass: 'insider' },
      political: { label: 'Political / Regulatory', dotClass: 'political' },
      supply_chain: { label: 'Supply Chain / Commodity', dotClass: 'supply-chain' },
      uoa: { label: 'Unusual Options Activity', dotClass: 'uoa' },
      social_velocity: { label: 'Social Velocity', dotClass: 'social' },
    };

    for (const [src, signals] of Object.entries(bySource)) {
      if (signals.length === 0) continue;
      const config = sourceConfig[src];
      const group = document.createElement('div');
      group.className = 'detail-signal-group';
      group.innerHTML = `
        <div class="detail-group-title">
          <span class="dot ${config.dotClass}"></span>
          ${config.label} (${signals.length})
        </div>
        ${signals.map(s => {
          const link = _getSignalSourceUrl(s, ticker);
          const clickableClass = link ? 'detail-signal-item dsi-clickable' : 'detail-signal-item';
          const wrapper = link
            ? `<a href="${link}" target="_blank" rel="noopener noreferrer" class="${clickableClass}">`
            : `<div class="${clickableClass}">`;
          const closer = link ? '</a>' : '</div>';
          const linkIcon = link
            ? `<svg class="dsi-link-icon" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>`
            : '';
          return `${wrapper}
            <div class="dsi-date">${formatDate(s.date)} · Strength: ${s.strength}${linkIcon}</div>
            <div class="dsi-desc">${s.detail}</div>
          ${closer}`;
        }).join('')}
      `;
      body.appendChild(group);
    }

    // Render company overview (who is this company)
    _renderCompanyOverview(item);

    // Live research panel (quote + financials + recent news) — async, non-blocking
    _renderTickerResearch(item.ticker);

    renderDetailChart(item);

    document.getElementById('detail-page').style.display = 'block';
    document.getElementById('main-content').style.display = 'none';
  }

  // =============================================
  // SIGNAL SOURCE URL GENERATION
  // =============================================

  // Detect OTC tickers — sites like Finviz/MarketWatch/StockAnalysis don't support them.
  // Three checks: cap-tier unknown (no metadata), company name tagged "(OTC)", or F-suffix (foreign OTC convention).
  function _isOtcTicker(ticker) {
    if (!ticker) return false;
    // 1. Cap-tier unknown (no metadata in our system)
    if (getCapTier(ticker, ACTIVE_DATA) === 'unknown') return true;
    // 2. Company name marked as OTC in metadata
    const meta = (ACTIVE_DATA.tickerMetadata || []).find(m => m.ticker === ticker);
    if (meta && meta.companyName && /\(OTC/i.test(meta.companyName)) return true;
    // 3. Foreign OTC convention — 5-letter tickers ending in F (e.g. FINMF, HESAF, BABAF)
    // NOTE: not all 5-letter F tickers are OTC (e.g. ONEOK is OKE), but it's a strong heuristic
    if (ticker.length === 5 && /F$/.test(ticker)) return true;
    return false;
  }

  function _getSignalSourceUrl(signal, ticker) {
    // If the signal already has a URL, use it directly
    if (signal.url || signal.link) return signal.url || signal.link;
    const src = signal.source;
    const t = encodeURIComponent(ticker);
    const eventQuery = encodeURIComponent(signal.event || signal.detail || ticker);
    const isOtc = _isOtcTicker(ticker);
    // SEC EDGAR full-text search UI (user-facing HTML page — NOT the JSON API)
    // Format: https://efts.sec.gov/LATEST/search-index?q=...&forms=...  is the JSON API.
    // The user-facing search UI is at https://www.sec.gov/cgi-bin/browse-edgar for
    // per-company filing browsing, which is the most reliable way to find filings.
    switch (src) {
      case 'insider':
      case 'edgar':
        // EDGAR company browse — filter to Form 4 (insider transactions)
        return `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${t}&type=4&dateb=&owner=include&count=40`;
      case 'congress':
        // Capitol Trades — their public search URL; if ticker doesn't match they show a "no results"
        // Fallback via Google site: search which is more forgiving of URL structure changes.
        return `https://www.google.com/search?q=${t}+site%3Acapitoltrades.com`;
      case 'prediction': {
        // Prediction market event search — use Google site: search for reliability
        const platform = (signal.platform || '').toLowerCase();
        if (platform.includes('kalshi')) {
          return `https://www.google.com/search?q=${eventQuery}+site%3Akalshi.com`;
        }
        return `https://www.google.com/search?q=${eventQuery}+site%3Apolymarket.com`;
      }
      case 'activist':
        // SEC Schedule 13D/G filings for this company
        return `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${t}&type=SC+13&dateb=&owner=include&count=40`;
      case 'institutional':
        // 13F/institutional holdings — use Stock Analysis statistics page (shows ownership breakdown)
        // for US-listed; OTC falls back to OTC Markets company profile
        if (isOtc) return `https://www.otcmarkets.com/stock/${t}/overview`;
        return `https://stockanalysis.com/stocks/${t.toLowerCase()}/statistics/`;
      case 'short_interest':
        // Nasdaq Trader short-interest by symbol (works for listed); OTC fall back to Google search
        if (isOtc) return `https://www.google.com/search?q=${t}+short+interest`;
        return `https://www.nasdaqtrader.com/Trader.aspx?id=ShortIntPubSch`;
      case 'political': {
        // Direct agency news URLs (verified) — these are the most reliable
        const agency = (signal.agency || '').toUpperCase();
        if (agency === 'FDA')           return 'https://www.fda.gov/news-events/press-announcements';
        if (agency === 'FTC')           return 'https://www.ftc.gov/news-events/news/press-releases';
        if (agency === 'SEC')           return 'https://www.sec.gov/news/pressreleases';
        if (agency === 'NRC')           return 'https://www.nrc.gov/reading-rm/doc-collections/news/index.html';
        if (agency === 'FAA')           return 'https://www.faa.gov/newsroom/press-releases';
        if (agency === 'CMS')           return 'https://www.cms.gov/newsroom/press-releases';
        if (agency === 'DOD')           return 'https://www.defense.gov/News/Releases/';
        if (agency.includes('INDIA'))   return `https://www.google.com/search?q=${eventQuery}+india&tbm=nws`;
        return `https://www.google.com/search?q=${eventQuery}&tbm=nws`;
      }
      case 'supply_chain':
        // Google News search for the specific commodity/event — most flexible
        return `https://www.google.com/search?q=${eventQuery}&tbm=nws`;
      case 'uoa':
        // Barchart works for listed; OTC generally doesn't have options — use Google for OTC
        if (isOtc) return `https://www.google.com/search?q=${t}+unusual+options+activity`;
        return `https://www.barchart.com/stocks/quotes/${t}/options`;
      case 'social_velocity':
        // Google site:reddit search — Reddit's own search blocks a lot of traffic;
        // Google's indexed view of WSB posts is more reliable + richer.
        return `https://www.google.com/search?q=%24${t}+site%3Areddit.com%2Fr%2Fwallstreetbets`;
      default:
        return null;
    }
  }

  // =============================================
  // COMPANY OVERVIEW PANEL
  // =============================================

  function _renderCompanyOverview(item) {
    const el = document.getElementById('detail-company-overview');
    if (!el) return;
    const ticker = item.ticker;
    const descriptions = (ACTIVE_DATA && ACTIVE_DATA.TICKER_DESCRIPTIONS) || {};
    const meta = (ACTIVE_DATA.tickerMetadata || []).find(m => m.ticker === ticker) || {};
    const description = descriptions[ticker] || null;

    const capTier = getCapTier(ticker, ACTIVE_DATA);
    const capTierLabels = { mega: 'Mega-cap', large: 'Large-cap', mid: 'Mid-cap', small: 'Small-cap', unknown: 'OTC / Unlisted' };
    const capLabel = capTierLabels[capTier] || capTier;
    const marketCapStr = meta.marketCap
      ? meta.marketCap >= 1e12 ? `$${(meta.marketCap / 1e12).toFixed(2)}T`
        : meta.marketCap >= 1e9  ? `$${(meta.marketCap / 1e9).toFixed(1)}B`
        : meta.marketCap >= 1e6  ? `$${(meta.marketCap / 1e6).toFixed(0)}M`
        : `$${meta.marketCap.toLocaleString()}`
      : '—';

    // External research links — OTC-aware. Yahoo/Finviz/MarketWatch don't support OTC tickers,
    // so we route OTC to working alternatives (OTC Markets, BarChart, .PK suffix).
    const t = encodeURIComponent(ticker);
    const tLow = ticker.toLowerCase();
    const isOtc = _isOtcTicker(ticker);

    // Yahoo: use .PK suffix for OTC (verified returns 200 for FINMF.PK), lookup for others
    const yahooUrl = isOtc
      ? `https://finance.yahoo.com/quote/${t}.PK/`
      : `https://finance.yahoo.com/quote/${t}/`;
    const googleUrl = `https://www.google.com/search?q=${t}+stock+news&tbm=nws`;
    // SEC EDGAR company browse — works for most tickers; cgi-bin form is reliable
    const secUrl = `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${t}&type=&dateb=&owner=include&count=40`;
    // Finviz doesn't support OTC
    const finvizUrl = isOtc ? null : `https://finviz.com/quote.ashx?t=${t}`;
    const tvUrl = `https://www.tradingview.com/symbols/${t}/`;
    // MarketWatch doesn't cover OTC well
    const marketWatchUrl = isOtc ? null : `https://www.marketwatch.com/investing/stock/${tLow}`;
    // Stock Analysis works for listed, not OTC
    const stockAnalysisUrl = isOtc ? null : `https://stockanalysis.com/stocks/${tLow}/`;
    // OTC Markets works for OTC tickers only
    const otcMarketsUrl = isOtc ? `https://www.otcmarkets.com/stock/${t}/overview` : null;

    el.innerHTML = `
      <div class="signal-panel" style="max-height:none;">
        <div class="panel-header">
          <span class="panel-title">About ${ticker}</span>
          <span class="panel-subtitle" style="font-size:10px;color:var(--color-text-muted);margin-left:8px;">${meta.companyName || item.company || ticker}</span>
        </div>
        <div class="company-overview-body">
          <div class="company-tags-row">
            <span class="company-tag">${capLabel}</span>
            ${meta.sector ? `<span class="company-tag">${meta.sector}</span>` : ''}
            ${meta.industry ? `<span class="company-tag">${meta.industry}</span>` : ''}
            <span class="company-tag">Market cap ${marketCapStr}</span>
          </div>
          <div class="company-description">
            ${description
              ? description
              : `<em style="color:var(--color-text-muted)">No curated description. Use external links below to research.</em>`}
          </div>
          <div class="company-links-row">
            <span style="color:var(--color-text-muted);font-size:10px;text-transform:uppercase;letter-spacing:0.06em;margin-right:8px;">Research:</span>
            <a href="${yahooUrl}"  target="_blank" rel="noopener" class="company-link">Yahoo ↗</a>
            <a href="${googleUrl}" target="_blank" rel="noopener" class="company-link">News ↗</a>
            ${otcMarketsUrl ? `<a href="${otcMarketsUrl}" target="_blank" rel="noopener" class="company-link">OTC Markets ↗</a>` : ''}
            ${finvizUrl ? `<a href="${finvizUrl}" target="_blank" rel="noopener" class="company-link">Finviz ↗</a>` : ''}
            ${stockAnalysisUrl ? `<a href="${stockAnalysisUrl}" target="_blank" rel="noopener" class="company-link">Stock Analysis ↗</a>` : ''}
            <a href="${tvUrl}"     target="_blank" rel="noopener" class="company-link">TradingView ↗</a>
            ${marketWatchUrl ? `<a href="${marketWatchUrl}" target="_blank" rel="noopener" class="company-link">MarketWatch ↗</a>` : ''}
            <a href="${secUrl}"    target="_blank" rel="noopener" class="company-link">SEC Filings ↗</a>
          </div>
        </div>
      </div>
    `;
  }

  // =============================================
  // LIVE TICKER RESEARCH PANEL (quote + financials + recent news)
  // =============================================

  function _fmtLargeNum(n) {
    if (n === null || n === undefined || isNaN(n)) return '—';
    const abs = Math.abs(n);
    if (abs >= 1e12) return `$${(n / 1e12).toFixed(2)}T`;
    if (abs >= 1e9)  return `$${(n / 1e9).toFixed(2)}B`;
    if (abs >= 1e6)  return `$${(n / 1e6).toFixed(1)}M`;
    if (abs >= 1e3)  return `$${(n / 1e3).toFixed(1)}K`;
    return `$${n.toFixed(2)}`;
  }
  function _fmtVol(n) {
    if (n === null || n === undefined || isNaN(n)) return '—';
    if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
    if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
    if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
    return `${n}`;
  }
  function _fmtPct(n, digits = 1) {
    if (n === null || n === undefined || isNaN(n)) return '—';
    return `${(n * 100).toFixed(digits)}%`;
  }
  function _fmtNum(n, digits = 2) {
    if (n === null || n === undefined || isNaN(n)) return '—';
    return n.toFixed(digits);
  }
  function _relTime(dateStr) {
    if (!dateStr) return '';
    try {
      const then = new Date(dateStr).getTime();
      if (!then) return '';
      const diff = (Date.now() - then) / 1000;
      if (diff < 60)      return 'just now';
      if (diff < 3600)    return `${Math.round(diff / 60)}m ago`;
      if (diff < 86400)   return `${Math.round(diff / 3600)}h ago`;
      if (diff < 604800)  return `${Math.round(diff / 86400)}d ago`;
      return new Date(dateStr).toLocaleDateString();
    } catch (e) { return ''; }
  }
  function _escapeHtml(s) {
    return String(s || '').replace(/[&<>"']/g, m => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m]));
  }

  async function _renderTickerResearch(ticker) {
    const el = document.getElementById('detail-ticker-research');
    if (!el) return;

    el.innerHTML = `
      <div class="signal-panel" style="max-height:none;">
        <div class="panel-header">
          <span class="panel-title">Live Research · ${ticker}</span>
          <span class="panel-subtitle" style="font-size:10px;color:var(--color-text-muted);margin-left:8px;">Loading quote, financials &amp; news…</span>
        </div>
        <div class="tr-loading">Fetching from Yahoo Finance…</div>
      </div>
    `;

    let data;
    try {
      data = await fetchJSON(`${CGI_BIN}/api.py/ticker/research/${encodeURIComponent(ticker)}`);
    } catch (e) {
      el.innerHTML = `
        <div class="signal-panel">
          <div class="panel-header"><span class="panel-title">Live Research · ${ticker}</span></div>
          <div class="tr-error">Could not load research data. <a href="https://finance.yahoo.com/quote/${encodeURIComponent(ticker)}/" target="_blank" rel="noopener">View on Yahoo ↗</a></div>
        </div>
      `;
      return;
    }

    // Guard: render page only if this is still the active ticker
    if (activeTicker !== ticker) return;

    const q = (data && data.quote) || {};
    const news = (data && data.news) || [];

    // ---- Quote strip ----
    const changeCls = q.changePct === undefined || q.changePct === null ? '' : (q.changePct >= 0 ? 'tr-up' : 'tr-down');
    const changeStr = q.changePct !== undefined && q.changePct !== null
      ? `${q.changePct >= 0 ? '+' : ''}${q.changePct.toFixed(2)}% (${q.change >= 0 ? '+' : ''}$${Math.abs(q.change || 0).toFixed(2)})`
      : '—';

    // 52w range bar
    let rangeBar = '';
    if (q.price && q.fiftyTwoWeekLow && q.fiftyTwoWeekHigh && q.fiftyTwoWeekHigh > q.fiftyTwoWeekLow) {
      const pct = Math.max(0, Math.min(100, (q.price - q.fiftyTwoWeekLow) / (q.fiftyTwoWeekHigh - q.fiftyTwoWeekLow) * 100));
      rangeBar = `
        <div class="tr-range">
          <div class="tr-range-labels">
            <span>$${q.fiftyTwoWeekLow.toFixed(2)}</span>
            <span class="tr-range-caption">52w range</span>
            <span>$${q.fiftyTwoWeekHigh.toFixed(2)}</span>
          </div>
          <div class="tr-range-bar"><div class="tr-range-fill" style="left:${pct.toFixed(1)}%;"></div></div>
        </div>
      `;
    }

    // ---- Financials grid ----
    const financialRows = [
      ['Market Cap',    _fmtLargeNum(q.marketCap)],
      ['P/E (TTM)',     _fmtNum(q.peRatio)],
      ['Forward P/E',   _fmtNum(q.forwardPE)],
      ['EPS (TTM)',     q.eps !== undefined && q.eps !== null ? `$${_fmtNum(q.eps)}` : '—'],
      ['Revenue (TTM)', _fmtLargeNum(q.revenue)],
      ['Rev. Growth',   _fmtPct(q.revenueGrowth)],
      ['Gross Margin',  _fmtPct(q.grossMargin)],
      ['Profit Margin', _fmtPct(q.profitMargin)],
      ['Beta',          _fmtNum(q.beta)],
      ['Volume',        _fmtVol(q.volume)],
      ['Avg Volume',    _fmtVol(q.avgVolume)],
      ['Short % Float', _fmtPct(q.shortPctFloat)],
      ['Analyst Target',q.targetMeanPrice ? `$${_fmtNum(q.targetMeanPrice)}${q.numAnalysts ? ` (${q.numAnalysts})` : ''}` : '—'],
      ['Recommendation',q.recommendation ? q.recommendation.toUpperCase() : '—'],
      ['Div. Yield',    _fmtPct(q.dividendYield)],
      ['Free Cashflow', _fmtLargeNum(q.freeCashflow)],
    ];
    const financialHtml = financialRows.map(([k, v]) =>
      `<div class="tr-stat"><div class="tr-stat-label">${k}</div><div class="tr-stat-val">${v}</div></div>`
    ).join('');

    // ---- Business description (from live Yahoo profile, longer than our curated one) ----
    let businessHtml = '';
    if (q.businessSummary) {
      const summary = _escapeHtml(q.businessSummary);
      businessHtml = `
        <div class="tr-section tr-business">
          <div class="tr-section-label">Business Description ${q.sector ? `· ${_escapeHtml(q.sector)}` : ''} ${q.industry ? `· ${_escapeHtml(q.industry)}` : ''}</div>
          <div class="tr-business-body" data-expanded="false">${summary}</div>
          ${summary.length > 400 ? `<button class="tr-expand-btn">Show more</button>` : ''}
          ${q.website ? `<div class="tr-meta-row"><a href="${_escapeHtml(q.website)}" target="_blank" rel="noopener" class="tr-link">${_escapeHtml(q.website)} ↗</a>${q.employees ? ` · ${q.employees.toLocaleString()} employees` : ''}${q.country ? ` · ${_escapeHtml(q.country)}` : ''}</div>` : ''}
        </div>
      `;
    }

    // ---- Recent news ----
    let newsHtml;
    if (news.length === 0) {
      newsHtml = `<div class="tr-empty">No recent headlines. <a href="https://www.google.com/search?q=${encodeURIComponent(ticker)}+stock&tbm=nws" target="_blank" rel="noopener">Search Google News ↗</a></div>`;
    } else {
      newsHtml = news.slice(0, 15).map(n => {
        const rel = _relTime(n.date);
        return `
          <a class="tr-news-item" href="${_escapeHtml(n.url)}" target="_blank" rel="noopener">
            <div class="tr-news-headline">${_escapeHtml(n.headline)}</div>
            <div class="tr-news-meta">
              <span class="tr-news-source">${_escapeHtml(n.source || 'Yahoo News')}</span>
              ${rel ? `<span class="tr-news-time">${rel}</span>` : ''}
              <span class="tr-news-arrow">↗</span>
            </div>
          </a>
        `;
      }).join('');
    }

    // ---- Assemble ----
    el.innerHTML = `
      <div class="signal-panel" style="max-height:none;">
        <div class="panel-header">
          <span class="panel-title">Live Research · ${ticker}</span>
          ${q.exchangeName ? `<span class="panel-subtitle" style="font-size:10px;color:var(--color-text-muted);margin-left:8px;">${_escapeHtml(q.exchangeName)}${q.currency ? ` · ${_escapeHtml(q.currency)}` : ''}${q.cachedAt ? ` · ${_relTime(q.cachedAt)}` : ''}</span>` : ''}
        </div>

        <div class="tr-quote-strip">
          <div class="tr-price-block">
            <div class="tr-price">${q.price !== undefined && q.price !== null ? `$${q.price.toFixed(2)}` : '—'}</div>
            <div class="tr-change ${changeCls}">${changeStr}</div>
          </div>
          <div class="tr-day-block">
            <div class="tr-day-row"><span class="tr-day-label">Day:</span> ${q.dayLow !== undefined ? `$${_fmtNum(q.dayLow)}` : '—'} – ${q.dayHigh !== undefined ? `$${_fmtNum(q.dayHigh)}` : '—'}</div>
            <div class="tr-day-row"><span class="tr-day-label">Prev Close:</span> ${q.prevClose !== undefined ? `$${_fmtNum(q.prevClose)}` : '—'}</div>
          </div>
        </div>

        ${rangeBar}

        <div class="tr-section">
          <div class="tr-section-label">Key Financials</div>
          <div class="tr-stats-grid">${financialHtml}</div>
        </div>

        ${businessHtml}

        <div class="tr-section">
          <div class="tr-section-label">Recent News <span class="tr-news-count">(${news.length})</span></div>
          <div class="tr-news-list">${newsHtml}</div>
        </div>
      </div>
    `;

    // Business description expand/collapse
    const expandBtn = el.querySelector('.tr-expand-btn');
    if (expandBtn) {
      expandBtn.addEventListener('click', () => {
        const body = el.querySelector('.tr-business-body');
        const expanded = body.dataset.expanded === 'true';
        body.dataset.expanded = expanded ? 'false' : 'true';
        expandBtn.textContent = expanded ? 'Show more' : 'Show less';
      });
    }
  }

  function closeDetail() {
    document.getElementById('detail-page').style.display = 'none';
    document.getElementById('main-content').style.display = '';
    activeTicker = null;
    if (detailChart) { detailChart.destroy(); detailChart = null; }
  }

  // =========================================================================
  // SNIPER-FUND DECAY CURVES — empirically calibrated from 75-signal backtest
  // =========================================================================
  // Methodology: curve[lag] = forward 7d return at that lag / BEST 7d return across lags
  // (normalized to the peak window for each tier). This captures the accumulation+decay
  // pattern properly rather than assuming monotonic decay.
  //
  // Data confirms three non-obvious patterns:
  //   1. Full-convergence/activist PEAK at day 2 (not day 0) — wait for settle, then enter
  //   2. Standard signals BUILD through day 5 — wait for confirmation before entering
  //   3. Insider-congress ALONE is ~noise at sniper timescales (45d disclosure lag)
  //   4. Speculative is an anti-signal — negative at every lag
  //
  // Philosophy: maximize expected value × win rate at each age. When win rate drops below
  // 50%, the multiplier reflects it — we're willing to skip even positive-mean setups.
  const _DECAY_CURVES = {
    // Full-convergence: peaks at lag 2 (+9.8%, 75% WR). Strong through lag 7.
    'full-convergence':          [[0,0.80],[1,0.88],[2,1.00],[3,0.55],[5,0.99],[7,0.73],[10,0.70],[14,0.55],[99999,0.10]],
    'insider-congress-activist': [[0,0.80],[1,0.88],[2,1.00],[3,0.55],[5,0.99],[7,0.73],[10,0.70],[14,0.55],[99999,0.10]],
    'insider-activist':          [[0,0.80],[1,0.88],[2,1.00],[3,0.55],[5,0.99],[7,0.73],[10,0.70],[14,0.55],[99999,0.10]],
    // Standard: builds through lag 5 (+5.2%, 54% WR). Wait for confirmation.
    'standard':                  [[0,0.38],[1,0.23],[2,0.42],[3,0.71],[5,1.00],[7,0.81],[10,0.58],[14,0.63],[99999,0.15]],
    'policy-bet':                [[0,0.30],[1,0.25],[2,0.30],[3,0.50],[5,0.70],[7,0.50],[10,0.30],[14,0.20],[99999,0.10]],
    // Insider-congress alone: negligible alpha at sniper horizons. Hard discount.
    'insider-congress':          [[0,0.10],[1,0.20],[2,0.10],[3,0.10],[5,0.10],[7,0.20],[10,0.10],[14,0.05],[99999,0.05]],
    'insider-congress-weak':     [[0,0.08],[1,0.10],[2,0.08],[3,0.05],[5,0.05],[7,0.08],[10,0.05],[14,0.05],[99999,0.05]],
    // Institutional (13F lag): flat +2-3% across all lags — weak but steady
    'insider-institutional':     [[0,0.40],[1,0.35],[2,0.40],[3,0.40],[5,0.30],[7,0.30],[10,0.40],[14,0.40],[99999,0.10]],
    // Speculative: anti-signal. Negative mean, sub-50% WR. Block at every lag.
    'speculative':               [[0,0.05],[1,0.05],[2,0.05],[3,0.05],[5,0.05],[7,0.05],[10,0.05],[14,0.05],[99999,0.05]],
    'short-squeeze-spec':        [[0,0.10],[1,0.10],[2,0.10],[3,0.10],[5,0.10],[7,0.10],[10,0.05],[14,0.05],[99999,0.05]],
  };

  function _ageDecay(ageDays, conviction) {
    const curve = _DECAY_CURVES[conviction || 'standard'] || _DECAY_CURVES.standard;
    for (const [threshold, mult] of curve) {
      if (ageDays <= threshold) return mult;
    }
    return curve[curve.length - 1][1];
  }

  async function renderDetailChart(item) {
    const canvas = document.getElementById('detail-chart');
    if (!canvas) return;
    const colors = getChartColors();
    const signals = (item.signals || []).filter(s => s.date).sort((a, b) => a.date.localeCompare(b.date));
    const dates = [...new Set(signals.map(s => s.date))].sort();
    if (signals.length === 0) {
      if (detailChart) { detailChart.destroy(); detailChart = null; }
      return;
    }
    const ticker = item.ticker;
    const dateStrengths = {};
    signals.forEach(s => {
      if (!dateStrengths[s.date]) dateStrengths[s.date] = [];
      dateStrengths[s.date].push(s.strength);
    });

    const DAY_MS = 24 * 60 * 60 * 1000;
    const now = new Date();
    now.setHours(0, 0, 0, 0);
    const todayIso = now.toISOString().split('T')[0];
    const firstSignalDate = dates[0];
    const firstSignalDt = new Date(firstSignalDate + 'T00:00:00');
    const lastSignalDate = dates[dates.length - 1];
    const lastSignalDt = new Date(lastSignalDate + 'T00:00:00');
    const lastStrengthAvg = dateStrengths[lastSignalDate].reduce((a, b) => a + b, 0) / dateStrengths[lastSignalDate].length;

    // Fetch price history covering earliest signal → today (+ small padding)
    const daysSpan = Math.max(30, Math.ceil((now - firstSignalDt) / DAY_MS) + 7);
    let priceMap = {}; // iso-date → close
    try {
      const res = await fetchJSON(`${CGI_BIN}/api.py/prices/${ticker}?days=${daysSpan}`);
      if (res && res.history) {
        res.history.forEach(p => { priceMap[p.date] = p.close; });
      }
    } catch (e) {
      // Price overlay is optional — fall through and render without it
      console.warn('Price history fetch failed for', ticker, e);
    }

    // Build daily timeline from earliest signal date to today
    const allDates = [];
    for (let d = new Date(firstSignalDt); d <= now; d.setDate(d.getDate() + 1)) {
      allDates.push(d.toISOString().split('T')[0]);
    }

    // For each date, compute the three series
    const daysSinceLast = Math.max(0, Math.round((now - lastSignalDt) / DAY_MS));
    const rawData = [];
    const decayData = [];
    const priceData = [];

    allDates.forEach(iso => {
      // 1) raw signal strength: only populated on actual signal dates
      if (dateStrengths[iso]) {
        const avg = dateStrengths[iso].reduce((a, b) => a + b, 0) / dateStrengths[iso].length;
        rawData.push(avg);
      } else {
        rawData.push(null);
      }

      // 2) decay curve: starts at last signal with full value, applies decay per day after
      if (iso === lastSignalDate) {
        decayData.push(lastStrengthAvg);
      } else if (iso > lastSignalDate) {
        const daysAfter = Math.round((new Date(iso + 'T00:00:00') - lastSignalDt) / DAY_MS);
        decayData.push(lastStrengthAvg * _ageDecay(daysAfter));
      } else {
        decayData.push(null);
      }

      // 3) price: forward-fill last known close for gap days (weekends/holidays)
      priceData.push(priceMap[iso] !== undefined ? priceMap[iso] : null);
    });

    // Forward-fill price for weekends/holidays so the line is continuous
    for (let i = 1; i < priceData.length; i++) {
      if (priceData[i] === null && priceData[i - 1] !== null) {
        priceData[i] = priceData[i - 1];
      }
    }
    const hasPrices = priceData.some(p => p !== null);

    // Build display labels — show every ~Nth date to avoid crowding
    const chartLabels = allDates.map(iso => {
      const dt = new Date(iso + 'T00:00:00');
      return dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    });

    // Anchor the price axis around the range of values we have
    const priceVals = priceData.filter(p => p !== null);
    const priceMin = priceVals.length ? Math.min(...priceVals) : 0;
    const priceMax = priceVals.length ? Math.max(...priceVals) : 1;
    const pricePad = Math.max((priceMax - priceMin) * 0.15, priceMin * 0.02);
    const priceAxisMin = Math.max(0, priceMin - pricePad);
    const priceAxisMax = priceMax + pricePad;

    // Compute % change from first signal to today for annotation in legend
    const firstPrice = priceData.find(p => p !== null);
    const lastPrice  = [...priceData].reverse().find(p => p !== null);
    let priceChangePct = null;
    if (firstPrice && lastPrice && firstPrice > 0) {
      priceChangePct = ((lastPrice - firstPrice) / firstPrice) * 100;
    }
    const priceLabel = priceChangePct !== null
      ? `${ticker} Price  (${priceChangePct >= 0 ? '+' : ''}${priceChangePct.toFixed(1)}% since signal)`
      : `${ticker} Price`;

    const datasets = [
      {
        label: 'Signal Strength',
        data: rawData,
        borderColor: colors.insider,
        backgroundColor: colors.insider + '20',
        fill: true, tension: 0.3, pointRadius: 4,
        pointBackgroundColor: colors.insider, borderWidth: 2,
        spanGaps: false,
        yAxisID: 'y',
      },
      {
        label: 'Age-Decayed Effective Strength',
        data: decayData,
        borderColor: colors.insider,
        backgroundColor: 'transparent',
        borderDash: [4, 4],
        fill: false, tension: 0.2, pointRadius: 0,
        borderWidth: 1.5,
        spanGaps: false,
        yAxisID: 'y',
      },
    ];

    if (hasPrices) {
      datasets.push({
        label: priceLabel,
        data: priceData,
        borderColor: '#60a5fa',       // blue for price — visually distinct from green signals
        backgroundColor: '#60a5fa15',
        fill: false, tension: 0.15, pointRadius: 0,
        borderWidth: 2,
        spanGaps: true,
        yAxisID: 'yPrice',
      });
    }

    if (detailChart) detailChart.destroy();
    detailChart = new Chart(canvas, {
      type: 'line',
      data: { labels: chartLabels, datasets },
      options: {
        responsive: true, maintainAspectRatio: false,
        interaction: { intersect: false, mode: 'index' },
        plugins: {
          legend: {
            display: true, position: 'top', align: 'end',
            labels: { color: colors.text, font: { family: "'Inter', sans-serif", size: 10 }, boxWidth: 10, boxHeight: 2, padding: 10 },
          },
          tooltip: {
            backgroundColor: 'rgba(16, 16, 24, 0.95)',
            titleFont: { family: "'JetBrains Mono', monospace", size: 11 },
            bodyFont: { family: "'Inter', sans-serif", size: 11 },
            padding: 10, cornerRadius: 6,
            callbacks: {
              label: ctx => {
                if (ctx.parsed.y === null || ctx.parsed.y === undefined) return null;
                const label = ctx.dataset.label || '';
                if (ctx.dataset.yAxisID === 'yPrice') {
                  return label + ': $' + ctx.parsed.y.toFixed(2);
                }
                return label + ': ' + ctx.parsed.y.toFixed(2);
              }
            }
          },
        },
        scales: {
          x: { grid: { color: colors.grid + '40' }, ticks: { color: colors.text, font: { family: "'JetBrains Mono', monospace", size: 10 }, maxRotation: 0, autoSkip: true, maxTicksLimit: 10 } },
          y: {
            position: 'left',
            min: 0, max: 6,
            title: { display: true, text: 'Signal Strength', color: colors.text, font: { size: 10, family: "'JetBrains Mono', monospace" } },
            grid: { color: colors.grid + '40' },
            ticks: { color: colors.insider, font: { family: "'JetBrains Mono', monospace", size: 10 }, stepSize: 1 },
          },
          yPrice: {
            position: 'right',
            display: hasPrices,
            min: priceAxisMin,
            max: priceAxisMax,
            title: { display: true, text: 'Price ($)', color: '#60a5fa', font: { size: 10, family: "'JetBrains Mono', monospace" } },
            grid: { display: false },
            ticks: { color: '#60a5fa', font: { family: "'JetBrains Mono', monospace", size: 10 }, callback: v => '$' + v.toFixed(2) },
          },
        },
      },
    });
  }


  // =============================================
  // SCORE BREAKDOWN — explain the badge number
  // =============================================

  async function _renderScoreBreakdown(item, bySource) {
    const el = document.getElementById('detail-score-breakdown');
    if (!el) return;
    const DAY_MS = 24 * 60 * 60 * 1000;
    const nowMs = Date.now();

    // Check if this ticker has an active cascade — this changes the story
    let activeCascade = null;
    try {
      const data = await fetchJSON(`${CGI_BIN}/api.py/signals/cascades`);
      activeCascade = (data.cascades || []).find(c => c.ticker === item.ticker && c.daysSinceCascade <= 7);
    } catch (e) { /* silent */ }

    // Find best (max-strength) signal per source
    const sourceConfig = {
      insider:      { label: 'Insider',       dot: 'insider' },
      congress:     { label: 'Congress',      dot: 'congress' },
      prediction:   { label: 'Prediction',    dot: 'prediction' },
      activist:     { label: 'Activist',      dot: 'activist' },
      institutional:{ label: 'Institutional', dot: 'institutional' },
      short_interest:{ label: 'Short Int.',   dot: 'short-interest' },
      edgar:        { label: 'EDGAR 4',       dot: 'insider' },
      political:    { label: 'Policy',        dot: 'political' },
      supply_chain: { label: 'Supply Chain',  dot: 'supply-chain' },
    };

    // For each source, get best signal + its age
    const sourceRows = [];
    let bestStrengths = [];
    let newestSignalDate = null;
    let newestAge = Infinity;
    const allAges = [];
    for (const [src, sigs] of Object.entries(bySource)) {
      if (!sigs.length) continue;
      const best = sigs.reduce((a, b) => (b.strength || 0) > (a.strength || 0) ? b : a);
      const ageDays = best.date ? Math.max(0, (nowMs - new Date(best.date).getTime()) / DAY_MS) : null;
      if (ageDays !== null) {
        allAges.push(ageDays);
        if (ageDays < newestAge) { newestAge = ageDays; newestSignalDate = best.date; }
      }
      bestStrengths.push(best.strength || 0);
      const cfg = sourceConfig[src] || { label: src, dot: '' };
      sourceRows.push({ src, label: cfg.label, dot: cfg.dot, strength: best.strength || 0, date: best.date, ageDays });
    }
    // Median age across source-best signals — gives a more honest read than "newest"
    // when a single fresh signal is masking many stale ones
    const medianAge = allAges.length > 0
      ? allAges.slice().sort((a, b) => a - b)[Math.floor(allAges.length / 2)]
      : 0;

    if (bestStrengths.length === 0) { el.innerHTML = ''; return; }

    const avgBest = bestStrengths.reduce((a, b) => a + b, 0) / bestStrengths.length;
    const sourceCount = bestStrengths.length;

    // Reconstruct the score math (matches computeConvergence exactly)
    let baseScore;
    let countMultLabel;
    if (sourceCount <= 1)      { baseScore = Math.max(...bestStrengths); countMultLabel = '1 src (no boost)'; }
    else if (sourceCount === 2){ baseScore = avgBest * 1.5; countMultLabel = '2 src × 1.5'; }
    else if (sourceCount === 3){ baseScore = avgBest * 2.0; countMultLabel = '3 src × 2.0'; }
    else if (sourceCount === 4){ baseScore = avgBest * 2.5; countMultLabel = '4 src × 2.5'; }
    else                        { baseScore = avgBest * 3.0; countMultLabel = '5+ src × 3.0'; }

    const conviction = item.conviction || 'standard';
    // Match the conviction quality multiplier logic
    const convictionMultMap = {
      'full-convergence': 1.5,
      'insider-congress-activist': 1.5,
      'insider-congress': 1.35,
      'insider-activist': 1.2,
      'insider-congress-weak': 1.1,
      'policy-bet': 0.85,
      'speculative': 0.7,
      'standard': 1.0,
    };
    const convMult = convictionMultMap[conviction] !== undefined ? convictionMultMap[conviction] : 1.0;
    const afterConv = baseScore * convMult;

    const capTier = getCapTier(item.ticker, ACTIVE_DATA);
    const capMult = CAP_TIER_SCORE_MULTIPLIERS[capTier] || 1.0;
    const afterCap = afterConv * capMult;
    const rawComputed = Math.round(afterCap * 10) / 10;
    const finalScore = Math.min(rawComputed, 10);
    const wasCapped = rawComputed > 10;

    // Age decay — use MEDIAN age and PER-CONVICTION curve (sniper-calibrated)
    const decayAge = medianAge;
    const ageDecay = _ageDecay(decayAge, conviction);
    let ageLabel;
    if (decayAge <= 1)       ageLabel = 'FRESH (same-day / <24h)';
    else if (decayAge <= 2)  ageLabel = 'still actionable (1-2d)';
    else if (decayAge <= 3)  ageLabel = 'cooling (2-3d)';
    else if (decayAge <= 5)  ageLabel = 'fading (3-5d)';
    else if (decayAge <= 7)  ageLabel = 'late entry (5-7d)';
    else if (decayAge <= 14) ageLabel = 'stale (1-2 wk)';
    else                     ageLabel = 'DEAD — thesis already played out';

    // === v16: CASCADE OVERRIDES AGE DECAY ===
    // When price action has confirmed the thesis (cascade breakout), the signal is
    // effectively refreshed regardless of original signal age. Empirically validated:
    // cascade-gated trades at +9.0%/75% WR independent of underlying signal age.
    let effectiveConviction, cascadeOverride = false;
    if (activeCascade) {
      // The cascade IS the fresh signal. Treat it as a 1.0 decay multiplier,
      // bounded by the score cap (10).
      effectiveConviction = finalScore;
      cascadeOverride = true;
    } else {
      effectiveConviction = Math.round(finalScore * ageDecay * 10) / 10;
    }

    // Count how many signals are stale (>30d) vs fresh (<=7d) for honest framing
    const staleCount = allAges.filter(a => a > 30).length;
    const freshCount = allAges.filter(a => a <= 7).length;
    const totalSources = allAges.length;
    const mixNote = (freshCount > 0 && staleCount > 0)
      ? ` (${freshCount}/${totalSources} fresh, ${staleCount}/${totalSources} stale — mixed)`
      : '';

    let interpretation;
    if (cascadeOverride) {
      interpretation = `
        <div style="display:flex;gap:12px;align-items:flex-start;padding:12px;background:rgba(0,209,178,0.08);border-left:3px solid var(--color-bullish);border-radius:var(--radius-sm);margin-bottom:8px;">
          <span style="font-size:20px;">🎯</span>
          <div>
            <div style="color:var(--color-bullish);font-weight:700;font-family:var(--font-mono);font-size:12px;text-transform:uppercase;letter-spacing:0.04em;margin-bottom:4px;">Cascade Override</div>
            <div style="font-size:12px;line-height:1.5;">
              Price broke out <strong>${activeCascade.daysSinceCascade === 0 ? 'today' : activeCascade.daysSinceCascade + 'd ago'}</strong> to $${activeCascade.cascadeClose?.toFixed(2)} (+${activeCascade.cascadeBreakoutPct}% from signal-date close).
              The cascade IS your fresh signal — original signal age (${Math.round(medianAge)}d) becomes irrelevant when price has confirmed.
              <br><br>
              <strong>Empirical: cascade entries at +9.0% / 75% WR regardless of signal age.</strong>
              Effective conviction: <strong>${effectiveConviction}</strong> / 10 (decay overridden).
            </div>
          </div>
        </div>
      `;
    } else if (ageDecay === 1.0) {
      interpretation = `<span style="color:var(--color-bullish)">✓ Signals are fresh — full conviction applies${mixNote}.</span>`;
    } else if (ageDecay >= 0.7) {
      interpretation = `<span style="color:#ffc107">⚠ Signals aging${mixNote} — effective conviction: <strong>${effectiveConviction}</strong> out of 10. <em>No cascade yet — waiting for price confirmation.</em></span>`;
    } else if (ageDecay >= 0.4) {
      interpretation = `<span style="color:#ffc107">⚠ Signals meaningfully stale (median ${Math.round(medianAge)}d old)${mixNote} — effective conviction drops to <strong>${effectiveConviction}</strong>. <em>Needs cascade confirmation to re-activate.</em></span>`;
    } else {
      interpretation = `<span style="color:var(--color-bearish)">⚠ Signals are <strong>very stale</strong> (median ${Math.round(medianAge)}d old)${mixNote}. The ${finalScore} score reflects <em>historical</em> convergence, not current conviction. Effective today: <strong>${effectiveConviction}</strong>. <em>Wait for a cascade breakout — that resets the clock.</em></span>`;
    }

    // Build the panel
    const sourceInputsHtml = sourceRows.map(r => {
      const bar = '█'.repeat(r.strength) + '░'.repeat(5 - r.strength);
      const ageStr = r.ageDays !== null ? ` · ${Math.round(r.ageDays)}d ago` : '';
      return `<div class="breakdown-source-row">
        <span class="breakdown-source-label"><span class="dot ${r.dot}"></span>${r.label}</span>
        <span class="breakdown-source-bar">${bar}</span>
        <span class="breakdown-source-val">${r.strength}/5</span>
        <span class="breakdown-source-age">${ageStr}</span>
      </div>`;
    }).join('');

    el.innerHTML = `
      <div class="signal-panel" style="max-height:none;">
        <div class="panel-header">
          <span class="panel-title">How the ${finalScore} Score is Computed</span>
          <span class="panel-subtitle" style="font-size:10px;color:var(--color-text-muted);margin-left:8px;">
            raw convergence formula · with age context
          </span>
        </div>
        <div class="score-breakdown-body">

          <div class="breakdown-section">
            <div class="breakdown-label">1. Signal Inputs (best strength per source, scale 0–5)</div>
            <div class="breakdown-source-list">${sourceInputsHtml}</div>
            <div class="breakdown-math">Avg of best strengths = <strong>${avgBest.toFixed(2)}</strong></div>
          </div>

          <div class="breakdown-section">
            <div class="breakdown-label">2. Convergence Math</div>
            <div class="breakdown-formula">
              <div><span class="math-op">×</span> Source-count multiplier (<strong>${countMultLabel}</strong>) = <strong>${baseScore.toFixed(2)}</strong></div>
              <div><span class="math-op">×</span> Conviction quality (<strong>${conviction}</strong> = ${convMult.toFixed(2)}x) = <strong>${afterConv.toFixed(2)}</strong></div>
              <div><span class="math-op">×</span> Cap-tier multiplier (<strong>${capTier.toUpperCase()}</strong> = ${capMult.toFixed(2)}x) = <strong>${afterCap.toFixed(2)}</strong></div>
              <div style="margin-top:4px;"><span class="math-op">=</span> <strong style="color:var(--color-primary);font-size:14px;">${finalScore} / 10</strong>${wasCapped ? ' <span style="color:var(--color-text-muted)">(capped from ' + rawComputed.toFixed(1) + ')</span>' : ''}</div>
            </div>
          </div>

          <div class="breakdown-section breakdown-age-section">
            <div class="breakdown-label">3. Age Context + Cascade Status</div>
            <div class="breakdown-age-row">
              <div>
                <div class="age-stat">Newest signal: <strong>${newestSignalDate || '—'}</strong> (${Math.round(newestAge)}d ago)</div>
                <div class="age-stat">Median age across sources: <strong>${Math.round(medianAge)}d</strong></div>
                <div class="age-stat">Status: <strong>${ageLabel}</strong> → decay factor <strong>${ageDecay.toFixed(1)}×</strong></div>
                ${activeCascade ? `<div class="age-stat" style="color:var(--color-bullish);font-weight:700;margin-top:6px;">🎯 Cascade active — broke out ${activeCascade.daysSinceCascade === 0 ? 'today' : activeCascade.daysSinceCascade + 'd ago'}</div>` : '<div class="age-stat" style="color:var(--color-text-muted);margin-top:6px;">No cascade yet · signals waiting for price confirmation</div>'}
              </div>
              <div class="age-stat-big" style="${cascadeOverride ? 'border-color:var(--color-bullish);background:rgba(0,209,178,0.08);' : ''}">
                <div class="age-stat-label">${cascadeOverride ? 'Effective (cascade)' : 'Effective Today'}</div>
                <div class="age-stat-val">${cascadeOverride
                  ? `<strong>${effectiveConviction}</strong> <span style="font-size:10px;color:var(--color-bullish);">cascade overrides decay</span>`
                  : `${finalScore} × ${ageDecay.toFixed(1)} = <strong>${effectiveConviction}</strong>`}</div>
              </div>
            </div>
            <div class="breakdown-interpretation">${interpretation}</div>
          </div>

        </div>
      </div>
    `;
  }


  // =============================================
  // MODALS
  // =============================================

  function openModal() {
    document.getElementById('modal-backdrop').classList.add('open');
    document.getElementById('how-modal').classList.add('open');
  }

  function closeModal() {
    document.getElementById('modal-backdrop').classList.remove('open');
    document.getElementById('how-modal').classList.remove('open');
  }

  function openTriggerModal() {
    const modal = document.getElementById('trigger-modal');
    const backdrop = document.getElementById('trigger-modal-backdrop');
    const list = document.getElementById('trigger-modal-list');
    if (!modal || !list) return;

    let html = '';
    watchlistTickers.forEach(ticker => {
      const existing = watchlistTriggers[ticker]?.triggers || [];
      html += `<div class="trigger-ticker-section">
        <div class="trigger-ticker-label">${ticker}</div>
        ${Object.entries(TRIGGER_TYPES).map(([id, t]) => {
          const checked = existing.includes(id) ? 'checked' : '';
          return `<label class="trigger-option">
            <input type="checkbox" data-ticker="${ticker}" data-trigger="${id}" ${checked} />
            ${t.label}
          </label>`;
        }).join('')}
      </div>`;
    });

    if (watchlistTickers.size === 0) {
      html = '<div style="color: var(--color-text-faint); font-size: var(--text-sm);">Add tickers to your watchlist first.</div>';
    }

    list.innerHTML = html;
    modal.style.display = '';
    modal.classList.add('open');
    backdrop.classList.add('open');

    // Listen for changes
    list.querySelectorAll('input[type="checkbox"]').forEach(cb => {
      cb.addEventListener('change', () => {
        const ticker = cb.dataset.ticker;
        const trigger = cb.dataset.trigger;
        if (!watchlistTriggers[ticker]) watchlistTriggers[ticker] = { triggers: [] };
        if (cb.checked) {
          if (!watchlistTriggers[ticker].triggers.includes(trigger)) {
            watchlistTriggers[ticker].triggers.push(trigger);
          }
        } else {
          watchlistTriggers[ticker].triggers = watchlistTriggers[ticker].triggers.filter(t => t !== trigger);
        }
        saveWatchlistTriggers();
      });
    });
  }

  function closeTriggerModal() {
    const modal = document.getElementById('trigger-modal');
    const backdrop = document.getElementById('trigger-modal-backdrop');
    if (modal) modal.classList.remove('open');
    if (backdrop) backdrop.classList.remove('open');
    setTimeout(() => { if (modal) modal.style.display = 'none'; }, 200);
    renderWatchlist();
    checkWatchlistTriggers();
  }


  // =============================================
  // EVENT LISTENERS
  // =============================================

  function setupEventListeners() {
    // View switcher
    document.querySelectorAll('[data-view]').forEach(btn => {
      btn.addEventListener('click', () => {
        currentView = btn.dataset.view;
        document.querySelectorAll('[data-view]').forEach(b => b.classList.toggle('active', b.dataset.view === currentView));
        document.getElementById('view-intelligence').style.display = currentView === 'intelligence' ? '' : 'none';
        document.getElementById('view-holdings').style.display    = currentView === 'holdings' ? '' : 'none';
        document.getElementById('view-terminal').style.display    = currentView === 'terminal' ? '' : 'none';
        document.getElementById('view-alpha-edge').style.display  = currentView === 'alpha-edge' ? '' : 'none';
        document.getElementById('view-backtest').style.display    = currentView === 'backtest' ? '' : 'none';
        if (currentView === 'terminal') renderTimelineChart();
        if (currentView === 'alpha-edge') renderAlphaEdge();
        if (currentView === 'backtest') renderBacktestView();
        if (currentView === 'holdings') fetchHoldingsMonitor();
      });
    });

    // Compact Holdings shortcut in Intelligence view
    const compactGoto = document.getElementById('holdings-compact-goto');
    if (compactGoto) {
      compactGoto.addEventListener('click', () => {
        document.querySelector('[data-view="holdings"]')?.click();
      });
    }

    
    // Stats bar tile clicks (Investigation shortcuts)
    const statsBar = document.getElementById('stats-bar');
    if (statsBar) {
      const activate = (stat) => {
        if (stat === 'total') {
          // Jump to Terminal + Insider tab
          currentView = 'terminal';
          document.querySelectorAll('[data-view]').forEach(b => b.classList.toggle('active', b.dataset.view === currentView));
          document.getElementById('view-intelligence').style.display = 'none';
          document.getElementById('view-terminal').style.display = '';
          document.getElementById('view-alpha-edge').style.display = 'none';
          document.getElementById('view-backtest').style.display = 'none';
          // Activate insider panel
          document.querySelectorAll('.panel-tab').forEach(t => t.classList.toggle('active', t.dataset.panel === 'insider'));
          document.querySelectorAll('.panels-section .signal-panel[data-panel]').forEach(p => p.classList.toggle('panel-visible', p.dataset.panel === 'insider'));
          document.querySelector('.panels-section')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
          return;
        }
        if (stat === 'convergences') {
          // Jump to convergence grid in Intelligence
          currentView = 'intelligence';
          document.querySelectorAll('[data-view]').forEach(b => b.classList.toggle('active', b.dataset.view === currentView));
          document.getElementById('view-intelligence').style.display = '';
          document.getElementById('view-terminal').style.display = 'none';
          document.getElementById('view-alpha-edge').style.display = 'none';
          document.getElementById('view-backtest').style.display = 'none';
          document.querySelector('.convergence-section')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
          return;
        }
        if (stat === 'anomalies') {
          // Jump to Alpha Edge anomaly board
          currentView = 'alpha-edge';
          document.querySelectorAll('[data-view]').forEach(b => b.classList.toggle('active', b.dataset.view === currentView));
          document.getElementById('view-intelligence').style.display = 'none';
          document.getElementById('view-terminal').style.display = 'none';
          document.getElementById('view-alpha-edge').style.display = '';
          document.getElementById('view-backtest').style.display = 'none';
          renderAlphaEdge();
          document.querySelector('.alpha-anomaly-section')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
          return;
        }
        // bias: no-op for now
      };

      statsBar.addEventListener('click', (e) => {
        const card = e.target.closest('.stat-card[data-stat]');
        if (card) activate(card.dataset.stat);
      });
      statsBar.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const card = e.target.closest('.stat-card[data-stat]');
        if (card) { e.preventDefault(); activate(card.dataset.stat); }
      });
    }

// Convergence card clicks
    function handleThesisClick(e) {
      const starBtn = e.target.closest('.thesis-star-btn');
      if (starBtn) {
        e.stopPropagation();
        const ticker = starBtn.dataset.ticker;
        if (ticker) toggleWatchlist(ticker);
        return;
      }
      const card = e.target.closest('.thesis-card');
      if (card) openDetail(card.dataset.ticker);
    }

    const convergenceGrid = document.getElementById('convergence-grid');
    if (convergenceGrid) {
      convergenceGrid.addEventListener('click', handleThesisClick);
      convergenceGrid.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          const card = e.target.closest('.thesis-card');
          if (card) { e.preventDefault(); openDetail(card.dataset.ticker); }
        }
      });
    }

    // Smart score card click
    const ssGrid = document.getElementById('smart-score-grid');
    if (ssGrid) {
      ssGrid.addEventListener('click', (e) => {
        const card = e.target.closest('.smart-score-card');
        if (card) openDetail(card.dataset.ticker);
      });
    }

    // Watchlist card click
    const watchlistGrid = document.getElementById('watchlist-grid');
    if (watchlistGrid) {
      watchlistGrid.addEventListener('click', (e) => {
        const removeBtn = e.target.closest('.wl-remove-btn');
        if (removeBtn) {
          e.stopPropagation();
          const ticker = removeBtn.dataset.ticker;
          if (ticker) toggleWatchlist(ticker);
          return;
        }
        const card = e.target.closest('.watchlist-card');
        if (card) openDetail(card.dataset.ticker);
      });
    }

    // Watchlist triggers button
    const trigBtn = document.getElementById('btn-watchlist-triggers');
    if (trigBtn) trigBtn.addEventListener('click', openTriggerModal);

    const trigClose = document.getElementById('trigger-modal-close');
    if (trigClose) trigClose.addEventListener('click', closeTriggerModal);

    const trigBackdrop = document.getElementById('trigger-modal-backdrop');
    if (trigBackdrop) trigBackdrop.addEventListener('click', closeTriggerModal);

    // Detail page
    document.getElementById('detail-back-btn').addEventListener('click', closeDetail);
    document.getElementById('detail-watchlist-btn').addEventListener('click', () => {
      if (activeTicker) toggleWatchlist(activeTicker);
    });

    // Alpha Focus toggle (small-cap focus mode)
    const focusBtn = document.getElementById('btn-focus-mode');
    if (focusBtn) {
      focusBtn.addEventListener('click', () => {
        smallCapFocusMode = !smallCapFocusMode;
        focusBtn.classList.toggle('active', smallCapFocusMode);
        focusBtn.title = smallCapFocusMode ? 'Showing mid & small-cap only' : 'Filter to mid/small-cap anomalies';
        // Re-render with new focus (both Intelligence + Alpha Edge views)
        convergenceData = computeConvergence(ACTIVE_DATA);
        smartScoreData = computeAllSmartScores(convergenceData, ACTIVE_DATA);
        renderAll();
        if (currentView === 'alpha-edge') renderAlphaEdge();
        showToast(smallCapFocusMode ? 'Alpha Focus ON — showing mid/small-cap only' : 'Alpha Focus OFF — showing all tickers', 'info');
      });
    }

    // How it works modal
    document.getElementById('btn-how').addEventListener('click', openModal);
    document.getElementById('modal-close').addEventListener('click', closeModal);
    document.getElementById('modal-backdrop').addEventListener('click', closeModal);

    // Escape key
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        const alphaModal = document.getElementById('alpha-drill-modal');
        if (alphaModal && alphaModal.classList.contains('open')) { closeAlphaModal(); return; }
        if (document.getElementById('trigger-modal').classList.contains('open')) closeTriggerModal();
        else if (document.getElementById('detail-page').style.display !== 'none') closeDetail();
        else closeModal();
      }
    });

    // Panel tabs (mobile)
    document.querySelectorAll('.panel-tab').forEach(tab => {
      tab.addEventListener('click', () => {
        activePanel = tab.dataset.panel;
        document.querySelectorAll('.panel-tab').forEach(t => t.classList.toggle('active', t.dataset.panel === activePanel));
        document.querySelectorAll('.signal-panel').forEach(p => p.classList.toggle('panel-visible', p.dataset.panel === activePanel));
      });
    });

    // Filter buttons — insider
    document.querySelectorAll('[data-filter-insider]').forEach(btn => {
      btn.addEventListener('click', () => {
        const val = btn.dataset.filterInsider;
        activeFilters.insider.type = activeFilters.insider.type === val ? 'all' : val;
        document.querySelectorAll('[data-filter-insider]').forEach(b => b.classList.toggle('active', b.dataset.filterInsider === activeFilters.insider.type));
        renderInsiderTable();
      });
    });

    // Filter buttons — congress
    document.querySelectorAll('[data-filter-congress]').forEach(btn => {
      btn.addEventListener('click', () => {
        const val = btn.dataset.filterCongress;
        activeFilters.congress.type = activeFilters.congress.type === val ? 'all' : val;
        document.querySelectorAll('[data-filter-congress]').forEach(b => b.classList.toggle('active', b.dataset.filterCongress === activeFilters.congress.type));
        renderCongressTable();
      });
    });

    document.querySelectorAll('[data-filter-party]').forEach(btn => {
      btn.addEventListener('click', () => {
        const val = btn.dataset.filterParty;
        activeFilters.congress.party = activeFilters.congress.party === val ? 'all' : val;
        document.querySelectorAll('[data-filter-party]').forEach(b => b.classList.toggle('active', b.dataset.filterParty === activeFilters.congress.party));
        renderCongressTable();
      });
    });

    document.querySelectorAll('[data-filter-chamber]').forEach(btn => {
      btn.addEventListener('click', () => {
        const val = btn.dataset.filterChamber;
        activeFilters.congress.chamber = activeFilters.congress.chamber === val ? 'all' : val;
        document.querySelectorAll('[data-filter-chamber]').forEach(b => b.classList.toggle('active', b.dataset.filterChamber === activeFilters.congress.chamber));
        renderCongressTable();
      });
    });

    // Smart Score filter
    document.querySelectorAll('[data-score-filter]').forEach(btn => {
      btn.addEventListener('click', () => {
        activeScoreFilter = btn.dataset.scoreFilter;
        document.querySelectorAll('[data-score-filter]').forEach(b => b.classList.toggle('active', b.dataset.scoreFilter === activeScoreFilter));
        renderSmartScoreGrid();
      });
    });

    // Sector cap-tier filter
    document.querySelectorAll('[data-cap]').forEach(btn => {
      btn.addEventListener('click', () => {
        activeCapFilter = btn.dataset.cap;
        document.querySelectorAll('[data-cap]').forEach(b => b.classList.toggle('active', b.dataset.cap === activeCapFilter));
        renderSectorHeatmap();
      });
    });

    // Sortable columns
    document.querySelectorAll('#insider-table th[data-sort]').forEach(th => {
      th.addEventListener('click', () => {
        const col = th.dataset.sort;
        if (sortState.insider.col === col) sortState.insider.dir = sortState.insider.dir === 'desc' ? 'asc' : 'desc';
        else { sortState.insider.col = col; sortState.insider.dir = 'desc'; }
        updateSortIndicators('insider-table', sortState.insider);
        renderInsiderTable();
      });
    });

    document.querySelectorAll('#congress-table th[data-sort]').forEach(th => {
      th.addEventListener('click', () => {
        const col = th.dataset.sort;
        if (sortState.congress.col === col) sortState.congress.dir = sortState.congress.dir === 'desc' ? 'asc' : 'desc';
        else { sortState.congress.col = col; sortState.congress.dir = 'desc'; }
        updateSortIndicators('congress-table', sortState.congress);
        renderCongressTable();
      });
    });

    // Refresh
    const refreshBtn = document.getElementById('btn-refresh');
    if (refreshBtn) refreshBtn.addEventListener('click', () => refreshLiveData());

    // Search
    const searchInput = document.getElementById('search-input');
    const searchBtn = document.getElementById('search-btn');
    const clearBtn = document.getElementById('search-clear-btn');

    if (searchInput) {
      searchInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); performSearch(searchInput.value); }
        if (e.key === 'Escape') { if (searchTicker) clearSearch(); }
      });
    }
    if (searchBtn) searchBtn.addEventListener('click', () => performSearch(searchInput.value));
    if (clearBtn) clearBtn.addEventListener('click', () => clearSearch());

    // Timeline range filters
    document.querySelectorAll('[data-range]').forEach(btn => {
      btn.addEventListener('click', () => {
        timelineRange = parseInt(btn.dataset.range, 10);
        document.querySelectorAll('[data-range]').forEach(b => b.classList.toggle('active', b === btn));
        renderTimelineChart();
      });
    });

    // ---- Alpha Edge event delegation ----
    const alphaView = document.getElementById('view-alpha-edge');
    if (alphaView) {
      alphaView.addEventListener('click', handleAlphaEdgeClick);
    }

    // ---- Alpha Edge: direct click wiring for critical modules (defensive) ----
    // Ensures Filing Delay + Anomaly Board + tables always open drill-down.
    const alphaSignalsGrid = document.getElementById('alpha-signals-grid');
    if (alphaSignalsGrid) alphaSignalsGrid.addEventListener('click', handleAlphaEdgeClick);
    const anomalyGrid = document.getElementById('alpha-anomaly-grid');
    if (anomalyGrid) anomalyGrid.addEventListener('click', handleAlphaEdgeClick);
    const nexusTbody = document.getElementById('nexus-tbody');
    if (nexusTbody) nexusTbody.addEventListener('click', handleAlphaEdgeClick);
    const clusterTbody = document.getElementById('cluster-tbody');
    if (clusterTbody) clusterTbody.addEventListener('click', handleAlphaEdgeClick);
    const delayTbody = document.getElementById('delay-tbody');
    if (delayTbody) delayTbody.addEventListener('click', handleAlphaEdgeClick);

    // Alpha modal close button & backdrop
    const alphaClose = document.getElementById('alpha-modal-close');
    if (alphaClose) alphaClose.addEventListener('click', closeAlphaModal);

    const alphaBackdrop = document.getElementById('alpha-modal-backdrop');
    if (alphaBackdrop) alphaBackdrop.addEventListener('click', closeAlphaModal);

    // ---- Intelligence view click delegation ----
    const intelligenceView = document.getElementById('view-intelligence');
    if (intelligenceView) {
      intelligenceView.addEventListener('click', (e) => {
        // Ticker tags
        const tickerTag = e.target.closest('.ticker-tag[data-ticker]');
        if (tickerTag) {
          const ticker = tickerTag.dataset.ticker;
          if (ticker) {
            if (convergenceData.find(c => c.ticker === ticker)) {
              openDetail(ticker);
            } else {
              performSearch(ticker);
            }
          }
          return;
        }
        // Briefing convergence items
        const convItem = e.target.closest('.briefing-convergence-item[data-ticker]');
        if (convItem) {
          openDetail(convItem.dataset.ticker);
          return;
        }
        // Briefing anomaly items
        const anomItem = e.target.closest('.briefing-anomaly-item[data-ticker]');
        if (anomItem) {
          const ticker = anomItem.dataset.ticker;
          if (ticker) {
            if (convergenceData.find(c => c.ticker === ticker)) {
              openDetail(ticker);
            } else {
              performSearch(ticker);
            }
          }
          return;
        }
      });
    }

    // ---- Data Terminal table row click delegation ----
    const panelsSection = document.querySelector('.panels-section');
    if (panelsSection) {
      panelsSection.addEventListener('click', (e) => {
        // Don't interfere with sort header clicks
        if (e.target.closest('th[data-sort]')) return;
        const row = e.target.closest('tr[data-ticker]');
        if (row) {
          const ticker = row.dataset.ticker;
          if (ticker) {
            if (convergenceData.find(c => c.ticker === ticker)) {
              openDetail(ticker);
            } else {
              performSearch(ticker);
            }
          }
        }
      });
    }

    // ---- Sector heatmap ticker click delegation ----
    const sectorGrid = document.getElementById('sector-grid');
    if (sectorGrid) {
      sectorGrid.addEventListener('click', (e) => {
        const tickerEl = e.target.closest('.sector-top-ticker[data-ticker]');
        if (tickerEl) {
          const ticker = tickerEl.dataset.ticker;
          if (ticker && convergenceData.find(c => c.ticker === ticker)) {
            openDetail(ticker);
          }
        }
      });
    }
  }

  function updateSortIndicators(tableId, state) {
    const table = document.getElementById(tableId);
    if (!table) return;
    table.querySelectorAll('th[data-sort]').forEach(th => {
      const isSorted = th.dataset.sort === state.col;
      th.classList.toggle('sorted', isSorted);
      const icon = th.querySelector('.sort-icon');
      if (icon) icon.textContent = isSorted ? (state.dir === 'asc' ? '\u25b2' : '\u25bc') : '\u25bc';
    });
  }

  function handleAlphaEdgeClick(e) {
    // ---- Sort header clicks first (highest priority) ----
    const sortTh = e.target.closest('th[data-sort]');
    if (sortTh) {
      const col = sortTh.dataset.sort;
      const tableEl = sortTh.closest('table');
      if (!tableEl) return;
      const tableId = tableEl.id;
      if (tableId === 'nexus-table') {
        if (alphaSortState.nexus.col === col) alphaSortState.nexus.dir = alphaSortState.nexus.dir === 'desc' ? 'asc' : 'desc';
        else { alphaSortState.nexus.col = col; alphaSortState.nexus.dir = 'desc'; }
        sortNexusTable();
      } else if (tableId === 'cluster-table') {
        if (alphaSortState.cluster.col === col) alphaSortState.cluster.dir = alphaSortState.cluster.dir === 'desc' ? 'asc' : 'desc';
        else { alphaSortState.cluster.col = col; alphaSortState.cluster.dir = 'desc'; }
        sortClusterTable();
      } else if (tableId === 'delay-table') {
        if (alphaSortState.delay.col === col) alphaSortState.delay.dir = alphaSortState.delay.dir === 'desc' ? 'asc' : 'desc';
        else { alphaSortState.delay.col = col; alphaSortState.delay.dir = 'desc'; }
        sortDelayTable();
      }
      return;
    }

    // ---- Ticker link — navigate to detail if in convergenceData, else modal ----
    const tickerLink = e.target.closest('.ticker-link');
    if (tickerLink) {
      e.stopPropagation();
      const ticker = tickerLink.dataset.ticker;
      if (!ticker) return;
      if (convergenceData.find(c => c.ticker === ticker)) {
        openDetail(ticker);
      } else {
        openAlphaModal(ticker, null, null);
      }
      return;
    }

    // ---- Alpha signal cards ----
    const signalCard = e.target.closest('.alpha-signal-card');
    if (signalCard) {
      const ticker = signalCard.dataset.ticker;
      if (ticker) openAlphaModal(ticker, null, null);
      return;
    }

    // ---- Nexus table rows ----
    const nexusTr = e.target.closest('#nexus-tbody tr');
    if (nexusTr) {
      const ticker = nexusTr.dataset.ticker;
      if (ticker) openAlphaModal(ticker, 'nexus', null);
      return;
    }

    // ---- Cluster table rows ----
    const clusterTr = e.target.closest('#cluster-tbody tr');
    if (clusterTr) {
      const ticker = clusterTr.dataset.ticker;
      if (ticker) openAlphaModal(ticker, 'cluster', null);
      return;
    }

    // ---- OBBBA cards ----
    const obbbaCard = e.target.closest('.obbba-card');
    if (obbbaCard) {
      const ticker = obbbaCard.dataset.ticker;
      if (ticker) openAlphaModal(ticker, 'obbba', null);
      return;
    }

    // ---- Delay table rows ----
    const delayTr = e.target.closest('#delay-tbody tr');
    if (delayTr) {
      const ticker = delayTr.dataset.ticker;
      if (ticker) openAlphaModal(ticker, 'delay', null);
      return;
    }

    // ---- Anomaly cards ----
    const anomalyCard = e.target.closest('.anomaly-card');
    if (anomalyCard) {
      const ticker = anomalyCard.dataset.ticker
        || (anomalyCard.querySelector('.anomaly-ticker-tag') && anomalyCard.querySelector('.anomaly-ticker-tag').dataset.ticker);
      if (ticker) openAlphaModal(ticker, 'anomaly', null);
      return;
    }
  }


  // =============================================
  // THEME TOGGLE
  // =============================================

  function setupThemeToggle() {
    const toggle = document.querySelector('[data-theme-toggle]');
    const root = document.documentElement;
    let theme = 'dark';
    root.setAttribute('data-theme', theme);

    if (toggle) {
      toggle.addEventListener('click', () => {
        theme = theme === 'dark' ? 'light' : 'dark';
        root.setAttribute('data-theme', theme);
        toggle.setAttribute('aria-label', `Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`);
        toggle.innerHTML = theme === 'dark'
          ? '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="5"/><path d="M12 1v2M12 21v2M4.22 4.22l1.42 1.42M18.36 18.36l1.42 1.42M1 12h2M21 12h2M4.22 19.78l1.42-1.42M18.36 5.64l1.42-1.42"/></svg>'
          : '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>';
        if (currentView === 'terminal') renderTimelineChart();
        if (currentView === 'alpha-edge') renderAlphaEdge();
        renderAll();
      });
    }
  }


  // =============================================
  // UTILITIES
  // =============================================

  function formatDate(dateStr) {
    if (!dateStr) return '—';
    const d = new Date(dateStr + 'T00:00:00');
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  }

  function formatMoney(amount) {
    if (!amount && amount !== 0) return '$—';
    if (amount >= 1000000000) return '$' + (amount / 1000000000).toFixed(1) + 'B';
    if (amount >= 1000000) return '$' + (amount / 1000000).toFixed(1) + 'M';
    if (amount >= 1000) return '$' + (amount / 1000).toFixed(0) + 'K';
    return '$' + amount;
  }

  function renderStrengthPips(strength) {
    return Array.from({ length: 5 }, (_, i) => {
      const filled = i < strength ? 'filled' : '';
      const high = strength >= 4 && i < strength ? 'high' : '';
      return `<div class="strength-pip ${filled} ${high}"></div>`;
    }).join('');
  }


  // =============================================
  // ALPHA EDGE — v5 Data & Rendering
  // =============================================

  let alphaEdgeData = {
    committeeNexus: [],
    clusterBuys: [],
    obbbaBeneficiaries: [],
    filingDelayFlags: [],
    pmExpressions: [],
    pmExpressionsMeta: null,
    mergerArbDeals: [],
    mergerArbSummary: null,
  };
  let alphaEdgeLoaded = false;

  function normalizeAlphaEdgeData() {
    try {
      // Filing delay flags: compounding_factors can arrive as a JSON string.
      alphaEdgeData.filingDelayFlags = (alphaEdgeData.filingDelayFlags || []).map(f => {
        const out = { ...f };
        if (typeof out.compounding_factors === 'string') {
          try { out.compounding_factors = JSON.parse(out.compounding_factors); } catch (_) { out.compounding_factors = []; }
        }
        if (!Array.isArray(out.compounding_factors)) out.compounding_factors = [];
        return out;
      });

      // Cluster buys: insiders can arrive as a JSON string.
      alphaEdgeData.clusterBuys = (alphaEdgeData.clusterBuys || []).map(c => {
        const out = { ...c };
        if (typeof out.insiders === 'string') {
          try { out.insiders = JSON.parse(out.insiders); } catch (_) { out.insiders = []; }
        }
        if (!Array.isArray(out.insiders)) out.insiders = [];
        return out;
      });

      // OBBBA: defensive defaults.
      alphaEdgeData.obbbaBeneficiaries = (alphaEdgeData.obbbaBeneficiaries || []).map(b => ({
        ...b,
        benefit_type: (b.benefit_type || ''),
        rationale: (b.rationale || ''),
      }));
    } catch (e) {
      console.warn('Alpha Edge normalize failed:', e);
    }
  }


  // Load inline data immediately if available (guaranteed to work, no API dependency)
  if (typeof ALPHA_EDGE_INLINE !== 'undefined') {
    alphaEdgeData.committeeNexus = ALPHA_EDGE_INLINE.committeeNexus || [];
    alphaEdgeData.clusterBuys = ALPHA_EDGE_INLINE.clusterBuys || [];
    alphaEdgeData.obbbaBeneficiaries = ALPHA_EDGE_INLINE.obbbaBeneficiaries || [];
    alphaEdgeData.filingDelayFlags = ALPHA_EDGE_INLINE.filingDelayFlags || [];
    alphaEdgeLoaded = true;
      normalizeAlphaEdgeData();
    console.log('Alpha Edge: loaded inline data (' + alphaEdgeData.committeeNexus.length + ' nexus, ' + alphaEdgeData.clusterBuys.length + ' clusters)');
    normalizeAlphaEdgeData();
  }

  async function loadAlphaEdgeData() {
    try {
      const [nexusResult, clusterResult, obbbaResult, delayResult, pmResult, arbResult] = await Promise.allSettled([
        fetchJSON(`${CGI_BIN}/api.py/committee-nexus?limit=100`),
        fetchJSON(`${CGI_BIN}/api.py/cluster-buys?limit=50`),
        fetchJSON(`${CGI_BIN}/api.py/obbba-beneficiaries?limit=50`),
        fetchJSON(`${CGI_BIN}/api.py/filing-delay-flags?limit=100`),
        fetchJSON(`${CGI_BIN}/api.py/pm-expressions?limit=30`),
        fetchJSON(`${CGI_BIN}/api.py/merger-arb`),
      ]);

      if (nexusResult.status === 'fulfilled' && nexusResult.value?.nexus) {
        alphaEdgeData.committeeNexus = nexusResult.value.nexus;
      }
      if (clusterResult.status === 'fulfilled' && clusterResult.value?.clusters) {
        alphaEdgeData.clusterBuys = clusterResult.value.clusters;
      }
      if (obbbaResult.status === 'fulfilled' && obbbaResult.value?.beneficiaries) {
        alphaEdgeData.obbbaBeneficiaries = obbbaResult.value.beneficiaries;
      }
      if (delayResult.status === 'fulfilled' && delayResult.value?.flags) {
        alphaEdgeData.filingDelayFlags = delayResult.value.flags;
      }
      if (pmResult.status === 'fulfilled' && pmResult.value) {
        alphaEdgeData.pmExpressions = pmResult.value.expressions || [];
        alphaEdgeData.pmExpressionsMeta = pmResult.value.meta || null;
      }
      if (arbResult.status === 'fulfilled' && arbResult.value) {
        alphaEdgeData.mergerArbDeals = arbResult.value.deals || [];
        alphaEdgeData.mergerArbSummary = arbResult.value.summary || null;
      }

      alphaEdgeLoaded = true;
    } catch (e) {
      console.warn('Alpha Edge data load failed:', e);
    }
  }

  // =============================================
  // ALPHA EDGE — Modal & Interactivity
  // =============================================

  function openAlphaModal(ticker, highlightSource, highlightDetail) {
    const backdrop = document.getElementById('alpha-modal-backdrop');
    const modal    = document.getElementById('alpha-drill-modal');
    const tickerEl = document.getElementById('alpha-modal-ticker');
    const companyEl = document.getElementById('alpha-modal-company');
    const scoreEl  = document.getElementById('alpha-modal-score');
    const bodyEl   = document.getElementById('alpha-modal-body');
    const detailBtn = document.getElementById('alpha-modal-detail-btn');

    if (!modal) return;

    const company = (ACTIVE_DATA && ACTIVE_DATA.COMPANY_MAP && ACTIVE_DATA.COMPANY_MAP[ticker])
      || (typeof COMPANY_MAP !== 'undefined' && COMPANY_MAP[ticker])
      || ticker;

    // Find convergence score if available
    const convItem = convergenceData.find(c => c.ticker === ticker);
    const score = convItem ? convItem.score : null;

    tickerEl.textContent = ticker;
    companyEl.textContent = company !== ticker ? company : '';
    if (score !== null) {
      scoreEl.textContent = score + '/10';
      scoreEl.style.display = '';
    } else {
      scoreEl.style.display = 'none';
    }

    bodyEl.innerHTML = buildAlphaModalContent(ticker, highlightSource, highlightDetail);

    detailBtn.onclick = function() {
      closeAlphaModal();
      openDetail(ticker);
    };

    // Only show detail btn if ticker is in convergenceData
    detailBtn.style.display = convItem ? '' : 'none';

    backdrop.style.display = '';
    modal.style.display = '';
    backdrop.classList.add('open');
    modal.classList.add('open');
    document.body.style.overflow = 'hidden';
  }

  function closeAlphaModal() {
    const backdrop = document.getElementById('alpha-modal-backdrop');
    const modal    = document.getElementById('alpha-drill-modal');
    if (!modal) return;
    backdrop.classList.remove('open');
    modal.classList.remove('open');
    backdrop.style.display = 'none';
    modal.style.display = 'none';
    document.body.style.overflow = '';
  }

  function buildAlphaModalContent(ticker, highlightSource, highlightDetail) {
    const parts = [];

    // ----- Section 1: Cross-Source Intelligence -----
    parts.push('<div class="alpha-modal-section">');
    parts.push('<div class="alpha-modal-section-title"><span class="dot" style="background:#60a5fa"></span>Cross-Source Intelligence</div>');

    // Insider Trades
    const insiderMatches = (ACTIVE_DATA.insiderTrades || []).filter(t => t.ticker === ticker);
    parts.push('<div class="alpha-modal-section-title" style="font-size:10px;margin-bottom:4px;margin-top:8px;">Insider Trades (' + insiderMatches.length + ')</div>');
    if (insiderMatches.length > 0) {
      insiderMatches.forEach(t => {
        const isHL = highlightSource === 'insider';
        parts.push('<div class="alpha-modal-signal-item' + (isHL ? ' highlighted' : '') + '">');
        parts.push('<span class="signal-date">' + formatDate(t.date || t.tradeDate) + '</span>');
        parts.push(' &nbsp;<span class="signal-desc">' + (t.insider || t.name || '—') + ' (' + (t.title || '—') + ') &middot; ' + (t.type || t.tradeType || '—') + ' &middot; ' + formatMoney(t.amount) + ' &middot; Strength: ' + (t.strength || '—') + '</span>');
        parts.push('</div>');
      });
    } else {
      parts.push('<div class="alpha-modal-empty">No insider trade signals</div>');
    }

    // Congressional Trades
    const congressMatches = (ACTIVE_DATA.congressionalTrades || []).filter(t => t.ticker === ticker);
    parts.push('<div class="alpha-modal-section-title" style="font-size:10px;margin-bottom:4px;margin-top:8px;">Congressional Trades (' + congressMatches.length + ')</div>');
    if (congressMatches.length > 0) {
      congressMatches.forEach(t => {
        const isHL = highlightSource === 'congress';
        const delay = t.filingDelay || t.filing_delay || t.delay;
        const delayStr = delay ? ' &middot; Filed ' + delay + 'd late' : '';
        parts.push('<div class="alpha-modal-signal-item' + (isHL ? ' highlighted' : '') + '">');
        parts.push('<span class="signal-date">' + formatDate(t.date || t.tradeDate) + '</span>');
        parts.push(' &nbsp;<span class="signal-desc">' + (t.lawmaker || '—') + ' (' + (t.party || '—') + '-' + (t.chamber || '—') + ') &middot; ' + (t.type || t.tradeType || '—') + ' &middot; ' + (t.amountRange || t.amount_range || formatMoney(t.amount)) + delayStr + '</span>');
        parts.push('</div>');
      });
    } else {
      parts.push('<div class="alpha-modal-empty">No congressional trade signals</div>');
    }

    // Institutional Holdings
    const instMatches = (ACTIVE_DATA.institutionalHoldings || []).filter(t => t.ticker === ticker);
    parts.push('<div class="alpha-modal-section-title" style="font-size:10px;margin-bottom:4px;margin-top:8px;">Institutional Holdings (' + instMatches.length + ')</div>');
    if (instMatches.length > 0) {
      instMatches.forEach(h => {
        const changePct = h.change_pct || h.changePct || 0;
        const changeStr = changePct !== 0 ? (changePct > 0 ? ' &middot; +' : ' &middot; ') + changePct.toFixed(1) + '% QoQ' : '';
        parts.push('<div class="alpha-modal-signal-item">');
        parts.push('<span class="signal-desc">' + (h.institution || '—') + ': ' + (h.shares ? h.shares.toLocaleString() + ' shares' : '') + ' (' + formatMoney(h.value) + ')' + changeStr + '</span>');
        parts.push('</div>');
      });
    } else {
      parts.push('<div class="alpha-modal-empty">No institutional holdings signals</div>');
    }

    // Committee Nexus
    const nexusMatches = (alphaEdgeData.committeeNexus || []).filter(n => n.ticker === ticker);
    parts.push('<div class="alpha-modal-section-title" style="font-size:10px;margin-bottom:4px;margin-top:8px;">Committee Nexus (' + nexusMatches.length + ')</div>');
    if (nexusMatches.length > 0) {
      nexusMatches.forEach(n => {
        const isHL = highlightSource === 'nexus';
        parts.push('<div class="alpha-modal-signal-item' + (isHL ? ' highlighted' : '') + '">');
        parts.push('<span class="signal-desc">' + n.committee + ' &middot; Score: ' + n.nexus_score + '/10 &middot; &ldquo;' + n.nexus_reason + '&rdquo;</span>');
        parts.push('</div>');
      });
    } else {
      parts.push('<div class="alpha-modal-empty">No committee nexus signals</div>');
    }

    // OBBBA Status
    const obbbaMatches = (alphaEdgeData.obbbaBeneficiaries || []).filter(b => b.ticker === ticker);
    parts.push('<div class="alpha-modal-section-title" style="font-size:10px;margin-bottom:4px;margin-top:8px;">OBBBA Status (' + obbbaMatches.length + ')</div>');
    if (obbbaMatches.length > 0) {
      obbbaMatches.forEach(b => {
        const isHL = highlightSource === 'obbba';
        parts.push('<div class="alpha-modal-signal-item' + (isHL ? ' highlighted' : '') + '">');
        parts.push('<span class="signal-desc">Benefit Score: ' + (b.benefit_score > 0 ? '+' : '') + b.benefit_score + ' &middot; ' + (b.benefit_type || '—').replace(/,/g, ', ') + '</span><br>');
        parts.push('<span class="signal-date">' + (b.rationale || '') + '</span>');
        parts.push('</div>');
      });
    } else {
      parts.push('<div class="alpha-modal-empty">No OBBBA signals</div>');
    }

    // Filing Delay Flags
    const delayMatches = (alphaEdgeData.filingDelayFlags || []).filter(f => f.ticker === ticker);
    parts.push('<div class="alpha-modal-section-title" style="font-size:10px;margin-bottom:4px;margin-top:8px;">Filing Delay Flags (' + delayMatches.length + ')</div>');
    if (delayMatches.length > 0) {
      delayMatches.forEach(f => {
        const isHL = highlightSource === 'delay';
        const factorLabels = { committee_nexus: 'Committee', small_cap: 'Small Cap', unusual_size: 'Large Trade', first_purchase: 'First Purchase' };
        const factors = (f.compounding_factors || []).map(fc => factorLabels[fc] || fc).join(', ');
        parts.push('<div class="alpha-modal-signal-item' + (isHL ? ' highlighted' : '') + '">');
        parts.push('<span class="signal-desc">' + f.delay_days + 'd delay &middot; ' + f.flag_level + ' flag &middot; Score: ' + f.suspicion_score + (factors ? ' &middot; Factors: ' + factors : '') + '</span>');
        parts.push('</div>');
      });
    } else {
      parts.push('<div class="alpha-modal-empty">No filing delay signals</div>');
    }

    parts.push('</div>'); // end section 1

    // ----- Section 2: Signal Context (highlighted source) -----
    if (highlightSource && highlightDetail) {
      parts.push('<div class="alpha-modal-section">');
      parts.push('<div class="alpha-modal-section-title"><span class="dot" style="background:var(--color-primary)"></span>Signal Context</div>');
      parts.push('<div class="alpha-modal-signal-item highlighted"><span class="signal-desc">' + highlightDetail + '</span></div>');
      parts.push('</div>');
    }

    return parts.join('');
  }

  // ---- Alpha Sort Helpers ----

  function updateAlphaSortIndicators(tableId, state) {
    const table = document.getElementById(tableId);
    if (!table) return;
    table.querySelectorAll('th[data-sort]').forEach(th => {
      const isSorted = th.dataset.sort === state.col;
      th.classList.toggle('sorted-asc', isSorted && state.dir === 'asc');
      th.classList.toggle('sorted-desc', isSorted && state.dir === 'desc');
      const arrow = th.querySelector('.sort-arrow');
      if (arrow) arrow.textContent = isSorted ? (state.dir === 'asc' ? '\u25b2' : '\u25bc') : '\u25bc';
    });
  }

  function sortNexusTable() {
    const { col, dir } = alphaSortState.nexus;
    alphaEdgeData.committeeNexus.sort((a, b) => {
      let av, bv;
      if (col === 'score')          { av = a.nexus_score; bv = b.nexus_score; }
      else if (col === 'ticker')    { av = a.ticker;      bv = b.ticker; }
      else if (col === 'committee') { av = a.committee;   bv = b.committee; }
      else                          { av = a.nexus_score; bv = b.nexus_score; }
      if (av < bv) return dir === 'asc' ? -1 :  1;
      if (av > bv) return dir === 'asc' ?  1 : -1;
      return 0;
    });
    renderNexusTable();
    updateAlphaSortIndicators('nexus-table', alphaSortState.nexus);
  }

  function sortClusterTable() {
    const { col, dir } = alphaSortState.cluster;
    alphaEdgeData.clusterBuys.sort((a, b) => {
      let av, bv;
      if (col === 'score')          { av = a.cluster_score; bv = b.cluster_score; }
      else if (col === 'ticker')    { av = a.ticker;        bv = b.ticker; }
      else if (col === 'insiders')  { av = a.num_insiders;  bv = b.num_insiders; }
      else if (col === 'value')     { av = a.total_value;   bv = b.total_value; }
      else                          { av = a.cluster_score; bv = b.cluster_score; }
      if (av < bv) return dir === 'asc' ? -1 :  1;
      if (av > bv) return dir === 'asc' ?  1 : -1;
      return 0;
    });
    renderClusterTable();
    updateAlphaSortIndicators('cluster-table', alphaSortState.cluster);
  }

  function sortDelayTable() {
    const flagOrder = { red: 3, amber: 2, green: 1 };
    const { col, dir } = alphaSortState.delay;
    alphaEdgeData.filingDelayFlags.sort((a, b) => {
      let av, bv;
      if (col === 'score')       { av = a.suspicion_score;        bv = b.suspicion_score; }
      else if (col === 'ticker') { av = a.ticker;                 bv = b.ticker; }
      else if (col === 'delay')  { av = a.delay_days;             bv = b.delay_days; }
      else if (col === 'flag')   { av = flagOrder[a.flag_level] || 0; bv = flagOrder[b.flag_level] || 0; }
      else                       { av = a.suspicion_score;        bv = b.suspicion_score; }
      if (av < bv) return dir === 'asc' ? -1 :  1;
      if (av > bv) return dir === 'asc' ?  1 : -1;
      return 0;
    });
    renderDelayTable();
    updateAlphaSortIndicators('delay-table', alphaSortState.delay);
  }

  async function renderAlphaEdge() {
    if (!alphaEdgeLoaded) {
      await loadAlphaEdgeData();
    }
    // Defensive: ensure Alpha Edge payload is normalized before any render.
    normalizeAlphaEdgeData();

    try { renderPmExpressions(); } catch (e) { console.warn('Alpha Edge: PM expressions render failed', e); }
    try { renderMergerArb(); } catch (e) { console.warn('Alpha Edge: merger arb render failed', e); }
    try { renderAlphaSignalsFeed(); } catch (e) { console.warn('Alpha Edge: signals feed render failed', e); }
    try { renderNexusTable(); } catch (e) { console.warn('Alpha Edge: nexus render failed', e); }
    try { renderClusterTable(); } catch (e) { console.warn('Alpha Edge: cluster render failed', e); }
    try { renderObbbaGrid(); } catch (e) { console.warn('Alpha Edge: OBBBA render failed', e); }
    try { renderDelayTable(); } catch (e) { console.warn('Alpha Edge: delay render failed', e); }
    try { renderAnomalyBoard(); } catch (e) { console.warn('Alpha Edge: anomaly board render failed', e); }


    // Defensive: make sure no stale overlays block clicks.
    try {
      const alphaBackdrop = document.getElementById('alpha-modal-backdrop');
      const alphaModal = document.getElementById('alpha-drill-modal');
      if (alphaBackdrop && !alphaModal?.classList.contains('open')) {
        alphaBackdrop.classList.remove('open');
        alphaBackdrop.style.display = 'none';
      }
      if (alphaModal && !alphaModal.classList.contains('open')) {
        alphaModal.style.display = 'none';
      }
    } catch (_) {}
  }

  // =============================================================
  // PM Expressions — Cross-asset signal arbitrage
  // =============================================================
  function renderPmExpressions() {
    const grid = document.getElementById('pm-expr-grid');
    const metaEl = document.getElementById('pm-expr-meta');
    if (!grid) return;

    const exprs = alphaEdgeData.pmExpressions || [];
    const meta = alphaEdgeData.pmExpressionsMeta;

    if (metaEl && meta) {
      const positiveEdge = exprs.filter(e => (e.best_contract?.edge_pp || 0) > 0).length;
      metaEl.innerHTML = `${exprs.length} themes mapped · ${positiveEdge} with positive edge · ${meta.pm_event_count || 0} live PM contracts scanned · ${meta.cluster_signal_count || 0} cluster signals · ${meta.nexus_signal_count || 0} committee signals`;
    }

    if (!exprs.length) {
      grid.innerHTML = '<div style="color:var(--color-text-muted);padding:var(--space-6);text-align:center;font-family:var(--font-mono);font-size:var(--text-sm);">No prediction-market expressions match current convergence signals. Refresh after live feeds populate.</div>';
      return;
    }

    grid.innerHTML = exprs.map(e => {
      const bc = e.best_contract || {};
      const edgePp = bc.edge_pp || 0;
      const edgeClass = edgePp >= 15 ? 'edge-strong' : edgePp >= 5 ? 'edge-mod' : edgePp >= 0 ? 'edge-weak' : 'edge-neg';
      const edgeSign = edgePp > 0 ? '+' : '';
      const sigChips = (e.signals || []).slice(0,5).map(s => {
        const t = s.ticker ? `<strong>${s.ticker}</strong>` : '';
        const score = s.score ? ` <span style="opacity:0.7">${(+s.score).toFixed(1)}</span>` : '';
        return `<span class="pm-expr-signal-chip">${t}${score}</span>`;
      }).join('');

      const contracts = (e.contracts || []).slice(0,4).map(c => {
        const platCls = (c.platform||'').toLowerCase().includes('kalshi') ? 'kalshi' : 'poly';
        const edge = c.edge_pp || 0;
        const edgeCls = edge > 0 ? 'pos' : 'neg';
        const edgeS = edge > 0 ? '+' : '';
        return `<div class="pm-expr-contract-row">
          <span class="pm-expr-platform ${platCls}">${(c.platform||'').toUpperCase()}</span>
          <span class="pm-expr-question" title="${escapeHtml(c.question||'')}">${escapeHtml((c.question||'').slice(0,75))}${(c.question||'').length>75?'…':''}</span>
          <span class="pm-expr-price">${(c.target_side||'YES')} @ ${((+c.target_price)||0).toFixed(2)}</span>
          <span class="pm-expr-edgepp ${edgeCls}">${edgeS}${edge.toFixed(1)}pp</span>
          <span class="pm-expr-kelly">k=${((+c.kelly_fraction)||0*100).toFixed(0)}${typeof c.kelly_fraction==='number' ? (c.kelly_fraction*100).toFixed(1)+'%' : ''}</span>
        </div>`;
      }).join('');

      return `<div class="pm-expr-card ${edgeClass}">
        <div class="pm-expr-head">
          <span class="pm-expr-theme">${escapeHtml(e.theme||'')}</span>
          <span class="pm-expr-direction ${e.direction||'bullish'}">${(e.direction||'bullish').toUpperCase()}</span>
        </div>
        <div class="pm-expr-headline">${escapeHtml(e.theme_description||'')}</div>
        <div class="pm-expr-edge-row">
          <div class="pm-expr-stat"><div class="pm-expr-stat-label">Signal Prob</div><div class="pm-expr-stat-value">${((+e.signal_implied_prob)*100||0).toFixed(0)}%</div></div>
          <div class="pm-expr-stat"><div class="pm-expr-stat-label">PM Implied</div><div class="pm-expr-stat-value muted">${(((+bc.pm_implied_prob)||0)*100).toFixed(0)}%</div></div>
          <div class="pm-expr-stat"><div class="pm-expr-stat-label">Edge</div><div class="pm-expr-stat-value ${edgePp>=0?'pos':'neg'}">${edgeSign}${edgePp.toFixed(1)}pp</div></div>
        </div>
        <div class="pm-expr-signals"><strong>${e.signal_count||0}</strong> corroborating equity signal${(e.signal_count||0)===1?'':'s'}: ${sigChips || '<em style="opacity:0.6">none</em>'}</div>
        <div class="pm-expr-subline">${escapeHtml((e.thesis_summary||'').slice(0,260))}</div>
        <div class="arb-section-h" style="margin:var(--space-2) 0 var(--space-1)">Top contracts (sorted by edge)</div>
        <div class="pm-expr-contracts">${contracts}</div>
      </div>`;
    }).join('');
  }

  // =============================================================
  // Merger Arb — Pending deals with rich thesis context
  // =============================================================
  function renderMergerArb() {
    const grid = document.getElementById('arb-grid');
    const summaryEl = document.getElementById('arb-summary');
    if (!grid) return;

    const deals = alphaEdgeData.mergerArbDeals || [];
    const summary = alphaEdgeData.mergerArbSummary;

    if (summaryEl && summary) {
      summaryEl.innerHTML = `${summary.pending_count||0} pending · ${summary.rumored_count||0} rumored · avg pending IRR <strong style="color:#4ade80">${(+summary.avg_pending_irr_pct||0).toFixed(1)}%</strong>${summary.highest_irr_deal?` · highest IRR: <strong>${summary.highest_irr_deal}</strong>`:''}`;
    }

    if (!deals.length) {
      grid.innerHTML = '<div style="color:var(--color-text-muted);padding:var(--space-6);text-align:center;font-family:var(--font-mono);font-size:var(--text-sm);">No deals loaded.</div>';
      return;
    }

    grid.innerHTML = deals.map(d => renderArbCard(d)).join('');
  }

  function renderArbCard(d) {
    const t = d.target || {}, a = d.acquirer || {};
    const reg = d.regulatory || {};
    const oh = d.overhangs || {};
    const probs = d.completion_probability || {};
    const sv = d.shareholder_vote || {};

    const fmtPct = v => (v == null) ? '—' : `${(+v).toFixed(1)}%`;
    const fmtUsd = v => (v == null) ? '—' : `$${(+v).toFixed(2)}`;
    const fmtMm = v => (v == null) ? '—' : `$${(+v/1000).toFixed(1)}B`;

    const jurisHtml = (reg.jurisdictions||[]).map(j => `
      <div class="arb-juris-row">
        <span class="arb-juris-name">${escapeHtml(j.name||'')}</span>
        <span class="arb-juris-status ${(j.status||'').toLowerCase().replace(/\s+/g,'-')}">${escapeHtml(j.status||'')}</span>
        <span class="arb-juris-note">${escapeHtml(j.note||'')}</span>
      </div>`).join('');

    const ohRows = [];
    if (oh.activist_13d) ohRows.push(['Activist 13D', `${oh.activist_13d.filer} ${oh.activist_13d.pct?'@ '+oh.activist_13d.pct+'%':''} — ${oh.activist_13d.stance}`]);
    if (oh.insider_form4_30d) ohRows.push(['Insider Form 4 (30d)', `${oh.insider_form4_30d.count} filings · net ${oh.insider_form4_30d.net_direction} — ${oh.insider_form4_30d.note||''}`]);
    if (oh.unusual_options) ohRows.push(['Options skew', `P/C OI ${oh.unusual_options.put_call_oi_ratio} · IV ${oh.unusual_options.iv_30d} — ${oh.unusual_options.note||''}`]);
    if (oh.short_interest_pct != null) ohRows.push(['Short Interest', `${oh.short_interest_pct}% of float`]);
    if (oh.congress_30d) ohRows.push(['Congress (30d)', escapeHtml(JSON.stringify(oh.congress_30d))]);
    const ohHtml = ohRows.map(([k,v]) => `<div class="arb-overhang"><div class="arb-overhang-label">${k}</div><div class="arb-overhang-val" style="font-size:11px;line-height:1.4;font-weight:500;">${escapeHtml(v)}</div></div>`).join('');

    const exprHtml = (d.expression_options||[]).map(e => `
      <div class="arb-expr-row">
        <span class="arb-expr-venue">${escapeHtml(e.venue||'')}</span>
        <span class="arb-expr-cap">${escapeHtml(e.capital_required||'')}</span>
        <span class="arb-expr-irr ${e.irr_pct==null?'muted':''}">${e.irr_pct==null?'—':(+e.irr_pct).toFixed(0)+'% IRR'}</span>
        <span class="arb-expr-notes">${escapeHtml(e.notes||'')}</span>
      </div>`).join('');

    const risksHtml = (d.key_risks||[]).map(r => `<li>${escapeHtml(r)}</li>`).join('');
    const flagsHtml = (d.red_flags||[]).map(r => `<li style="color:#f59e0b">${escapeHtml(r)}</li>`).join('');

    const pmHtml = d.pm_contract ? `
      <div class="arb-pm-block">
        <div class="arb-pm-q">${escapeHtml(d.pm_contract.platform||'')} · ${escapeHtml(d.pm_contract.question||'')}</div>
        <div class="arb-pm-prices">YES @ ${(+d.pm_contract.yes_price).toFixed(2)} · NO @ ${(+d.pm_contract.no_price).toFixed(2)} · liquidity $${((+d.pm_contract.liquidity_usd||0)/1000).toFixed(0)}k</div>
      </div>` : '';

    const fee = d.breakup_fees || {};
    const feeHtml = (fee.target_pays_acquirer_mm != null || fee.acquirer_pays_target_mm != null) ?
      `Target→Acquirer $${((+fee.target_pays_acquirer_mm||0)).toFixed(0)}M · Acquirer→Target $${((+fee.acquirer_pays_target_mm||0)).toFixed(0)}M${fee.reverse_termination_trigger?` · trigger: ${escapeHtml(fee.reverse_termination_trigger)}`:''}` : '—';

    const macHtml = d.mac_clause ? escapeHtml(d.mac_clause) : '—';

    return `<div class="arb-card status-${d.status||'pending'}">
      <div class="arb-card-head">
        <div>
          <div class="arb-card-title">
            <span class="arb-target">${escapeHtml(t.ticker||'')}</span>
            <span class="arb-arrow">→</span>
            <span class="arb-acquirer">${escapeHtml(a.ticker||'')}</span>
            <span style="color:var(--color-text-muted); font-weight:500; font-size:13px; margin-left:var(--space-2);">${escapeHtml(t.name||'')} ${a.name?`/ ${escapeHtml(a.name)}`:''}</span>
          </div>
          <div style="font-size:var(--text-xs); color:var(--color-text-muted); margin-top:2px; font-family:var(--font-mono);">
            ${d.consideration_type ? `${d.consideration_type} · ` : ''}${d.exchange_ratio ? `ratio ${d.exchange_ratio} · ` : ''}${d.cash_per_share ? `$${d.cash_per_share}/sh · ` : ''}${fmtMm(d.deal_value_usd_mm)} EV · announced ${d.announced_date||'—'} · close target ${d.current_expected_close||'—'}
          </div>
        </div>
        <span class="arb-card-status ${d.status||'pending'}">${(d.status||'pending').replace('-',' ')}</span>
      </div>

      <div class="arb-thesis">${escapeHtml(d.thesis_summary||'')}</div>

      <div class="arb-stats">
        <div class="arb-stat"><div class="arb-stat-label">Target last</div><div class="arb-stat-value">${fmtUsd(t.last_close)}</div></div>
        <div class="arb-stat"><div class="arb-stat-label">Implied offer</div><div class="arb-stat-value">${fmtUsd(d.implied_offer_price)}</div></div>
        <div class="arb-stat"><div class="arb-stat-label">Gross spread</div><div class="arb-stat-value pos">${fmtPct(d.gross_spread_pct)}</div></div>
        <div class="arb-stat"><div class="arb-stat-label">Annualized IRR</div><div class="arb-stat-value pos">${fmtPct(d.annualized_irr_pct)}</div></div>
        <div class="arb-stat"><div class="arb-stat-label">Days outstanding</div><div class="arb-stat-value">${d.days_outstanding||'—'}d</div></div>
        <div class="arb-stat"><div class="arb-stat-label">Days to close</div><div class="arb-stat-value">${d.days_to_close_estimate||'—'}d</div></div>
        <div class="arb-stat"><div class="arb-stat-label">Cons. close prob</div><div class="arb-stat-value">${probs.consensus!=null?(probs.consensus*100).toFixed(0)+'%':'—'}</div></div>
        <div class="arb-stat"><div class="arb-stat-label">PM close prob</div><div class="arb-stat-value">${probs.pm_implied!=null?(probs.pm_implied*100).toFixed(0)+'%':'—'}</div></div>
        <div class="arb-stat"><div class="arb-stat-label">Our view</div><div class="arb-stat-value pos">${probs.our_view!=null?(probs.our_view*100).toFixed(0)+'%':'—'}</div></div>
      </div>

      ${pmHtml}

      <div class="arb-section-h">Regulatory state · risk: ${escapeHtml(reg.risk_level||'unknown')}${reg.second_request_issued?' · 2nd Request issued':''}</div>
      <div class="arb-jurisdiction-list">${jurisHtml || '<span style="color:var(--color-text-muted);font-size:var(--text-xs)">No filings disclosed.</span>'}</div>

      <div class="arb-section-h">Deal protection</div>
      <div style="font-size:var(--text-xs); color:var(--color-text-muted); line-height:1.5;">
        <div><strong style="color:var(--color-text)">Breakup fees:</strong> ${feeHtml}</div>
        <div><strong style="color:var(--color-text)">MAC clause:</strong> ${macHtml}</div>
        <div><strong style="color:var(--color-text)">Financing:</strong> ${d.financing && d.financing.note ? escapeHtml(d.financing.note) : (d.financing && d.financing.condition ? 'CONDITIONAL' : 'no condition')}</div>
        <div><strong style="color:var(--color-text)">Target vote:</strong> ${sv.target_vote ? `${sv.target_vote.passed?'PASSED':'PENDING'} ${sv.target_vote.date?`(${sv.target_vote.date})`:''} ${sv.target_vote.pct_for!=null?`· ${sv.target_vote.pct_for}% for`:''}` : '—'}</div>
      </div>

      ${ohHtml ? `<div class="arb-section-h">Smart-money overlay</div><div class="arb-overhangs">${ohHtml}</div>` : ''}

      ${exprHtml ? `<div class="arb-section-h">Expression options — pick the right venue</div><div class="arb-expressions">${exprHtml}</div>` : ''}

      ${(risksHtml||flagsHtml) ? `<div class="arb-section-h">Key risks &amp; red flags</div><ul class="arb-risks">${risksHtml}${flagsHtml}</ul>` : ''}

      <div style="font-size:10px; color:var(--color-text-muted); font-family:var(--font-mono); margin-top:var(--space-2); opacity:0.6;">deal_id: ${d.deal_id||'—'} · last updated ${d.last_updated||'—'}</div>
    </div>`;
  }

  function escapeHtml(s) {
    if (s == null) return '';
    return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
  }

  // --- Alpha Signals Feed (unified, sorted by score) ---
  function renderAlphaSignalsFeed() {
    const grid = document.getElementById('alpha-signals-grid');
    if (!grid) return;

    const signals = [];

    // Committee nexus signals (score >= 7)
    alphaEdgeData.committeeNexus.filter(n => n.nexus_score >= 7).forEach(n => {
      signals.push({
        type: 'nexus',
        ticker: n.ticker,
        score: n.nexus_score,
        headline: n.nexus_reason,
        detail: `${n.lawmaker} (${n.party}) — ${n.trade_type} ${n.amount_range || ''} on ${formatDate(n.date)}`,
        direction: n.direction,
      });
    });

    // Cluster buys
    alphaEdgeData.clusterBuys.forEach(c => {
      const insiders = Array.isArray(c.insiders) ? c.insiders : [];
      const names = insiders.map(i => i.name || i).join(', ');
      signals.push({
        type: 'cluster',
        ticker: c.ticker,
        score: c.cluster_score,
        headline: `${c.num_insiders} insiders cluster-buying ${c.ticker}`,
        detail: `${names} — ${formatMoney(c.total_value)} total, ${c.market_cap_tier} cap, ${c.price_momentum === 'into_strength' ? 'buying into strength' : 'buying into weakness'}`,
        direction: 'bullish',
      });
    });

    // OBBBA beneficiaries with convergence
    alphaEdgeData.obbbaBeneficiaries.filter(b => b.benefit_score > 0 && b.benefit_score >= 7).forEach(b => {
      signals.push({
        type: 'obbba',
        ticker: b.ticker,
        score: b.benefit_score,
        headline: `OBBBA beneficiary: ${b.ticker} (${b.benefit_type.replace(/,/g, ' + ')})`,
        detail: b.rationale + (b.convergence_flag ? ' | CONVERGENCE: insider + congress alignment' : ''),
        direction: 'bullish',
      });
    });

    // Filing delays (score >= 5)
    alphaEdgeData.filingDelayFlags.filter(f => f.suspicion_score >= 5).forEach(f => {
      signals.push({
        type: 'delay',
        ticker: f.ticker,
        score: f.suspicion_score,
        headline: `${f.lawmaker} filed ${f.delay_days}d late for ${f.ticker} trade`,
        detail: f.detail,
        direction: 'neutral',
      });
    });

    // Anomaly signals
    const anomalies = computeAnomalies();
    anomalies.forEach(a => {
      signals.push({
        type: 'anomaly',
        ticker: a.ticker,
        score: a.score,
        headline: a.headline,
        detail: a.detail,
        direction: a.direction || 'neutral',
      });
    });

    // v6: Alpha Focus mode — filter + re-sort by obscurity
    let filteredSignals = signals;
    if (smallCapFocusMode) {
      filteredSignals = signals.filter(s => {
        const tier = getCapTier(s.ticker);
        return tier !== 'mega' && tier !== 'large';
      });
      // In focus mode, boost score by obscurity so truly obscure names rise to top
      filteredSignals.forEach(s => {
        s._obscurity = computeObscurityScore(s.ticker);
        s._alphaRank = s.score + Math.round(s._obscurity / 10);
      });
      filteredSignals.sort((a, b) => (b._alphaRank || b.score) - (a._alphaRank || a.score));
    } else {
      filteredSignals.sort((a, b) => b.score - a.score);
    }

    grid.innerHTML = filteredSignals.slice(0, 20).map(s => {
      const scoreClass = s.score >= 8 ? 'score-high' : s.score >= 5 ? 'score-mid' : 'score-low';
      const typeLabel = { nexus: 'Nexus', cluster: 'Cluster Buy', obbba: 'OBBBA', delay: 'Filing Delay', anomaly: 'Anomaly' }[s.type];
      const dirClass = s.direction === 'bullish' ? 'dir-bullish' : s.direction === 'bearish' ? 'dir-bearish' : 'dir-neutral';
      const dirArrow = s.direction === 'bullish' ? '\u25B2' : s.direction === 'bearish' ? '\u25BC' : '\u25C6';

      return `
        <div class="alpha-signal-card ${scoreClass}" data-ticker="${s.ticker}">
          <div class="alpha-card-header">
            <span class="alpha-card-type type-${s.type}">${typeLabel}</span>
            <span class="alpha-card-ticker ticker-link" data-ticker="${s.ticker}">${s.ticker}</span>
            <span class="alpha-card-direction ${dirClass}">${dirArrow}</span>
            <span class="alpha-card-score ${scoreClass}">${s.score}</span>
          </div>
          <div class="alpha-card-headline">${s.headline}</div>
          <div class="alpha-card-detail">${s.detail}</div>
        </div>
      `;
    }).join('');

    if (signals.length === 0) {
      grid.innerHTML = '<div style="color:var(--color-text-muted);padding:var(--space-4);text-align:center;">No alpha signals detected. Data may still be loading.</div>';
    }
  }

  // --- Committee-Trade Nexus Table ---
  function renderNexusTable() {
    const tbody = document.getElementById('nexus-tbody');
    if (!tbody) return;

    tbody.innerHTML = alphaEdgeData.committeeNexus.map(n => {
      const scoreClass = n.nexus_score >= 8 ? 'high' : n.nexus_score >= 5 ? 'mid' : 'low';
      const scoreColor = n.nexus_score >= 8 ? 'var(--color-alpha-hot)' : n.nexus_score >= 5 ? 'var(--color-alpha-warm)' : 'var(--color-text-muted)';
      const barWidth = (n.nexus_score / 10) * 100;

      return `
        <tr data-ticker="${n.ticker}">
          <td style="font-size:var(--text-xs)">${n.committee}</td>
          <td>${n.lawmaker} <span style="color:${n.party === 'R' ? 'var(--color-bearish-text)' : 'var(--color-primary)'}">(${n.party})</span></td>
          <td><span class="ticker-link" data-ticker="${n.ticker}">${n.ticker}</span></td>
          <td><span class="direction-badge ${n.direction === 'bullish' ? 'dir-bullish' : 'dir-bearish'}">${n.trade_type}</span></td>
          <td style="font-size:var(--text-xs)">${n.amount_range || '—'}</td>
          <td class="nexus-score-cell ${scoreClass}">${n.nexus_score}<span class="nexus-score-bar"><span class="nexus-score-fill" style="width:${barWidth}%;background:${scoreColor}"></span></span></td>
          <td style="font-size:var(--text-xs);color:var(--color-text-muted);max-width:200px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="${n.nexus_reason}">${n.nexus_reason}</td>
        </tr>
      `;
    }).join('');
  }

  // --- Cluster Buy Table ---
  function renderClusterTable() {
    const tbody = document.getElementById('cluster-tbody');
    if (!tbody) return;

    tbody.innerHTML = alphaEdgeData.clusterBuys.map(c => {
      const scoreClass = c.cluster_score >= 8 ? 'score-high' : c.cluster_score >= 5 ? 'score-mid' : 'score-low';
      const momentumClass = c.price_momentum === 'into_strength' ? 'into-strength' : 'into-weakness';
      const momentumLabel = c.price_momentum === 'into_strength' ? '\u25B2 Into Strength' : '\u25BC Into Weakness';
      const window = `${formatDate(c.date_start)} – ${formatDate(c.date_end)}`;

      return `
        <tr data-ticker="${c.ticker}">
          <td><span class="ticker-link" data-ticker="${c.ticker}">${c.ticker}</span></td>
          <td style="text-align:center;font-weight:600">${c.num_insiders}</td>
          <td>${formatMoney(c.total_value)}</td>
          <td style="font-size:var(--text-xs)">${window}</td>
          <td><span style="text-transform:capitalize">${c.market_cap_tier || '—'}</span></td>
          <td><span class="momentum-badge ${momentumClass}">${momentumLabel}</span></td>
          <td><span class="alpha-card-score ${scoreClass}" style="font-size:var(--text-xs)">${c.cluster_score}</span></td>
        </tr>
      `;
    }).join('');
  }

  // --- OBBBA Grid ---
  function renderObbbaGrid() {
    const grid = document.getElementById('alpha-obbba-grid');
    if (!grid) return;

    grid.innerHTML = alphaEdgeData.obbbaBeneficiaries.map(b => {
      const isWinner = b.benefit_score > 0;
      const cardClass = b.convergence_flag ? 'obbba-convergence' : isWinner ? 'obbba-winner' : 'obbba-loser';
      const scoreClass = isWinner ? 'positive' : 'negative';

      const types = (b.benefit_type || '').split(',');
      const tagMap = {
        bonus_depreciation: { label: 'Bonus Depr.', cls: 'tag-bonus' },
        domestic_manufacturing: { label: 'Domestic Mfg', cls: 'tag-bonus' },
        rd_expensing: { label: 'R&D Expensing', cls: 'tag-rd' },
        tip_income: { label: 'No Tax on Tips', cls: 'tag-consumer' },
        trump_accounts: { label: 'Trump Accounts', cls: 'tag-consumer' },
        green_phaseout: { label: 'Green Phaseout', cls: 'tag-headwind' },
        medicaid_cuts: { label: 'Medicaid Cuts', cls: 'tag-headwind' },
      };

      const tags = types.map(t => {
        const info = tagMap[t.trim()] || { label: t, cls: '' };
        return `<span class="obbba-tag ${info.cls}">${info.label}</span>`;
      }).join('');

      let signalFlags = '';
      if (b.has_insider_buying || b.has_congress_buying) {
        signalFlags = `<div class="obbba-signal-flags">`;
        if (b.has_insider_buying) signalFlags += `<span class="obbba-flag"><span class="flag-dot active-insider"></span>Insider Buying</span>`;
        if (b.has_congress_buying) signalFlags += `<span class="obbba-flag"><span class="flag-dot active-congress"></span>Congress Buying</span>`;
        signalFlags += `</div>`;
      }

      let convergenceBadge = '';
      if (b.convergence_flag) {
        convergenceBadge = `<div class="obbba-convergence-badge">\u26A1 Convergence Signal</div>`;
      }

      return `
        <div class="obbba-card ${cardClass}" data-ticker="${b.ticker}">
          <div class="obbba-card-header">
            <span class="obbba-ticker ticker-link" data-ticker="${b.ticker}">${b.ticker}</span>
            <span class="obbba-name">${b.company_name || COMPANY_MAP[b.ticker] || b.ticker}</span>
            <span class="obbba-score-badge ${scoreClass}">${b.benefit_score > 0 ? '+' : ''}${b.benefit_score}</span>
          </div>
          <div class="obbba-benefit-tags">${tags}</div>
          <div class="obbba-rationale">${b.rationale}</div>
          ${signalFlags}
          ${convergenceBadge}
        </div>
      `;
    }).join('');
  }

  // --- Filing Delay Table ---
  function renderDelayTable() {
    const tbody = document.getElementById('delay-tbody');
    if (!tbody) return;

    tbody.innerHTML = alphaEdgeData.filingDelayFlags.map(f => {
      const flagClass = f.flag_level === 'red' ? 'flag-red' : f.flag_level === 'amber' ? 'flag-amber' : 'flag-green';
      const scoreClass = f.suspicion_score >= 8 ? 'score-high' : f.suspicion_score >= 5 ? 'score-mid' : 'score-low';
      const factors = (f.compounding_factors || []).map(fac => {
        const labels = { committee_nexus: 'Committee', small_cap: 'Small Cap', unusual_size: 'Large Trade', first_purchase: 'First Purchase' };
        return `<span class="factor-pill f-${fac}">${labels[fac] || fac}</span>`;
      }).join('');

      return `
        <tr data-ticker="${f.ticker}">
          <td><span class="ticker-link" data-ticker="${f.ticker}">${f.ticker}</span></td>
          <td style="font-size:var(--text-xs)">${f.lawmaker}</td>
          <td style="font-size:var(--text-xs)">${formatDate(f.trade_date)}</td>
          <td style="font-family:var(--font-mono);font-weight:600">${f.delay_days}d</td>
          <td><span class="flag-badge ${flagClass}">${f.flag_level}</span></td>
          <td><span class="alpha-card-score ${scoreClass}" style="font-size:var(--text-xs)">${f.suspicion_score}</span></td>
          <td>${factors || '<span style="color:var(--color-text-faint)">—</span>'}</td>
        </tr>
      `;
    }).join('');
  }

  // --- "Doesn't Make Sense" Anomaly Detector ---

// =============================================
// ANOMALY v2 — CASE ENGINE (cross-source deep cuts)
// =============================================

function normalizeMaybeJsonArray(v) {
  if (!v) return [];
  if (Array.isArray(v)) return v;
  if (typeof v === 'string') {
    try {
      const parsed = JSON.parse(v);
      return Array.isArray(parsed) ? parsed : [];
    } catch (e) {
      return [];
    }
  }
  return [];
}

function dirOfSignal(s, fallback = 'neutral') {
  const d = (s && (s.direction || s.dir || s.signal_direction)) || fallback;
  if (!d) return 'neutral';
  const v = String(d).toLowerCase();
  if (v.includes('bull')) return 'bullish';
  if (v.includes('bear')) return 'bearish';
  if (v === 'buy') return 'bullish';
  if (v === 'sell') return 'bearish';
  return 'neutral';
}

function strengthNorm(s) {
  const raw = (s && (s.strength ?? s.str ?? s.score ?? s.suspicion_score ?? s.nexus_score)) ?? null;
  const num = typeof raw === 'number' ? raw : parseFloat(raw);
  if (Number.isFinite(num)) return Math.max(0.2, Math.min(1, num / 10));
  return 0.6;
}

function buildSignature(caseObj) {
  const sources = [];
  ['insider','congress','prediction','activist','institutional','short'].forEach(k => {
    if (caseObj.sources[k] && caseObj.sources[k].length) sources.push(k);
  });
  const overlays = [];
  if (caseObj.overlays.cluster) overlays.push('cluster');
  if (caseObj.overlays.nexus) overlays.push('nexus');
  if (caseObj.overlays.delay) overlays.push('delay');
  if (caseObj.overlays.obbba) overlays.push('policy');
  return { sources, overlays, key: `${sources.sort().join('+')}|${overlays.sort().join('+')}` };
}

function computeCaseScore(caseObj) {
  // Independence-adjusted scoring: sources drive the base; overlays are forensic bonuses.
  const W = { insider: 18, congress: 16, activist: 14, institutional: 14, prediction: 12, short: 10 };

  let base = 0;
  let sourceCount = 0;

  Object.entries(caseObj.sources).forEach(([k, arr]) => {
    if (!arr || !arr.length) return;
    sourceCount += 1;

    // Strength for the source is the max item strength (stable vs noisy averages)
    const maxS = Math.max(...arr.map(x => strengthNorm(x)));
    base += (W[k] || 10) * maxS;
  });

  // Diminishing returns but clear reward for 2–4 independent sources.
  const countBonus = sourceCount <= 1 ? 0 : (8 * (sourceCount - 1));

  // Forensics overlays: small bonuses; they should not overwhelm source independence.
  let overlayBonus = 0;
  if (caseObj.overlays.cluster) overlayBonus += 8;
  if (caseObj.overlays.nexus) overlayBonus += Math.min(10, caseObj.overlays.nexusScore || 6);
  if (caseObj.overlays.delay) overlayBonus += Math.min(10, caseObj.overlays.delayScore || 6);
  if (caseObj.overlays.obbba) overlayBonus += Math.min(8, caseObj.overlays.obbbaScore || 5);

  // Conflict penalty: if both bullish and bearish sources fire, reduce confidence.
  const dirs = new Set(caseObj.directions.filter(d => d !== 'neutral'));
  const conflictPenalty = (dirs.has('bullish') && dirs.has('bearish')) ? 12 : 0;

  const raw = base + countBonus + overlayBonus - conflictPenalty;

  // v6: Apply market-cap-inverse weighting — small/unknown caps get boosted
  const capMult = caseObj.ticker ? getCapMultiplier(caseObj.ticker) : 1.0;
  const adjusted = raw * capMult;

  return Math.max(0, Math.min(100, Math.round(adjusted)));
}

function computeRarity(cases) {
  // Rarity is based on how frequently a signature appears across current cases.
  const counts = {};
  cases.forEach(c => { counts[c.signature.key] = (counts[c.signature.key] || 0) + 1; });

  const countValues = Object.values(counts);
  const maxCount = countValues.length ? Math.max(...countValues) : 1;

  cases.forEach(c => {
    const cnt = counts[c.signature.key] || 1;
    c.signatureCount = cnt;

    // Map 1 occurrence -> ~99th percentile rare; maxCount -> ~50th (within this slice).
    const rarity = maxCount === 1 ? 99 : Math.round(100 - ((cnt - 1) / (maxCount - 1)) * 50);
    c.rarityPercentile = Math.max(50, Math.min(99, rarity));
  });
}

function buildAnomalyCases() {
  // Build per-ticker “cases” based on cross-source convergence + Alpha Edge overlays.
  const byTicker = {};
  const ensure = (ticker) => {
    if (!ticker) return null;
    if (!byTicker[ticker]) {
      byTicker[ticker] = {
        ticker,
        company: (COMPANY_MAP && COMPANY_MAP[ticker]) ? COMPANY_MAP[ticker] : (metaMap[ticker]?.company_name || ''),
        sources: { insider: [], congress: [], prediction: [], activist: [], institutional: [], short: [] },
        overlays: { cluster: false, nexus: false, delay: false, obbba: false, nexusScore: 0, delayScore: 0, obbbaScore: 0 },
        directions: [],
        headline: '',
        why: [],
        score: 0,
        rarityPercentile: 0,
        signatureCount: 0,
        signature: { sources: [], overlays: [], key: '' },
      };
    }
    return byTicker[ticker];
  };

  // Sources
  insiderTrades.forEach(t => {
    const c = ensure(t.ticker);
    if (!c) return;
    c.sources.insider.push(t);
    c.directions.push(dirOfSignal(t));
  });

  congressionalTrades.forEach(t => {
    const c = ensure(t.ticker);
    if (!c) return;
    c.sources.congress.push(t);
    c.directions.push(dirOfSignal(t));
  });

  predictionMarketSignals.forEach(p => {
    const tickers = normalizeMaybeJsonArray(p.tickers || p.related_tickers || p.relatedTickers);
    if (tickers.length) {
      tickers.forEach(tk => {
        const c = ensure(tk);
        if (!c) return;
        c.sources.prediction.push(p);
        c.directions.push(dirOfSignal(p));
      });
    } else if (p.ticker) {
      const c = ensure(p.ticker);
      if (!c) return;
      c.sources.prediction.push(p);
      c.directions.push(dirOfSignal(p));
    }
  });

  activistFilings.forEach(a => {
    const c = ensure(a.ticker);
    if (!c) return;
    c.sources.activist.push(a);
    c.directions.push(dirOfSignal(a, 'bullish'));
  });

  institutionalHoldings.forEach(h => {
    const c = ensure(h.ticker);
    if (!c) return;
    c.sources.institutional.push(h);
    c.directions.push(dirOfSignal(h, 'bullish'));
  });

  shortInterest.forEach(s => {
    const c = ensure(s.ticker);
    if (!c) return;
    c.sources.short.push(s);
    c.directions.push(dirOfSignal(s, 'bearish'));
  });

  // Overlays (Alpha Edge)
  (alphaEdgeData.clusterBuys || []).forEach(cl => {
    const c = ensure(cl.ticker);
    if (!c) return;
    c.overlays.cluster = true;
  });

  (alphaEdgeData.committeeNexus || []).forEach(n => {
    const c = ensure(n.ticker);
    if (!c) return;
    c.overlays.nexus = true;
    const ns = Number(n.nexus_score || n.nexusScore || 0);
    if (Number.isFinite(ns)) c.overlays.nexusScore = Math.max(c.overlays.nexusScore, ns);
    c.directions.push('neutral');
  });

  (alphaEdgeData.filingDelayFlags || []).forEach(f => {
    const c = ensure(f.ticker);
    if (!c) return;
    c.overlays.delay = true;
    const ds = Number(f.suspicion_score || f.suspicionScore || 0);
    if (Number.isFinite(ds)) c.overlays.delayScore = Math.max(c.overlays.delayScore, ds);
    c.directions.push('neutral');
  });

  (alphaEdgeData.obbbaBeneficiaries || []).forEach(o => {
    const tickers = normalizeMaybeJsonArray(o.tickers || o.related_tickers || o.relatedTickers);
    const score = Number(o.score || o.impact_score || o.benefit_score || 0);
    (tickers.length ? tickers : [o.ticker]).filter(Boolean).forEach(tk => {
      const c = ensure(tk);
      if (!c) return;
      c.overlays.obbba = true;
      if (Number.isFinite(score)) c.overlays.obbbaScore = Math.max(c.overlays.obbbaScore, score);
    });
  });

  // Turn into list + filter to “deep cuts”: >=2 independent sources OR overlay with at least 1 source.
  const cases = Object.values(byTicker).map(c => {
    c.signature = buildSignature(c);

    const srcCount = c.signature.sources.length;
    const hasOverlay = c.signature.overlays.length > 0;

    // A case must be (2+ sources) OR (overlay + at least 1 source)
    c._eligible = (srcCount >= 2) || (hasOverlay && srcCount >= 1);

    c.score = computeCaseScore(c);

    // Headline: precise, not hype.
    if (srcCount >= 3) {
      c.headline = `${c.ticker}: ${srcCount} sources converging`;
    } else if (srcCount === 2) {
      c.headline = `${c.ticker}: dual-source convergence`;
    } else if (hasOverlay) {
      const topOverlay = c.signature.overlays[0];
      c.headline = `${c.ticker}: forensic flag (${topOverlay})`;
    } else {
      c.headline = `${c.ticker}: signal case`;
    }

    // Why (2 bullets)
    const why = [];
    if (srcCount >= 2) why.push(`${srcCount} independent sources fired`);
    if (c.overlays.cluster) why.push('cluster buy detected');
    if (c.overlays.nexus && c.overlays.nexusScore >= 7) why.push('committee–trade nexus high');
    if (c.overlays.delay && c.overlays.delayScore >= 6) why.push('late filing red flag');
    if (c.overlays.obbba) why.push('policy beneficiary overlay');

    // Conflict hint
    const dirs = new Set(c.directions.filter(d => d !== 'neutral'));
    if (dirs.has('bullish') && dirs.has('bearish')) why.push('mixed-direction signals');

    c.why = why.slice(0, 3);
    return c;
  }).filter(c => c._eligible);

  computeRarity(cases);

  // Sort default by score desc, then rarity desc
  cases.sort((a, b) => (b.score - a.score) || (b.rarityPercentile - a.rarityPercentile));

  return cases;
}


// Lightweight anomalies for Alpha Signals Feed (0-10 score) derived from Anomaly Board v2 cases.
function computeAnomalies() {
  try {
    const cases = buildAnomalyCases();
    return cases.slice(0, 20).map(c => {
      // Map heat 0-100 -> 0-10 for display parity with other tiles.
      const score10 = Math.max(0, Math.min(10, Math.round((c.score || 0) / 10)));
      // Direction: bullish/bearish if unambiguous, else neutral.
      const dirs = new Set((c.directions || []).filter(d => d && d !== 'neutral'));
      const direction = (dirs.has('bullish') && !dirs.has('bearish')) ? 'bullish'
        : (dirs.has('bearish') && !dirs.has('bullish')) ? 'bearish'
        : 'neutral';
      return {
        ticker: c.ticker,
        score: score10,
        headline: c.headline || `${c.ticker} anomaly case`,
        detail: (c.why && c.why.length) ? c.why.slice(0, 2).join(' - ') : 'Cross-source convergence + forensic overlays',
        direction,
      };
    });
  } catch (e) {
    console.warn('computeAnomalies failed:', e);
    return [];
  }
}


function buildRepeatOffenders() {
  // Repeat offenders: lawmakers with multiple delayed filings or high-nexus trades.
  const offenders = {};

  (alphaEdgeData.filingDelayFlags || []).forEach(f => {
    const lawmaker = f.lawmaker || f.name || '';
    if (!lawmaker) return;
    const delay = Number(f.delay_days || f.delayDays || 0);
    const score = Number(f.suspicion_score || f.suspicionScore || 0);
    if (delay < 20 && score < 6) return;

    const key = lawmaker;
    if (!offenders[key]) offenders[key] = { lawmaker, delayCount: 0, nexusCount: 0, maxDelay: 0, tickers: new Set(), score: 0 };
    offenders[key].delayCount += 1;
    offenders[key].maxDelay = Math.max(offenders[key].maxDelay, delay);
    offenders[key].tickers.add(f.ticker);
    offenders[key].score += (score >= 8 ? 6 : score >= 6 ? 4 : 2);
  });

  (alphaEdgeData.committeeNexus || []).forEach(n => {
    const lawmaker = n.lawmaker || n.name || '';
    if (!lawmaker) return;
    const ns = Number(n.nexus_score || n.nexusScore || 0);
    if (ns < 7) return;

    const key = lawmaker;
    if (!offenders[key]) offenders[key] = { lawmaker, delayCount: 0, nexusCount: 0, maxDelay: 0, tickers: new Set(), score: 0 };
    offenders[key].nexusCount += 1;
    offenders[key].tickers.add(n.ticker);
    offenders[key].score += (ns >= 9 ? 6 : 4);
  });

  return Object.values(offenders)
    .map(o => ({ ...o, tickerList: Array.from(o.tickers).slice(0, 6) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 10);
}

// --- Anomaly Board (v2) ---
function renderAnomalyBoard() {
  const grid = document.getElementById('alpha-anomaly-grid');
  if (!grid) return;

  const cases = buildAnomalyCases();
  const repeat = buildRepeatOffenders();

  // v6: Alpha Focus mode — filter + re-sort by obscurity
  let filteredCases = cases;
  if (smallCapFocusMode) {
    filteredCases = cases.filter(c => {
      const tier = getCapTier(c.ticker);
      return tier !== 'mega' && tier !== 'large';
    });
    // Re-sort: obscure names with any signal get priority
    filteredCases.forEach(c => {
      c._obscurity = computeObscurityScore(c.ticker);
    });
    filteredCases.sort((a, b) => {
      const aRank = a.score + a._obscurity * 0.5;
      const bRank = b.score + b._obscurity * 0.5;
      return bRank - aRank;
    });
  }
  const topToday = filteredCases.slice(0, 12);
  const rarest = [...filteredCases].sort((a, b) => (b.rarityPercentile - a.rarityPercentile) || (b.score - a.score)).slice(0, 12);

  const renderCaseCard = (c) => {
    const chips = []
      .concat(c.signature.sources.map(s => `<span class="anomaly-chip">${s}</span>`))
      .concat(c.signature.overlays.map(o => `<span class="anomaly-chip anomaly-chip--overlay">${o}</span>`))
      .slice(0, 8)
      .join('');

    const why = (c.why || []).slice(0, 2).map(w => `<li>${w}</li>`).join('');

    return `
      <div class="anomaly-card" data-ticker="${c.ticker}">
        <div class="anomaly-card-top">
          <div class="anomaly-headline">${c.headline}</div>
          <div class="anomaly-metrics">
            <span class="anomaly-metric"><strong>${c.score}</strong> heat</span>
            <span class="anomaly-metric"><strong>${c.rarityPercentile}</strong>p rare</span>
          </div>
        </div>
        <div class="anomaly-chips">${chips}</div>
        <ul class="anomaly-why">${why}</ul>
        <span class="anomaly-ticker-tag ticker-link" data-ticker="${c.ticker}">${c.ticker}</span>
      </div>
    `;
  };

  const renderOffender = (o) => {
    const tickers = o.tickerList.map(t => `<span class="anomaly-chip">${t}</span>`).join('');
    const headline = `${o.lawmaker}: repeat offender`;
    const detail = `${o.delayCount} delay flags, ${o.nexusCount} nexus flags. Max delay ${o.maxDelay || 0}d.`;
    return `
      <div class="anomaly-card anomaly-card--offender" data-ticker="${o.tickerList[0] || ''}">
        <div class="anomaly-card-top">
          <div class="anomaly-headline">${headline}</div>
          <div class="anomaly-metrics">
            <span class="anomaly-metric"><strong>${o.score}</strong> risk</span>
          </div>
        </div>
        <div class="anomaly-detail">${detail}</div>
        <div class="anomaly-chips">${tickers}</div>
      </div>
    `;
  };

  grid.innerHTML = `
    <div class="anomaly-board-v2">
      <div class="anomaly-section">
        <div class="anomaly-section-header">
          <span class="anomaly-section-title">Top cases today</span>
          <span class="anomaly-section-hint">Ranked by independence-adjusted heat</span>
        </div>
        <div class="anomaly-cards">${topToday.map(renderCaseCard).join('')}</div>
      </div>

      <div class="anomaly-section">
        <div class="anomaly-section-header">
          <span class="anomaly-section-title">Rarest patterns</span>
          <span class="anomaly-section-hint">Signature rarity within your current universe</span>
        </div>
        <div class="anomaly-cards">${rarest.map(renderCaseCard).join('')}</div>
      </div>

      <div class="anomaly-section">
        <div class="anomaly-section-header">
          <span class="anomaly-section-title">Repeat offenders</span>
          <span class="anomaly-section-hint">Lawmaker delay / nexus patterns</span>
        </div>
        <div class="anomaly-cards">${repeat.length ? repeat.map(renderOffender).join('') : '<div class="anomaly-empty">No repeat offenders detected.</div>'}</div>
      </div>
    </div>
  `;

  if (!cases.length && !repeat.length) {
    grid.innerHTML = '<div style="color:var(--color-text-muted);padding:var(--space-4);text-align:center;">No structural anomaly cases detected in current data.</div>';
  }
}


  // =============================================
  // STRATEGY BACKTEST VIEW
  // =============================================

  let strategyData = null;
  let strategyLoaded = false;
  let strategyCharts = {};
  let strategyConfig = null;

  async function loadStrategyData() {
    try {
      const [configRes, resultsRes] = await Promise.all([
        fetchJSON(`${CGI_BIN}/api.py/strategy/config`),
        fetchJSON(`${CGI_BIN}/api.py/strategy/results`),
      ]);
      strategyConfig = configRes;
      strategyData = resultsRes || {trades: [], summary: {}, portfolio: {}, equityCurve: []};
      strategyLoaded = true;
      return strategyData;
    } catch (e) {
      console.error('Failed to load strategy data:', e);
      strategyData = {trades: [], summary: {}, portfolio: {}, equityCurve: []};
      strategyLoaded = true;
      return strategyData;
    }
  }

  async function renderBacktestView() {
    const container = document.getElementById('view-backtest');
    if (!container) return;

    if (!strategyLoaded) {
      container.innerHTML = '<div style="color:var(--color-text-muted);padding:var(--space-8);text-align:center;font-family:var(--font-mono);">Loading strategy engine...</div>';
      await loadStrategyData();
    }

    const cfg = strategyConfig || {};
    const data = strategyData || {};
    const trades = data.trades || [];
    const summary = data.summary || {};
    const portfolio = data.portfolio || {};
    const curve = data.equityCurve || [];

    const fmtMoney = v => '$' + Math.round(v).toLocaleString();
    const fmtPct = v => (v >= 0 ? '+' : '') + v + '%';

    container.innerHTML = `
      <!-- STRATEGY CONFIG -->
      <section class="backtest-section" aria-label="Strategy configuration">
        <div class="section-header">
          <span class="section-label">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="vertical-align:-2px;margin-right:4px"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>
            Strategy Rules
          </span>
          <button class="btn-refresh" id="btn-run-strategy" style="display:inline-flex;gap:6px;align-items:center;font-size:12px;">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="5 3 19 12 5 21 5 3"/></svg>
            Run Backtest
          </button>
        </div>
        <div class="strategy-config-grid" id="strategy-config">
          <div class="config-group">
            <div class="config-group-title">ENTRY RULES</div>
            <label class="config-row">
              <span>Min Score</span>
              <input type="range" min="2" max="9" step="0.5" value="${cfg.minScore || 5}" id="cfg-minScore">
              <span class="config-val" id="cfg-minScore-val">${cfg.minScore || 5}</span>
            </label>
            <label class="config-row">
              <span>Min Sources</span>
              <input type="range" min="2" max="5" step="1" value="${cfg.minSources || 2}" id="cfg-minSources">
              <span class="config-val" id="cfg-minSources-val">${cfg.minSources || 2}</span>
            </label>
            <label class="config-row">
              <span>Cap Tiers</span>
              <select id="cfg-capTiers">
                <option value="small,mid,unknown" ${(cfg.capTiers || []).join(',') === 'small,mid,unknown' ? 'selected' : ''}>Small + Mid (Alpha)</option>
                <option value="small,mid,large,unknown" ${(cfg.capTiers || []).join(',').includes('large') && !(cfg.capTiers || []).join(',').includes('mega') ? 'selected' : ''}>Small + Mid + Large</option>
                <option value="small,mid,large,mega,unknown" ${(cfg.capTiers || []).join(',').includes('mega') ? 'selected' : ''}>All Cap Tiers</option>
              </select>
            </label>
            <label class="config-row">
              <span>Direction</span>
              <select id="cfg-direction">
                <option value="bullish" ${cfg.directionFilter === 'bullish' ? 'selected' : ''}>Long Only</option>
                <option value="both" ${cfg.directionFilter === 'both' ? 'selected' : ''}>Long + Short</option>
                <option value="bearish" ${cfg.directionFilter === 'bearish' ? 'selected' : ''}>Short Only</option>
              </select>
            </label>
          </div>
          <div class="config-group">
            <div class="config-group-title">EXIT RULES</div>
            <label class="config-row">
              <span>Stop Loss</span>
              <input type="range" min="-30" max="-3" step="1" value="${cfg.stopLoss || -10}" id="cfg-stopLoss">
              <span class="config-val" id="cfg-stopLoss-val">${cfg.stopLoss || -10}%</span>
            </label>
            <label class="config-row">
              <span>Take Profit</span>
              <input type="range" min="5" max="50" step="5" value="${cfg.takeProfit || 20}" id="cfg-takeProfit">
              <span class="config-val" id="cfg-takeProfit-val">+${cfg.takeProfit || 20}%</span>
            </label>
            <label class="config-row">
              <span>Trailing Stop</span>
              <input type="range" min="-20" max="0" step="1" value="${cfg.trailingStop || -8}" id="cfg-trailingStop">
              <span class="config-val" id="cfg-trailingStop-val">${cfg.trailingStop || -8}%</span>
            </label>
            <label class="config-row">
              <span>Max Hold</span>
              <input type="range" min="5" max="90" step="5" value="${cfg.maxHoldDays || 30}" id="cfg-maxHoldDays">
              <span class="config-val" id="cfg-maxHoldDays-val">${cfg.maxHoldDays || 30}d</span>
            </label>
          </div>
          <div class="config-group">
            <div class="config-group-title">POSITION SIZING</div>
            <label class="config-row">
              <span>Starting Capital</span>
              <select id="cfg-capital">
                <option value="50000" ${cfg.portfolioSize == 50000 ? 'selected' : ''}>$50K</option>
                <option value="100000" ${cfg.portfolioSize == 100000 ? 'selected' : ''}>$100K</option>
                <option value="250000" ${cfg.portfolioSize == 250000 ? 'selected' : ''}>$250K</option>
                <option value="500000" ${cfg.portfolioSize == 500000 ? 'selected' : ''}>$500K</option>
              </select>
            </label>
            <label class="config-row">
              <span>Max Positions</span>
              <input type="range" min="3" max="15" step="1" value="${cfg.maxPositions || 8}" id="cfg-maxPositions">
              <span class="config-val" id="cfg-maxPositions-val">${cfg.maxPositions || 8}</span>
            </label>
            <label class="config-row">
              <span>Position Size</span>
              <input type="range" min="5" max="25" step="2.5" value="${cfg.positionPct || 12.5}" id="cfg-positionPct">
              <span class="config-val" id="cfg-positionPct-val">${cfg.positionPct || 12.5}%</span>
            </label>
            <label class="config-row">
              <span>Score Sizing</span>
              <input type="checkbox" id="cfg-scoreSizing" ${cfg.scoreSizing !== false ? 'checked' : ''}>
              <span class="config-val" id="cfg-scoreSizing-val">${cfg.scoreSizing !== false ? 'ON' : 'OFF'}</span>
            </label>
            <label class="config-row">
              <span>Kelly Sizing</span>
              <input type="checkbox" id="cfg-kellysizing" ${cfg.kellysizing !== false ? 'checked' : ''}>
              <span class="config-val" id="cfg-kellysizing-val">${cfg.kellysizing !== false ? 'ON' : 'OFF'}</span>
            </label>
          </div>
          <div class="config-group">
            <div class="config-group-title">ADVANCED RULES</div>
            <label class="config-row">
              <span>Conviction Exits</span>
              <input type="checkbox" id="cfg-convictionExits" ${cfg.convictionExits !== false ? 'checked' : ''}>
              <span class="config-val" id="cfg-convictionExits-val">${cfg.convictionExits !== false ? 'ON' : 'OFF'}</span>
            </label>
            <label class="config-row">
              <span>Regime Gate</span>
              <input type="checkbox" id="cfg-regimeGate" ${cfg.regimeGate !== false ? 'checked' : ''}>
              <span class="config-val" id="cfg-regimeGate-val">${cfg.regimeGate !== false ? 'ON' : 'OFF'}</span>
            </label>
            <label class="config-row">
              <span>Adaptive Trail</span>
              <input type="checkbox" id="cfg-adaptiveTrail" ${cfg.adaptiveTrail !== false ? 'checked' : ''}>
              <span class="config-val" id="cfg-adaptiveTrail-val">${cfg.adaptiveTrail !== false ? 'ON' : 'OFF'}</span>
            </label>
            <label class="config-row">
              <span>FC Eviction</span>
              <input type="checkbox" id="cfg-fcPriorityEviction" ${cfg.fcPriorityEviction !== false ? 'checked' : ''}>
              <span class="config-val" id="cfg-fcPriorityEviction-val">${cfg.fcPriorityEviction !== false ? 'ON' : 'OFF'}</span>
            </label>
            <label class="config-row">
              <span>Scale-Out 50%</span>
              <input type="checkbox" id="cfg-scaleOut" ${cfg.scaleOut !== false ? 'checked' : ''}>
              <span class="config-val" id="cfg-scaleOut-val">${cfg.scaleOut !== false ? 'ON' : 'OFF'}</span>
            </label>
            <label class="config-row">
              <span>Scale-Out At</span>
              <input type="range" min="10" max="50" step="5" value="${cfg.scaleOutAt || 25}" id="cfg-scaleOutAt">
              <span class="config-val" id="cfg-scaleOutAt-val">+${cfg.scaleOutAt || 25}%</span>
            </label>
            <label class="config-row">
              <span>Hold Extension</span>
              <input type="checkbox" id="cfg-trendHoldExtension" ${cfg.trendHoldExtension !== false ? 'checked' : ''}>
              <span class="config-val" id="cfg-trendHoldExtension-val">${cfg.trendHoldExtension !== false ? 'ON' : 'OFF'}</span>
            </label>
            <label class="config-row">
              <span>Live Signals</span>
              <input type="checkbox" id="cfg-liveSignals" ${cfg.liveSignals !== false ? 'checked' : ''}>
              <span class="config-val" id="cfg-liveSignals-val">${cfg.liveSignals !== false ? 'ON' : 'OFF'}</span>
            </label>
          </div>
        </div>
      </section>

      <!-- PORTFOLIO SUMMARY -->
      <section class="backtest-section" aria-label="Portfolio summary">
        <div class="backtest-stats-bar" id="strategy-stats-bar"></div>
      </section>

      <!-- EQUITY CURVE + DRAWDOWN -->
      <section class="backtest-section" aria-label="Equity curve">
        <div class="backtest-chart-card" style="max-width:100%;">
          <div class="backtest-chart-title">Portfolio Value & Drawdown</div>
          <div style="position:relative;height:300px;"><canvas id="strategy-equity-chart"></canvas></div>
        </div>
      </section>

      <!-- PERFORMANCE BREAKDOWN -->
      <section class="backtest-section" aria-label="Performance breakdown">
        <div class="backtest-charts-row">
          <div class="backtest-chart-card">
            <div class="backtest-chart-title">Exit Reasons</div>
            <div style="position:relative;height:220px;"><canvas id="strategy-exits-chart"></canvas></div>
          </div>
          <div class="backtest-chart-card">
            <div class="backtest-chart-title">Win Rate by Source Count</div>
            <div id="strategy-source-table"></div>
          </div>
          <div class="backtest-chart-card">
            <div class="backtest-chart-title">Performance by Conviction Tier</div>
            <div id="strategy-conviction-table"></div>
          </div>
          <div class="backtest-chart-card">
            <div class="backtest-chart-title">Performance by Market Regime</div>
            <div id="strategy-regime-table"></div>
          </div>
        </div>
      </section>

      <!-- BEST / WORST -->
      <section class="backtest-section" aria-label="Best and worst trades">
        <div class="backtest-charts-row">
          <div class="backtest-chart-card">
            <div class="backtest-chart-title" style="color:var(--color-bullish)">Best Trade</div>
            <div id="strategy-best-trade"></div>
          </div>
          <div class="backtest-chart-card">
            <div class="backtest-chart-title" style="color:var(--color-bearish)">Worst Trade</div>
            <div id="strategy-worst-trade"></div>
          </div>
        </div>
      </section>

      <!-- TRADE JOURNAL -->
      <section class="backtest-section" aria-label="Trade journal">
        <div class="section-header">
          <span class="section-label">Trade Journal</span>
          <span class="section-hint">${trades.length} trades executed</span>
        </div>
        <div class="backtest-chart-card" style="max-width:100%;overflow-x:auto;">
          <table class="data-table" id="strategy-trades-table">
            <thead>
              <tr>
                <th>Ticker</th>
                <th>Conviction</th>
                <th title="Market regime at entry">Rgm</th>
                <th>Signal</th>
                <th>Entry</th>
                <th>Entry $</th>
                <th>Exit</th>
                <th>Exit $</th>
                <th>Days</th>
                <th>Return</th>
                <th>P&amp;L</th>
                <th>Peak</th>
                <th title="Scale-out: sold 50% at this return">½ Out</th>
                <th title="Hold extensions granted">Ext</th>
                <th>Exit Reason</th>
              </tr>
            </thead>
            <tbody id="strategy-trades-tbody"></tbody>
          </table>
        </div>
      </section>
    `;

    // Wire up config sliders
    _wireStrategyConfig();

    // Render data
    _renderStrategyStats(summary, portfolio);
    _renderStrategyEquityCurve(curve, portfolio);
    _renderStrategyExitsChart(summary);
    _renderStrategySourceTable(summary);
    _renderStrategyConvictionTable(summary);
    _renderStrategyRegimeTable(summary);
    _renderStrategyBestWorst(summary);
    _renderStrategyTradeJournal(trades);
  }

  function _wireStrategyConfig() {
    // Live-update slider values
    const sliders = [
      {id: 'cfg-minScore', suffix: ''},
      {id: 'cfg-minSources', suffix: ''},
      {id: 'cfg-stopLoss', suffix: '%'},
      {id: 'cfg-takeProfit', suffix: '%', prefix: '+'},
      {id: 'cfg-trailingStop', suffix: '%'},
      {id: 'cfg-maxHoldDays', suffix: 'd'},
      {id: 'cfg-maxPositions', suffix: ''},
      {id: 'cfg-positionPct', suffix: '%'},
      {id: 'cfg-scaleOutAt', suffix: '%', prefix: '+'},
    ];
    sliders.forEach(({id, suffix, prefix}) => {
      const el = document.getElementById(id);
      const val = document.getElementById(id + '-val');
      if (el && val) {
        el.addEventListener('input', () => { val.textContent = (prefix || '') + el.value + suffix; });
      }
    });

    // Live-update checkbox values
    const checkboxes = [
      'cfg-scoreSizing', 'cfg-convictionExits', 'cfg-regimeGate', 'cfg-kellysizing',
      'cfg-adaptiveTrail', 'cfg-fcPriorityEviction', 'cfg-scaleOut',
      'cfg-trendHoldExtension', 'cfg-liveSignals',
    ];
    checkboxes.forEach(id => {
      const el = document.getElementById(id);
      const valEl = document.getElementById(id + '-val');
      if (el && valEl) {
        el.addEventListener('change', () => { valEl.textContent = el.checked ? 'ON' : 'OFF'; });
      }
    });

    // Run Backtest button
    const runBtn = document.getElementById('btn-run-strategy');
    if (runBtn) {
      runBtn.addEventListener('click', async () => {
        runBtn.classList.add('loading');
        runBtn.disabled = true;
        try {
          const config = _readStrategyConfig();
          const res = await fetchJSON(`${CGI_BIN}/api.py/strategy/run`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify(config),
          });
          if (!res || !res.trades) {
            throw new Error('Server returned empty response — strategy may still be computing. Try again in a moment.');
          }
          strategyData = res;
          strategyConfig = config;
          renderBacktestView();
          showToast(`Backtest complete: ${res.trades.length} trades, ${res.summary?.winRate || 0}% win rate`, 'success');
        } catch (e) {
          showToast('Backtest failed: ' + e.message, 'error');
        } finally {
          runBtn.classList.remove('loading');
          runBtn.disabled = false;
        }
      });
    }
  }

  function _readStrategyConfig() {
    const val = id => {
      const el = document.getElementById(id);
      return el ? (el.type === 'checkbox' ? el.checked : parseFloat(el.value)) : null;
    };
    const sel = id => {
      const el = document.getElementById(id);
      return el ? el.value : null;
    };
    // Helper: returns true if checkbox is checked, or true if element doesn't exist yet
    const chk = id => {
      const el = document.getElementById(id);
      return el ? el.checked : true;
    };
    return {
      // Entry rules
      minScore: val('cfg-minScore'),
      minSources: val('cfg-minSources'),
      capTiers: (sel('cfg-capTiers') || 'small,mid,unknown').split(','),
      directionFilter: sel('cfg-direction') || 'bullish',
      entryTiming: 'next_open',
      // Exit rules (fallback defaults when conviction exits are on)
      stopLoss: val('cfg-stopLoss'),
      takeProfit: val('cfg-takeProfit'),
      trailingStop: val('cfg-trailingStop'),
      maxHoldDays: val('cfg-maxHoldDays'),
      // Position sizing
      portfolioSize: parseFloat(sel('cfg-capital') || 100000),
      maxPositions: val('cfg-maxPositions'),
      positionPct: val('cfg-positionPct'),
      scoreSizing: chk('cfg-scoreSizing'),
      kellysizing: chk('cfg-kellysizing'),
      maxDrawdown: -25,
      // Advanced rules
      convictionExits: chk('cfg-convictionExits'),
      regimeGate: chk('cfg-regimeGate'),
      adaptiveTrail: chk('cfg-adaptiveTrail'),
      fcPriorityEviction: chk('cfg-fcPriorityEviction'),
      scaleOut: chk('cfg-scaleOut'),
      scaleOutAt: val('cfg-scaleOutAt') || 25,
      scaleOutFraction: 0.5,
      trendHoldExtension: chk('cfg-trendHoldExtension'),
      trendHoldExtDays: 15,
      trendHoldMaxExtensions: 2,
      liveSignals: chk('cfg-liveSignals'),
    };
  }

  function _renderStrategyStats(s, p) {
    const bar = document.getElementById('strategy-stats-bar');
    if (!bar) return;
    const wrClass = s.winRate >= 55 ? 'bullish' : s.winRate < 45 ? 'bearish' : '';
    const retClass = p.totalReturn >= 0 ? 'bullish' : 'bearish';
    const ddClass = p.maxDrawdown < -15 ? 'bearish' : '';
    bar.innerHTML = `
      <div class="stat-card"><div class="stat-value">${s.totalTrades || 0}</div><div class="stat-label">Trades</div></div>
      <div class="stat-card"><div class="stat-value ${wrClass}">${s.winRate || 0}%</div><div class="stat-label">Win Rate</div></div>
      <div class="stat-card"><div class="stat-value ${retClass}">${p.totalReturn >= 0 ? '+' : ''}${p.totalReturn || 0}%</div><div class="stat-label">Total Return</div></div>
      <div class="stat-card"><div class="stat-value">${p.finalValue ? '$' + Math.round(p.finalValue).toLocaleString() : '—'}</div><div class="stat-label">Final Value</div></div>
      <div class="stat-card"><div class="stat-value">${s.profitFactor || 0}</div><div class="stat-label">Profit Factor</div></div>
      <div class="stat-card"><div class="stat-value ${ddClass}">${p.maxDrawdown || 0}%</div><div class="stat-label">Max Drawdown</div></div>
      <div class="stat-card"><div class="stat-value bullish">+${s.avgWin || 0}%</div><div class="stat-label">Avg Win</div></div>
      <div class="stat-card"><div class="stat-value bearish">${s.avgLoss || 0}%</div><div class="stat-label">Avg Loss</div></div>
      <div class="stat-card"><div class="stat-value" style="color:var(--color-primary)">${s.scaledCount || 0}</div><div class="stat-label">Scale-Outs</div></div>
      <div class="stat-card"><div class="stat-value" style="color:#6366f1">${s.extendedCount || 0}</div><div class="stat-label">Extended</div></div>
      ${s.liveSignalCount > 0 ? `<div class="stat-card"><div class="stat-value" style="color:#f59e0b">${s.liveSignalCount}</div><div class="stat-label">Live Signals</div></div>` : ''}
    `;
  }

  function _renderStrategyEquityCurve(curve, portfolio) {
    const canvas = document.getElementById('strategy-equity-chart');
    if (!canvas || !curve.length) return;
    if (strategyCharts.equity) strategyCharts.equity.destroy();

    strategyCharts.equity = new Chart(canvas.getContext('2d'), {
      type: 'line',
      data: {
        labels: curve.map(c => c.date),
        datasets: [
          {
            label: 'Portfolio Value',
            data: curve.map(c => c.equity),
            borderColor: '#00d1b2',
            backgroundColor: 'rgba(0,209,178,0.06)',
            fill: true,
            tension: 0.2,
            pointRadius: 0,
            yAxisID: 'y',
          },
          {
            label: 'Drawdown %',
            data: curve.map(c => c.drawdown),
            borderColor: 'rgba(255,82,82,0.5)',
            backgroundColor: 'rgba(255,82,82,0.08)',
            fill: true,
            tension: 0.2,
            pointRadius: 0,
            yAxisID: 'y1',
          }
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { intersect: false, mode: 'index' },
        plugins: {
          legend: { labels: { color: 'rgba(255,255,255,0.7)', font: { size: 11 } } },
          tooltip: {
            callbacks: {
              label: ctx => {
                if (ctx.datasetIndex === 0) return 'Portfolio: $' + Math.round(ctx.parsed.y).toLocaleString();
                return 'Drawdown: ' + ctx.parsed.y + '%';
              }
            }
          }
        },
        scales: {
          x: { ticks: { color: 'rgba(255,255,255,0.5)', maxTicksLimit: 12 }, grid: { color: 'rgba(255,255,255,0.05)' } },
          y: { position: 'left', ticks: { color: '#00d1b2', callback: v => '$' + (v / 1000).toFixed(0) + 'K' }, grid: { color: 'rgba(255,255,255,0.05)' } },
          y1: { position: 'right', max: 0, ticks: { color: 'rgba(255,82,82,0.7)', callback: v => v + '%' }, grid: { display: false } },
        },
      },
    });
  }

  function _renderStrategyExitsChart(s) {
    const canvas = document.getElementById('strategy-exits-chart');
    if (!canvas || !s.exitReasons) return;
    if (strategyCharts.exits) strategyCharts.exits.destroy();

    const labels = Object.keys(s.exitReasons);
    const values = Object.values(s.exitReasons);
    const colors = labels.map(l => {
      if (l.includes('Take profit')) return 'rgba(0,209,178,0.7)';
      if (l.includes('Stop loss')) return 'rgba(255,82,82,0.7)';
      if (l.includes('Trailing')) return 'rgba(255,193,7,0.7)';
      if (l.includes('Max hold')) return 'rgba(99,102,241,0.7)';
      return 'rgba(150,150,150,0.7)';
    });

    strategyCharts.exits = new Chart(canvas.getContext('2d'), {
      type: 'doughnut',
      data: {
        labels,
        datasets: [{ data: values, backgroundColor: colors, borderWidth: 0 }],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { position: 'right', labels: { color: 'rgba(255,255,255,0.7)', font: { size: 11 }, padding: 12 } },
        },
      },
    });
  }

  function _renderStrategySourceTable(s) {
    const el = document.getElementById('strategy-source-table');
    if (!el || !s.bySourceCount) return;

    let html = '<table class="data-table"><thead><tr><th>Sources</th><th>Trades</th><th>Win Rate</th><th>Avg Return</th></tr></thead><tbody>';
    Object.entries(s.bySourceCount).sort((a, b) => parseInt(a[0]) - parseInt(b[0])).forEach(([sc, d]) => {
      const wrClass = d.winRate >= 55 ? 'bullish' : d.winRate < 45 ? 'bearish' : '';
      const retClass = d.avgReturn >= 0 ? 'bullish' : 'bearish';
      html += `<tr><td style="font-weight:600;">${sc} sources</td><td>${d.trades}</td><td class="${wrClass}">${d.winRate}%</td><td class="${retClass}">${d.avgReturn >= 0 ? '+' : ''}${d.avgReturn}%</td></tr>`;
    });
    html += '</tbody></table>';
    el.innerHTML = html;
  }

  function _renderStrategyConvictionTable(s) {
    const el = document.getElementById('strategy-conviction-table');
    if (!el || !s.byConviction) return;

    const tierOrder = ['full-convergence', 'insider-congress-activist', 'insider-congress', 'insider-activist', 'insider-institutional', 'standard', 'policy-bet', 'short-squeeze-spec', 'speculative'];
    const entries = Object.entries(s.byConviction).sort((a, b) => {
      const ai = tierOrder.indexOf(a[0]), bi = tierOrder.indexOf(b[0]);
      return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
    });

    let html = '<table class="data-table"><thead><tr><th>Conviction</th><th>Trades</th><th>Win Rate</th><th>Avg Return</th><th>Total P&L</th></tr></thead><tbody>';
    entries.forEach(([cv, d]) => {
      const wrClass = d.winRate >= 55 ? 'bullish' : d.winRate < 45 ? 'bearish' : '';
      const retClass = d.avgReturn >= 0 ? 'bullish' : 'bearish';
      const pnlClass = d.totalPnl >= 0 ? 'bullish' : 'bearish';
      html += `<tr><td style="font-weight:600;font-family:var(--font-mono);font-size:10px;">${cv}</td><td>${d.trades}</td><td class="${wrClass}">${d.winRate}%</td><td class="${retClass}">${d.avgReturn >= 0 ? '+' : ''}${d.avgReturn}%</td><td class="${pnlClass}">${d.totalPnl >= 0 ? '+' : ''}$${Math.round(d.totalPnl).toLocaleString()}</td></tr>`;
    });
    html += '</tbody></table>';
    el.innerHTML = html;
  }

  function _renderStrategyRegimeTable(s) {
    const el = document.getElementById('strategy-regime-table');
    if (!el || !s.byRegime) return;

    const regimeOrder = ['bull', 'caution', 'bear', 'unknown'];
    const regimeColor = { bull: 'var(--color-bullish)', caution: '#ffc107', bear: 'var(--color-bearish)', unknown: 'var(--color-text-muted)' };
    const regimeLabel = { bull: '● Bull', caution: '● Caution', bear: '● Bear', unknown: '— Unknown' };

    const entries = Object.entries(s.byRegime).sort((a, b) => {
      return regimeOrder.indexOf(a[0]) - regimeOrder.indexOf(b[0]);
    });

    let html = '<table class="data-table"><thead><tr><th>Regime</th><th>Trades</th><th>Win Rate</th><th>Avg Return</th><th>Total P&L</th></tr></thead><tbody>';
    entries.forEach(([rg, d]) => {
      const wrClass = d.winRate >= 55 ? 'bullish' : d.winRate < 45 ? 'bearish' : '';
      const retClass = d.avgReturn >= 0 ? 'bullish' : 'bearish';
      const pnlClass = d.totalPnl >= 0 ? 'bullish' : 'bearish';
      html += `<tr>
        <td style="color:${regimeColor[rg] || 'inherit'};font-weight:600;font-family:var(--font-mono);font-size:11px;">${regimeLabel[rg] || rg}</td>
        <td>${d.trades}</td>
        <td class="${wrClass}">${d.winRate}%</td>
        <td class="${retClass}">${d.avgReturn >= 0 ? '+' : ''}${d.avgReturn}%</td>
        <td class="${pnlClass}">${d.totalPnl >= 0 ? '+' : ''}$${Math.round(d.totalPnl).toLocaleString()}</td>
      </tr>`;
    });
    html += '</tbody></table>';
    el.innerHTML = html;
  }

  function _renderStrategyBestWorst(s) {
    const renderTrade = (id, t) => {
      const el = document.getElementById(id);
      if (!el || !t) { if (el) el.innerHTML = '<div style="color:var(--color-text-muted);text-align:center;padding:var(--space-4);">No trades</div>'; return; }
      const retClass = t.returnPct >= 0 ? 'bullish' : 'bearish';
      const regimeBadge = { bull: '<span style="color:var(--color-bullish)">● Bull</span>', caution: '<span style="color:#ffc107">● Caution</span>', bear: '<span style="color:var(--color-bearish)">● Bear</span>' }[t.regime] || '';
      el.innerHTML = `
        <div style="padding:var(--space-3);">
          <div style="font-family:var(--font-mono);font-size:var(--text-xl);font-weight:700;">${t.ticker} ${regimeBadge}</div>
          <div class="${retClass}" style="font-size:var(--text-lg);font-weight:700;margin:var(--space-2) 0;">${t.returnPct >= 0 ? '+' : ''}${t.returnPct}% &nbsp; <span style="font-size:var(--text-sm);opacity:0.7;">${(t.pnl||0) >= 0 ? '+' : ''}$${Math.round(t.pnl||0).toLocaleString()}</span></div>
          <div style="font-size:var(--text-xs);color:var(--color-text-muted);line-height:1.6;">
            <div>Entry: ${t.entryDate} @ $${t.entryPrice?.toFixed(2)} → Exit: ${t.exitDate} @ $${t.exitPrice?.toFixed(2)}</div>
            <div>Hold: ${t.daysHeld} days · Peak: ${t.peakReturn >= 0 ? '+' : ''}${t.peakReturn}%${t.scaled ? ` · <span style="color:var(--color-primary)">½ sold @ +${t.scaleReturn}%</span>` : ''}${t.holdExtensions > 0 ? ` · <span style="color:#6366f1">${t.holdExtensions}× extended</span>` : ''}</div>
            <div>Score: ${t.score} · ${t.sourceCount} sources (${(t.sources || []).join(', ')})${t.conviction ? ` · <span style="color:${t.conviction === 'full-convergence' ? '#f59e0b' : t.conviction.includes('insider-congress') ? 'var(--color-bullish)' : t.conviction === 'speculative' ? 'var(--color-bearish)' : 'var(--color-text-muted)'}">${t.conviction}</span>` : ''}</div>
            <div style="margin-top:4px;color:var(--color-text);">Exit: ${t.exitReason}</div>
          </div>
        </div>
      `;
    };
    renderTrade('strategy-best-trade', s.bestTrade);
    renderTrade('strategy-worst-trade', s.worstTrade);
  }

  function _renderStrategyTradeJournal(trades) {
    const tbody = document.getElementById('strategy-trades-tbody');
    if (!tbody) return;

    const sorted = [...trades].sort((a, b) => a.entryDate > b.entryDate ? -1 : 1);

    tbody.innerHTML = sorted.map(t => {
      const retClass = t.returnPct >= 0 ? 'bullish' : 'bearish';
      const pnlClass = t.pnl >= 0 ? 'bullish' : 'bearish';
      const reasonShort = (t.exitReason || '').split('(')[0].trim();
      const reasonClass = reasonShort.includes('Take profit') ? 'bullish' :
                          reasonShort.includes('Stop') || reasonShort.includes('Kill') || reasonShort.includes('Evict') ? 'bearish' :
                          reasonShort.includes('Extended') || reasonShort.includes('Hold ext') ? '' : '';
      const cv = t.conviction || 'standard';
      const cvColor = cv === 'full-convergence' ? '#f59e0b' :
                       cv.includes('insider-congress') ? 'var(--color-bullish)' :
                       cv.includes('insider') ? 'var(--color-text)' :
                       cv === 'policy-bet' || cv === 'speculative' ? 'var(--color-bearish)' : 'var(--color-text-muted)';

      // Regime badge
      const regimeDot = { bull: '●', caution: '●', bear: '●', unknown: '○' }[t.regime || 'unknown'] || '○';
      const regimeCol = { bull: 'var(--color-bullish)', caution: '#ffc107', bear: 'var(--color-bearish)', unknown: '#444' }[t.regime || 'unknown'] || '#444';

      // Scale-out cell
      const scaleCell = t.scaled
        ? `<span title="Scaled out 50% at $${t.scalePrice?.toFixed(2)}" style="color:var(--color-primary);font-size:10px;white-space:nowrap;">+${t.scaleReturn}%</span>`
        : '<span style="color:#444">—</span>';

      // Hold extension cell
      const extCell = (t.holdExtensions || 0) > 0
        ? `<span style="color:#6366f1;font-weight:600;">${t.holdExtensions}×</span>`
        : '<span style="color:#444">—</span>';

      // Live signal indicator
      const liveTag = t._live ? ' <span style="color:#f59e0b;font-size:9px;">LIVE</span>' : '';

      return `<tr>
        <td style="font-weight:700;font-family:var(--font-mono);">${t.ticker}${liveTag}</td>
        <td style="color:${cvColor};font-size:10px;font-family:var(--font-mono);white-space:nowrap;">${cv}</td>
        <td style="color:${regimeCol};font-size:13px;text-align:center;" title="${t.regime || 'unknown'}">${regimeDot}</td>
        <td style="font-size:11px;">${t.signalDate}</td>
        <td style="font-size:11px;">${t.entryDate}</td>
        <td>$${t.entryPrice?.toFixed(2)}</td>
        <td style="font-size:11px;">${t.exitDate}</td>
        <td>$${t.exitPrice?.toFixed(2)}</td>
        <td>${t.daysHeld}</td>
        <td class="${retClass}" style="font-weight:600;">${t.returnPct >= 0 ? '+' : ''}${t.returnPct}%</td>
        <td class="${pnlClass}" style="font-weight:600;">${(t.pnl || 0) >= 0 ? '+' : ''}$${Math.round(t.pnl || 0).toLocaleString()}</td>
        <td>${t.peakReturn >= 0 ? '+' : ''}${t.peakReturn}%</td>
        <td style="text-align:center;">${scaleCell}</td>
        <td style="text-align:center;">${extCell}</td>
        <td class="${reasonClass}" style="font-size:11px;">${reasonShort}</td>
      </tr>`;
    }).join('');
  }


  // =============================================
  // BOOT
  // =============================================

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

})();
