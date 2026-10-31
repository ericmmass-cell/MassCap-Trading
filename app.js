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
      // Strategy/backtest endpoints need longer timeout (fetches Yahoo Finance / Polymarket history)
      const timeout = url.includes('pm/backtest?refresh') ? 240000
        : (url.includes('strategy/') || url.includes('backtest/') || url.includes('trade-signals') ? 120000 : 15000);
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

  // Daily P&L ribbon — shows running portfolio performance at top of dashboard
  async function renderPnlRibbon() {
    const ribbon = document.getElementById('pnl-ribbon');
    const inner = document.getElementById('pnl-ribbon-inner');
    if (!ribbon || !inner) return;
    try {
      const portfolio = await fetchJSON(`${CGI_BIN}/api.py/paper/portfolio`);
      const summary = portfolio.summary || {};
      const positions = portfolio.positions || [];
      const open = positions.filter(p => p.status === 'open');
      const totalUnrealized = open.reduce((a, p) => a + (p.unrealizedPnl || 0), 0);
      const totalRealized = (summary.totalRealizedPnl != null ? summary.totalRealizedPnl
                             : (portfolio.closedTrades || []).reduce((a, t) => a + (t.pnl || 0), 0));
      const totalPnl = totalUnrealized + totalRealized;
      const capital = summary.startingCapital || summary.capital || 10000;
      const totalReturn = capital > 0 ? (totalPnl / capital * 100) : 0;
      const cls = totalPnl >= 0 ? 'pos' : 'neg';

      ribbon.style.display = '';
      inner.innerHTML = `
        <div class="pnl-block">
          <div class="pnl-label">Portfolio</div>
          <div class="pnl-val ${cls}">${totalPnl >= 0 ? '+' : ''}$${Math.abs(totalPnl).toFixed(0)} <span class="pnl-pct">${totalReturn >= 0 ? '+' : ''}${totalReturn.toFixed(2)}%</span></div>
        </div>
        <div class="pnl-block">
          <div class="pnl-label">Open positions</div>
          <div class="pnl-val">${open.length} <span class="pnl-sub">unrealized ${totalUnrealized >= 0 ? '+' : ''}$${totalUnrealized.toFixed(0)}</span></div>
        </div>
        <div class="pnl-block">
          <div class="pnl-label">Realized</div>
          <div class="pnl-val ${totalRealized >= 0 ? 'pos' : 'neg'}">${totalRealized >= 0 ? '+' : ''}$${Math.abs(totalRealized).toFixed(0)}</div>
        </div>
        <div class="pnl-block">
          <div class="pnl-label">Cash available</div>
          <div class="pnl-val">$${(summary.cash || 0).toLocaleString(undefined,{maximumFractionDigits:0})}</div>
        </div>
      `;
    } catch (e) {
      ribbon.style.display = 'none';
    }
  }

  function renderAll() {
    renderPnlRibbon();           // top-of-page running PnL
    renderAnomalyValidation();   // backtest gate for chicanery patterns
    renderAnomalyDesk();         // stories the data is telling
    loadAndRenderBestPlays();    // unified hero
    renderDailyOpen();
    renderStatsBar();
    renderTodaysPicks();
    renderAutoTrader();
    wireAutoTraderButtons();
    renderPmBets();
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


  // =============================================================
  // ANOMALY VALIDATION — backtest results panel
  // =============================================================
  async function renderAnomalyValidation() {
    const grid = document.getElementById('av-grid');
    if (!grid) return;
    grid.innerHTML = '<div class="av-loading">Running backtests across all chicanery patterns…</div>';
    let data;
    try {
      data = await fetchJSON(`${CGI_BIN}/api.py/anomaly-desk/validation`);
    } catch (e) {
      grid.innerHTML = '<div class="av-loading">Validation backtest failed.</div>';
      return;
    }
    const patterns = data.patterns || {};
    const entries = Object.entries(patterns);
    if (!entries.length) { grid.innerHTML = '<div class="av-loading">No patterns to validate.</div>'; return; }

    grid.innerHTML = entries.map(([key, p]) => {
      const v = p.validation || {};
      const grade = v.grade || 'RED';
      const h90 = (p.horizons || {})['90d'] || {};
      const n = h90.n || p.n || 0;
      const wr = h90.winRate || 0;
      const exp = h90.expectancy || 0;
      const dd = p.avgMaxDrawdown180d || 0;
      return `<div class="av-card grade-${grade}">
        <div class="av-card-head">
          <span class="av-card-pattern">${escapeHtml(key.replace(/-/g,' '))}</span>
          <span class="av-card-grade ${grade}">${grade}</span>
        </div>
        <div class="av-card-stats">
          <div class="av-card-stat"><span class="av-card-stat-l">N</span><span class="av-card-stat-v">${n}</span></div>
          <div class="av-card-stat"><span class="av-card-stat-l">90d WR</span><span class="av-card-stat-v">${(wr*100).toFixed(0)}%</span></div>
          <div class="av-card-stat"><span class="av-card-stat-l">Exp</span><span class="av-card-stat-v ${exp>=0?'pos':'neg'}">${(exp*100>=0?'+':'')}${(exp*100).toFixed(1)}%</span></div>
          <div class="av-card-stat"><span class="av-card-stat-l">Max DD</span><span class="av-card-stat-v neg">${(dd*100).toFixed(0)}%</span></div>
        </div>
        <div class="av-card-notes">${escapeHtml(v.label || '')}</div>
      </div>`;
    }).join('');

    // Run-all button wiring (one-time)
    const btn = document.getElementById('av-run-btn');
    if (btn && !btn.dataset.wired) {
      btn.dataset.wired = '1';
      btn.addEventListener('click', async () => {
        btn.textContent = 'Running…';
        btn.disabled = true;
        await renderAnomalyValidation();
        btn.textContent = '▶ Run all patterns';
        btn.disabled = false;
      });
    }
  }

  // =============================================================
  // ANOMALY DESK — Story-shaped patterns above Best Plays
  // =============================================================
  async function renderAnomalyDesk() {
    const grid = document.getElementById('ad-grid');
    if (!grid) return;
    let stories = [];
    try {
      const res = await fetchJSON(`${CGI_BIN}/api.py/anomaly-desk?limit=12`);
      stories = res.stories || [];
    } catch (e) {
      grid.innerHTML = '<div class="ad-loading">Could not load anomaly desk. Refresh to retry.</div>';
      return;
    }
    if (!stories.length) {
      grid.innerHTML = '<div class="ad-loading">No anomaly patterns above threshold right now.</div>';
      return;
    }
    grid.innerHTML = stories.map(s => {
      const v = s.validation || {};
      const grade = v.grade || 'RED';
      const sizing = v.sizing || (grade === 'GREEN' ? 'quarter-Kelly' : grade === 'YELLOW' ? 'eighth-Kelly' : '1% probe');
      const validationStrip = `<div class="ad-validation-strip ${grade}"><strong>${grade}</strong> · ${escapeHtml(v.notes || 'no backtest data')} · sizing: <strong>${escapeHtml(sizing)}</strong></div>`;
      const canTrade = s.ticker && s.ticker !== 'DEFENSE';
      const btnClass = grade === 'GREEN' ? 'ad-trade-btn green' : grade === 'YELLOW' ? 'ad-trade-btn yellow' : 'ad-trade-btn red';
      const tradeBtn = canTrade ? `<button class="${btnClass}" data-ad-trade data-ticker="${s.ticker}" data-pattern="${s.kind}">▶ Paper trade ${s.ticker} · ${escapeHtml(sizing)}</button>` : '';
      return `<div class="ad-card kind-${s.kind}" data-ticker="${s.ticker || ''}" data-kind="${s.kind}" tabindex="0" role="button">
        <div class="ad-card-head">
          <span class="ad-card-tag">${s.kind.replace(/-/g,' ')}</span>
          ${s.ticker && s.ticker !== 'DEFENSE' ? `<span class="ad-card-ticker">${s.ticker}</span>` : ''}
          <span class="ad-card-score">${(+s.score).toFixed(1)}</span>
        </div>
        <h3 class="ad-headline">${s.headline}</h3>
        ${validationStrip}
        <div class="ad-story">${s.story}</div>
        <div class="ad-implication">
          <div class="ad-implication-label">What to do</div>
          <div>${s.implication}</div>
        </div>
        ${tradeBtn}
      </div>`;
    }).join('');

    // Click handler — open ticker drill or deep-dive when applicable
    if (!grid.dataset.wired) {
      grid.dataset.wired = '1';
      grid.addEventListener('click', async (ev) => {
        const tradeBtn = ev.target.closest('[data-ad-trade]');
        if (tradeBtn) {
          ev.stopPropagation();
          const ticker = tradeBtn.dataset.ticker;
          const pattern = tradeBtn.dataset.pattern;
          if (!confirm(`Open paper position in ${ticker} via "${pattern}" anomaly?`)) return;
          try {
            const res = await fetchJSON(`${CGI_BIN}/api.py/anomaly-desk/execute`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ ticker, pattern }),
            });
            if (res.error) {
              if (typeof showToast === 'function') showToast(`✕ ${ticker}: ${res.error}`, 'warning');
            } else {
              if (typeof showToast === 'function') showToast(`✓ Opened paper trade on ${ticker} via ${pattern}`, 'success');
              renderAutoTrader();
              renderPnlRibbon();
            }
          } catch (e) {
            if (typeof showToast === 'function') showToast(`Trade failed: ${e && e.message || e}`, 'error');
          }
          return;
        }
        const card = ev.target.closest('.ad-card');
        if (!card) return;
        const ticker = card.dataset.ticker;
        const kind = card.dataset.kind;
        const dd_kind = 'equity';  // chicanery deep-dives map to equity drill for now
        if (ticker && ticker !== 'DEFENSE') {
          openDeepDive(dd_kind, ticker, card.querySelector('.ad-headline')?.textContent || '', '');
        }
      });
    }
  }

  // =============================================================
  // DEEP DIVE — Best Plays expansion modal
  // =============================================================
  function fmtPct(v, signed) {
    if (v == null || isNaN(v)) return '—';
    const pct = (+v) * 100;
    const sign = (signed && pct >= 0) ? '+' : '';
    return `${sign}${pct.toFixed(2)}%`;
  }

  function closeDeepDive() {
    document.getElementById('dd-backdrop').style.display = 'none';
    document.getElementById('dd-modal').style.display = 'none';
  }

  async function openDeepDive(kind, ticker, title, subtitle, dealId) {
    // KILL SWITCH for equity/crypto: route ticker-based deep-dives to the full
    // detail page (Yahoo quote, financials, business description, convergence
    // breakdown, news, chart). The legacy dd-modal showed a subset of that and
    // the user (rightly) called it useless.
    if (ticker && (kind === 'equity' || kind === 'crypto')) {
      if (typeof openDetailByTicker === 'function') {
        try { openDetailByTicker(ticker); return; } catch (_) {}
      }
      if (typeof openDetail === 'function') {
        try { openDetail(ticker); return; } catch (_) {}
      }
    }
    const backdrop = document.getElementById('dd-backdrop');
    const modal    = document.getElementById('dd-modal');
    const titleEl  = document.getElementById('dd-title');
    const subEl    = document.getElementById('dd-sub');
    const body     = document.getElementById('dd-body');
    if (!modal) return;
    titleEl.textContent = title || `${kind} · ${ticker || ''}`;
    subEl.textContent = subtitle || '';
    body.innerHTML = '<div class="dd-loading">Loading historical analogs + analytics…</div>';
    backdrop.style.display = '';
    modal.style.display = 'flex';

    let data;
    try {
      const qs = new URLSearchParams({ kind, ticker: ticker || '' });
      if (dealId) qs.set('dealId', dealId);
      data = await fetchJSON(`${CGI_BIN}/api.py/best-plays/deep-dive?${qs.toString()}`);
    } catch (e) {
      body.innerHTML = `<div class="dd-callout danger">Failed to load: ${escapeHtml(String(e))}</div>`;
      return;
    }

    if (data.error) {
      body.innerHTML = `<div class="dd-callout warn">${escapeHtml(data.error)}</div>`;
      return;
    }

    if (kind === 'commodity') body.innerHTML = renderCommodityDeepDive(data);
    else if (kind === 'merger-arb') body.innerHTML = renderMergerArbDeepDive(data);
    else if (kind === 'equity' || kind === 'crypto') body.innerHTML = renderEquityDeepDive(data, ticker);
    else if (kind === 'pm-contract') body.innerHTML = renderPmDeepDive(data);
    else body.innerHTML = `<pre style="white-space:pre-wrap">${escapeHtml(JSON.stringify(data, null, 2))}</pre>`;
  }

  function renderCommodityDeepDive(d) {
    const sa = d.cotSignal || {};
    const ha = d.historicalAnalog || {};
    const horizons = ha.horizons || {};
    const direction = d.direction || 'bullish';
    const labelDir = direction === 'bearish' ? 'Short' : 'Long';

    // Headline insight: does the historical analog AGREE with our directional call?
    let headlineCallout = '';
    const h30 = horizons['30d'];
    if (h30 && h30.count) {
      const meanPct = h30.meanReturn * 100;
      const wr = h30.winRate;
      const analogSaysUp = meanPct > 0;
      const ourCallIsLong = direction === 'bullish';
      const aligned = analogSaysUp === ourCallIsLong;
      if (aligned) {
        headlineCallout = `<div class="dd-callout success"><strong>Historical analog confirms.</strong> When commercials were at ~${(ha.currentPercentile||0).toFixed(0)}th percentile (n=${h30.count} prior weeks), the underlying went ${meanPct >= 0 ? 'UP' : 'DOWN'} an average of <strong>${meanPct.toFixed(1)}% over 30 days</strong> with a <strong>${(wr*100).toFixed(0)}% win rate</strong>. The "${labelDir} ${d.commodity}" thesis is consistent with the data.</div>`;
      } else {
        headlineCallout = `<div class="dd-callout warn"><strong>Historical analog contradicts the directional call.</strong> When commercials were at ~${(ha.currentPercentile||0).toFixed(0)}th percentile (n=${h30.count} prior weeks), the underlying went ${meanPct >= 0 ? 'UP' : 'DOWN'} an average of <strong>${meanPct.toFixed(1)}% over 30 days</strong> (${(wr*100).toFixed(0)}% win rate) — the OPPOSITE of what the "${labelDir}" framing suggests. This is common in industrial metals/ag where commercials are natural sellers (producers hedging forward production), so commercial percentile alone is not directly directional. <strong>Reconsider before acting</strong>; specs at extreme positioning is often the better contrarian tell.</div>`;
      }
    } else {
      headlineCallout = `<div class="dd-callout">No historical analog data yet — refresh price cache for ${d.commodity}.</div>`;
    }

    const horizonsRows = ['30d','90d','180d','365d'].map(k => {
      const h = horizons[k] || {};
      if (!h.count) return `<tr><td>${k}</td><td colspan="5" style="opacity:0.5">no data</td></tr>`;
      const cls = h.meanReturn >= 0 ? 'pos' : 'neg';
      return `<tr>
        <td><strong>${k}</strong></td>
        <td>${h.count}</td>
        <td class="${cls}">${fmtPct(h.meanReturn, true)}</td>
        <td>${fmtPct(h.medianReturn, true)}</td>
        <td>${(h.winRate*100).toFixed(0)}%</td>
        <td><span class="pos">${fmtPct(h.best, true)}</span> / <span class="neg">${fmtPct(h.worst, true)}</span></td>
      </tr>`;
    }).join('');

    const exprRows = (d.expressionMatrix || []).map(e => `<tr>
      <td><strong>${escapeHtml(e.venue)}</strong></td>
      <td>${escapeHtml(e.instrument)}</td>
      <td>${escapeHtml(e.capitalRequired)}</td>
      <td>${escapeHtml(e.leverage)}</td>
      <td style="opacity:0.85">${escapeHtml(e.notes)}</td>
    </tr>`).join('');

    const lvl = d.entryLevels;
    const levelsHtml = lvl ? `
      <div class="dd-stat-row">
        <div class="dd-stat"><div class="dd-stat-label">Current</div><div class="dd-stat-val">$${(+lvl.currentPrice).toFixed(2)}</div></div>
        ${lvl.breakoutEntry ? `<div class="dd-stat"><div class="dd-stat-label">Breakout entry</div><div class="dd-stat-val">$${(+lvl.breakoutEntry).toFixed(2)}</div></div>` : ''}
        ${lvl.pullbackEntry ? `<div class="dd-stat"><div class="dd-stat-label">Pullback entry</div><div class="dd-stat-val">$${(+lvl.pullbackEntry).toFixed(2)}</div></div>` : ''}
        ${lvl.shortEntry ? `<div class="dd-stat"><div class="dd-stat-label">Short into strength</div><div class="dd-stat-val">$${(+lvl.shortEntry).toFixed(2)}</div></div>` : ''}
        <div class="dd-stat"><div class="dd-stat-label">Stop loss</div><div class="dd-stat-val neg">$${(+lvl.stopLoss).toFixed(2)}</div></div>
        <div class="dd-stat"><div class="dd-stat-label">Target</div><div class="dd-stat-val pos">$${(+lvl.target1).toFixed(2)}</div></div>
        <div class="dd-stat"><div class="dd-stat-label">ATR(14)</div><div class="dd-stat-val">${(+lvl.atr14).toFixed(2)}</div></div>
      </div>` : '<div class="dd-callout">No price data yet for entry levels.</div>';

    const shortHtml = d.shortSpecific ? `
      <div class="dd-section">
        <h4 class="dd-section-h">Short-specific risk</h4>
        <div class="dd-stat-row">
          <div class="dd-stat"><div class="dd-stat-label">Squeeze risk</div><div class="dd-stat-val">${escapeHtml(d.shortSpecific.squeezeRisk||'unknown')}</div></div>
          <div class="dd-stat"><div class="dd-stat-label">Short interest %</div><div class="dd-stat-val">${d.shortSpecific.shortInterestPctOfFloat ?? '—'}</div></div>
          <div class="dd-stat"><div class="dd-stat-label">Days to cover</div><div class="dd-stat-val">${d.shortSpecific.daysToCover ?? '—'}</div></div>
        </div>
      </div>` : '';

    return `
      ${headlineCallout}
      <div class="dd-section">
        <h4 class="dd-section-h">Backtested historical analog · forward returns when commercials hit ~${(ha.currentPercentile||0).toFixed(0)}th percentile</h4>
        <p style="color:var(--color-text-muted); font-size:12px; margin: 0 0 8px 0;">${ha.matches||0} prior weeks within ±${ha.tolerancePp||5}pp of current positioning. Returns measured on ${escapeHtml(ha.etfTicker||'-')}.</p>
        <table class="dd-table">
          <thead><tr><th>Horizon</th><th>n</th><th>Mean return</th><th>Median</th><th>Win rate</th><th>Best / worst</th></tr></thead>
          <tbody>${horizonsRows}</tbody>
        </table>
      </div>
      <div class="dd-section">
        <h4 class="dd-section-h">Expression options</h4>
        <table class="dd-table">
          <thead><tr><th>Venue</th><th>Instrument</th><th>Capital required</th><th>Leverage</th><th>Notes</th></tr></thead>
          <tbody>${exprRows}</tbody>
        </table>
      </div>
      <div class="dd-section">
        <h4 class="dd-section-h">Entry / stop / target levels (ATR-based)</h4>
        ${levelsHtml}
      </div>
      ${shortHtml}
      <div class="dd-section">
        <h4 class="dd-section-h">Fundamental driver</h4>
        <div class="dd-callout">${escapeHtml(d.fundamentalDriver || '')}</div>
      </div>
    `;
  }

  function renderMergerArbDeepDive(d) {
    const deal = d.deal || {};
    const target = deal.target || {};
    const acquirer = deal.acquirer || {};
    const reg = deal.regulatory || {};
    const oh = deal.overhangs || {};
    const probs = deal.completion_probability || {};
    const fee = deal.breakup_fees || {};

    const jurisHtml = (reg.jurisdictions || []).map(j => `
      <div class="dd-juris">
        <span class="dd-juris-name">${escapeHtml(j.name||'')}</span>
        <span class="dd-juris-status ${(j.status||'').toLowerCase().replace(/\s+/g,'-')}">${escapeHtml(j.status||'')}</span>
        <span class="dd-juris-note">${escapeHtml(j.note||'')}</span>
      </div>`).join('');

    const exprRows = (deal.expression_options || []).map(e => `<tr>
      <td><strong>${escapeHtml(e.venue||'')}</strong></td>
      <td>${escapeHtml(e.capital_required||'')}</td>
      <td class="${(e.gross_return_pct||0) >= 0 ? 'pos':''}">${e.gross_return_pct != null ? (+e.gross_return_pct).toFixed(1)+'%' : '—'}</td>
      <td class="${(e.irr_pct||0) >= 0 ? 'pos':''}">${e.irr_pct != null ? (+e.irr_pct).toFixed(0)+'%' : '—'}</td>
      <td style="opacity:0.85">${escapeHtml(e.notes||'')}</td>
    </tr>`).join('');

    const ohHtml = [];
    if (oh.activist_13d) ohHtml.push(['Activist 13D', `${oh.activist_13d.filer} @ ${oh.activist_13d.pct}% — ${oh.activist_13d.stance}`]);
    if (oh.insider_form4_30d) ohHtml.push(['Insider Form 4 (30d)', `${oh.insider_form4_30d.count} filings · net ${oh.insider_form4_30d.net_direction} — ${oh.insider_form4_30d.note||''}`]);
    if (oh.unusual_options) ohHtml.push(['Options skew', `P/C OI ${oh.unusual_options.put_call_oi_ratio} · IV ${oh.unusual_options.iv_30d} — ${oh.unusual_options.note||''}`]);
    if (oh.short_interest_pct != null) ohHtml.push(['Short Interest', `${oh.short_interest_pct}% of float`]);

    return `
      <div class="dd-callout"><strong>${escapeHtml(deal.thesis_summary || '')}</strong></div>
      <div class="dd-section">
        <h4 class="dd-section-h">Deal terms</h4>
        <div class="dd-stat-row">
          <div class="dd-stat"><div class="dd-stat-label">Target last</div><div class="dd-stat-val">$${(target.last_close||0).toFixed(2)}</div></div>
          <div class="dd-stat"><div class="dd-stat-label">Implied offer</div><div class="dd-stat-val">$${(deal.implied_offer_price||0).toFixed(2)}</div></div>
          <div class="dd-stat"><div class="dd-stat-label">Gross spread</div><div class="dd-stat-val pos">${(deal.gross_spread_pct||0).toFixed(1)}%</div></div>
          <div class="dd-stat"><div class="dd-stat-label">IRR</div><div class="dd-stat-val pos">${(deal.annualized_irr_pct||0).toFixed(0)}%</div></div>
          <div class="dd-stat"><div class="dd-stat-label">Days outstanding</div><div class="dd-stat-val">${deal.days_outstanding||'—'}d</div></div>
          <div class="dd-stat"><div class="dd-stat-label">Cons. close prob</div><div class="dd-stat-val">${probs.consensus != null ? (probs.consensus*100).toFixed(0)+'%' : '—'}</div></div>
          <div class="dd-stat"><div class="dd-stat-label">PM close prob</div><div class="dd-stat-val">${probs.pm_implied != null ? (probs.pm_implied*100).toFixed(0)+'%' : '—'}</div></div>
          <div class="dd-stat"><div class="dd-stat-label">Our view</div><div class="dd-stat-val pos">${probs.our_view != null ? (probs.our_view*100).toFixed(0)+'%' : '—'}</div></div>
        </div>
      </div>
      <div class="dd-section">
        <h4 class="dd-section-h">Regulatory state · risk: ${escapeHtml(reg.risk_level || '—')}${reg.second_request_issued ? ' · 2nd Request issued' : ''}</h4>
        ${jurisHtml || '<div class="dd-callout">No filings disclosed.</div>'}
      </div>
      <div class="dd-section">
        <h4 class="dd-section-h">Expression options ranked by IRR</h4>
        <table class="dd-table">
          <thead><tr><th>Venue</th><th>Capital required</th><th>Gross return</th><th>IRR</th><th>Notes</th></tr></thead>
          <tbody>${exprRows}</tbody>
        </table>
      </div>
      <div class="dd-section">
        <h4 class="dd-section-h">Smart-money overlay</h4>
        ${ohHtml.length ? ohHtml.map(([k,v]) => `<div class="dd-juris"><span class="dd-juris-name">${k}</span><span></span><span class="dd-juris-note">${escapeHtml(v)}</span></div>`).join('') : '<div class="dd-callout">No overhangs disclosed.</div>'}
      </div>
      <div class="dd-section">
        <h4 class="dd-section-h">Deal protection</h4>
        <div class="dd-juris"><span class="dd-juris-name">Breakup fees</span><span></span><span class="dd-juris-note">Target→Acquirer $${(fee.target_pays_acquirer_mm||0).toFixed(0)}M · Acquirer→Target $${(fee.acquirer_pays_target_mm||0).toFixed(0)}M${fee.reverse_termination_trigger?` · trigger: ${escapeHtml(fee.reverse_termination_trigger)}`:''}</span></div>
        <div class="dd-juris"><span class="dd-juris-name">MAC clause</span><span></span><span class="dd-juris-note">${escapeHtml(deal.mac_clause||'—')}</span></div>
        <div class="dd-juris"><span class="dd-juris-name">Financing</span><span></span><span class="dd-juris-note">${escapeHtml((deal.financing||{}).note||'—')}</span></div>
      </div>
      <div class="dd-section">
        <h4 class="dd-section-h">Key risks</h4>
        <ul style="font-size:12px; color:var(--color-text-muted); line-height:1.5; padding-left: 18px;">
          ${(deal.key_risks||[]).map(r => `<li>${escapeHtml(r)}</li>`).join('')}
        </ul>
      </div>
    `;
  }

  function renderEquityDeepDive(d, ticker) {
    const sources = d.sourcesBreakdown || {};
    const sourceRows = Object.entries(sources).map(([src, info]) => `<tr>
      <td><strong>${escapeHtml(src)}</strong></td>
      <td>${info.count}</td>
      <td>${escapeHtml(info.latestDate||'')}</td>
      <td>${(+info.maxScore).toFixed(1)}</td>
    </tr>`).join('');

    const recentSigsRows = (d.recentSignals||[]).map(s => `<tr>
      <td>${escapeHtml(s.date||'')}</td>
      <td>${(+(s.smartScore||s.score||0)).toFixed(1)}</td>
      <td>${s.sourceCount||0}</td>
      <td>${escapeHtml((s.sources||[]).join(', '))}</td>
    </tr>`).join('');

    const newsHtml = (d.recentNews||[]).slice(0,5).map(n => `<li><a href="${escapeHtml(n.url||'#')}" target="_blank" rel="noreferrer noopener" style="color:var(--color-primary);">${escapeHtml(n.title||'-')}</a><span style="color:var(--color-text-muted); margin-left:8px; font-size:11px;">${escapeHtml(n.publishedRel||n.published||'')}</span></li>`).join('');

    const sd = d.shortData || {};
    return `
      <div class="dd-callout">Smart-money convergence on <strong>${escapeHtml(ticker)}</strong>. Click any source row to drill into who bought what and when.</div>
      <div class="dd-section">
        <h4 class="dd-section-h">Source breakdown · ${Object.keys(sources).length} independent confirming sources</h4>
        <table class="dd-table">
          <thead><tr><th>Source</th><th>Count</th><th>Latest</th><th>Max score</th></tr></thead>
          <tbody>${sourceRows || '<tr><td colspan="4" style="opacity:0.5">no recent signals</td></tr>'}</tbody>
        </table>
      </div>
      <div class="dd-section">
        <h4 class="dd-section-h">Recent convergence signals on ${escapeHtml(ticker)}</h4>
        <table class="dd-table">
          <thead><tr><th>Date</th><th>Score</th><th>Sources</th><th>Source list</th></tr></thead>
          <tbody>${recentSigsRows || '<tr><td colspan="4" style="opacity:0.5">no signals</td></tr>'}</tbody>
        </table>
      </div>
      <div class="dd-section">
        <h4 class="dd-section-h">Short-side context (counter-thesis check)</h4>
        <div class="dd-stat-row">
          <div class="dd-stat"><div class="dd-stat-label">Squeeze risk</div><div class="dd-stat-val">${escapeHtml(sd.squeezeRisk||'unknown')}</div></div>
          <div class="dd-stat"><div class="dd-stat-label">Short interest %</div><div class="dd-stat-val">${sd.shortInterestPctOfFloat ?? '—'}</div></div>
          <div class="dd-stat"><div class="dd-stat-label">Days to cover</div><div class="dd-stat-val">${sd.daysToCover ?? '—'}</div></div>
        </div>
      </div>
      ${newsHtml ? `<div class="dd-section"><h4 class="dd-section-h">Recent news · what could break the thesis</h4><ul style="font-size:13px; line-height:1.6;">${newsHtml}</ul></div>` : ''}
    `;
  }

  function renderPmDeepDive(d) {
    const exprs = d.expressions || [];
    if (!exprs.length) return '<div class="dd-callout">No alternative PM expressions in this theme right now.</div>';
    return `<div class="dd-section"><h4 class="dd-section-h">Alternative PM contracts in this theme</h4>` +
      exprs.map(e => `<div class="dd-callout"><strong>${escapeHtml(e.theme||'')}</strong> — ${escapeHtml(e.theme_description||'')}<br>${escapeHtml(e.thesis_summary||'')}</div>`).join('') +
      `</div>`;
  }

  // =============================================================
  // TODAY'S BEST PLAYS — Unified cross-asset hero
  // =============================================================
  let bestPlaysCache = { plays: [], meta: null };

  async function loadAndRenderBestPlays() {
    const grid = document.getElementById('bp-grid');
    const stats = document.getElementById('bp-header-stats');
    if (!grid) return;
    try {
      const res = await fetchJSON(`${CGI_BIN}/api.py/best-plays?limit=8`);
      bestPlaysCache.plays = res.plays || [];
      bestPlaysCache.meta = res.meta || null;
    } catch (e) {
      grid.innerHTML = '<div class="bp-empty">Could not load plays. Refresh to retry.</div>';
      return;
    }
    const plays = bestPlaysCache.plays;
    const meta = bestPlaysCache.meta || {};

    if (stats) {
      const bk = meta.byKind || {};
      stats.innerHTML = `
        ${bk.equity ? `<div class="bp-stat"><span class="bp-stat-label">Equity</span><span class="bp-stat-val">${bk.equity}</span></div>` : ''}
        ${bk.commodity ? `<div class="bp-stat"><span class="bp-stat-label">Commodity</span><span class="bp-stat-val">${bk.commodity}</span></div>` : ''}
        ${bk['pm-contract'] ? `<div class="bp-stat"><span class="bp-stat-label">PM Contract</span><span class="bp-stat-val">${bk['pm-contract']}</span></div>` : ''}
        ${bk['merger-arb'] ? `<div class="bp-stat"><span class="bp-stat-label">Merger Arb</span><span class="bp-stat-val">${bk['merger-arb']}</span></div>` : ''}
      `;
    }

    if (!plays.length) {
      grid.innerHTML = '<div class="bp-empty">No actionable plays right now. Refresh to scan signals.</div>';
      return;
    }

    grid.innerHTML = plays.map((p, i) => {
      const sources = (p.sources || []).slice(0, 3).map(s =>
        `<span class="bp-meta-chip">${escapeHtml(typeof s === 'string' ? s : (s.ticker || ''))}</span>`
      ).join('');
      const sizingChip = p.sizing && p.sizing.dollars
        ? `<span class="bp-meta-chip"><strong>${p.sizing.pct.toFixed(1)}%</strong> · $${(+p.sizing.dollars).toLocaleString(undefined,{maximumFractionDigits:0})}</span>`
        : (p.expectedReturn ? `<span class="bp-meta-chip">expected <strong>${(+p.expectedReturn).toFixed(1)}%</strong></span>` : '');

      // Action label tailored per kind
      let actionLabel = '▶ Paper Trade';
      if (p.kind === 'equity')      actionLabel = '▶ Paper Trade';
      if (p.kind === 'commodity')   actionLabel = `▶ Paper Trade (${p.ticker || 'ETF'})`;
      if (p.kind === 'merger-arb')  actionLabel = `▶ Paper Trade (${p.ticker})`;
      if (p.kind === 'pm-contract') actionLabel = `▶ Log PM Bet`;

      const feas = p.realWorldFeasibility || {};
      const feasBadge = feas.level
        ? `<span class="bp-feas bp-feas-${feas.level}" title="${escapeHtml(feas.note||'')}">${feas.level === 'easy' ? '✓ tradable today' : feas.level === 'medium' ? '⚠ check liquidity' : '⚠ hard to access'}</span>`
        : '';

      // Stash play meta as JSON for click handler to extract
      const playJson = JSON.stringify({
        kind: p.kind, ticker: p.ticker || '',
        title: p.title,
        meta: p.meta || {},
      }).replace(/"/g, '&quot;');

      return `<div class="bp-card kind-${p.kind}" data-kind="${p.kind}" data-ticker="${p.ticker || ''}" data-play="${playJson}" tabindex="0" role="button" aria-label="${escapeHtml(p.title)}">
        <span class="bp-rank">${i+1}</span>
        <div class="bp-card-head">
          <span class="bp-kind-pill kind-${p.kind}">${p.kind.replace('-',' ')}</span>
          <span class="bp-score">${(+p.score).toFixed(1)}</span>
        </div>
        <div class="bp-card-title">${escapeHtml(p.title)}</div>
        <div class="bp-card-thesis">${escapeHtml(p.thesis)}</div>
        <div class="bp-meta-row">${sizingChip}${sources}${feasBadge}</div>
        <div class="bp-footer">
          <span class="bp-risk ${p.risk}">${p.risk} risk</span>
          <button class="bp-action primary" data-bp-action>${actionLabel}</button>
        </div>
      </div>`;
    }).join('');

    // Wire click delegation once
    if (!grid.dataset.wired) {
      grid.dataset.wired = '1';
      grid.addEventListener('click', (ev) => {
        const btn = ev.target.closest('[data-bp-action]');
        const card = ev.target.closest('.bp-card');
        if (!card) return;
        ev.stopPropagation();
        let play = {};
        try { play = JSON.parse(card.dataset.play || '{}'); } catch (_) {}

        if (btn) {
          // Action button — paper-trade per kind
          executeBestPlay(play);
        } else {
          // Card body — open the deep-dive modal with full analytical depth
          openDeepDive(play.kind, play.ticker, play.title, (play.thesis||'').slice(0,160), play?.meta?.dealId);
        }
      });
      // Modal close wiring (only once)
      const ddBackdrop = document.getElementById('dd-backdrop');
      const ddClose = document.getElementById('dd-close');
      if (ddClose && !ddClose.dataset.wired) {
        ddClose.dataset.wired = '1';
        ddClose.addEventListener('click', closeDeepDive);
      }
      if (ddBackdrop && !ddBackdrop.dataset.wired) {
        ddBackdrop.dataset.wired = '1';
        ddBackdrop.addEventListener('click', closeDeepDive);
      }
      document.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape') {
          const ddModal = document.getElementById('dd-modal');
          if (ddModal && ddModal.style.display === 'flex') closeDeepDive();
        }
      });

      grid.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          const card = ev.target.closest('.bp-card');
          if (card) {
            ev.preventDefault();
            let play = {};
            try { play = JSON.parse(card.dataset.play || '{}'); } catch (_) {}
            executeBestPlay(play);
          }
        }
      });
    }
  }

  async function executeBestPlay(play) {
    if (!play || !play.kind) return;
    const kind = play.kind;
    const ticker = play.ticker;

    // Confirmation message tailored per kind
    let confirmMsg = '';
    if (kind === 'equity')      confirmMsg = `Open paper position in ${ticker} via auto-trader (Kelly-sized)?`;
    if (kind === 'commodity')   confirmMsg = `Paper-buy ${ticker} (3% sizing) as commodity confluence expression?`;
    if (kind === 'merger-arb')  confirmMsg = `Paper-buy ${ticker} (4% sizing) as merger-arb position?`;
    if (kind === 'pm-contract') confirmMsg = `Log paper PM bet on "${(play.meta && play.meta.question || '').slice(0,70)}"?`;
    if (!confirm(confirmMsg)) return;

    try {
      const body = { kind, ticker, actionMeta: play.meta || {} };
      const res = await fetchJSON(`${CGI_BIN}/api.py/best-plays/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

      if (kind === 'pm-contract') {
        // PM bet response is different shape
        if (res.bet) {
          if (typeof showToast === 'function') {
            showToast(`✓ PM bet logged: ${(res.bet.contracts||0).toFixed(0)} contracts @ ${(res.bet.price||0).toFixed(2)} for $${res.bet.stake.toFixed(2)}`, 'success');
          }
        } else {
          if (typeof showToast === 'function') showToast(`✕ PM bet: ${res.error || 'failed'}`, 'warning');
        }
      } else {
        const exec = (res.executed || []).length;
        const rej  = (res.rejected || []);
        if (exec) {
          if (typeof showToast === 'function') showToast(`✓ Opened ${ticker}`, 'success');
        } else if (rej.length) {
          if (typeof showToast === 'function') showToast(`✕ ${ticker}: ${rej[0].rejectReason || rej[0].reason || 'rejected'}`, 'warning');
        }
      }
      await loadAndRenderBestPlays();
      await renderAutoTrader();
    } catch (e) {
      if (typeof showToast === 'function') showToast(`Execute failed: ${e && e.message || e}`, 'error');
    }
  }

  // =============================================================
  // PM BETS — Prediction-market positions ledger
  // =============================================================
  async function renderPmBets() {
    const section = document.getElementById('pm-bets-section');
    const grid = document.getElementById('pm-bets-grid');
    const countEl = document.getElementById('pm-bets-count');
    if (!section || !grid) return;

    let bets = [];
    try {
      const res = await fetchJSON(`${CGI_BIN}/api.py/pm/bets`);
      bets = (res && res.bets) || [];
    } catch (e) {
      return;
    }

    if (!bets.length) {
      section.style.display = 'none';
      return;
    }
    section.style.display = '';

    const open = bets.filter(b => b.status === 'open');
    const resolved = bets.filter(b => b.status !== 'open');
    const totalStake = open.reduce((a, b) => a + (b.stake || 0), 0);
    const totalPayoffIfAllWin = open.reduce((a, b) => a + (b.payoffIfWin || 0), 0);

    if (countEl) countEl.textContent = `${open.length} open · $${totalStake.toFixed(0)} at stake · ${resolved.length} resolved`;

    const sorted = [...open, ...resolved];
    grid.innerHTML = sorted.map(b => {
      const cls = b.status === 'won' ? 'resolved-win'
                : b.status === 'lost' ? 'resolved-lose'
                : '';
      const enteredDate = b.enteredAt ? new Date(b.enteredAt).toLocaleDateString() : '—';
      return `<div class="pm-bet-card ${cls}">
        <div class="pm-bet-head">
          <span class="pm-bet-platform">${escapeHtml(b.platform || 'Polymarket')}</span>
          <span class="pm-bet-side ${b.side}">${escapeHtml(b.side || 'YES')}</span>
        </div>
        <div class="pm-bet-q">${escapeHtml(b.question || '')}</div>
        <div class="pm-bet-stats">
          <div><div class="pm-bet-stat-l">Price</div><div class="pm-bet-stat-v">${(+b.price).toFixed(2)}</div></div>
          <div><div class="pm-bet-stat-l">Stake</div><div class="pm-bet-stat-v">$${(+b.stake).toFixed(0)}</div></div>
          <div><div class="pm-bet-stat-l">If wins</div><div class="pm-bet-stat-v pos">+$${(+b.pnlIfWin).toFixed(0)}</div></div>
          <div><div class="pm-bet-stat-l">If loses</div><div class="pm-bet-stat-v neg">$${(+b.pnlIfLose).toFixed(0)}</div></div>
        </div>
        <div class="pm-bet-meta">${(+b.contracts).toFixed(1)} contracts · entered ${enteredDate} · status: ${b.status}</div>
      </div>`;
    }).join('');
  }

  // =============================================================
  // AUTO-TRADER — proposals queue, kill switch, attribution
  // =============================================================
  let autoTraderState = { config: null, proposals: [], skipped: [], runs: [], attribution: null, portfolio: null };

  async function loadAutoTraderData() {
    try {
      const [statusRes, propRes, attribRes] = await Promise.allSettled([
        fetchJSON(`${CGI_BIN}/api.py/auto-trader/status`),
        fetchJSON(`${CGI_BIN}/api.py/auto-trader/proposals`),
        fetchJSON(`${CGI_BIN}/api.py/signals/attribution`),
      ]);
      if (statusRes.status === 'fulfilled' && statusRes.value) {
        autoTraderState.config = statusRes.value.config || null;
        autoTraderState.runs = statusRes.value.recentRuns || [];
        autoTraderState.portfolio = statusRes.value.portfolio || null;
      }
      if (propRes.status === 'fulfilled' && propRes.value) {
        autoTraderState.proposals = propRes.value.proposals || [];
        autoTraderState.skipped = propRes.value.skipped || [];
      }
      if (attribRes.status === 'fulfilled' && attribRes.value) {
        autoTraderState.attribution = attribRes.value;
      }
    } catch (e) {
      console.warn('auto-trader: load failed', e);
    }
  }

  async function renderAutoTrader() {
    await loadAutoTraderData();

    const cfg = autoTraderState.config;
    const portfolio = autoTraderState.portfolio || {};
    const statusEl = document.getElementById('at-status-pill');
    if (statusEl) {
      const enabled = !!(cfg && cfg.enabled);
      statusEl.textContent = enabled ? 'enabled' : 'disabled';
      statusEl.className = 'at-status-pill ' + (enabled ? 'enabled' : 'disabled');
    }

    const capsEl = document.getElementById('at-caps');
    if (capsEl && cfg) {
      const cap = portfolio.capital || 10000;
      const cash = portfolio.cash || 0;
      const cashPct = cap > 0 ? (cash / cap * 100) : 0;
      const sectorTop = (() => {
        const exp = portfolio.sectorExposure || {};
        const entries = Object.entries(exp).sort((a,b) => b[1]-a[1]);
        if (!entries.length) return null;
        const [name, dollars] = entries[0];
        return { name, pct: cap ? (dollars/cap*100) : 0 };
      })();
      capsEl.innerHTML = `
        <div class="at-cap"><span class="at-cap-label">Capital</span><span class="at-cap-val">$${cap.toLocaleString()}</span></div>
        <div class="at-cap"><span class="at-cap-label">Cash</span><span class="at-cap-val">$${cash.toLocaleString(undefined,{maximumFractionDigits:0})} (${cashPct.toFixed(0)}%)</span></div>
        <div class="at-cap"><span class="at-cap-label">Open</span><span class="at-cap-val ${(portfolio.openCount||0) >= cfg.maxOpenPositions ? 'warn' : ''}">${portfolio.openCount||0}/${cfg.maxOpenPositions}</span></div>
        <div class="at-cap"><span class="at-cap-label">Max/pos</span><span class="at-cap-val">${cfg.maxPctPerPosition}%</span></div>
        <div class="at-cap"><span class="at-cap-label">Max/sector</span><span class="at-cap-val">${cfg.maxPctPerSector}%</span></div>
        <div class="at-cap"><span class="at-cap-label">Max deployed</span><span class="at-cap-val">${cfg.maxPctDeployed}%</span></div>
        ${sectorTop ? `<div class="at-cap"><span class="at-cap-label">Top sector</span><span class="at-cap-val ${sectorTop.pct > cfg.maxPctPerSector*0.8 ? 'warn':''}">${sectorTop.name} ${sectorTop.pct.toFixed(0)}%</span></div>` : ''}
      `;
    }

    // Proposals
    const propList = document.getElementById('at-proposals-list');
    const propCount = document.getElementById('at-proposals-count');
    if (propList) {
      const props = autoTraderState.proposals || [];
      if (propCount) propCount.textContent = props.length ? `${props.length} ready` : '';
      if (!props.length) {
        propList.innerHTML = '<div class="at-empty">No proposals — either no fresh signals or all filtered. Check skipped pane →</div>';
      } else {
        propList.innerHTML = props.slice(0, 20).map(p => {
          const conv = (p.conviction || 'standard').toLowerCase();
          const tk = p.ticker;
          return `<div class="at-prop" data-ticker="${tk}" tabindex="0" role="button" aria-label="Open ${tk} drill-down">
            <div class="at-prop-row1">
              <span class="at-prop-tk">${tk}</span>
              <span class="at-prop-conv ${conv}">${conv.replace('-',' ')}</span>
              <span class="at-prop-score">${(+p.score).toFixed(1)}</span>
            </div>
            <div class="at-prop-row2">
              <span>$${(+p.entryPrice||0).toFixed(2)} entry</span>
              <span class="at-prop-size">${p.sizing.pct.toFixed(2)}% · $${p.sizing.dollars.toLocaleString(undefined,{maximumFractionDigits:0})} · ${p.sizing.shares} sh</span>
            </div>
            <div class="at-prop-rationale">${p.sizing.rationale || ''}</div>
            <div class="at-prop-actions">
              <button class="at-prop-btn at-prop-btn-exec"  data-action="execute" data-ticker="${tk}">▶ Execute</button>
              <button class="at-prop-btn at-prop-btn-skip"  data-action="skip"    data-ticker="${tk}">✕ Skip 24h</button>
              <button class="at-prop-btn at-prop-btn-info"  data-action="details" data-ticker="${tk}">ⓘ Details</button>
            </div>
          </div>`;
        }).join('');
      }
    }

    // Skipped
    const skipList = document.getElementById('at-skipped-list');
    const skipCount = document.getElementById('at-skipped-count');
    if (skipList) {
      const skip = autoTraderState.skipped || [];
      if (skipCount) skipCount.textContent = skip.length ? `${skip.length} filtered` : '';
      if (!skip.length) {
        skipList.innerHTML = '<div class="at-empty">No filtered signals.</div>';
      } else {
        skipList.innerHTML = skip.slice(0, 30).map(s => `<div class="at-skip"><span class="at-skip-tk">${s.ticker||'-'}</span><span class="at-skip-reason">${s.reason||'-'}</span></div>`).join('');
      }
    }

    // Recent runs
    const runsList = document.getElementById('at-runs-list');
    if (runsList) {
      const runs = autoTraderState.runs || [];
      if (!runs.length) {
        runsList.innerHTML = '<div class="at-empty">No runs yet. Click Dry Run or Execute Now.</div>';
      } else {
        runsList.innerHTML = runs.slice(0, 5).map(r => {
          const ts = r.timestamp ? new Date(r.timestamp).toLocaleString() : '—';
          const dry = r.dryRun ? ' (dry)' : '';
          const tickers = (r.executed||[]).map(e => e.ticker).join(', ') || '—';
          return `<div class="at-run">
            <div class="at-run-time">${ts}${dry}</div>
            <div class="at-run-stats">
              <span class="at-run-exec">${r.executedCount||0} exec</span>
              <span class="at-run-rej">${r.rejectedCount||0} rej</span>
            </div>
            <div style="font-size:10px; color:var(--color-text-muted); margin-top:2px;">${tickers}</div>
          </div>`;
        }).join('');
      }
    }

    // Attribution
    const attribEl = document.getElementById('at-attribution');
    if (attribEl) {
      const attr = autoTraderState.attribution;
      if (!attr || !attr.rows || !attr.rows.length) {
        attribEl.innerHTML = '<div class="at-attribution-empty">Need closed trades to compute realized edge. Update auto-trader.edgeByConviction with real stats once you have ≥20 closed trades per bucket.</div>';
      } else {
        attribEl.innerHTML = `<table>
          <thead><tr><th>Conviction</th><th>n</th><th>WR</th><th>Avg gain</th><th>Avg loss</th><th>Exp</th></tr></thead>
          <tbody>${attr.rows.map(r => {
            const conv = (r.conviction || 'standard').replace('-',' ');
            const expectancy = (r.expectancy*100).toFixed(1);
            const expCls = r.expectancy >= 0 ? 'pos' : 'neg';
            return `<tr>
              <td>${conv}</td>
              <td>${r.tradeCount}</td>
              <td>${(r.winRate*100).toFixed(0)}%</td>
              <td class="pos">+${(r.avgGain*100).toFixed(1)}%</td>
              <td class="neg">${(r.avgLoss*100).toFixed(1)}%</td>
              <td class="${expCls}">${r.expectancy >= 0 ? '+':''}${expectancy}%</td>
            </tr>`;
          }).join('')}</tbody>
        </table>`;
      }
    }
  }

  async function autoTraderRun(dryRun) {
    const btn = document.getElementById(dryRun ? 'at-btn-dryrun' : 'at-btn-execute');
    const orig = btn ? btn.textContent : '';
    if (btn) { btn.textContent = 'Running...'; btn.disabled = true; }
    try {
      const res = await fetchJSON(`${CGI_BIN}/api.py/auto-trader/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dryRun: !!dryRun }),
      });
      const exec = (res.executed || []).length;
      const rej  = (res.rejected || []).length;
      if (typeof showToast === 'function') {
        showToast(`Auto-trader ${dryRun ? '(dry)' : ''}: ${exec} executed · ${rej} rejected`, exec ? 'success' : 'info');
      }
      await renderAutoTrader();
    } catch (e) {
      console.error('auto-trader run failed', e);
      if (typeof showToast === 'function') showToast('Auto-trader run failed: ' + (e && e.message || e), 'error');
    } finally {
      if (btn) { btn.textContent = orig; btn.disabled = false; }
    }
  }

  async function autoTraderToggleKill() {
    const cfg = autoTraderState.config;
    if (!cfg) return;
    const newEnabled = !cfg.enabled;
    try {
      await fetchJSON(`${CGI_BIN}/api.py/auto-trader/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: newEnabled }),
      });
      if (typeof showToast === 'function') showToast(`Auto-trader ${newEnabled ? 'enabled' : 'DISABLED (kill switch)'}`, newEnabled ? 'success' : 'warning');
      await renderAutoTrader();
    } catch (e) {
      console.error('toggle failed', e);
    }
  }

  async function autoTraderExecuteOne(ticker) {
    if (!ticker) return;
    if (!confirm(`Open paper position in ${ticker} now?`)) return;
    try {
      const res = await fetchJSON(`${CGI_BIN}/api.py/auto-trader/execute-one`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticker }),
      });
      const exec = (res.executed || []).length;
      const rej  = (res.rejected || []);
      if (exec) {
        if (typeof showToast === 'function') showToast(`✓ Opened ${ticker}`, 'success');
      } else if (rej.length) {
        const reason = rej[0].rejectReason || rej[0].reason || 'rejected';
        if (typeof showToast === 'function') showToast(`✕ ${ticker}: ${reason}`, 'warning');
      }
      await renderAutoTrader();
    } catch (e) {
      if (typeof showToast === 'function') showToast(`Execute ${ticker} failed: ${e && e.message || e}`, 'error');
    }
  }

  async function autoTraderSkipTicker(ticker) {
    if (!ticker) return;
    try {
      await fetchJSON(`${CGI_BIN}/api.py/auto-trader/skip`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticker, hours: 24 }),
      });
      if (typeof showToast === 'function') showToast(`Skipped ${ticker} for 24h`, 'info');
      await renderAutoTrader();
    } catch (e) {
      if (typeof showToast === 'function') showToast(`Skip ${ticker} failed: ${e && e.message || e}`, 'error');
    }
  }

  function openTickerDrill(ticker) {
    // Reuse the existing alpha drill modal if present
    if (typeof openAlphaModal === 'function') {
      try { openAlphaModal(ticker); return; } catch (_) {}
    }
    // Fallback: navigate to ticker search
    const input = document.getElementById('search-input');
    if (input) {
      input.value = ticker;
      const btn = document.getElementById('search-btn');
      if (btn) btn.click();
    }
  }

  function wireAutoTraderButtons() {
    const dry = document.getElementById('at-btn-dryrun');
    const exec = document.getElementById('at-btn-execute');
    const kill = document.getElementById('at-btn-kill');
    if (dry && !dry.dataset.wired) { dry.dataset.wired = '1'; dry.addEventListener('click', () => autoTraderRun(true)); }
    if (exec && !exec.dataset.wired) { exec.dataset.wired = '1'; exec.addEventListener('click', () => {
      if (confirm('Execute the auto-trader queue into your paper portfolio?')) autoTraderRun(false);
    }); }
    if (kill && !kill.dataset.wired) { kill.dataset.wired = '1'; kill.addEventListener('click', autoTraderToggleKill); }

    // Delegated click on the proposals list — handles card click + per-row buttons
    const propList = document.getElementById('at-proposals-list');
    if (propList && !propList.dataset.wired) {
      propList.dataset.wired = '1';
      propList.addEventListener('click', (ev) => {
        const btn = ev.target.closest('.at-prop-btn');
        if (btn) {
          ev.stopPropagation();
          const action = btn.dataset.action;
          const ticker = btn.dataset.ticker;
          if (action === 'execute') autoTraderExecuteOne(ticker);
          else if (action === 'skip') autoTraderSkipTicker(ticker);
          else if (action === 'details') openTickerDrill(ticker);
          return;
        }
        const card = ev.target.closest('.at-prop');
        if (card && card.dataset.ticker) openTickerDrill(card.dataset.ticker);
      });
      propList.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          const card = ev.target.closest('.at-prop');
          if (card && card.dataset.ticker) { ev.preventDefault(); openTickerDrill(card.dataset.ticker); }
        }
      });
    }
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

  // Map an auto-trader proposal into the trade-signal shape the Sniper Board expects.
  // Auto-trader has richer data (real prices, sizing, conviction) so when this
  // pipeline returns a candidate, it goes straight into the actionable bucket.
  function _proposalToTradeSignal(p) {
    const entry = p.entryPrice;
    const stop  = p.stopPrice;
    const tgt   = p.targetPrice;
    const stopPct   = (entry && stop)  ? ((stop - entry) / entry * 100) : 0;
    const targetPct = (entry && tgt)   ? ((tgt  - entry) / entry * 100) : 0;
    const rr        = (stopPct < 0)    ? Math.abs(targetPct / stopPct)  : 0;
    return {
      ticker: p.ticker,
      score: p.score,
      direction: p.direction || 'bullish',
      sourceCount: p.sourceCount,
      sources: p.sources || [],
      capTier: p.capTier || 'unknown',
      conviction: p.conviction || 'standard',
      signalAge: p.signalAge || 0,
      status: 'ACTIONABLE',
      passesFilter: true,
      _origin: 'auto-trader',
      levels: {
        entry: entry,
        stopLoss: stop,
        takeProfit: tgt,
        stopPct: +stopPct.toFixed(1),
        targetPct: +targetPct.toFixed(1),
        riskRewardRatio: +rr.toFixed(2),
      },
      sizing: {
        positionPct: p.sizing?.pct || 0,
        dollarAmount: p.sizing?.dollars || 0,
        shares: p.sizing?.shares || 0,
      },
      entryZone: { pctMoved: 0 },
    };
  }

  async function fetchTradeSignals() {
    try {
      // POST live convergence data so server enriches with prices, not stale log.
      // Guarded against missing/empty convergenceData on first load — without this
      // guard, fetchTradeSignals throws before the auto-trader merge runs and the
      // Sniper Board renders empty even though auto-trader has actionable picks.
      let liveSignals = [];
      try {
        const cdata = (typeof convergenceData !== 'undefined' && Array.isArray(convergenceData)) ? convergenceData : [];
        liveSignals = cdata
          .filter(c => c && c.sourceCount >= 2)
          .map(c => {
            const ss = (typeof smartScoreData !== 'undefined' && smartScoreData) ? (smartScoreData[c.ticker] || {}) : {};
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
      } catch (innerErr) {
        console.warn('fetchTradeSignals: convergenceData unavailable, proceeding with auto-trader only', innerErr);
        liveSignals = [];
      }

      // Fetch both pipelines in parallel. The trade-signals endpoint enriches
      // live convergence data with prices/sizing; the auto-trader endpoint
      // returns its own pre-filtered queue (cap-tier filter, cooldown, etc).
      // Merge by ticker — auto-trader entries fill gaps where convergenceData
      // hasn't propagated yet, so the Sniper Board never sits empty when the
      // auto-trader has live opportunities.
      const [primary, atRes] = await Promise.all([
        fetchJSON(`${CGI_BIN}/api.py/trade-signals`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ signals: liveSignals }),
        }).catch(() => null),
        fetchJSON(`${CGI_BIN}/api.py/auto-trader/proposals`).catch(() => null),
      ]);

      const merged = [];
      const seen = new Set();

      // 1. Primary trade-signals first (preserves live-enriched fields)
      if (Array.isArray(primary)) {
        primary.forEach(s => {
          if (!s.ticker || seen.has(s.ticker)) return;
          seen.add(s.ticker);
          merged.push(s);
        });
      }

      // 2. Auto-trader proposals filling the gaps. These are already pre-filtered
      // and price/size-ready, so they're guaranteed actionable.
      if (atRes && Array.isArray(atRes.proposals)) {
        atRes.proposals.forEach(p => {
          if (!p.ticker || seen.has(p.ticker)) return;
          seen.add(p.ticker);
          merged.push(_proposalToTradeSignal(p));
        });
      }

      tradeSignalsData = merged;
      renderTradeSignals();
    } catch (e) {
      console.warn('Failed to fetch trade signals:', e);
      // Even on a hard error, leave tradeSignalsData as [] (not null) so the
      // Sniper Board shows the "no signals returned" state instead of "fetching…"
      if (tradeSignalsData === null) tradeSignalsData = [];
      try { renderTradeSignals(); } catch (_) {}
    }
  }

  // =============================================
  // SNIPER BOARD — fused conviction deck
  // =============================================
  // Tighter sizing until we clear n=30 closed trades. Reverts to looser table afterward.
  const SNIPER_TIGHT_SIZE = { 'CONV-3': 2.5, 'CONV-2': 1.5, 'FORENSIC': 0.75 };
  const SNIPER_LOOSE_SIZE = { 'CONV-3': 4.5, 'CONV-2': 2.5, 'FORENSIC': 1.25 };

  // Pull anomaly cases keyed by ticker so we can fuse forensic overlays into trade signals.
  function _anomalyCasesByTicker() {
    try {
      const cases = (typeof buildAnomalyCases === 'function') ? buildAnomalyCases() : [];
      const m = {};
      cases.forEach(c => { if (c && c.ticker) m[c.ticker] = c; });
      return m;
    } catch (e) {
      console.warn('Sniper: anomaly fuse failed', e);
      return {};
    }
  }

  // Map each candidate to a tier + shenanigan score. Pure function of inputs — easy to argue with.
  //   shenanigan = clamp( base(score×10) + cluster + nexus + delay + obbba − mixed − stale, 0..100 )
  //   tier:
  //     CONV-3   : score≥7.5 AND (sources≥3 OR (sources≥2 AND overlays≥2)) AND not mixed
  //     CONV-2   : score≥5.0 AND sources≥2 AND not mixed
  //     FORENSIC : score≥4.0 AND sources≥1 AND overlays≥1 AND not mixed
  //     WATCH    : everything else (incl. mixed-direction)
  function _scoreSniperCandidate(sig, anomaly) {
    const score10 = Math.max(0, Math.min(10, Number(sig.score) || 0));
    const base = score10 * 10;
    const ov = (anomaly && anomaly.overlays) || {};
    const overlays = []
      .concat(ov.cluster ? ['cluster'] : [])
      .concat(ov.nexus ? ['nexus'] : [])
      .concat(ov.delay ? ['delay'] : [])
      .concat(ov.obbba ? ['policy'] : []);
    let bonus = 0;
    if (ov.cluster) bonus += 6;
    if (ov.nexus)   bonus += Math.min(8, (ov.nexusScore || 6));
    if (ov.delay)   bonus += Math.min(6, (ov.delayScore || 4));
    if (ov.obbba)   bonus += Math.min(5, (ov.obbbaScore || 3));

    const dom = anomaly && anomaly.dominantDirection;
    const mixed = (dom === 'mixed') || (sig.directionConflict === true);
    const conflictPenalty = mixed ? 15 : 0;

    // Stale-signal penalty — much harsher than v1. The point is to stop the
    // system from recommending a fresh pick on the same data the Holdings tab
    // is calling "AGING / +1 bear new". Two stages: a numeric score haircut
    // AND a hard tier downgrade. >35d: kicked to WATCH outright.
    const ageDays = sig.signalAge || 0;
    const stalePenalty = ageDays > 30 ? 25
                       : ageDays > 21 ? 15
                       : ageDays > 14 ? 8
                       : 0;
    const stale  = ageDays > 21;            // soft-stale → tier drops 1
    const veryStale = ageDays > 35;         // hard-stale → forced WATCH

    let shenanigan = Math.max(0, Math.min(100, Math.round(base + bonus - conflictPenalty - stalePenalty)));

    const sources = Math.max(sig.sourceCount || 0, anomaly ? (anomaly.signature?.sources?.length || 0) : 0);

    let tier = 'WATCH';
    if (!mixed && !veryStale) {
      if (score10 >= 7.5 && (sources >= 3 || (sources >= 2 && overlays.length >= 2))) tier = 'CONV-3';
      else if (score10 >= 5.0 && sources >= 2)                                         tier = 'CONV-2';
      else if (score10 >= 4.0 && sources >= 1 && overlays.length >= 1)                 tier = 'FORENSIC';
    }
    // Soft-stale knocks tier down a notch — it's still a candidate but not "shot".
    if (stale && tier === 'CONV-3')  tier = 'CONV-2';
    else if (stale && tier === 'CONV-2')  tier = 'FORENSIC';
    else if (stale && tier === 'FORENSIC') tier = 'WATCH';

    return { shenanigan, tier, overlays, mixed, sources, stale, veryStale, ageDays };
  }

  // Build trade plan (entry / stop / target / size / shares / dollars) from server levels + tighter tier sizing.
  function _sniperTradePlan(sig, tier, totalEquity) {
    const lv = sig.levels || {};
    const sizingTable = (window._SNIPER_SIZE_OVERRIDE === 'loose') ? SNIPER_LOOSE_SIZE : SNIPER_TIGHT_SIZE;
    const positionPct = sizingTable[tier] || 0;
    const equity = (totalEquity && totalEquity > 0) ? totalEquity : 10000;
    const dollarAmount = Math.max(0, Math.round(equity * positionPct / 100));
    const entryPrice = Number(lv.entry) || 0;
    const shares = (entryPrice > 0 && dollarAmount > 0)
      ? Math.max(1, Math.floor(dollarAmount / entryPrice))
      : 0;
    return {
      positionPct,
      dollarAmount,
      shares,
      entry: entryPrice,
      stop: Number(lv.stopLoss) || 0,
      target: Number(lv.takeProfit) || 0,
      stopPct: lv.stopPct,
      targetPct: lv.targetPct,
      rr: lv.riskRewardRatio,
    };
  }

  // Cache the latest paper-portfolio summary (cash, total equity, alpha) for the significance card and sizing.
  let _sniperSummaryCache = null;
  let _sniperReportCache = null;
  // Backtest stats per anomaly pattern. Populated by _refreshSniperContext from
  // /anomaly-desk/validation. Used to display "n=12, 58% WR, +13pp avg" per card.
  let _patternStatsCache = {};
  let _sniperHoldingsTickers = new Set(); // tickers we already own — excluded from Sniper recs
  let _sniperPositionsCache = []; // full positions array for risk math
  async function _refreshSniperContext() {
    try {
      const [pp, rep, val] = await Promise.all([
        fetchJSON(`${CGI_BIN}/api.py/paper/portfolio`).catch(() => null),
        fetchJSON(`${CGI_BIN}/api.py/paper/report`).catch(() => null),
        fetchJSON(`${CGI_BIN}/api.py/anomaly-desk/validation`).catch(() => null),
      ]);
      if (pp && pp.summary) _sniperSummaryCache = pp.summary;
      if (pp && Array.isArray(pp.positions)) {
        _sniperHoldingsTickers = new Set(pp.positions.map(p => p.ticker).filter(Boolean));
        _sniperPositionsCache = pp.positions;
      }
      if (rep) _sniperReportCache = rep;
      // Flatten pattern validation into stats-per-pattern-key. Each entry: {n, wr, avg, grade}.
      if (val && val.patterns) {
        const stats = {};
        Object.entries(val.patterns).forEach(([key, p]) => {
          const fires = (p.fires || []).filter(f => f && f.returns && f.returns['90d'] != null);
          const rets = fires.map(f => f.returns['90d']);
          const n = rets.length;
          stats[key] = {
            n,
            wr: n ? Math.round(rets.filter(r => r > 0).length / n * 100) : null,
            avg: n ? +(rets.reduce((a, b) => a + b, 0) / n * 100).toFixed(1) : null,
            grade: (p.grade && p.grade.label) || null,
            tier: p.grade?.tier || null,
          };
        });
        _patternStatsCache = stats;
      }
    } catch (e) { /* ignore */ }
  }

  // Map an overlay token (from buildAnomalyCases) to the validation pattern key(s).
  // Returns the best-matching pattern stats, or null when no map exists.
  function _overlayToPatternStats(overlays) {
    if (!overlays || !overlays.length) return null;
    const map = {
      // overlay → ordered list of validation-pattern keys to try (most specific first)
      cluster: ['cluster', 'committee-cluster'],
      nexus:   ['committee-cluster', 'power-triangle', 'spousal-conflict', 'revolving-door'],
      delay:   ['committee-late-disclosure', 'spousal-conflict'],
      policy:  ['fara-convergence', 'court-capture'],
    };
    // Aggregate: for each overlay, pick its top-matching pattern's stats; combine.
    // We average WR and sum n across patterns matched. Keep the best avg-return.
    let best = null;
    overlays.forEach(o => {
      const keys = map[o] || [];
      for (const k of keys) {
        const s = _patternStatsCache[k];
        if (s && s.n) {
          if (!best || s.wr > best.wr) {
            best = { ...s, patternKey: k };
          }
          break;
        }
      }
    });
    return best;
  }

  // =============================================
  // ANOMALY EDGE — strict high-alpha anomaly ranking
  // =============================================
  // Goal: surface candidates where the *forensic signature* is the edge
  // (cluster buy, committee-trade nexus, late filing, OBBBA tailwind), not just
  // signal-source stacking. Pure convergence picks get pushed to the secondary
  // Top 10. The pattern combination is shown explicitly on each card so the
  // user sees the anomaly at a glance.
  //
  // Anomaly Alpha score components:
  //   • Overlay multi-stack bonus       (overlays count ²  — combinations are rarer)
  //   • Base shenanigan score
  //   • Freshness boost                  (≤3d = +20, ≤7d = +10, >14d = penalty)
  //   • Direction-conflict / staleness penalties (same as before)
  //   • Cap-tier obscurity bonus already baked into shenanigan
  function _anomalyAlphaScore(c) {
    const overlays = c.overlays || [];
    const overlayBonus = overlays.length * overlays.length * 8;  // 1→8, 2→32, 3→72, 4→128
    const ageDays = c.ageDays || 0;
    const freshBonus = ageDays <= 3 ? 20
                     : ageDays <= 7 ? 10
                     : ageDays <= 14 ? 0
                     : -15;
    const base = c.shenanigan || 0;
    return Math.max(0, Math.min(200, base + overlayBonus + freshBonus));
  }

  function _isHighAlphaAnomaly(c) {
    // Must have ≥1 forensic overlay AND not be mixed-direction AND not be very stale.
    if (!c || c.mixed || c.veryStale) return false;
    if (!c.overlays || c.overlays.length === 0) return false;
    return true;
  }

  // Human-readable pattern label, e.g., "late filing × cluster × nexus"
  function _anomalyPattern(c) {
    const map = { cluster: 'cluster', nexus: 'committee nexus', delay: 'late filing', policy: 'OBBBA' };
    return (c.overlays || []).map(o => map[o] || o).join(' × ');
  }

  function buildSniperDeck() {
    const all = Array.isArray(tradeSignalsData) ? tradeSignalsData : [];
    const passing = all.filter(s => s.passesFilter);
    const anomalyMap = _anomalyCasesByTicker();
    const equity = (_sniperSummaryCache && _sniperSummaryCache.totalEquity) || 10000;
    const heldSet = _sniperHoldingsTickers || new Set();

    const deck = passing.map(sig => {
      const anomaly = anomalyMap[sig.ticker] || null;
      const meta = _scoreSniperCandidate(sig, anomaly);
      const plan = _sniperTradePlan(sig, meta.tier, equity);
      const inBook = heldSet.has(sig.ticker);
      return { sig, anomaly, inBook, ...meta, plan };
    });

    // Held tickers are removed from recommendation rows entirely — they live in
    // the Holdings tab where the staleness/exit story is told. We surface them
    // separately so the user can see "system thinks this still has signal" without
    // the contradictory "pick of the day" framing.
    const fresh = deck.filter(c => !c.inBook);
    const inBookSignals = deck.filter(c => c.inBook);

    // Decorate each candidate with anomaly-edge data so the renderer can use
    // it without re-deriving. Adds anomalyAlpha, anomalyPattern, isAnomaly.
    fresh.forEach(c => {
      c.isAnomaly = _isHighAlphaAnomaly(c);
      c.anomalyAlpha = c.isAnomaly ? _anomalyAlphaScore(c) : 0;
      c.anomalyPattern = c.isAnomaly ? _anomalyPattern(c) : '';
    });

    // Group into rows
    //   anomalyPicks — STRICT high-alpha anomalies, ranked by anomalyAlpha. The headline view.
    //   top10        — all actionable convergence picks (incl. ones without an overlay). Secondary.
    //   holdingFire  — mixed-direction or fully stale; documented for transparency
    const rank = (a, b) => (b.shenanigan - a.shenanigan) || ((b.sig.score || 0) - (a.sig.score || 0));
    const anomalyRank = (a, b) => (b.anomalyAlpha - a.anomalyAlpha)
                                || ((b.overlays?.length || 0) - (a.overlays?.length || 0))
                                || ((b.sig.score || 0) - (a.sig.score || 0));
    const anomalyPicks = fresh.filter(c => c.isAnomaly).sort(anomalyRank).slice(0, 8);
    const actionable  = fresh.filter(c => c.tier !== 'WATCH').sort(rank);
    const top10       = actionable.slice(0, 10);
    const takeShot    = fresh.filter(c => c.tier === 'CONV-3').sort(rank).slice(0, 5);
    const onScope     = fresh.filter(c => c.tier === 'CONV-2' || c.tier === 'FORENSIC').sort(rank).slice(0, 8);
    const holdingFire = fresh.filter(c => c.tier === 'WATCH').sort(rank).slice(0, 5);

    return { deck, anomalyPicks, top10, takeShot, onScope, holdingFire, inBookSignals, totalEquity: equity, heldCount: heldSet.size };
  }

  function _renderSniperSignificance() {
    const el = document.getElementById('sniper-significance');
    if (!el) return;
    const r = _sniperReportCache || {};
    const s = r.summary || {};
    const stats = r.statistics || {};
    if (s.tradesClosed == null) { el.innerHTML = ''; return; }

    const n = stats.n || s.tradesClosed || 0;
    const cumAlpha = (s.cumulativeAlphaPP != null) ? s.cumulativeAlphaPP : null;
    const avgAlpha = (s.avgAlphaPct != null) ? s.avgAlphaPct : null;
    const pVal = (stats.pApprox != null) ? stats.pApprox : null;
    const tStat = (stats.tStat != null) ? stats.tStat : null;
    const ciLo = stats.confidence95Low;
    const ciHi = stats.confidence95High;

    let tone = 'neutral';
    if (n >= 10 && pVal != null) {
      tone = (pVal < 0.05) ? 'ok' : (pVal < 0.10) ? 'warn' : 'stale';
    } else {
      tone = 'warn'; // n<10 → directional only
    }

    const sigLabel = (n < 10)
      ? `n=${n} — directional only (need ~30 for significance)`
      : (pVal == null ? `n=${n}` : `n=${n} · t=${tStat?.toFixed(2)} · p≈${pVal.toFixed(2)} ${pVal < 0.05 ? '✓ significant' : '✗ not significant'}`);

    const alphaStr = (cumAlpha != null && avgAlpha != null)
      ? `<strong>${cumAlpha >= 0 ? '+' : ''}${cumAlpha.toFixed(1)}pp</strong> cum · <strong>${avgAlpha >= 0 ? '+' : ''}${avgAlpha.toFixed(2)}pp</strong> avg`
      : '—';
    const ciStr = (ciLo != null && ciHi != null)
      ? `95% CI [${ciLo.toFixed(1)}, ${ciHi.toFixed(1)}]pp`
      : '';

    el.innerHTML = `
      <div class="sniper-sig sniper-sig--${tone}">
        <span class="sniper-sig-label">Alpha vs SPY</span>
        <span class="sniper-sig-val">${alphaStr}</span>
        <span class="sniper-sig-sep">·</span>
        <span class="sniper-sig-label">Significance</span>
        <span class="sniper-sig-val">${escapeHtml(sigLabel)}</span>
        ${ciStr ? `<span class="sniper-sig-ci">${escapeHtml(ciStr)}</span>` : ''}
      </div>
    `;
  }

  // Build a one-sentence English verdict from the candidate data.
  // Goal: when you skim a card the headline tells you what to do and why,
  // without reading bullets. Tier and shenanigan stay visible for arguers.
  function _sniperVerdict(c) {
    const sig = c.sig || {};
    const action = c.tier === 'CONV-3' ? 'Buy'
                 : c.tier === 'CONV-2' ? 'Watch closely'
                 : c.tier === 'FORENSIC' ? 'Watch'
                 : c.inBook ? 'Hold context'
                 : 'Pass';
    const dir = sig.direction === 'bearish' ? ' (short)' : '';
    const what = `${action} ${sig.ticker || ''}${dir}`;

    // Why — pick the single strongest reason
    const sources = c.sources || sig.sourceCount || 0;
    const reasons = [];
    if (sources >= 3) reasons.push(`${sources} independent sources fired`);
    else if (sources === 2) reasons.push('two independent sources fired');
    if ((c.overlays || []).includes('cluster')) reasons.push('insider cluster');
    if ((c.overlays || []).includes('nexus')) reasons.push('committee nexus');
    if ((c.overlays || []).includes('delay')) reasons.push('late filing');
    if ((c.overlays || []).includes('policy')) reasons.push('policy beneficiary');
    const why = reasons.length ? reasons.slice(0, 2).join(' + ') : 'single signal';

    // Risk/reward
    const rr = (c.plan && c.plan.rr) || (sig.levels && sig.levels.riskRewardRatio);
    const rrStr = (rr && rr > 0) ? ` · R:R ${rr}x` : '';

    // Confidence call
    const ageStr = c.veryStale ? ` · STALE ${c.ageDays}d`
                 : c.stale ? ` · aging ${c.ageDays}d`
                 : '';
    const conf = c.tier === 'CONV-3' ? 'high'
               : c.tier === 'CONV-2' ? 'medium'
               : c.tier === 'FORENSIC' ? 'speculative'
               : 'low';
    const confTail = c.inBook ? ' · already in book' : `${ageStr} · confidence ${conf}`;

    return `${what} — ${why}${rrStr}${confTail}.`;
  }

  function _renderSniperCard(c, isShot) {
    const sig = c.sig || {};
    const an = c.anomaly || {};
    const plan = c.plan || {};
    const dirArrow = sig.direction === 'bullish' ? '↑' : sig.direction === 'bearish' ? '↓' : '◇';
    const dirCls   = sig.direction === 'bullish' ? 'long' : sig.direction === 'bearish' ? 'short' : 'neutral';
    const tier     = c.tier || 'WATCH';

    const why = [];
    if ((sig.sourceCount || 0) >= 3) why.push(`${sig.sourceCount} independent sources fired`);
    else if ((sig.sourceCount || 0) === 2) why.push('Dual-source convergence');
    if (an.overlays?.cluster) why.push('Insider cluster buy detected');
    if (an.overlays?.nexus && (an.overlays.nexusScore || 0) >= 7) why.push('High committee–trade nexus');
    if (an.overlays?.delay && (an.overlays.delayScore || 0) >= 6) why.push('Late filing red flag');
    if (an.overlays?.obbba) why.push('OBBBA policy beneficiary');
    if (sig.signalAge != null) why.push(`Signal age ${sig.signalAge}d`);

    const overlayChips = (c.overlays || []).map(o => `<span class="sniper-chip sniper-chip--overlay">${escapeHtml(o)}</span>`).join('');
    const sourceChips  = (sig.sources || []).map(s => `<span class="sniper-chip">${escapeHtml(s)}</span>`).join('');

    const rrStr = (plan.rr && plan.rr > 0) ? `${plan.rr}x` : '—';
    const rrCls = (plan.rr >= 1.5) ? 'good' : (plan.rr >= 1.0) ? 'ok' : 'bad';

    // In-book and stale tickers should not present a "Take the shot" button —
    // the user already owns it (manage in Holdings) or signal is too old.
    const lockedFromShot = c.inBook || c.stale || c.veryStale;
    const fireBtn = isShot && !lockedFromShot
      ? `<button type="button" class="sniper-btn sniper-btn--fire" data-sniper-action="confirm" data-ticker="${escapeHtml(sig.ticker || '')}">Take the shot →</button>`
      : c.inBook
        ? `<button type="button" class="sniper-btn sniper-btn--ghost" data-sniper-action="goto-holdings" data-ticker="${escapeHtml(sig.ticker || '')}">Manage in Holdings →</button>`
        : `<button type="button" class="sniper-btn sniper-btn--ghost" data-sniper-action="watch" data-ticker="${escapeHtml(sig.ticker || '')}">Watch</button>`;

    // Status flags shown in card header — keeps messaging consistent with Holdings.
    const flags = [];
    if (c.inBook)    flags.push('<span class="sniper-flag sniper-flag--inbook">In book</span>');
    if (c.veryStale) flags.push(`<span class="sniper-flag sniper-flag--stale">Stale ${c.ageDays}d</span>`);
    else if (c.stale) flags.push(`<span class="sniper-flag sniper-flag--aging">Aging ${c.ageDays}d</span>`);

    return `
      <article class="sniper-card sniper-card--${dirCls} sniper-card--${tier.toLowerCase().replace('-','')} ${c.inBook ? 'sniper-card--inbook' : ''} ${c.stale || c.veryStale ? 'sniper-card--stale' : ''}" data-ticker="${escapeHtml(sig.ticker || '')}">
        <header class="sniper-card-head">
          <div class="sniper-id">
            <span class="sniper-ticker">${escapeHtml(sig.ticker || '')}</span>
            <span class="sniper-dir sniper-dir--${dirCls}">${dirArrow} ${escapeHtml((sig.direction || 'neutral').toUpperCase())}</span>
            <span class="sniper-tier sniper-tier--${tier.toLowerCase().replace('-','')}">${escapeHtml(tier)}</span>
            ${flags.join('')}
          </div>
          <button type="button" class="sniper-shen sniper-shen--btn" data-explain="shenanigan" data-explain-ctx='${escapeHtml(JSON.stringify({ ticker: sig.ticker || '' }))}' title="How was this score built? Click for the math.">
            <span class="sniper-shen-num">${c.shenanigan}</span>
            <span class="sniper-shen-label">shenanigan ?</span>
          </button>
        </header>

        <p class="sniper-verdict sniper-verdict--${(c.tier || 'watch').toLowerCase().replace('-','')}">${escapeHtml(_sniperVerdict(c))}</p>

        <ul class="sniper-why">${why.slice(0,3).map(w => `<li>${escapeHtml(w)}</li>`).join('')}</ul>

        <div class="sniper-chips">${sourceChips}${overlayChips}</div>

        <div class="sniper-plan">
          <div class="sniper-plan-row"><span class="lbl">Entry</span><span class="val">$${(plan.entry || 0).toFixed(2)}</span></div>
          <div class="sniper-plan-row"><span class="lbl">Stop</span><span class="val bear">$${(plan.stop || 0).toFixed(2)} <em>(${plan.stopPct || 0}%)</em></span></div>
          <div class="sniper-plan-row"><span class="lbl">Target</span><span class="val bull">$${(plan.target || 0).toFixed(2)} <em>(+${plan.targetPct || 0}%)</em></span></div>
          <div class="sniper-plan-row"><span class="lbl">R:R</span><span class="val rr-${rrCls}">${rrStr}</span></div>
          <div class="sniper-plan-row sniper-plan-size"><span class="lbl">Size</span><span class="val">${plan.positionPct}% · $${(plan.dollarAmount || 0).toLocaleString()} · ${plan.shares} sh</span></div>
        </div>

        <footer class="sniper-card-foot">${fireBtn}</footer>
      </article>
    `;
  }

  function renderSniperBoard() {
    const board = document.getElementById('sniper-board');
    const countEl = document.getElementById('trade-signals-count');
    if (!board) return;
    _renderSniperSignificance();

    // Honest empty-state: tell the user *why* it's empty, not a vague "loading…"
    if (tradeSignalsData === null) {
      board.innerHTML = '<div class="sniper-empty">Fetching convergence feed… (if this persists &gt;10s, check the network tab — the /trade-signals endpoint may not be responding)</div>';
      if (countEl) countEl.textContent = '—';
      return;
    }
    if (!Array.isArray(tradeSignalsData) || tradeSignalsData.length === 0) {
      board.innerHTML = '<div class="sniper-empty">No trade signals returned by the server. The signal log may be empty — try the auto-trader proposals view or refresh price data.</div>';
      if (countEl) countEl.textContent = '0';
      return;
    }

    const { anomalyPicks, top10, takeShot, onScope, holdingFire, inBookSignals, heldCount } = buildSniperDeck();

    // If we have raw signals but none pass the actionable filter, surface that
    // distinctly — explain rather than mislead.
    if (top10.length === 0 && inBookSignals.length === 0 && holdingFire.length === 0) {
      const filteredOut = tradeSignalsData.filter(s => !s.passesFilter);
      const reasonCounts = {};
      filteredOut.forEach(s => {
        const r = (s.filterReason || 'unknown').replace(/\d+(\.\d+)?/g, '#');
        reasonCounts[r] = (reasonCounts[r] || 0) + 1;
      });
      const topReasons = Object.entries(reasonCounts)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4)
        .map(([r, n]) => `<li><strong>${n}</strong> · ${escapeHtml(r)}</li>`)
        .join('');
      board.innerHTML = `
        <section class="sniper-row">
          <header class="sniper-row-head">
            <h3 class="sniper-row-title">Top 10 today</h3>
            <span class="sniper-row-hint">No actionable convergence right now.</span>
          </header>
          <div class="sniper-empty-deep">
            <p>${tradeSignalsData.length} signal${tradeSignalsData.length === 1 ? '' : 's'} in the log, but none meet the actionable threshold today. Most common reasons:</p>
            <ul class="sniper-empty-reasons">${topReasons || '<li>(no filter reasons reported)</li>'}</ul>
            <p class="sniper-empty-hint">Loosen the filter via the auto-trader config, wait for fresh signals, or check <code>More analysis ↓</code> for raw feed context.</p>
          </div>
        </section>
      `;
      if (countEl) countEl.textContent = `0 actionable · ${filteredOut.length} filtered`;
      return;
    }

    if (countEl) {
      const heldNote = (inBookSignals && inBookSignals.length)
        ? ` · ${inBookSignals.length} in book`
        : '';
      const anomNote = anomalyPicks.length ? `${anomalyPicks.length} ANOMALY EDGE` : 'no anomalies';
      countEl.textContent = `${anomNote} · ${top10.length} convergence picks${heldNote}`;
    }

    // Top-10 cards: enable "take the shot" affordance on every CONV-3 card so
    // the user can act directly from the unified ranked list (not just the old
    // first row). Lower-tier cards still get the "Watch" button.
    const renderTop10Card = (c) => _renderSniperCard(c, c.tier === 'CONV-3');

    const rowHtml = (title, hint, cards, isShotRow, extraClass = '') => `
      <section class="sniper-row sniper-row--${isShotRow ? 'shot' : 'scope'} ${extraClass}">
        <header class="sniper-row-head">
          <h3 class="sniper-row-title">${escapeHtml(title)}</h3>
          <span class="sniper-row-hint">${escapeHtml(hint)}</span>
        </header>
        <div class="sniper-row-cards">${cards.length ? cards.map(c => _renderSniperCard(c, isShotRow)).join('') : `<div class="sniper-empty">No cards.</div>`}</div>
      </section>
    `;

    // ANOMALY EDGE — minimal card. Headline = "Buy LECO at $187 · 1.8x R:R · 2.5%".
    // Then a single line of backtest evidence. Then a single action button. That's it.
    const renderAnomalyCard = (c, idx) => {
      const sig = c.sig || {};
      const plan = c.plan || {};
      const verb = sig.direction === 'bearish' ? 'Short' : 'Buy';
      const action = c.tier === 'CONV-3' && !c.inBook;

      const stats = _overlayToPatternStats(c.overlays);
      const backtestLine = stats && stats.n
        ? `<span class="ae-stat ae-stat--n">n=${stats.n}</span>
           <span class="ae-stat ${stats.wr >= 60 ? 'ae-stat--good' : stats.wr >= 50 ? 'ae-stat--ok' : 'ae-stat--bad'}">${stats.wr}% WR</span>
           <span class="ae-stat ${stats.avg >= 0 ? 'ae-stat--good' : 'ae-stat--bad'}">${stats.avg >= 0 ? '+' : ''}${stats.avg}pp avg 90d</span>
           ${stats.grade ? `<span class="ae-stat ae-stat--grade">${escapeHtml(stats.grade)}</span>` : ''}`
        : `<span class="ae-stat ae-stat--unproven">unproven · no backtest match</span>`;

      const rrCls = (plan.rr >= 1.5) ? 'good' : (plan.rr >= 1.0) ? 'ok' : 'bad';
      const rrStr = (plan.rr && plan.rr > 0) ? `${plan.rr}x R:R` : '—';
      const sizeStr = `${plan.positionPct}% · $${(plan.dollarAmount || 0).toLocaleString()}`;

      const btn = action
        ? `<button type="button" class="sniper-btn sniper-btn--fire" data-sniper-action="confirm" data-ticker="${escapeHtml(sig.ticker || '')}">Take the shot →</button>`
        : c.inBook
          ? `<span class="ae-status ae-status--inbook">Already in book</span>`
          : `<button type="button" class="sniper-btn sniper-btn--ghost" data-sniper-action="watch" data-ticker="${escapeHtml(sig.ticker || '')}">Watch</button>`;

      const dirCls = sig.direction === 'bearish' ? 'short' : 'long';
      return `
        <article class="sniper-card ae-card ae-card--${dirCls}" data-ticker="${escapeHtml(sig.ticker || '')}">
          <span class="sniper-rank sniper-rank--anomaly">#${idx + 1}</span>
          <div class="ae-headline">
            <span class="ae-verb ae-verb--${dirCls}">${verb}</span>
            <span class="ae-ticker">${escapeHtml(sig.ticker || '')}</span>
            <span class="ae-at">at <strong>$${(plan.entry || 0).toFixed(2)}</strong></span>
          </div>
          <div class="ae-pattern">${escapeHtml(c.anomalyPattern || '—')}<span class="ae-pattern-meta">${(c.overlays || []).length}× · ${c.ageDays}d old</span></div>
          <div class="ae-backtest">${backtestLine}</div>
          <div class="ae-plan">
            <span class="ae-plan-cell"><span class="ae-plan-l">Stop</span><span class="ae-plan-v bear">$${(plan.stop || 0).toFixed(2)}</span></span>
            <span class="ae-plan-cell"><span class="ae-plan-l">Target</span><span class="ae-plan-v bull">$${(plan.target || 0).toFixed(2)}</span></span>
            <span class="ae-plan-cell"><span class="ae-plan-l">R:R</span><span class="ae-plan-v ae-rr-${rrCls}">${rrStr}</span></span>
            <span class="ae-plan-cell"><span class="ae-plan-l">Size</span><span class="ae-plan-v">${sizeStr}</span></span>
          </div>
          <div class="ae-foot">${btn}</div>
        </article>
      `;
    };

    const anomalyHtml = anomalyPicks.length
      ? `
        <section class="sniper-row sniper-row--shot sniper-row--anomaly">
          <header class="sniper-row-head">
            <h3 class="sniper-row-title">⚡ Anomaly Edge</h3>
            <span class="sniper-row-hint">Strict alpha-anomaly filter: <strong>forensic overlay required</strong> · ranked by anomaly rarity + freshness</span>
          </header>
          <div class="sniper-row-cards sniper-row-cards--ranked">${anomalyPicks.map((c, i) => renderAnomalyCard(c, i)).join('')}</div>
        </section>
      `
      : `
        <section class="sniper-row sniper-row--anomaly sniper-row--empty">
          <header class="sniper-row-head">
            <h3 class="sniper-row-title">⚡ Anomaly Edge</h3>
            <span class="sniper-row-hint">No forensic-overlay anomalies fresh today — falling back to convergence picks below.</span>
          </header>
        </section>
      `;

    // Convergence picks — collapsed by default. These are signal-stacking picks
    // without a forensic-overlay anomaly, so the user sees them only on demand.
    const top10Html = top10.length
      ? `
        <details class="sniper-more sniper-more--convergence">
          <summary class="sniper-more-summary">Show ${top10.length} convergence pick${top10.length === 1 ? '' : 's'} (signal-stacking only — no forensic anomaly)</summary>
          <div class="sniper-row-cards sniper-row-cards--ranked">${top10.map((c, i) => {
            const rankBadge = `<span class="sniper-rank">#${i + 1}</span>`;
            const cardHtml = renderTop10Card(c);
            return cardHtml.replace(/(<article[^>]*>)/, `$1${rankBadge}`);
          }).join('')}</div>
        </details>
      `
      : '';

    // "Already in book" — signals on tickers you own. Lives below Top 10 so it doesn't compete.
    const inBookHtml = (inBookSignals && inBookSignals.length)
      ? `
        <section class="sniper-row sniper-row--scope sniper-row--inbook">
          <header class="sniper-row-head">
            <h3 class="sniper-row-title">Already in your book</h3>
            <span class="sniper-row-hint">Active signals on tickers you own — see Holdings for exit verdicts</span>
          </header>
          <div class="sniper-row-cards">${inBookSignals.slice(0,8).map(c => _renderSniperCard(c, false)).join('')}</div>
        </section>
      `
      : '';

    // "Holding fire" — mixed-direction or stale candidates kept for transparency.
    // Hidden by default behind a small toggle so it doesn't bury the Top 10.
    const holdingHtml = holdingFire.length
      ? `
        <details class="sniper-more">
          <summary class="sniper-more-summary">Show ${holdingFire.length} candidate${holdingFire.length === 1 ? '' : 's'} on hold — mixed-direction or aging signals</summary>
          <div class="sniper-row-cards">${holdingFire.map(c => _renderSniperCard(c, false)).join('')}</div>
        </details>
      `
      : '';

    board.innerHTML = `
      ${anomalyHtml}
      ${top10Html}
      ${inBookHtml}
      ${holdingHtml}
    `;
  }

  // Confirmation modal — opens with full math, single click fires _paperEnter.
  function _openSniperConfirm(ticker) {
    const deck = buildSniperDeck();
    const c = deck.deck.find(x => x.sig && x.sig.ticker === ticker);
    if (!c) { showToast(`No card found for ${ticker}`, 'error'); return; }

    const body = document.getElementById('sniper-confirm-body');
    const titleEl = document.getElementById('sniper-confirm-title');
    const bd = document.getElementById('sniper-confirm-backdrop');
    const goBtn = document.getElementById('sniper-confirm-go');
    if (!body || !bd || !goBtn || !titleEl) return;

    const sig = c.sig, plan = c.plan, an = c.anomaly || {};
    titleEl.textContent = `Confirm: ${sig.direction === 'bullish' ? 'LONG' : sig.direction === 'bearish' ? 'SHORT' : '—'} ${sig.ticker}`;

    const why = [];
    if ((sig.sourceCount || 0) >= 3) why.push(`${sig.sourceCount} independent sources fired`);
    else if ((sig.sourceCount || 0) === 2) why.push('Dual-source convergence');
    if (an.overlays?.cluster) why.push('Insider cluster buy detected');
    if (an.overlays?.nexus && (an.overlays.nexusScore || 0) >= 7) why.push('High committee–trade nexus');
    if (an.overlays?.delay && (an.overlays.delayScore || 0) >= 6) why.push('Late filing red flag');
    if (an.overlays?.obbba) why.push('OBBBA policy beneficiary');

    body.innerHTML = `
      <div class="sniper-confirm-grid">
        <div class="sc-cell"><div class="sc-l">Tier</div><div class="sc-v">${escapeHtml(c.tier)}</div></div>
        <div class="sc-cell"><div class="sc-l">Shenanigan</div><div class="sc-v">${c.shenanigan} / 100</div></div>
        <div class="sc-cell"><div class="sc-l">Sources</div><div class="sc-v">${c.sources}</div></div>
        <div class="sc-cell"><div class="sc-l">Overlays</div><div class="sc-v">${(c.overlays || []).map(escapeHtml).join(', ') || '—'}</div></div>
      </div>
      <ul class="sniper-confirm-why">${why.slice(0,4).map(w => `<li>${escapeHtml(w)}</li>`).join('')}</ul>
      <div class="sniper-confirm-plan">
        <div class="sc-row"><span class="sc-l">Entry</span><span class="sc-v">$${(plan.entry || 0).toFixed(2)}</span></div>
        <div class="sc-row"><span class="sc-l">Stop</span><span class="sc-v bear">$${(plan.stop || 0).toFixed(2)} (${plan.stopPct || 0}%)</span></div>
        <div class="sc-row"><span class="sc-l">Target</span><span class="sc-v bull">$${(plan.target || 0).toFixed(2)} (+${plan.targetPct || 0}%)</span></div>
        <div class="sc-row"><span class="sc-l">R:R</span><span class="sc-v">${(plan.rr && plan.rr > 0) ? plan.rr + 'x' : '—'}</span></div>
        <div class="sc-row sc-row-size"><span class="sc-l">Size</span><span class="sc-v">${plan.positionPct}% of equity · $${(plan.dollarAmount || 0).toLocaleString()} · ${plan.shares} sh</span></div>
      </div>
      <div class="sniper-confirm-warn">
        Sizing is the <strong>tighter table</strong> (CONV-3 = 2.5%) — active until n≥30 closed trades.
        Significance is currently directional only — see top of board.
      </div>
    `;

    // One-shot click handler that closes the modal and fires the paper trade.
    const onGo = async () => {
      goBtn.disabled = true;
      goBtn.textContent = 'Firing…';
      try {
        await window._paperEnter(
          sig.ticker, sig.direction, sig.score, sig.conviction || c.tier,
          sig.sources || [], plan.entry, plan.shares, plan.positionPct
        );
        showToast(`Sniper: ENTERED ${plan.shares} ${sig.ticker} @ $${plan.entry.toFixed(2)}`, 'success');
      } finally {
        goBtn.disabled = false;
        goBtn.textContent = 'Take the shot';
        _closeSniperConfirm();
        // Refresh board state so the card reflects the new position.
        await _refreshSniperContext();
        renderSniperBoard();
      }
    };
    goBtn.onclick = onGo;
    bd.style.display = 'flex';
  }
  function _closeSniperConfirm() {
    const bd = document.getElementById('sniper-confirm-backdrop');
    if (bd) bd.style.display = 'none';
  }

  // Single board-level click handler for action buttons + card body navigation.
  function _onSniperBoardClick(e) {
    const btn = e.target.closest('[data-sniper-action]');
    if (btn) {
      const action = btn.dataset.sniperAction;
      const ticker = btn.dataset.ticker;
      if (!ticker) return;
      e.preventDefault(); e.stopPropagation();
      if (action === 'confirm') { _openSniperConfirm(ticker); return; }
      if (action === 'goto-holdings') {
        // Switch to the Holdings view — the staleness/exit verdict for this ticker lives there.
        const navBtn = document.querySelector('[data-view="holdings"]') || document.getElementById('view-holdings-nav');
        if (navBtn && navBtn.click) navBtn.click();
        else if (typeof openDetailByTicker === 'function') openDetailByTicker(ticker);
        return;
      }
      if (action === 'watch' && typeof toggleWatchlist === 'function') {
        toggleWatchlist(ticker);
        showToast(`${ticker} → watchlist`, 'info');
      }
      return;
    }
    // Click anywhere else on a Sniper card → open the universal ticker detail page.
    const card = e.target.closest('.sniper-card');
    if (card) {
      const ticker = card.dataset.ticker;
      if (ticker && typeof openDetailByTicker === 'function') openDetailByTicker(ticker);
    }
  }

  // Wire modal close handlers & board delegation once.
  (function _wireSniperOnce() {
    const wire = () => {
      const board = document.getElementById('sniper-board');
      if (board && !board._sniperWired) {
        board.addEventListener('click', _onSniperBoardClick);
        board._sniperWired = true;
      }
      const cancel = document.getElementById('sniper-confirm-cancel');
      const cancel2 = document.getElementById('sniper-confirm-cancel2');
      const bd = document.getElementById('sniper-confirm-backdrop');
      [cancel, cancel2].forEach(el => { if (el && !el._sniperWired) { el.addEventListener('click', _closeSniperConfirm); el._sniperWired = true; } });
      if (bd && !bd._sniperWired) {
        bd.addEventListener('click', (e) => { if (e.target === bd) _closeSniperConfirm(); });
        bd._sniperWired = true;
      }
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire);
    else wire();
  })();

  // Expose so the existing legacy fetch can call us.
  window.renderSniperBoard = renderSniperBoard;

  // =============================================
  // ALPHA READ — auto-generated plain-English performance analysis.
  // Mirrors the kind of commentary you'd want from an analyst skimming your book:
  //   1. Headline (return vs SPY, with caveat if sample is small)
  //   2. Closed trades table (winners / losers + alpha)
  //   3. Concentration call ("X trade is doing the work")
  //   4. Open book skew (what's pulling / what's dragging)
  //   5. Significance verdict in plain English
  //   6. 3–4 action bullets
  //   7. TL;DR
  // Inputs are the three caches that are already refreshed on every page load.
  // =============================================
  function _fmtMoneySigned(v) {
    if (v == null) return '—';
    const sign = v >= 0 ? '+' : '−';
    return `${sign}$${Math.abs(v).toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
  }
  function _fmtPctSigned(v, digits = 2) {
    if (v == null) return '—';
    return `${v >= 0 ? '+' : ''}${v.toFixed(digits)}%`;
  }
  function _fmtPpSigned(v, digits = 2) {
    if (v == null) return '—';
    return `${v >= 0 ? '+' : ''}${v.toFixed(digits)}pp`;
  }

  function _alphaReadHeadline(s, stats) {
    if (!s || s.totalEquity == null) {
      return { tone: 'neutral', html: 'Not enough data yet — make a few paper trades to see an alpha read.' };
    }
    const ret = s.totalReturnPct || 0;
    const spy = s.avgSpyPct;
    const cumAlpha = s.cumulativeAlphaPP;
    const days = s.daysIntoExperiment || 0;
    const equity = s.totalEquity;
    const gain = (equity - (s.capital || 0));

    const small = (stats?.n || 0) < 10;
    const beatStr = (cumAlpha != null && cumAlpha > 0)
      ? `Cumulative alpha vs SPY: <strong>${_fmtPpSigned(cumAlpha, 1)}</strong>.`
      : (cumAlpha != null && cumAlpha < 0)
        ? `Cumulative alpha vs SPY: <strong class="bear">${_fmtPpSigned(cumAlpha, 1)}</strong>.`
        : '';
    const caveat = small
      ? ` <span class="ar-muted">Sample is n=${stats?.n || 0} — too small to call this skill yet.</span>`
      : '';
    const tone = (ret >= 0 && (cumAlpha == null || cumAlpha >= 0)) ? 'ok'
               : (ret < 0) ? 'alert' : 'warn';
    return {
      tone,
      html: `<strong>${ret >= 0 ? 'Up' : 'Down'} ${_fmtMoneySigned(gain)} on $${(s.capital || 0).toLocaleString()} (${_fmtPctSigned(ret)}) in ${days} days.</strong> ${beatStr}${caveat}`,
    };
  }

  function _alphaReadClosedTrades(rep) {
    const trades = (rep?.bestTrades || []).concat(rep?.worstTrades || []);
    // Dedupe by id/ticker
    const seen = new Set();
    const uniq = [];
    trades.forEach(t => {
      const key = t.id || `${t.ticker}|${t.entryDate}|${t.exitDate}`;
      if (seen.has(key)) return;
      seen.add(key);
      uniq.push(t);
    });
    if (!uniq.length) return null;

    uniq.sort((a, b) => (b.alphaPct || 0) - (a.alphaPct || 0));
    const rows = uniq.map(t => {
      const alpha = (t.alphaPct != null) ? t.alphaPct : null;
      const ret = (t.returnPct != null) ? t.returnPct : null;
      const pnl = (t.realizedPnl != null) ? t.realizedPnl : t.pnl;
      const alphaCls = alpha == null ? '' : alpha >= 0 ? 'bull' : 'bear';
      const winMark = alpha != null && alpha >= 0 ? '✓' : '✗';
      return `<tr>
        <td><strong>${escapeHtml(t.ticker || '—')}</strong></td>
        <td class="ar-num">${pnl != null ? _fmtMoneySigned(pnl) : '—'}</td>
        <td class="ar-num">${_fmtPctSigned(ret)}</td>
        <td class="ar-num">${_fmtPctSigned(t.spyReturnPct, 1)}</td>
        <td class="ar-num ${alphaCls}"><strong>${_fmtPpSigned(alpha, 1)}</strong> ${winMark}</td>
      </tr>`;
    }).join('');

    return `
      <table class="ar-trades">
        <thead><tr><th>Trade</th><th>P&amp;L</th><th>Return</th><th>SPY same window</th><th>Alpha</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    `;
  }

  function _alphaReadConcentration(rep) {
    // Detect single-trade carrying: if one closed trade's alpha contribution > 60% of cum alpha
    const trades = (rep?.bestTrades || []).concat(rep?.worstTrades || []);
    const seen = new Set();
    const uniq = trades.filter(t => {
      const key = t.id || `${t.ticker}|${t.entryDate}|${t.exitDate}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (uniq.length < 2) return null;
    const sumAlpha = uniq.reduce((s, t) => s + Math.abs(t.alphaPct || 0), 0);
    if (sumAlpha === 0) return null;
    const biggest = [...uniq].sort((a, b) => Math.abs(b.alphaPct || 0) - Math.abs(a.alphaPct || 0))[0];
    const share = Math.abs(biggest.alphaPct || 0) / sumAlpha;
    if (share < 0.50) return null;
    const sign = (biggest.alphaPct || 0) >= 0 ? 'wins' : 'losses';
    const cumAlpha = rep?.summary?.cumulativeAlphaPP;
    const others = uniq.filter(t => t !== biggest);
    const otherAvg = others.length ? others.reduce((s, t) => s + (t.alphaPct || 0), 0) / others.length : 0;

    return {
      tone: share > 0.70 ? 'warn' : 'neutral',
      html: `<strong>${escapeHtml(biggest.ticker)} is doing ${(share * 100).toFixed(0)}% of the work.</strong>
        It posted <strong class="${(biggest.alphaPct||0) >= 0 ? 'bull' : 'bear'}">${_fmtPpSigned(biggest.alphaPct, 1)}</strong> alpha.
        Strip it out and the other ${others.length} closed trade${others.length === 1 ? '' : 's'} average <strong>${_fmtPpSigned(otherAvg, 1)}</strong> alpha —
        ${otherAvg >= 0 ? 'still positive but much smaller' : 'actually negative without the outlier'}.`,
    };
  }

  function _alphaReadOpenBook(positions) {
    if (!positions || !positions.length) return null;
    // Bucket by unrealized %
    const winners = positions.filter(p => (p.unrealizedPct || 0) > 5).sort((a, b) => (b.unrealizedPct || 0) - (a.unrealizedPct || 0));
    const losers  = positions.filter(p => (p.unrealizedPct || 0) < -2).sort((a, b) => (a.unrealizedPct || 0) - (b.unrealizedPct || 0));
    const flat    = positions.filter(p => Math.abs(p.unrealizedPct || 0) <= 2);

    // Cap-tier skew — small/mid vs mega
    let smallMidGain = 0, megaGain = 0, smallMidCt = 0, megaCt = 0;
    positions.forEach(p => {
      const tier = (typeof getCapTier === 'function') ? getCapTier(p.ticker, ACTIVE_DATA) : 'unknown';
      const pnl = p.unrealizedPnl || 0;
      if (tier === 'mega' || tier === 'large') { megaGain += pnl; megaCt++; }
      else { smallMidGain += pnl; smallMidCt++; }
    });

    const lines = [];
    if (winners.length) {
      const top = winners.slice(0, 4).map(p => `<strong>${escapeHtml(p.ticker)}</strong> ${_fmtPctSigned(p.unrealizedPct, 0)}`).join(' · ');
      lines.push(`Working (${winners.length}): ${top}${winners.length > 4 ? ' …' : ''}`);
    }
    if (losers.length) {
      const bot = losers.slice(0, 3).map(p => `<strong>${escapeHtml(p.ticker)}</strong> ${_fmtPctSigned(p.unrealizedPct, 0)}`).join(' · ');
      lines.push(`Dragging (${losers.length}): ${bot}`);
    }
    if (flat.length) lines.push(`Flat (${flat.length}): inside ±2%.`);

    const skewNote = (smallMidCt > 0 && megaCt > 0)
      ? `Cap skew: ${smallMidCt} small/mid contributing ${_fmtMoneySigned(smallMidGain)}, ${megaCt} large/mega contributing ${_fmtMoneySigned(megaGain)}.`
      : null;

    return {
      html: `<ul class="ar-list">${lines.map(l => `<li>${l}</li>`).join('')}${skewNote ? `<li class="ar-muted">${skewNote}</li>` : ''}</ul>`,
    };
  }

  function _alphaReadSignificance(stats) {
    if (!stats || stats.n == null) return null;
    const n = stats.n, p = stats.pApprox, t = stats.tStat;
    const lo = stats.confidence95Low, hi = stats.confidence95High;
    let tone, verdict;
    if (n < 10) {
      tone = 'warn';
      verdict = `n=${n} — your "alpha" is <strong>statistically indistinguishable from random luck</strong> at this sample size. Need ~25–30 closed trades before the t-test can tell skill from noise.`;
    } else if (p != null && p < 0.05) {
      tone = 'ok';
      verdict = `n=${n} · t=${t?.toFixed(2)} · p≈${p.toFixed(2)} — <strong>statistically significant</strong>. You are likely generating real alpha.`;
    } else if (p != null && p < 0.10) {
      tone = 'warn';
      verdict = `n=${n} · t=${t?.toFixed(2)} · p≈${p.toFixed(2)} — <strong>borderline</strong>. Suggestive but not conclusive.`;
    } else {
      tone = 'alert';
      verdict = `n=${n} · t=${t?.toFixed(2)} · p≈${p?.toFixed(2)} — <strong>not significant</strong>. Returns indistinguishable from random at this confidence level.`;
    }
    const ci = (lo != null && hi != null) ? ` 95% CI for true alpha: [${lo.toFixed(1)}, ${hi.toFixed(1)}]pp.` : '';
    return { tone, html: verdict + ci };
  }

  function _alphaReadActions(s, rep, positions) {
    const stats = rep?.statistics || {};
    const summary = rep?.summary || {};
    const items = [];

    // Sample size
    if ((stats.n || 0) < 10) {
      items.push(`<strong>Trade more, smaller.</strong> Every closed trade compresses the confidence interval — you need ~${30 - (stats.n || 0)} more to call this real.`);
    }

    // Concentration in closed P&L
    const trades = (rep?.bestTrades || []).concat(rep?.worstTrades || []);
    const seen = new Set();
    const uniq = trades.filter(t => {
      const k = t.id || `${t.ticker}|${t.entryDate}|${t.exitDate}`;
      if (seen.has(k)) return false; seen.add(k); return true;
    });
    if (uniq.length >= 2) {
      const sumA = uniq.reduce((s, t) => s + Math.abs(t.alphaPct || 0), 0);
      const top = [...uniq].sort((a, b) => Math.abs(b.alphaPct || 0) - Math.abs(a.alphaPct || 0))[0];
      const share = sumA > 0 ? Math.abs(top.alphaPct || 0) / sumA : 0;
      if (share > 0.60) {
        items.push(`<strong>Watch ${escapeHtml(top.ticker)}-dependence.</strong> One trade is carrying the alpha story. One bad trade of similar size flips the picture.`);
      }
    }

    // Attribution gap (mostly "manual" sources)
    const manualOnly = uniq.length > 0 && uniq.every(t => (t.sources || []).join(',') === 'manual');
    if (manualOnly) {
      items.push(`<strong>Use the Sniper Board.</strong> All closed trades have source = "manual" — the system can't yet show which signals are paying you. Take Sniper picks via the confirm flow and attribution will start splitting credit.`);
    }

    // Concentration risk in open book (>25% in one position)
    if (positions && s?.totalEquity) {
      const enriched = positions.map(p => ({
        ticker: p.ticker,
        value: (p.currentPrice || p.entryPrice || 0) * (p.shares || 0),
      })).sort((a, b) => b.value - a.value);
      const top = enriched[0];
      if (top) {
        const pct = (top.value / s.totalEquity) * 100;
        if (pct > 25) {
          items.push(`<strong>${escapeHtml(top.ticker)} is ${pct.toFixed(0)}% of equity</strong> — over your 25% concentration rule. Consider trimming.`);
        }
      }
    }

    // Cap-tier skew
    if (positions && positions.length) {
      let small = 0, mega = 0;
      positions.forEach(p => {
        const t = (typeof getCapTier === 'function') ? getCapTier(p.ticker, ACTIVE_DATA) : 'unknown';
        const pnl = p.unrealizedPnl || 0;
        if (t === 'mega' || t === 'large') mega += pnl; else small += pnl;
      });
      if (small > 0 && mega <= 0 && positions.length > 4) {
        items.push(`<strong>Mega-caps are dead weight on alpha.</strong> Small/mid-caps are doing the lifting — matches your scoring's obscurity tilt. Consider whether mega-cap positions still earn their slot.`);
      }
    }

    if (!items.length) {
      items.push(`No flags right now — the system has no immediate complaints. Keep feeding it closed trades to grow the sample.`);
    }
    return `<ol class="ar-actions">${items.map(i => `<li>${i}</li>`).join('')}</ol>`;
  }

  function _alphaReadTldr(s, stats, concentration) {
    if (!s || s.totalEquity == null) return null;
    const ret = s.totalReturnPct || 0;
    const cum = s.cumulativeAlphaPP;
    const n = stats?.n || 0;
    const small = n < 10;
    const dep = concentration ? ` ${concentration.html.replace(/<[^>]+>/g, '').split('.')[0]}.` : '';
    const verdict = (ret >= 0 && cum != null && cum > 0)
      ? `Up money, beating SPY${cum ? ` by ${_fmtPpSigned(cum, 0)}` : ''}.`
      : (ret < 0)
        ? `Down on the period.`
        : `Roughly flat — not yet beating SPY.`;
    const tail = small
      ? ` Statistically can't yet distinguish skill from luck (n=${n}). Keep trading${dep ? ',' : '.'}${dep} Use the Sniper Board so attribution can prove which signals work.`
      : ` Sample is finally large enough to read — see the significance line above.`;
    return verdict + tail;
  }

  function renderAlphaRead() {
    const body = document.getElementById('alpha-read-body');
    const asof = document.getElementById('alpha-read-asof');
    if (!body) return;

    const s = (_sniperReportCache && _sniperReportCache.summary) || _sniperSummaryCache || null;
    const stats = (_sniperReportCache && _sniperReportCache.statistics) || null;
    const positions = _sniperPositionsCache || [];

    if (!s || s.totalEquity == null) {
      body.innerHTML = '<div class="alpha-read-loading">Performance data not loaded yet.</div>';
      return;
    }

    const headline = _alphaReadHeadline(s, stats);
    const tradesHtml = _alphaReadClosedTrades(_sniperReportCache);
    const concentration = _alphaReadConcentration(_sniperReportCache);
    const openBook = _alphaReadOpenBook(positions);
    const sig = _alphaReadSignificance(stats);
    const actions = _alphaReadActions(s, _sniperReportCache, positions);
    const tldr = _alphaReadTldr(s, stats, concentration);

    if (asof) {
      const ts = new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
      asof.textContent = `As of ${ts} · refreshes every page load`;
    }

    body.innerHTML = `
      <div class="ar-headline ar-headline--${headline.tone}">${headline.html}</div>

      ${tradesHtml ? `
        <div class="ar-block">
          <div class="ar-block-title">What the closed trades say <span class="ar-block-note">(n=${stats?.n || 0})</span></div>
          ${tradesHtml}
        </div>
      ` : ''}

      ${concentration ? `
        <div class="ar-block ar-block--${concentration.tone}">
          <div class="ar-block-title">Concentration check</div>
          <div class="ar-block-body">${concentration.html}</div>
        </div>
      ` : ''}

      ${openBook ? `
        <div class="ar-block">
          <div class="ar-block-title">Open book — what's working / what's dragging</div>
          <div class="ar-block-body">${openBook.html}</div>
        </div>
      ` : ''}

      ${sig ? `
        <div class="ar-block ar-block--${sig.tone}">
          <div class="ar-block-title">Significance verdict</div>
          <div class="ar-block-body">${sig.html}</div>
        </div>
      ` : ''}

      <div class="ar-block">
        <div class="ar-block-title">What the numbers say to do</div>
        ${actions}
      </div>

      ${tldr ? `
        <div class="ar-tldr">
          <span class="ar-tldr-label">TL;DR</span>
          <span class="ar-tldr-text">${escapeHtml(tldr)}</span>
        </div>
      ` : ''}
    `;
  }
  window.renderAlphaRead = renderAlphaRead;

  // =============================================
  // ATTRIBUTION LAB — answers "where did alpha actually come from"
  // Reads /api.py/paper/attribution and renders four buckets:
  //   1. By source (per-signal-source, credit-split)
  //   2. Manual vs system-tagged (head-to-head)
  //   3. Single-source vs multi-source (does convergence help?)
  //   4. By cap tier
  // Sample-size flags (good / thin / insufficient) shown inline.
  // =============================================
  let _attribCache = null;
  async function fetchAttribution() {
    try {
      _attribCache = await fetchJSON(`${CGI_BIN}/api.py/paper/attribution`);
    } catch (e) {
      console.warn('Attribution fetch failed', e);
      _attribCache = null;
    }
    renderAttribution();
  }

  function _attribTone(b) {
    // Bullish / bearish / neutral coloring for a row's avg alpha
    const a = b.avgAlpha || 0;
    if (a >= 5)   return 'bull';
    if (a >= 0)   return 'ok';
    if (a >= -5)  return 'bear-soft';
    return 'bear';
  }
  function _attribSampleBadge(q) {
    const label = q === 'good' ? 'good n' : q === 'thin' ? 'thin n' : 'n too small';
    return `<span class="attrib-quality attrib-quality--${q}">${label}</span>`;
  }
  function _attribFmtSigned(v, suffix = '', digits = 1) {
    if (v == null) return '—';
    const sign = v >= 0 ? '+' : '';
    return `${sign}${v.toFixed(digits)}${suffix}`;
  }
  function _attribFmtMoney(v) {
    if (v == null) return '—';
    const sign = v >= 0 ? '+' : '−';
    return `${sign}$${Math.abs(v).toFixed(2)}`;
  }

  function _attribRow(label, b) {
    const tone = _attribTone(b);
    return `
      <tr class="attrib-row attrib-row--${tone}">
        <td class="attrib-key">${escapeHtml(label)}</td>
        <td class="attrib-num">${b.n.toFixed(b.n % 1 ? 1 : 0)}</td>
        <td class="attrib-num">${b.winRate.toFixed(0)}%</td>
        <td class="attrib-num attrib-pnl">${_attribFmtMoney(b.sumPnl)}</td>
        <td class="attrib-num attrib-alpha">${_attribFmtSigned(b.sumAlpha, 'pp')}</td>
        <td class="attrib-num attrib-alpha"><strong>${_attribFmtSigned(b.avgAlpha, 'pp', 2)}</strong></td>
        <td class="attrib-quality-cell">${_attribSampleBadge(b.sampleQuality)}</td>
      </tr>
    `;
  }

  function _attribTable(title, rows, subhead = '') {
    return `
      <div class="attrib-table-wrap">
        <div class="attrib-table-head">
          <h4 class="attrib-table-title">${escapeHtml(title)}</h4>
          ${subhead ? `<span class="attrib-table-sub">${escapeHtml(subhead)}</span>` : ''}
        </div>
        <table class="attrib-table">
          <thead><tr>
            <th>Bucket</th>
            <th class="attrib-num">n</th>
            <th class="attrib-num">WR</th>
            <th class="attrib-num">Σ P&amp;L</th>
            <th class="attrib-num">Σ alpha</th>
            <th class="attrib-num">avg α</th>
            <th>Sample</th>
          </tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    `;
  }

  function renderAttribution() {
    const el = document.getElementById('attrib-body');
    const hint = document.getElementById('attrib-hint');
    if (!el) return;
    const d = _attribCache;
    if (!d) {
      el.innerHTML = '<div class="attrib-loading">No attribution data — need at least one closed trade.</div>';
      if (hint) hint.textContent = '';
      return;
    }
    if (hint) {
      const n = d.totalClosed || 0;
      const stats = d.statistics || {};
      const sigStr = (stats.pApprox != null && n >= 5)
        ? ` · t=${stats.tStat?.toFixed(2)} · p≈${stats.pApprox.toFixed(2)}`
        : '';
      hint.textContent = `${n} closed trade${n === 1 ? '' : 's'}${sigStr}`;
    }

    // 1. Manual vs system-tagged (the most important comparison)
    const so = d.sourceOrigin || {};
    const manualVsSystem = _attribTable(
      'Manual vs system-tagged',
      _attribRow('Manual (gut picks)', so.manual || { n:0, wins:0, winRate:0, sumPnl:0, sumAlpha:0, avgAlpha:0, sampleQuality:'insufficient' }) +
      _attribRow('System-tagged (any signal)', so.systemTagged || { n:0, wins:0, winRate:0, sumPnl:0, sumAlpha:0, avgAlpha:0, sampleQuality:'insufficient' }),
      'If manual outperforms, the system is research-tool, not picker.'
    );

    // 2. Single-source vs multi-source (does convergence actually help?)
    const conv = d.convergence || {};
    const singleVsMulti = _attribTable(
      'Single-source vs multi-source convergence',
      _attribRow('Single source', conv.single || { n:0, wins:0, winRate:0, sumPnl:0, sumAlpha:0, avgAlpha:0, sampleQuality:'insufficient' }) +
      _attribRow('Multi-source (≥2)', conv.multi || { n:0, wins:0, winRate:0, sumPnl:0, sumAlpha:0, avgAlpha:0, sampleQuality:'insufficient' }),
      'Tests the convergence hypothesis. If multi-source ≤ single, convergence is not the edge.'
    );

    // 3. Per signal source
    const bySource = (d.bySource || []).map(b => _attribRow(b.key, b)).join('');
    const sourceTable = _attribTable(
      'Per signal source',
      bySource || `<tr><td colspan="7" class="attrib-empty">No source attribution yet.</td></tr>`,
      'Credit split equally across sources on multi-source trades.'
    );

    // 4. By cap tier
    const byCap = (d.byCap || []).map(b => _attribRow(b.key, b)).join('');
    const capTable = _attribTable(
      'By cap tier',
      byCap || `<tr><td colspan="7" class="attrib-empty">No cap-tier data.</td></tr>`,
      'Higher avg alpha in mid/small confirms the obscurity-tilt thesis.'
    );

    el.innerHTML = `
      <div class="attrib-grid">
        ${manualVsSystem}
        ${singleVsMulti}
        ${sourceTable}
        ${capTable}
      </div>
      <p class="attrib-foot">Attribution is over closed trades only. <strong>Honest caveat:</strong> on small samples (n &lt; 5) these numbers are directional only and cannot reject the null. Phase 2 backtester will replay the historical signal log against price history to expand the sample size dramatically.</p>
    `;
  }
  window.renderAttribution = renderAttribution;

  // =============================================
  // REGIME LAB — backtested trading regimes ranked side-by-side
  // =============================================
  let _regimeLabCache = null;
  let _regimeLabFetching = false;

  async function fetchRegimeLab() {
    if (_regimeLabFetching) return;
    _regimeLabFetching = true;
    try {
      _regimeLabCache = await fetchJSON(`${CGI_BIN}/api.py/regimes/compare`);
    } catch (e) {
      console.warn('Regime Lab fetch failed', e);
      _regimeLabCache = { error: String(e) };
    } finally {
      _regimeLabFetching = false;
    }
    renderRegimeLab();
  }

  function _regimeVerdictTone(v) {
    return v === 'significant' ? 'good'
         : v === 'borderline' ? 'warn'
         : v === 'not significant' ? 'bad'
         : 'thin';
  }
  function _regimeVerdictLabel(v) {
    return v === 'significant' ? '✓ significant'
         : v === 'borderline' ? '~ borderline'
         : v === 'not significant' ? '✗ not significant'
         : `~ n too small`;
  }

  function _regimeCard(r, isWinner) {
    if (r.error) {
      return `<div class="regime-card regime-card--error"><div class="regime-card-head"><strong>${escapeHtml(r.regimeId)}</strong></div><div class="regime-card-error">Error: ${escapeHtml(r.error)}</div></div>`;
    }
    const s   = r.summary || {};
    const sig = r.significance || {};
    const verdictTone = _regimeVerdictTone(sig.verdict);
    const verdictLbl  = _regimeVerdictLabel(sig.verdict);
    const sharpeWarn  = s.sharpeCaveat === 'clustered_exits';
    const alphaCls    = (s.avgAlphaPp || 0) > 0 ? 'bull' : 'bear';
    const sharpeCls   = (s.sharpe || 0) >= 1.5 ? 'bull' : (s.sharpe || 0) >= 0.5 ? 'ok' : 'bear';

    return `
      <div class="regime-card ${isWinner ? 'regime-card--winner' : ''} regime-card--${verdictTone}">
        <div class="regime-card-head">
          <span class="regime-rank">#${r.rank}</span>
          <div class="regime-id">
            <strong>${escapeHtml(r.regimeName || r.regimeId)}</strong>
            ${isWinner ? '<span class="regime-winner-badge">winner</span>' : ''}
          </div>
          <span class="regime-verdict regime-verdict--${verdictTone}">${verdictLbl}</span>
        </div>
        <p class="regime-hypothesis">${escapeHtml(r.hypothesis || '')}</p>
        <div class="regime-stats">
          <div class="regime-stat"><div class="regime-stat-l">Trades</div><div class="regime-stat-v">${s.nTrades || 0}</div></div>
          <div class="regime-stat"><div class="regime-stat-l">Win rate</div><div class="regime-stat-v">${s.winRate}%</div></div>
          <div class="regime-stat"><div class="regime-stat-l">Avg α</div><div class="regime-stat-v ${alphaCls}">${s.avgAlphaPp >= 0 ? '+' : ''}${s.avgAlphaPp}pp</div></div>
          <div class="regime-stat"><div class="regime-stat-l">Cum α</div><div class="regime-stat-v ${alphaCls}">${s.cumulativeAlphaPp >= 0 ? '+' : ''}${s.cumulativeAlphaPp}pp</div></div>
          <div class="regime-stat"><div class="regime-stat-l">Sharpe ${sharpeWarn ? '⚠' : ''}</div><div class="regime-stat-v ${sharpeCls}" title="${sharpeWarn ? 'Clustered exits — returns hit the same TP cap. Sharpe is artificial.' : ''}">${s.sharpe}</div></div>
          <div class="regime-stat"><div class="regime-stat-l">Max DD</div><div class="regime-stat-v">${s.maxDrawdownPct}%</div></div>
          <div class="regime-stat"><div class="regime-stat-l">Final ret.</div><div class="regime-stat-v ${(s.finalReturnPct||0)>=0?'bull':'bear'}">${s.finalReturnPct >= 0 ? '+' : ''}${s.finalReturnPct}%</div></div>
          <div class="regime-stat"><div class="regime-stat-l">Avg hold</div><div class="regime-stat-v">${s.avgDaysHeld}d</div></div>
        </div>
        <div class="regime-sig">
          n=${sig.n || 0} · t=${sig.tStat}${sig.pApprox != null ? ` · p≈${sig.pApprox.toFixed(3)}` : ''}${sig.ci95Lo != null ? ` · 95% CI [${sig.ci95Lo}, ${sig.ci95Hi}]pp` : ''}
        </div>
        ${sharpeWarn ? '<div class="regime-caveat">⚠ Clustered exits — most trades hit the take-profit cap. Sharpe is a backtest artifact, not real edge.</div>' : ''}
      </div>
    `;
  }

  function renderRegimeLab() {
    const el = document.getElementById('regime-lab-body');
    const hint = document.getElementById('regime-lab-hint');
    if (!el) return;
    const d = _regimeLabCache;
    if (!d) {
      el.innerHTML = '<div class="regime-lab-loading">Loading…</div>';
      return;
    }
    if (d.error) {
      el.innerHTML = `<div class="regime-lab-error">Backtest failed: ${escapeHtml(d.error)}</div>`;
      return;
    }
    const winnerId = d.winnerId;
    if (hint) {
      const real = (d.regimes || []).filter(r => !r.error && (r.summary?.nTrades || 0) > 0).length;
      hint.textContent = `${real}/${d.count} regimes returned trades · winner: ${winnerId || '—'}`;
    }
    const cards = (d.regimes || []).map(r => _regimeCard(r, r.regimeId === winnerId)).join('');
    el.innerHTML = `<div class="regime-lab-grid">${cards}</div>
      <p class="regime-lab-foot">Each regime replayed against the historical signal log (${1253} signals) and cached price history. <strong>Caveat:</strong> the backtest simplifies real-world frictions — no slippage, no liquidity constraint, no impact cost. Verdicts marked "clustered exits" mean every trade hit the same take-profit; the Sharpe is artificial. Use this to rank hypotheses, not to set targets.</p>`;
  }
  window.renderRegimeLab = renderRegimeLab;

  // =============================================
  // REGIME RUNNER UI — live automated paper trader status + head-to-head
  // =============================================
  let _regimeRunnerCache = null;
  let _regimeRunnerLog = null;
  let _regimeRunnerTrades = null;
  let _regimeRunnerSpy = null;
  let _regimeSourceStats = null;   // backtest WR/alpha per source — fallback for empty live books
  let _regimeConcentration = null; // portfolio-level ticker concentration across all regimes
  let _regimeSniper = null;        // live sniper detector status + standing placebo audit
  let _showAutopilotPositions = false;
  let _ledgerFilter = 'all';   // 'all' | 'closed' | 'open' | regimeId
  let _ledgerLimit = 25;
  let _apSignalFilter = null;  // null or a signal key like 'insider' — filters curve, hero, ledger
  async function fetchRegimeRunner() {
    try {
      const [status, log, trades, spy, sourceStats, concentration, sniper] = await Promise.all([
        fetchJSON(`${CGI_BIN}/api.py/regimes/runner/status-all`),
        fetchJSON(`${CGI_BIN}/api.py/regimes/runner/log?limit=12`).catch(() => null),
        fetchJSON(`${CGI_BIN}/api.py/regimes/runner/trades-all?limit=200`).catch(() => null),
        fetchJSON(`${CGI_BIN}/api.py/prices/SPY?days=30`).catch(() => null),
        // Backtest WR per source — slow-ish, fail silently if it times out
        _regimeSourceStats ? Promise.resolve(_regimeSourceStats) : fetchJSON(`${CGI_BIN}/api.py/regimes/signal-source-stats`).catch(() => null),
        fetchJSON(`${CGI_BIN}/api.py/regimes/concentration`).catch(() => null),
        fetchJSON(`${CGI_BIN}/api.py/regimes/sniper-status`).catch(() => null),
      ]);
      _regimeRunnerCache = status;
      _regimeRunnerLog = log;
      _regimeRunnerTrades = trades;
      _regimeRunnerSpy = spy;
      if (sourceStats && sourceStats.sources) _regimeSourceStats = sourceStats;
      _regimeConcentration = concentration;
      _regimeSniper = sniper;
    } catch (e) {
      console.warn('Regime runner fetch failed', e);
      _regimeRunnerCache = { error: String(e) };
    }
    renderRegimeRunner();
    try { renderStrategyPivot(); } catch (_) {}
    try { renderSmartMoney(); } catch (_) {}
  }

  // ===== STRATEGY PIVOT BANNER =====
  // The strategy moved from equity stock-picking to prediction-market expression.
  // This banner reframes the landing view: signals are the engine (kept), equity
  // execution is paused, PM desks are the experimental expression layer. It reuses
  // the autopilot cache for equity status and pulls PM book + backtest status once.
  let _pmStatusCache = null, _pmBacktestCache = null;
  async function renderStrategyPivot() {
    const el = document.getElementById('strategy-pivot-inner');
    if (!el) return;
    const d = _regimeRunnerCache || {};
    const regimes = d.regimes || [];
    const haltedCount = regimes.filter(r => r.halt).length;
    const eqEquity = (d.aggregate || {}).totalEquity || 0;
    const eqPaused = haltedCount > 0 || !(d.state && d.state.running);
    if (_pmStatusCache === null) { try { _pmStatusCache = await fetchJSON(`${CGI_BIN}/api.py/pm/books/status-all`); } catch (_) {} }
    if (_pmBacktestCache === null) { try { _pmBacktestCache = await fetchJSON(`${CGI_BIN}/api.py/pm/backtest`); } catch (_) {} }
    const pmAgg = (_pmStatusCache || {}).aggregate || {};
    const bt = _pmBacktestCache || {};
    let verdict;
    if (bt && !bt.notRun && bt.structural) {
      const a = bt.structural || {};
      verdict = `Backtest on real Polymarket history: <b>A structural — measured</b> (edge on ~${a.mispricedDayPct ?? '—'}% of days, ~${a.avgEpisodeDays ?? '—'}d life). <b>B merger-arb</b> and <b>C lead-lag — not yet testable</b>: the signal themes (nuclear, biotech, chips, defense) and the liquid PM contracts (Fed, elections) don't overlap.`;
    } else {
      verdict = `Run the backtest in the PM Desks tab to validate the expression layer on real Polymarket history.`;
    }
    el.innerHTML = `
      <div class="sp-head">
        <div class="sp-headtext">
          <div class="sp-kicker">Strategy</div>
          <div class="sp-title">Signal Convergence <span class="sp-arrow">&rarr;</span> Prediction-Market Expression</div>
          <div class="sp-sub">Equity stock-picking is paused. The convergence signal engine below now routes to prediction-market desks, not stock buys.</div>
        </div>
        <button class="sp-cta" id="sp-open-alpha" type="button">Open PM Desks &rarr;</button>
      </div>
      <div class="sp-tiles">
        <div class="sp-tile paused"><div class="sp-tile-l">Equity execution</div><div class="sp-tile-v">${eqPaused ? 'Paused' : 'Running'}</div><div class="sp-tile-s">${haltedCount} books halted${eqEquity ? ` &middot; $${Math.round(eqEquity).toLocaleString()} frozen` : ''}</div></div>
        <div class="sp-tile live"><div class="sp-tile-l">Signal engine</div><div class="sp-tile-v">Live</div><div class="sp-tile-s">12 sources, the durable asset</div></div>
        <div class="sp-tile exp"><div class="sp-tile-l">PM expression</div><div class="sp-tile-v">Experimental</div><div class="sp-tile-s">${pmAgg.books || 2} paper books &middot; $${Math.round(pmAgg.capital || 20000).toLocaleString()}</div></div>
      </div>
      <div class="sp-verdict">${verdict}</div>`;
    const btn = document.getElementById('sp-open-alpha');
    if (btn) btn.onclick = () => document.querySelector('[data-view="alpha-edge"]')?.click();
  }

  // ===== SMART MONEY vs. THE PREDICTION MARKET (product centerpiece) =====
  let _smartMoneyCache = null;
  async function renderSmartMoney() {
    const grid = document.getElementById('smartmoney-grid');
    const metaEl = document.getElementById('smartmoney-meta');
    if (!grid) return;
    if (_smartMoneyCache === null) {
      try { _smartMoneyCache = await fetchJSON(`${CGI_BIN}/api.py/policy-edge?limit=18`); } catch (_) {}
    }
    const d = _smartMoneyCache;
    if (!d || !d.cards || !d.cards.length) {
      grid.innerHTML = '<div class="pm-loading">No liquid policy markets matched right now.</div>';
      return;
    }
    if (metaEl && d.meta) {
      const bt = Object.entries(d.meta.byTheme || {}).map(([k, v]) => `${v} ${k.split(' ')[0].toLowerCase()}`).join(' · ');
      metaEl.innerHTML = `${d.meta.matched} markets · ${bt}${d.meta.congress_live ? '' : ' · congressional feed offline'}`;
    }
    const themeCls = { 'Geopolitics / Defense': 'def', 'Crypto': 'crypto', 'Fed / Rates': 'fed', 'Tariffs / Trade': 'trade', 'Tech / Antitrust': 'tech', 'Cannabis': 'cannabis', 'Energy / Nuclear': 'energy' };
    grid.innerHTML = d.cards.map(c => {
      const sig = c.signal || {};
      const chips = (sig.items || []).slice(0, 4).map(i =>
        `<span class="sm-tik ${i.direction === 'bearish' ? 'bear' : 'bull'}" title="score ${i.score} · ${(i.sources || []).join(', ')}">${escapeHtml(i.ticker)} <b>${(+i.score).toFixed(0)}</b></span>`).join('');
      const comms = (c.committees || []).slice(0, 3).map(x => `<span class="sm-comm">${escapeHtml(x)}</span>`).join('');
      const vol = c.volume >= 1e6 ? `$${(c.volume / 1e6).toFixed(0)}M` : `$${Math.round(c.volume / 1e3)}k`;
      const stateLabel = sig.count ? (sig.netLean === 'bullish' ? 'accumulating' : sig.netLean === 'bearish' ? 'distributing' : 'mixed') : 'quiet';
      const stateCls = sig.netLean === 'bullish' ? 'bull' : (sig.netLean === 'bearish' ? 'bear' : 'mid');
      return `<div class="sm-card edge-${c.edge || 'quiet'}">
        <div class="sm-card-top">
          <span class="sm-badge t-${themeCls[c.themeLabel] || 'def'}">${escapeHtml(c.themeLabel)}</span>
          <span class="sm-vol">${vol} vol</span>
        </div>
        <div class="sm-q">${escapeHtml(c.question)}</div>
        <div class="sm-odds-row">
          <div class="sm-odds"><div class="sm-odds-n">${c.yesPct}%</div><div class="sm-odds-l">crowd</div></div>
          <div class="sm-expr">
            <div class="sm-expr-l">Equity expression: <b>${escapeHtml((c.sectors || [])[0] || '')}</b> <span class="sm-state ${stateCls}">smart money ${stateLabel}</span></div>
            <div class="sm-tiks">${chips || '<span class="sm-quiet">no active convergence signals</span>'}</div>
          </div>
        </div>
        ${comms ? `<div class="sm-comms"><span class="sm-comms-l">Jurisdiction</span>${comms}</div>` : ''}
        <div class="sm-tell">${escapeHtml(c.tell)}</div>
      </div>`;
    }).join('');
  }

  async function _triggerRegimeCycle(kind) {
    const path = kind === 'entry' ? 'regimes/runner/trigger-entry' : 'regimes/runner/trigger-exit';
    try {
      const res = await fetchJSON(`${CGI_BIN}/api.py/${path}`);
      // Multi-regime trigger returns {multi:true, results:{...}}; single returns the raw cycle
      let msg;
      if (res && res.multi && res.results) {
        const sums = Object.entries(res.results).map(([rid, r]) => {
          const count = kind === 'entry' ? (r.opened || []).length : (r.closed || []).length;
          return `${rid}:${count}`;
        }).join(' · ');
        msg = `${kind === 'entry' ? 'Entry' : 'Exit'} cycle fired across ${Object.keys(res.results).length} regimes — ${sums}`;
      } else {
        msg = kind === 'entry'
          ? `Entry cycle: ${(res.opened || []).length} opened · ${(res.skipped || []).length} skipped`
          : `Exit cycle: ${(res.closed || []).length} closed · ${res.stillOpen || 0} still open`;
      }
      if (typeof showToast === 'function') showToast(msg, 'success');
      else alert(msg);
      fetchRegimeRunner();
    } catch (e) {
      if (typeof showToast === 'function') showToast(`Trigger failed: ${e}`, 'error');
    }
  }

  function _fmtEtTime(iso) {
    if (!iso) return '—';
    try {
      const d = new Date(iso);
      return d.toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit' });
    } catch (e) { return iso; }
  }
  function _fmtEtDateTime(iso) {
    if (!iso) return '—';
    try {
      const d = new Date(iso);
      return d.toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    } catch (e) { return iso; }
  }

  // Toggle theme — also used by the prominent Autopilot toggle. Persists to localStorage.
  function _toggleAutopilotTheme() {
    const root = document.documentElement;
    const cur = root.getAttribute('data-theme') || 'light';
    const next = cur === 'dark' ? 'light' : 'dark';
    root.setAttribute('data-theme', next);
    try { localStorage.setItem('theme', next); } catch (_) {}
    renderRegimeRunner();   // re-render to flip toggle icon
  }
  // Hydrate theme from localStorage on load (overrides HTML default if user has a preference)
  (function _initTheme() {
    try {
      const saved = localStorage.getItem('theme');
      if (saved === 'dark' || saved === 'light') {
        document.documentElement.setAttribute('data-theme', saved);
      }
    } catch (_) {}
  })();

  // Map a log entry to a one-line human-readable event
  function _fmtLogEntry(e) {
    const ts = _fmtEtDateTime(e.ts);
    const rid = e.regime ? ` ${e.regime.replace('smart-money-convergence','SMC').replace('ultra-fresh','Ultra').replace('activist-13d','Activist').replace('anomaly-edge','Anomaly').replace('mid-cap-only','Mid-cap')}` : '';
    const a = e.action;
    if (a === 'entry-cycle') {
      const opened = e.opened || 0;
      if (opened === 0) return null;  // skip empty entry cycles too
      return `<strong>${ts}</strong> · Entry${rid}: opened ${opened}, skipped ${e.skipped || 0}`;
    }
    if (a === 'exit-cycle') return `<strong>${ts}</strong> · Exit${rid}: closed ${e.closed || 0}, ${e.stillOpen || 0} still holding`;
    if (a === 'auto-halt') return `<strong>${ts}</strong> · ⛔ <span style="color:#b91c1c">AUTO-HALT${rid}</span>: ${e.reason || ''}`;
    if (a && a.startsWith('manual')) return `<strong>${ts}</strong> · 👤 ${a.replace('manual-','')}${rid}`;
    return `<strong>${ts}</strong> · ${a}${rid}`;
  }

  function renderRegimeRunner() {
    const el = document.getElementById('regime-runner-body');
    if (!el) return;
    const d = _regimeRunnerCache;
    if (!d) {
      el.innerHTML = '<div class="autopilot-loading">Connecting to autopilot…</div>';
      return;
    }
    if (d.error) {
      el.innerHTML = `<div class="autopilot-error">Autopilot unreachable: ${escapeHtml(d.error)}</div>`;
      return;
    }

    const st = d.state || {};
    const agg = d.aggregate || { capital: 0, totalEquity: 0, totalReturnPct: 0, regimes: 0 };
    const regimes = (d.regimes && d.regimes.length) ? d.regimes : (d.regimeId ? [{ regimeId: d.regimeId, regimeName: d.regimeName, book: d.book || {}, positions: d.positions || [], halt: d.halt }] : []);
    const totalOpen = regimes.reduce((s, r) => s + ((r.book || {}).openPositions || 0), 0);
    const totalClosed = regimes.reduce((s, r) => s + ((r.book || {}).closedTrades || 0), 0);

    // ===== BLOCK 1: STATUS HEADER =====
    const anyHalt = regimes.find(r => r.halt);
    const aggRet = agg.totalReturnPct || 0;
    const aggCls = aggRet >= 0 ? 'bull' : 'bear';
    const statusLabel = anyHalt ? `${regimes.filter(r=>r.halt).length} HALTED` : (st.running ? 'RUNNING' : 'STOPPED');
    const statusTone  = anyHalt ? 'halted' : (st.running ? 'running' : 'stopped');
    const curTheme = document.documentElement.getAttribute('data-theme') || 'light';
    const themeIcon = curTheme === 'dark' ? '☀' : '☾';

    // ===== BLOCK 2: WHAT'S HAPPENED — timeline from runner log =====
    const logEntries = ((_regimeRunnerLog && _regimeRunnerLog.entries) || [])
      .map(_fmtLogEntry).filter(Boolean).slice(0, 6);
    const timelineHtml = logEntries.length
      ? `<ul class="ap-timeline">${logEntries.map(line => `<li>${line}</li>`).join('')}</ul>`
      : `<div class="ap-timeline-empty">No cycles yet. First entry at <strong>${_fmtEtDateTime(st.nextEntryRun)}</strong>.</div>`;

    // ===== BLOCK 3: RESULTS TABLE =====
    const resultsRows = regimes.map(r => {
      const b = r.book || {};
      const ret = b.totalReturnPct || 0;
      const cls = ret >= 0 ? 'bull' : 'bear';
      const halted = !!r.halt;
      const alpha = b.cumulativeAlphaPp || 0;
      const aCls = alpha >= 0 ? 'bull' : 'bear';
      // Validation badge — driven by walk-forward out-of-sample test + placebo control:
      //   validated  → edge holds up out-of-sample (green ✓)
      //   weak       → positive OOS but most edge didn't survive (amber ~)
      //   untestable → too few trades to split for walk-forward (grey)
      //   overfit    → edge VANISHED out-of-sample (red ✗) — demoted, no new positions
      //   hypothesis → failed placebo + untestable (red ⚠) — demoted
      const vstatus = r.validationStatus || (r.dataSupported ? 'validated' : 'heuristic');
      const wf = r.walkForward || {};
      const mode = r.tradingMode || 'live';
      const wfTip = wf.outOfSampleAlpha != null
        ? ` · walk-forward: in-sample ${wf.inSampleAlpha?.toFixed(1)}pp → out-of-sample ${wf.outOfSampleAlpha?.toFixed(1)}pp (retained ${wf.retentionPct != null ? wf.retentionPct + '%' : '?'})`
        : '';
      const VBADGE = {
        validated:  ['ap-audit-badge--data', '✓ VALIDATED'],
        weak:       ['ap-audit-badge--weak', '~ WEAK OOS'],
        untestable: ['ap-audit-badge--heur', '◯ small-n'],
        overfit:    ['ap-audit-badge--overfit', '✗ OVERFIT'],
        hypothesis: ['ap-audit-badge--hypo', '⚠ HYPOTHESIS'],
        heuristic:  ['ap-audit-badge--heur', '◯ heuristic'],
        audited:    ['ap-audit-badge--data', '✓ AUDITED'],
      };
      const [vcls, vlabel] = VBADGE[vstatus] || VBADGE.heuristic;
      const modeTag = mode === 'demoted' ? '<span class="ap-mode-tag ap-mode-tag--demoted" title="Demoted — no new positions, existing close normally">⏸ demoted</span>'
                    : mode === 'probation' ? '<span class="ap-mode-tag ap-mode-tag--probation" title="On probation — trades at half conviction, watched closely">½ probation</span>'
                    : '';
      const auditBadge = `<span class="ap-audit-badge ${vcls}" title="${escapeHtml((r.validationNote || '') + wfTip)}">${vlabel}</span>${modeTag}`;
      return `
        <tr class="${halted ? 'ap-row--halted' : ''}">
          <td class="ap-row-name"><strong>${escapeHtml((r.regimeName || r.regimeId).replace('Smart-money convergence','Smart-money').replace('Ultra-fresh signals','Ultra-fresh').replace('Activist 13D filing','Activist 13D').replace('Forensic anomaly only','Anomaly').replace('Mid-cap only convergence','Mid-cap only'))}</strong>${auditBadge}${halted ? '<span class="ap-row-halt">HALTED</span>' : ''}</td>
          <td class="ap-row-num ${cls}">${ret >= 0 ? '+' : ''}${ret.toFixed(2)}%</td>
          <td class="ap-row-num">${b.openPositions || 0}</td>
          <td class="ap-row-num">${b.closedTrades || 0}</td>
          <td class="ap-row-num ${b.winRate >= 50 ? 'bull' : (b.closedTrades > 0 ? 'bear' : '')}">${b.closedTrades > 0 ? (b.winRate || 0).toFixed(0) + '%' : '—'}</td>
          <td class="ap-row-num ${aCls}">${b.closedTrades > 0 ? (alpha >= 0 ? '+' : '') + alpha.toFixed(1) + 'pp' : '—'}</td>
          <td class="ap-row-num ap-row-expected">${(() => {
            const ea = r.expectedAlpha;
            if (!ea || ea.ciHalfWidth == null) return '<span class="ap-exp-na">—</span>';
            const pp = ea.probPositive != null ? ea.probPositive : null;
            // Color by how credible: P(α>0) >= 0.95 strong, >= 0.85 ok, else uncertain
            const credCls = pp == null ? '' : (pp >= 0.95 ? 'ap-exp--strong' : pp >= 0.85 ? 'ap-exp--ok' : 'ap-exp--weak');
            const sign = ea.shrunkMean >= 0 ? '+' : '';
            return `<span class="ap-exp ${credCls}" title="Bayesian posterior on backtest alpha (shrunk toward 0 for small n). 90% CI [${ea.ci90Lo}, ${ea.ci90Hi}]. P(true α>0)=${pp != null ? (pp*100).toFixed(0)+'%' : '?'}. Raw mean ${ea.rawMean}pp on n=${ea.n}.">${sign}${ea.shrunkMean.toFixed(1)} <span class="ap-exp-ci">± ${ea.ciHalfWidth.toFixed(1)}</span>${pp != null ? `<span class="ap-exp-prob">${(pp*100).toFixed(0)}%</span>` : ''}</span>`;
          })()}</td>
        </tr>
      `;
    }).join('');

    // ===== PERFORMANCE BLOCK — alpha vs SPY hero + dual curve + signal attribution + strategy sparklines =====
    window._apPerfCurve = null;  // populated below for hover
    const perfHtml = (() => {
      const allTrades = (_regimeRunnerTrades && _regimeRunnerTrades.trades) || [];
      // Signal filter: if set, only count trades that include this signal in sources[].
      // Special case: 'chicanery' matches any sub-tag starting with 'chicanery:' (power_triangle, spousal_conflict, …).
      const sigFilter = _apSignalFilter;
      const matchesSig = (t) => {
        const srcs = t.sources || [];
        if (sigFilter === 'chicanery') return srcs.some(s => (s || '').toLowerCase().startsWith('chicanery:'));
        return srcs.includes(sigFilter);
      };
      const trades = sigFilter ? allTrades.filter(matchesSig) : allTrades;
      const closed = trades.filter(t => t.kind === 'closed' && t.exitDate);
      const startCapital = (agg.capital || 50000);
      // When a filter is active, derive "currentEquity" from the filtered trades only
      const filteredPnl = trades.reduce((s, t) => s + (t.pnl || 0), 0);
      const currentEquity = sigFilter ? (startCapital + filteredPnl) : (agg.totalEquity || startCapital);
      const portRet = startCapital ? (currentEquity - startCapital) / startCapital * 100 : 0;

      // === Build equity curve points per exit date ===
      const byDate = {};
      closed.forEach(t => {
        const k = t.exitDate;
        byDate[k] = (byDate[k] || 0) + (t.pnl || 0);
      });
      const dates = Object.keys(byDate).sort();
      const portPoints = [{ date: dates[0] || '', value: startCapital }];
      let running = startCapital;
      dates.forEach(d => { running += byDate[d]; portPoints.push({ date: d, value: running }); });
      if (portPoints.length < 2) portPoints.push({ date: '', value: currentEquity });

      // === Build SPY-equivalent curve on the same dates ===
      const spyHist = (_regimeRunnerSpy && _regimeRunnerSpy.history) || [];
      const spyByDate = {};
      spyHist.forEach(b => { spyByDate[b.date] = b.close; });
      const spyStartClose = spyHist.length ? spyHist[0].close : null;
      const spyLastClose  = spyHist.length ? spyHist[spyHist.length - 1].close : null;
      const spyRet = (spyStartClose && spyLastClose) ? ((spyLastClose - spyStartClose) / spyStartClose * 100) : 0;
      const alphaPp = portRet - spyRet;

      // SPY points lined up to portPoints' dates (fallback to nearest)
      const spyPoints = portPoints.map((p, i) => {
        if (i === 0) return { date: p.date, value: startCapital };
        let close = spyByDate[p.date];
        if (!close && spyHist.length) {
          // nearest <= date, else first
          const earlier = spyHist.filter(b => b.date <= p.date).pop();
          close = earlier ? earlier.close : spyHist[0].close;
        }
        if (!close || !spyStartClose) return { date: p.date, value: startCapital };
        return { date: p.date, value: startCapital * (close / spyStartClose) };
      });

      // === SVG dual curve ===
      const W = 360, H = 130, PAD_X = 8, PAD_T = 8, PAD_B = 8;
      const allYs = [...portPoints.map(p => p.value), ...spyPoints.map(p => p.value), startCapital];
      const yMin = Math.min(...allYs);
      const yMax = Math.max(...allYs);
      const yRange = (yMax - yMin) || 1;
      const n = portPoints.length;
      const xStep = (W - PAD_X * 2) / Math.max(1, n - 1);
      const mkPath = (pts) => pts.map((p, i) => {
        const x = PAD_X + i * xStep;
        const y = (H - PAD_B) - ((p.value - yMin) / yRange) * (H - PAD_T - PAD_B);
        return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
      }).join(' ');
      const portPath = mkPath(portPoints);
      const spyPath  = mkPath(spyPoints);
      const lastX = PAD_X + (n - 1) * xStep;
      const lastPortY = (H - PAD_B) - ((portPoints[n-1].value - yMin) / yRange) * (H - PAD_T - PAD_B);
      const lastSpyY  = (H - PAD_B) - ((spyPoints[n-1].value  - yMin) / yRange) * (H - PAD_T - PAD_B);
      const baselineY = (H - PAD_B) - ((startCapital - yMin) / yRange) * (H - PAD_T - PAD_B);

      // Stash curve data for the hover tooltip handler
      window._apPerfCurve = {
        W, H, PAD_X, PAD_T, PAD_B, xStep, yMin, yRange, n, startCapital,
        portPoints, spyPoints,
      };

      // === Drawdown band: shade region beneath running-peak === (Tufte + Quant requested)
      let maxDD = 0;
      let peak = portPoints[0].value;
      const peakY = portPoints.map((p) => {
        peak = Math.max(peak, p.value);
        const dd = ((p.value - peak) / peak) * 100;
        if (dd < maxDD) maxDD = dd;
        return peak;
      });
      const drawdownBand = (() => {
        if (portPoints.length < 2 || maxDD >= -0.01) return '';
        // Build a polygon: top = peak line, bottom = port line — gives the underwater area.
        const fwd = portPoints.map((p, i) => {
          const x = PAD_X + i * xStep;
          const y = (H - PAD_B) - ((peakY[i] - yMin) / yRange) * (H - PAD_T - PAD_B);
          return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
        }).join(' ');
        const bwd = portPoints.slice().reverse().map((p, k) => {
          const i = portPoints.length - 1 - k;
          const x = PAD_X + i * xStep;
          const y = (H - PAD_B) - ((p.value - yMin) / yRange) * (H - PAD_T - PAD_B);
          return `L${x.toFixed(1)},${y.toFixed(1)}`;
        }).join(' ');
        return `<path d="${fwd} ${bwd} Z" fill="rgba(220,38,38,0.10)" stroke="none" />`;
      })();

      // Alpha-shaded region between port and spy (only where port > spy = positive alpha)
      const alphaShade = (() => {
        // Build a polygon: top = max(port, spy), bottom = min(port, spy), color by which is on top.
        // Simpler: render two filled regions, one for outperformance (green), one for underperformance (red).
        const segs = portPoints.map((p, i) => {
          const x = PAD_X + i * xStep;
          const py = (H - PAD_B) - ((p.value - yMin) / yRange) * (H - PAD_T - PAD_B);
          const sy = (H - PAD_B) - ((spyPoints[i].value - yMin) / yRange) * (H - PAD_T - PAD_B);
          return { x, py, sy };
        });
        // Path going forward along port, then back along spy reversed
        const fwd = segs.map((s, i) => `${i === 0 ? 'M' : 'L'}${s.x.toFixed(1)},${s.py.toFixed(1)}`).join(' ');
        const bwd = segs.slice().reverse().map(s => `L${s.x.toFixed(1)},${s.sy.toFixed(1)}`).join(' ');
        const isPositive = alphaPp >= 0;
        const fillColor = isPositive ? 'rgba(34,197,94,0.14)' : 'rgba(220,38,38,0.12)';
        return `<path d="${fwd} ${bwd} Z" fill="${fillColor}" />`;
      })();

      const isAlphaUp = alphaPp >= 0;
      const portColor = portRet >= 0 ? '#16a34a' : '#dc2626';
      const spyColor  = 'rgba(99,102,241,0.55)';

      // === Stat tiles ===
      const bestT  = closed.reduce((a, b) => (b.pnl || 0) > (a.pnl || -Infinity) ? b : a, { pnl: -Infinity });
      const worstT = closed.reduce((a, b) => (b.pnl || 0) < (a.pnl || Infinity) ? b : a, { pnl: Infinity });
      const wins = closed.filter(t => (t.pnl || 0) > 0).length;
      const winRate = closed.length ? Math.round((wins / closed.length) * 100) : 0;
      const bestStr  = bestT.pnl  > -Infinity ? `${escapeHtml(bestT.ticker  || '')} ${bestT.returnPct  >= 0 ? '+' : ''}${(bestT.returnPct  || 0).toFixed(1)}%` : '—';
      const worstStr = worstT.pnl <  Infinity ? `${escapeHtml(worstT.ticker || '')} ${(worstT.returnPct || 0).toFixed(1)}%` : '—';

      // === Signal P&L attribution ===
      const signalPnl = {};
      closed.forEach(t => {
        (t.sources || []).forEach(s => { signalPnl[s] = (signalPnl[s] || 0) + (t.pnl || 0); });
      });
      const sigRows = Object.entries(signalPnl)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 6);
      const sigMax = Math.max(1, ...sigRows.map(r => Math.abs(r[1])));
      const sigLabel = (s) => ({
        insider: 'Insider buys',
        congress: 'Congress trades',
        institutional: '13F flows',
        political: 'Political bets',
        edgar: 'EDGAR filings',
        activist: 'Activist 13D',
        short_interest: 'Short squeezes',
        uoa: 'Unusual options',
        supply_chain: 'Supply chain',
        social_velocity: 'Social velocity',
        prediction: 'Prediction model',
      }[s] || s);
      const sigHtml = sigRows.map(([s, pnl]) => {
        const pct = (Math.abs(pnl) / sigMax) * 100;
        const cls = pnl >= 0 ? 'pos' : 'neg';
        const valCls = pnl >= 0 ? 'bull' : 'bear';
        return `
          <div class="ap-perf-sig-row">
            <div class="ap-perf-sig-name">${escapeHtml(sigLabel(s))}</div>
            <div class="ap-perf-sig-track"><div class="ap-perf-sig-fill ap-perf-sig-fill--${cls}" style="width:${pct.toFixed(1)}%"></div></div>
            <div class="ap-perf-sig-val ${valCls}">${pnl >= 0 ? '+' : '−'}$${Math.abs(pnl).toFixed(0)}</div>
          </div>`;
      }).join('');

      // === Per-strategy mini sparklines ===
      const strategyData = regimes.map(r => {
        const stratClosed = closed.filter(t => t.regimeId === r.regimeId);
        const stratByDate = {};
        stratClosed.forEach(t => { stratByDate[t.exitDate] = (stratByDate[t.exitDate] || 0) + (t.pnl || 0); });
        const sDates = Object.keys(stratByDate).sort();
        const startEq = 10000;  // each regime has $10K isolated book
        const pts = [{ date: sDates[0] || '', value: startEq }];
        let rr = startEq;
        sDates.forEach(d => { rr += stratByDate[d]; pts.push({ date: d, value: rr }); });
        if (pts.length < 2) pts.push({ date: '', value: ((r.book || {}).totalEquity || startEq) });
        return {
          id: r.regimeId,
          name: (r.regimeName || r.regimeId).replace('Smart-money convergence','Smart-money').replace('Ultra-fresh signals','Ultra-fresh').replace('Activist 13D filing','Activist 13D').replace('Forensic anomaly only','Anomaly').replace('Mid-cap only convergence','Mid-cap'),
          ret: ((r.book || {}).totalReturnPct || 0),
          closedN: ((r.book || {}).closedTrades || 0),
          openN:   ((r.book || {}).openPositions || (r.positions || []).length || 0),
          points: pts,
        };
      }).sort((a, b) => b.ret - a.ret);

      const sparkW = 80, sparkH = 28;
      const stratCards = strategyData.map(s => {
        const ys = s.points.map(p => p.value);
        const mn = Math.min(...ys);
        const mx = Math.max(...ys);
        const rng = (mx - mn) || 1;
        const xs = (s.points.length - 1) || 1;
        const path = s.points.map((p, i) => {
          const x = (i / xs) * sparkW;
          const y = sparkH - ((p.value - mn) / rng) * sparkH;
          return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
        }).join(' ');
        const cls = s.ret >= 0 ? 'bull' : 'bear';
        const stroke = s.ret >= 0 ? '#16a34a' : '#dc2626';
        return `
          <div class="ap-perf-strat-card">
            <div class="ap-perf-strat-name">${escapeHtml(s.name)}</div>
            <svg viewBox="0 0 ${sparkW} ${sparkH}" class="ap-perf-spark" preserveAspectRatio="none">
              <path d="${path}" fill="none" stroke="${stroke}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
            <div class="ap-perf-strat-ret ${cls}">${s.ret >= 0 ? '+' : ''}${s.ret.toFixed(2)}%</div>
            <div class="ap-perf-strat-n">${s.closedN} closed · ${s.openN} open</div>
          </div>`;
      }).join('');

      // === Hero ===
      const alphaCls = isAlphaUp ? 'bull' : 'bear';
      const alphaArrow = isAlphaUp ? '▲' : '▼';

      // === Alpha XP meter tiers ===
      const TIERS = [
        { v: -3,  label: 'LOSING',      key: 'lose' },
        { v:  0,  label: 'FLAT',        key: 'flat' },
        { v:  1,  label: 'BEATING',     key: 'beat' },
        { v:  3,  label: 'STRONG',      key: 'strong' },
        { v:  5,  label: 'EXCEPTIONAL', key: 'excep' },
        { v: 10,  label: 'LEGENDARY',   key: 'legend' },
      ];
      const meterMin = -3, meterMax = 10;
      const puckPct = Math.max(0, Math.min(100, ((alphaPp - meterMin) / (meterMax - meterMin)) * 100));
      const fillPct = Math.max(0, Math.min(100, ((Math.max(0, alphaPp) - meterMin) / (meterMax - meterMin)) * 100));
      const zeroPct = ((0 - meterMin) / (meterMax - meterMin)) * 100;
      const currentTier = [...TIERS].reverse().find(t => alphaPp >= t.v) || TIERS[0];
      const nextTier    = TIERS.find(t => t.v > alphaPp);
      // Tick marks + numeric labels (no tier names on the bar — those go in zone labels below)
      const tickHtml = TIERS.map(t => {
        const pct = ((t.v - meterMin) / (meterMax - meterMin)) * 100;
        const reached = alphaPp >= t.v;
        return `<div class="ap-alphameter-tick ${reached ? 'ap-alphameter-tick--reached' : ''}" style="left:${pct.toFixed(2)}%">
          <div class="ap-alphameter-tick-mark"></div>
          <div class="ap-alphameter-tick-label">${t.v >= 0 ? '+' : ''}${t.v}</div>
        </div>`;
      }).join('');
      // (Zone tier labels removed — they collided at narrow widths. Tier identity is now conveyed by
      //  the bar's colored gradient zones + the tier badge above + the "next tier" progress line below.)

      const filterChipHtml = sigFilter
        ? `<div class="ap-sigfilter-chip"><span class="ap-sigfilter-label">FILTERED</span><strong>${escapeHtml(sigFilter.replace('_',' '))}</strong> only<button type="button" class="ap-sigfilter-x" id="rr-sigfilter-clear" title="Clear filter">×</button></div>`
        : '';

      return `
        <div class="ap-block ap-block--perf">
          ${filterChipHtml}
          <div class="ap-perf-hero ap-perf-hero--meter">
            <div class="ap-perf-hero-top">
              <div class="ap-perf-hero-main">
                <div class="ap-perf-hero-label">Alpha vs SPY · <span class="ap-tier-badge ap-tier-badge--${currentTier.key}">${currentTier.label}</span></div>
                <div class="ap-perf-hero-num ${alphaCls}" id="rr-alpha-num" data-value="${alphaPp.toFixed(4)}">${alphaArrow} ${alphaPp >= 0 ? '+' : ''}${alphaPp.toFixed(2)} pp</div>
              </div>
              <div class="ap-perf-hero-side">
                <div class="ap-perf-hero-line"><span class="ap-perf-hero-dot ap-perf-hero-dot--port"></span>You <strong class="${portRet >= 0 ? 'bull' : 'bear'}">${portRet >= 0 ? '+' : ''}${portRet.toFixed(2)}%</strong></div>
                <div class="ap-perf-hero-line"><span class="ap-perf-hero-dot ap-perf-hero-dot--spy"></span>SPY <strong class="${spyRet >= 0 ? 'bull' : 'bear'}">${spyRet >= 0 ? '+' : ''}${spyRet.toFixed(2)}%</strong></div>
              </div>
            </div>
            <div class="ap-alphameter">
              <div class="ap-alphameter-track">
                <div class="ap-alphameter-zone ap-alphameter-zone--neg" style="width:${zeroPct.toFixed(2)}%"></div>
                <div class="ap-alphameter-zone ap-alphameter-zone--pos" style="left:${zeroPct.toFixed(2)}%; width:${(100-zeroPct).toFixed(2)}%"></div>
                <div class="ap-alphameter-fill" style="left:${zeroPct.toFixed(2)}%; width:${Math.abs(fillPct - zeroPct).toFixed(2)}%; ${alphaPp < 0 ? 'transform: translateX(-100%);' : ''}"></div>
                ${tickHtml}
                <div class="ap-alphameter-puck ${alphaCls}" style="left:${puckPct.toFixed(2)}%" title="${alphaPp.toFixed(2)} pp alpha">
                  <div class="ap-alphameter-puck-bubble">${alphaPp >= 0 ? '+' : ''}${alphaPp.toFixed(2)} pp</div>
                </div>
              </div>
              <div class="ap-alphameter-progress">
                ${nextTier
                  ? `Next tier <strong>${nextTier.label}</strong> at ${nextTier.v >= 0 ? '+' : ''}${nextTier.v} pp · <span class="${(nextTier.v - alphaPp) <= 1 ? 'bull' : ''}">${(nextTier.v - alphaPp).toFixed(2)} pp to go</span>`
                  : `<strong>Maxed out</strong> — you've cleared the chart.`}
              </div>
            </div>
          </div>
          <div class="ap-perf-curve">
            <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" class="ap-perf-svg" id="rr-perf-svg" aria-label="Portfolio vs SPY">
              <defs>
                <linearGradient id="ap-port-grad" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stop-color="${portColor}" stop-opacity="0.95"/>
                  <stop offset="100%" stop-color="${portColor}" stop-opacity="0.45"/>
                </linearGradient>
              </defs>
              <line x1="${PAD_X}" y1="${baselineY.toFixed(1)}" x2="${W - PAD_X}" y2="${baselineY.toFixed(1)}" stroke="rgba(99,102,241,0.18)" stroke-dasharray="3,3" stroke-width="1" />
              ${drawdownBand}
              ${alphaShade}
              <path d="${spyPath}"  fill="none" stroke="${spyColor}"  stroke-width="1.5" stroke-dasharray="4,3" stroke-linecap="round" />
              <path d="${portPath}" fill="none" stroke="url(#ap-port-grad)" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" />
              <circle cx="${lastX.toFixed(1)}" cy="${lastSpyY.toFixed(1)}"  r="2.5" fill="${spyColor}" class="ap-perf-pulse-dot ap-perf-pulse-dot--spy" />
              <circle cx="${lastX.toFixed(1)}" cy="${lastPortY.toFixed(1)}" r="3.6" fill="${portColor}" class="ap-perf-pulse-dot" />
              <line class="ap-perf-cursor" id="rr-perf-cursor" x1="0" y1="${PAD_T}" x2="0" y2="${H - PAD_B}" stroke="rgba(99,102,241,0.5)" stroke-width="1" stroke-dasharray="2,2" style="opacity:0" />
              <circle class="ap-perf-cursor-port" id="rr-perf-cursor-port" cx="0" cy="0" r="4" fill="${portColor}" style="opacity:0; pointer-events:none" />
              <circle class="ap-perf-cursor-spy"  id="rr-perf-cursor-spy"  cx="0" cy="0" r="3" fill="${spyColor}"  style="opacity:0; pointer-events:none" />
            </svg>
            <div class="ap-perf-tooltip" id="rr-perf-tooltip" style="opacity:0">
              <div class="ap-perf-tip-date"></div>
              <div class="ap-perf-tip-row"><span class="ap-perf-tip-dot ap-perf-tip-dot--port"></span><span class="ap-perf-tip-k">You</span><span class="ap-perf-tip-v ap-perf-tip-v--port"></span></div>
              <div class="ap-perf-tip-row"><span class="ap-perf-tip-dot ap-perf-tip-dot--spy"></span><span class="ap-perf-tip-k">SPY</span><span class="ap-perf-tip-v ap-perf-tip-v--spy"></span></div>
              <div class="ap-perf-tip-row ap-perf-tip-alpha"><span class="ap-perf-tip-k">α</span><span class="ap-perf-tip-v ap-perf-tip-v--alpha"></span></div>
            </div>
            <div class="ap-perf-curve-cap">
              <span>$${startCapital.toLocaleString()}</span>
              <span>${dates.length ? dates[0] : '—'} → today</span>
              <span class="${portRet >= 0 ? 'bull' : 'bear'}">$${currentEquity.toLocaleString(undefined,{maximumFractionDigits:0})}</span>
            </div>
          </div>
          <div class="ap-perf-stats ap-perf-stats--4">
            <div class="ap-perf-stat">
              <div class="ap-perf-stat-label">Best</div>
              <div class="ap-perf-stat-val bull">${bestStr}</div>
            </div>
            <div class="ap-perf-stat">
              <div class="ap-perf-stat-label">Worst</div>
              <div class="ap-perf-stat-val bear">${worstStr}</div>
            </div>
            <div class="ap-perf-stat">
              <div class="ap-perf-stat-label">Win rate</div>
              <div class="ap-perf-stat-val ${winRate >= 50 ? 'bull' : 'bear'}">${closed.length ? winRate + '%' : '—'}</div>
            </div>
            <div class="ap-perf-stat" title="Worst peak-to-trough drop in equity">
              <div class="ap-perf-stat-label">Max DD</div>
              <div class="ap-perf-stat-val ${maxDD <= -2 ? 'bear' : ''}">${maxDD < 0 ? maxDD.toFixed(2) + '%' : '0.00%'}</div>
            </div>
          </div>
          <div class="ap-perf-section-h">Why it's working <span class="ap-perf-section-sub">(realized P&amp;L per signal)</span></div>
          <div class="ap-perf-sigs">${sigHtml || '<div class="ap-perf-bars-empty">Realized P&amp;L appears once positions close. Open positions show in the ticker tape above.</div>'}</div>
          <div class="ap-perf-section-h">By strategy</div>
          <div class="ap-perf-strats">${stratCards || '<div class="ap-perf-bars-empty">No strategies live yet.</div>'}</div>
        </div>
      `;
    })();

    // Position toggle text
    const showPosLabel = _showAutopilotPositions ? `Hide positions (${totalOpen})` : `Show positions (${totalOpen})`;

    // ===== HALT BANNER =====
    const haltBanner = anyHalt
      ? `<div class="ap-halt-banner">
          <div class="ap-halt-icon">⛔</div>
          <div class="ap-halt-body">
            <div class="ap-halt-title">${escapeHtml(anyHalt.regimeId)} HALTED</div>
            <div class="ap-halt-reason">${escapeHtml(anyHalt.halt.reason || '')}</div>
          </div>
          <button type="button" class="ap-btn ap-btn--resume" id="rr-resume-all">Resume all</button>
        </div>`
      : '';

    // ===== ALL POSITIONS (hidden by default, toggled by user) =====
    const allPositions = [];
    regimes.forEach(r => (r.positions || []).forEach(p => allPositions.push({ ...p, _regime: r.regimeId })));
    const positionsBlock = _showAutopilotPositions && allPositions.length
      ? `<div class="ap-positions-wrap">
          <div class="ap-positions-grid">${allPositions.map(p => {
            const now = p.currentPrice || p.entryPrice || 0;
            const entry = p.entryPrice || 0;
            const isStale = (entry > 0 && Math.abs(now - entry) < 0.001);
            const pnlPct = entry ? ((now - entry) / entry) * 100 : 0;
            const pnlCls = pnlPct >= 0 ? 'bull' : 'bear';
            const regTag = (p._regime || '').replace('smart-money-convergence','SMC').replace('ultra-fresh','UF').replace('activist-13d','13D').replace('anomaly-edge','AE').replace('mid-cap-only','Mid');
            return `
              <div class="ap-pos" data-ticker="${escapeHtml(p.ticker || '')}">
                <div class="ap-pos-head">
                  <span class="ap-pos-ticker">${escapeHtml(p.ticker || '')}</span>
                  ${isStale ? '<span class="ap-pos-stale" title="Price hasn\'t refreshed since entry">stale</span>' : `<span class="ap-pos-pnl ${pnlCls}">${pnlPct >= 0 ? '+' : ''}${pnlPct.toFixed(2)}%</span>`}
                </div>
                <div class="ap-pos-prices"><span class="ap-pos-label">$${entry.toFixed(2)}</span> → <strong>$${now.toFixed(2)}</strong></div>
                <div class="ap-pos-bands">
                  <span class="ap-pos-regime">${escapeHtml(regTag)}</span>
                </div>
              </div>`;
          }).join('')}</div>
        </div>`
      : '';

    el.innerHTML = `
      ${haltBanner}

      <!-- BLOCK 1: STATUS HEADER -->
      <div class="ap-block ap-block--status">
        <div class="ap-status-left">
          <span class="ap-status-pill ap-status-pill--${statusTone}"><span class="ap-status-dot"></span>${statusLabel}</span>
          <span class="ap-eqbars" aria-hidden="true"><span></span><span></span><span></span><span></span><span></span></span>
          <span class="ap-countdown" id="rr-countdown" data-target="${st.nextEntryRun || ''}" data-exit-target="${st.nextExitRun || ''}">
            <span class="ap-countdown-label">NEXT SCAN</span>
            <span class="ap-countdown-time">—:—</span>
          </span>
          ${(() => {
            const allClosed = ((_regimeRunnerTrades && _regimeRunnerTrades.trades) || [])
              .filter(t => t.kind === 'closed' && t.exitDate)
              .sort((a, b) => (b.exitDate + (b.ticker||'')).localeCompare(a.exitDate + (a.ticker||'')));
            if (!allClosed.length) return '';
            let n = 0;
            const winning = (allClosed[0].pnl || 0) > 0;
            for (const t of allClosed) {
              const w = (t.pnl || 0) > 0;
              if (w === winning) n++; else break;
            }
            if (n < 2) return '';
            const ico = winning ? (n >= 10 ? '🔥🔥' : '🔥') : '❄️';
            const sign = winning ? 'W' : 'L';
            const cls = winning ? 'win' : 'lose';
            const intense = n >= 10 ? 'ap-streak--intense' : (n >= 5 ? 'ap-streak--mid' : '');
            return `<span class="ap-streak ap-streak--${cls} ${intense}" title="${n} ${winning?'wins':'losses'} in a row"><span class="ap-streak-ico">${ico}</span><span class="ap-streak-txt">${sign}${n}</span></span>`;
          })()}
          <div class="ap-status-meta"><strong>${regimes.length}</strong> strategies · <strong>${totalOpen}</strong> open · <strong>${totalClosed}</strong> closed</div>
        </div>
        <div class="ap-status-right">
          <div class="ap-headline-num ${aggCls}" id="rr-headline-num" data-value="${aggRet.toFixed(4)}">${aggRet >= 0 ? '+' : ''}${aggRet.toFixed(2)}%</div>
          <div class="ap-headline-sub">$${(agg.totalEquity || 0).toLocaleString(undefined, {maximumFractionDigits:0})} on $${(agg.capital || 0).toLocaleString()}</div>
        </div>
      </div>


      <!-- LIVE TICKER TAPE — scrolling open positions, CNBC-style -->
      ${(() => {
        const tapeItems = [];
        regimes.forEach(r => (r.positions || []).forEach(p => {
          const now = p.currentPrice || p.entryPrice || 0;
          const entry = p.entryPrice || 0;
          const pnl = entry ? ((now - entry) / entry * 100) : 0;
          const isStale = (entry > 0 && Math.abs(now - entry) < 0.001);
          tapeItems.push({ ticker: p.ticker || '', now, pnl, isStale });
        }));
        if (!tapeItems.length) return '';
        const tapeRow = tapeItems.map(t => {
          const cls = t.isStale ? 'stale' : (t.pnl >= 0 ? 'up' : 'down');
          const arrow = t.isStale ? '·' : (t.pnl >= 0 ? '▲' : '▼');
          const sign = t.pnl >= 0 ? '+' : '';
          return `<span class="ap-tape-item ap-tape-item--${cls}"><strong>${escapeHtml(t.ticker)}</strong> <span class="ap-tape-px">$${t.now.toFixed(2)}</span> <span class="ap-tape-arr">${arrow}</span> <span class="ap-tape-pct">${t.isStale ? 'stale' : sign + t.pnl.toFixed(2) + '%'}</span></span>`;
        }).join('<span class="ap-tape-sep">·</span>');
        // Double the content for seamless infinite scroll
        return `<div class="ap-ticker-tape"><div class="ap-ticker-track">${tapeRow}<span class="ap-tape-sep">·</span>${tapeRow}</div></div>`;
      })()}

      <!-- THE SNIPER — centerpiece status: what the sniper is doing right now -->
      ${(() => {
        const sn = _regimeSniper;
        const sniperRegime = (regimes || []).find(r => r.regimeId === 'sniper');
        if (!sniperRegime && !sn) return '';
        const book = (sniperRegime && sniperRegime.book) || {};
        const openN = book.openPositions || (sniperRegime && (sniperRegime.positions || []).length) || 0;
        const detN = (sn && sn.detectionCount) || 0;
        const audit = (sn && sn.audit) || {};
        // State: armed (holding cash, scanning) vs engaged (positions on)
        const engaged = openN > 0;
        const stateLabel = engaged ? `ENGAGED · ${openN} position${openN===1?'':'s'}` : 'ARMED · holding cash';
        const stateCls = engaged ? 'ap-sniper-state--engaged' : 'ap-sniper-state--armed';
        // Audit chip
        let auditChip;
        if (audit.status === 'tested') {
          const v = audit.verdict;
          const acls = v === 'validated' ? 'ap-sniper-audit--ok' : v === 'marginal' ? 'ap-sniper-audit--mid' : 'ap-sniper-audit--no';
          auditChip = `<span class="ap-sniper-audit ${acls}" title="Standing placebo test: detector timing vs random on the same names. ${escapeHtml(audit.note||'')}">${v === 'validated' ? '✓ edge confirmed' : v === 'marginal' ? '~ marginal' : '✗ not yet proven'} (n=${audit.maturedDetections})</span>`;
        } else if (audit.status === 'pending') {
          auditChip = `<span class="ap-sniper-audit ap-sniper-audit--pending" title="${escapeHtml(audit.note||'')}">⏳ audit maturing (${audit.maturedDetections}/${audit.totalDetections})</span>`;
        } else {
          auditChip = `<span class="ap-sniper-audit ap-sniper-audit--pending">⏳ audit standing by</span>`;
        }
        const recent = (sn && sn.recentDetections) || [];
        const recentHtml = recent.length
          ? recent.slice(0,5).map(d => `<span class="ap-sniper-det"><strong>${escapeHtml(d.ticker||'')}</strong> ${escapeHtml((d.pattern||'').replace('_',' '))} <span class="ap-sniper-det-sc">${(d.score||0).toFixed(1)}</span></span>`).join('')
          : '<span class="ap-sniper-empty">No qualifying setups in the last 30 days — insiders are net sellers. The sniper waits.</span>';
        return `
          <div class="ap-block ap-block--sniper">
            <div class="ap-sniper-head">
              <div class="ap-sniper-title">🎯 THE SNIPER <span class="ap-sniper-sub">conviction concentration · let winners run</span></div>
              <span class="ap-sniper-state ${stateCls}">${stateLabel}</span>
            </div>
            <div class="ap-sniper-body">
              <div class="ap-sniper-meta">
                <span title="Form 4 universe scanned for insider clusters">scanning <strong>40</strong> names</span>
                <span class="ap-sniper-dot">·</span>
                <span title="Lifetime sniper-pattern detections logged">${detN} detection${detN===1?'':'s'} logged</span>
                <span class="ap-sniper-dot">·</span>
                ${auditChip}
              </div>
              <div class="ap-sniper-dets">${recentHtml}</div>
            </div>
          </div>
        `;
      })()}


      <!-- SIGNAL CONSTELLATION — live signal usage across open positions -->
      ${(() => {
        const SIG_META = {
          insider:         { ico: '👤', name: 'Insider buys',     accent: '#22c55e' },
          institutional:   { ico: '🏦', name: '13F flows',        accent: '#6366f1' },
          congress:        { ico: '🏛',  name: 'Congress',         accent: '#f59e0b' },
          political:       { ico: '🗳',  name: 'Political bets',   accent: '#ec4899' },
          activist:        { ico: '⚔️',  name: 'Activist 13D',     accent: '#dc2626' },
          edgar:           { ico: '📜', name: 'EDGAR filings',    accent: '#8b5cf6' },
          short_interest:  { ico: '📉', name: 'Short squeeze',    accent: '#ef4444' },
          uoa:             { ico: '🎯', name: 'Unusual options',  accent: '#06b6d4' },
          supply_chain:    { ico: '🚚', name: 'Supply chain',     accent: '#a16207' },
          social_velocity: { ico: '📢', name: 'Social velocity',  accent: '#0ea5e9' },
          prediction:      { ico: '⚡', name: 'Prediction model', accent: '#14b8a6' },
          chicanery:       { ico: '🕸️', name: 'Chicanery patterns', accent: '#a855f7' },
        };
        // Roll any `chicanery:<kind>` sub-tag up to the single `chicanery` constellation node.
        const _normSig = (s) => (s || '').toLowerCase().startsWith('chicanery:') ? 'chicanery' : s;
        // Live usage from OPEN positions
        const liveUse = {};
        const totalOpenN = (() => { let n=0; regimes.forEach(r => n += (r.positions || []).length); return n; })();
        regimes.forEach(r => (r.positions || []).forEach(p => {
          const uniq = new Set((p.sources || []).map(_normSig));
          uniq.forEach(s => { liveUse[s] = (liveUse[s] || 0) + 1; });
        }));
        // Win-rate from CLOSED trades per signal
        const closedAll = ((_regimeRunnerTrades && _regimeRunnerTrades.trades) || []).filter(t => t.kind === 'closed');
        const wr = {};
        closedAll.forEach(t => {
          const uniq = new Set((t.sources || []).map(_normSig));
          uniq.forEach(s => {
            wr[s] = wr[s] || { n: 0, w: 0 };
            wr[s].n += 1;
            if ((t.pnl || 0) > 0) wr[s].w += 1;
          });
        });
        const maxLive = Math.max(1, ...Object.values(liveUse));
        const nodes = Object.keys(SIG_META).map(s => {
          const m = SIG_META[s];
          const live = liveUse[s] || 0;
          const pct = totalOpenN ? Math.round((live / totalOpenN) * 100) : 0;
          const winRate = (wr[s] && wr[s].n) ? Math.round((wr[s].w / wr[s].n) * 100) : null;
          const intensity = (live / maxLive);  // 0..1
          const heatCls = intensity > 0.66 ? 'ap-sig-node--hot' : (intensity > 0.33 ? 'ap-sig-node--warm' : (live > 0 ? 'ap-sig-node--cool' : 'ap-sig-node--dim'));
          const activeCls = (_apSignalFilter === s) ? 'ap-sig-node--active' : (_apSignalFilter ? 'ap-sig-node--muted' : '');
          const blurb = (_AP_SIG_BLURBS[s] || '').replace(/"/g, '&quot;');
          return `
            <div class="ap-sig-node ${heatCls} ${activeCls}" style="--node-accent:${m.accent}" data-sig="${s}" data-blurb="${blurb}" title="Click to filter the dashboard to trades using only ${m.name.toLowerCase()}">
              <div class="ap-sig-popover">
                <div class="ap-sig-popover-h">${m.ico} ${m.name}</div>
                <div class="ap-sig-popover-b">${blurb}</div>
                <div class="ap-sig-popover-stats">${live} live · ${winRate != null ? winRate + '% win rate (n=' + wr[s].n + ')' : 'no closes yet'}</div>
                <div class="ap-sig-popover-hint">Click to filter →</div>
              </div>
              <div class="ap-sig-node-top">
                <span class="ap-sig-ico">${m.ico}</span>
                <span class="ap-sig-name">${m.name}</span>
              </div>
              <div class="ap-sig-node-stats">
                <span class="ap-sig-live"><strong>${live}</strong> live</span>
                <span class="ap-sig-pct">${pct}%</span>
              </div>
              <div class="ap-sig-bar"><div class="ap-sig-bar-fill" style="width:${(intensity * 100).toFixed(0)}%"></div></div>
              ${(() => {
                if (winRate != null) {
                  return `<div class="ap-sig-wr">LIVE WR <strong>${winRate}%</strong> (n=${wr[s].n})</div>`;
                }
                // Fallback: pull historical backtest stats for this source
                const bt = (_regimeSourceStats && _regimeSourceStats.sources && _regimeSourceStats.sources[s]) || null;
                if (bt && bt.n > 0) {
                  const aSign = bt.avgAlphaPp >= 0 ? '+' : '';
                  return `<div class="ap-sig-wr ap-sig-wr--bt" title="From historical backtest across all 7 regimes">BACKTEST <strong>${bt.winRatePct}%</strong> · α ${aSign}${bt.avgAlphaPp.toFixed(1)}pp (n=${bt.n})</div>`;
                }
                return '<div class="ap-sig-wr ap-sig-wr--na">no data yet</div>';
              })()}
            </div>`;
        }).join('');
        return `
          <div class="ap-block ap-block--constellation">
            <div class="ap-block-h">
              <h3 class="ap-block-title">Signal constellation</h3>
              <span class="ap-block-sub">${Object.keys(SIG_META).length} sources · brightness = live usage</span>
            </div>
            <div class="ap-sig-grid">${nodes}</div>
          </div>
        `;
      })()}

      <!-- BLOCK 2: WHAT'S HAPPENED + PERFORMANCE (side-by-side) -->
      <div class="ap-twocol">
        <div class="ap-leftstack">
          <div class="ap-block ap-block--timeline">
            <div class="ap-block-h">
              <h3 class="ap-block-title">What's happened</h3>
              <span class="ap-block-sub">Next entry <strong>${_fmtEtDateTime(st.nextEntryRun)}</strong></span>
            </div>
            ${timelineHtml}
          </div>
          ${(() => {
            // === NEXT MILESTONES — show the 3 closest upcoming achievements ===
            const allClosed = ((_regimeRunnerTrades && _regimeRunnerTrades.trades) || []).filter(t => t.kind === 'closed');
            const totalProfit = allClosed.reduce((s, t) => s + (t.pnl || 0), 0);
            const sorted = [...allClosed].sort((a, b) => (b.exitDate || '').localeCompare(a.exitDate || ''));
            let streak = 0;
            for (const t of sorted) { if ((t.pnl || 0) > 0) streak++; else break; }
            const maxCombo = allClosed.reduce((m, t) => Math.max(m, (t.sources || []).length), 0);
            const sigSet = new Set();
            allClosed.forEach(t => (t.sources || []).forEach(s => sigSet.add(s)));
            // Compute the active alpha vs SPY (need a quick local calc since the perf IIFE may have filtered it)
            const _startCap = (agg.capital || 50000);
            const _curEq = (agg.totalEquity || _startCap);
            const _portRet = _startCap ? (_curEq - _startCap) / _startCap * 100 : 0;
            const _spyHist = (_regimeRunnerSpy && _regimeRunnerSpy.history) || [];
            const _spyRet = (_spyHist.length >= 2) ? ((_spyHist[_spyHist.length-1].close - _spyHist[0].close) / _spyHist[0].close * 100) : 0;
            const alphaPpNow = _portRet - _spyRet;

            const MILESTONES = [
              { icon: '📈', label: 'Cross +1pp alpha vs SPY',     cur: alphaPpNow, target: 1,   unit: 'pp', fmt: v => v.toFixed(2) + ' pp' },
              { icon: '📈', label: 'Cross +3pp alpha vs SPY',     cur: alphaPpNow, target: 3,   unit: 'pp', fmt: v => v.toFixed(2) + ' pp' },
              { icon: '📈', label: 'Cross +5pp alpha vs SPY',     cur: alphaPpNow, target: 5,   unit: 'pp', fmt: v => v.toFixed(2) + ' pp' },
              { icon: '💵', label: 'Bank $100 profit',            cur: totalProfit, target: 100,   fmt: v => '$' + v.toFixed(0) },
              { icon: '💰', label: 'Bank $500 profit',            cur: totalProfit, target: 500,   fmt: v => '$' + v.toFixed(0) },
              { icon: '🏆', label: 'Bank $1,000 profit',          cur: totalProfit, target: 1000,  fmt: v => '$' + v.toFixed(0) },
              { icon: '👑', label: 'Bank $5,000 profit',          cur: totalProfit, target: 5000,  fmt: v => '$' + v.toFixed(0) },
              { icon: '🔥', label: '5 wins in a row',             cur: streak, target: 5,   fmt: v => v + ' wins' },
              { icon: '🔥', label: '10 wins in a row',            cur: streak, target: 10,  fmt: v => v + ' wins' },
              { icon: '🌋', label: '25 wins in a row',            cur: streak, target: 25,  fmt: v => v + ' wins' },
              { icon: '💎', label: '50 wins in a row',            cur: streak, target: 50,  fmt: v => v + ' wins' },
              { icon: '🧬', label: 'Trade on all 11 signal types', cur: sigSet.size, target: 11, fmt: v => v + ' / 11' },
              { icon: '⚡', label: 'Hit a 5-signal combo',         cur: maxCombo, target: 5,   fmt: v => v + ' signals' },
              { icon: '🌀', label: 'Hit an 8-signal combo',        cur: maxCombo, target: 8,   fmt: v => v + ' signals' },
              { icon: '🎆', label: 'Hit a 10-signal combo',        cur: maxCombo, target: 10,  fmt: v => v + ' signals' },
            ];
            // Show the 3 closest milestones that are NOT yet done, sorted by progress descending (most-almost-there first)
            const pending = MILESTONES.filter(m => m.cur < m.target)
              .map(m => ({ ...m, pct: Math.min(100, Math.max(0, (m.cur / m.target) * 100)) }))
              .sort((a, b) => b.pct - a.pct)
              .slice(0, 4);
            if (!pending.length) {
              return `<div class="ap-block ap-block--missions">
                <div class="ap-block-h"><h3 class="ap-block-title">Next milestones</h3><span class="ap-block-sub">all cleared</span></div>
                <div class="ap-missions-empty">🎯 You've cleared every milestone. Time to invent new ones.</div>
              </div>`;
            }
            const rows = pending.map(m => `
              <div class="ap-mission" title="${(m.target - m.cur).toFixed(2)} ${m.unit || ''} to go">
                <div class="ap-mission-head">
                  <span class="ap-mission-ico">${m.icon}</span>
                  <span class="ap-mission-label">${m.label}</span>
                  <span class="ap-mission-pct">${m.pct.toFixed(0)}%</span>
                </div>
                <div class="ap-mission-bar"><div class="ap-mission-fill ${m.pct >= 90 ? 'ap-mission-fill--close' : ''}" style="width:${m.pct.toFixed(1)}%"></div></div>
                <div class="ap-mission-vals"><span>${m.fmt(m.cur)}</span><span class="ap-mission-target">${m.fmt(m.target)}</span></div>
              </div>
            `).join('');
            return `<div class="ap-block ap-block--missions">
              <div class="ap-block-h"><h3 class="ap-block-title">Next milestones</h3><span class="ap-block-sub">${pending.length} in progress</span></div>
              <div class="ap-missions">${rows}</div>
            </div>`;
          })()}
          ${(() => {
            // === TROPHY CASE — show all achievements, locked ones grayed out ===
            let unlocked = new Set();
            try { unlocked = new Set(JSON.parse(localStorage.getItem('apAchievements') || '[]')); } catch (e) {}
            const cells = _AP_ACHIEVEMENTS.map(a => {
              const earned = unlocked.has(a.id);
              return `<div class="ap-trophy ${earned ? 'ap-trophy--earned' : 'ap-trophy--locked'}" title="${a.label.replace(/"/g,'&quot;')} — ${a.desc.replace(/"/g,'&quot;')}">
                <div class="ap-trophy-icon">${earned ? a.icon : '🔒'}</div>
                <div class="ap-trophy-label">${earned ? a.label : '???'}</div>
                <div class="ap-trophy-desc">${earned ? a.desc : a.desc}</div>
              </div>`;
            }).join('');
            const earnedN = [..._AP_ACHIEVEMENTS].filter(a => unlocked.has(a.id)).length;
            return `<div class="ap-block ap-block--trophies">
              <div class="ap-block-h"><h3 class="ap-block-title">Trophy case</h3><span class="ap-block-sub">${earnedN} / ${_AP_ACHIEVEMENTS.length} unlocked</span></div>
              <div class="ap-trophies">${cells}</div>
            </div>`;
          })()}
        </div>
        ${perfHtml}
      </div>

      <!-- BLOCK 3: RESULTS BY STRATEGY -->
      <div class="ap-block ap-block--results">
        <div class="ap-block-h">
          <h3 class="ap-block-title">Results by strategy</h3>
          <span class="ap-block-sub">isolated $10K paper book each</span>
        </div>
        <table class="ap-results">
          <thead><tr><th>Strategy</th><th class="ap-row-num">Return</th><th class="ap-row-num">Open</th><th class="ap-row-num">Closed</th><th class="ap-row-num">WR</th><th class="ap-row-num">Live α</th><th class="ap-row-num" title="Bayesian posterior on backtest alpha: shrunk mean ± 90% credible half-width, with P(true α&gt;0). This is the evidence-based expectation, honest about small-sample uncertainty.">Expected α (90% CI)</th></tr></thead>
          <tbody>${resultsRows}</tbody>
        </table>
        <div class="ap-results-foot">Expected α = Bayesian posterior on historical backtest, shrunk toward zero for small samples. The ± is the 90% credible half-width; the % is P(true α&gt;0). Live α populates as paper trades close.</div>
      </div>

      <!-- TICKER CONCENTRATION — exposes how much the regimes overlap -->
      ${(() => {
        const c = _regimeConcentration;
        if (!c || !c.concentration || !c.concentration.length) return '';
        const concRows = c.concentration.slice(0, 12).map(t => {
          const pct = Math.min(100, t.capUtilization);
          const cls = t.atCap ? 'ap-conc-fill--cap' : (pct > 70 ? 'ap-conc-fill--hot' : pct > 40 ? 'ap-conc-fill--warm' : 'ap-conc-fill--cool');
          const atCapBadge = t.atCap ? '<span class="ap-conc-cap-badge">AT CAP</span>' : '';
          return `
            <div class="ap-conc-row">
              <div class="ap-conc-row-l">
                <strong class="ap-conc-ticker">${escapeHtml(t.ticker)}</strong>
                <span class="ap-conc-regimes">held by <strong>${t.regimes.length}</strong> regime${t.regimes.length === 1 ? '' : 's'}</span>
              </div>
              <div class="ap-conc-bar"><div class="ap-conc-fill ${cls}" style="width:${pct.toFixed(1)}%"></div></div>
              <div class="ap-conc-row-r">
                <span class="ap-conc-dollars">$${t.totalCost.toFixed(0)}</span>
                <span class="ap-conc-pct">${t.portfolioPct.toFixed(2)}%</span>
                ${atCapBadge}
              </div>
            </div>`;
        }).join('');
        const nAtCap = c.concentration.filter(t => t.atCap).length;
        return `
          <div class="ap-block ap-block--concentration">
            <div class="ap-block-h">
              <h3 class="ap-block-title">Ticker concentration</h3>
              <span class="ap-block-sub">${c.uniqueTickers} unique names · ${c.capPct}% per-ticker cap (\$${c.capDollars.toFixed(0)} max each)${nAtCap ? ` · <strong>${nAtCap} at cap</strong>` : ''}</span>
            </div>
            <div class="ap-conc-list">${concRows}</div>
          </div>
        `;
      })()}

      <!-- LAST 24H TRADING SUMMARY — one-sentence plain-English why-it-fired per trade -->
      ${(() => {
        const allTrades = (_regimeRunnerTrades && _regimeRunnerTrades.trades) || [];
        if (!allTrades.length) return '';

        // Build a ticker → name lookup from data.js's tickerMetadata
        const tickerToName = {};
        try {
          if (typeof tickerMetadata !== 'undefined' && Array.isArray(tickerMetadata)) {
            tickerMetadata.forEach(t => { if (t.ticker) tickerToName[t.ticker] = t.companyName || t.ticker; });
          }
        } catch (e) {}

        // Filter to trades from today or yesterday (calendar). If none, take the most recent ~8.
        const todayISO    = new Date().toISOString().slice(0, 10);
        const ydayObj     = new Date(); ydayObj.setDate(ydayObj.getDate() - 1);
        const ydayISO     = ydayObj.toISOString().slice(0, 10);
        let recent = allTrades.filter(t => {
          const d = t.kind === 'closed' ? t.exitDate : t.entryDate;
          return d === todayISO || d === ydayISO;
        });
        if (!recent.length) {
          recent = allTrades.slice()
            .sort((a, b) => (b.entryDate || '').localeCompare(a.entryDate || ''))
            .slice(0, 8);
        }
        // Newest first
        recent.sort((a, b) => {
          const da = a.kind === 'closed' ? a.exitDate : a.entryDate;
          const db = b.kind === 'closed' ? b.exitDate : b.entryDate;
          return (db || '').localeCompare(da || '');
        });
        // Cap at 12 to keep the panel scannable; everything else stays in the holdings table below
        const cap = 12;
        const shown = recent.slice(0, cap);
        const remainder = recent.length - shown.length;

        // === Plain-English phrase per signal source ===
        const SOURCE_PHRASE = {
          insider:         'insiders bought their own stock',
          institutional:   'hedge funds and asset managers increased their stakes',
          congress:        'a member of Congress traded the name',
          political:       'prediction markets and PAC money leaned bullish',
          activist:        'an activist filed a 13D',
          edgar:           'a fresh material filing hit EDGAR',
          short_interest:  'short interest spiked',
          uoa:             'unusual options volume flagged',
          supply_chain:    'supply chain signals accelerated',
          social_velocity: 'social mentions surged',
          prediction:      'the prediction model scored it high-conviction',
        };
        const CHIC_PHRASE = {
          power_triangle:   'a Power Triangle pattern lit up (lobbying spend, member trade, and scheduled committee action all aligned)',
          spousal_conflict: 'a Congress member\'s spouse traded the name ahead of a policy catalyst',
          revolving_door:   'a revolving-door appointment created a new insider relationship',
          court_capture:    'a court-capture pattern emerged from the litigation venue',
          fara_convergence: 'FARA filings converged with the contractor relationship',
        };
        const phraseFor = (s) => {
          if (!s) return '';
          if (s.toLowerCase().startsWith('chicanery:')) {
            const sub = s.split(':')[1] || '';
            return CHIC_PHRASE[sub] || `a chicanery ${sub.replace(/_/g,' ')} pattern fired`;
          }
          return SOURCE_PHRASE[s] || s;
        };

        // Join a list with Oxford commas and a final "and"
        const joinAnd = (arr) => {
          if (arr.length === 0) return '';
          if (arr.length === 1) return arr[0];
          if (arr.length === 2) return `${arr[0]} and ${arr[1]}`;
          return `${arr.slice(0, -1).join(', ')}, and ${arr[arr.length - 1]}`;
        };

        const _shortStrategy = (n) => (n || '')
          .replace('Smart-money convergence','smart-money convergence')
          .replace('Ultra-fresh signals','ultra-fresh signals')
          .replace('Activist 13D filing','activist 13D')
          .replace('Forensic anomaly only','forensic anomaly')
          .replace('Mid-cap only convergence','mid-cap convergence')
          .replace('Chicanery patterns','chicanery')
          .replace('Chicanery × Congress','chicanery × Congress')
          .replace('Insider × Institutional','insider × institutional')
          .replace('Institutional × Prediction','institutional × prediction');

        const _agoString = (iso) => {
          if (iso === todayISO) return 'today';
          if (iso === ydayISO) return 'yesterday';
          try {
            const d = new Date(iso + 'T12:00:00');
            const days = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
            const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
            return `${days[d.getDay()]} ${months[d.getMonth()]} ${d.getDate()}`;
          } catch (e) { return iso; }
        };

        // Short nouns for compact summaries when there are too many signals to spell out
        const SHORT_NOUN = {
          insider: 'insiders', institutional: 'hedge funds', congress: 'Congress',
          political: 'political bettors', activist: 'activists', edgar: 'EDGAR filings',
          short_interest: 'short squeezes', uoa: 'options activity',
          supply_chain: 'supply chain data', social_velocity: 'social momentum',
          prediction: 'the model',
        };

        const buildSentence = (t) => {
          const strat = _shortStrategy(t.regimeName || t.regimeId);
          if (t.kind === 'closed') {
            const ret = t.returnPct || 0;
            const pnl = t.pnl || 0;
            const reasonNice = ({
              stop:      'hit its stop-loss',
              target:    'hit its profit target',
              max_hold:  'aged out of its max-hold window',
              'max-hold':'aged out of its max-hold window',
            })[t.exitReason] || (t.exitReason || 'closed');
            return `Sold at $${(t.exitPrice||0).toFixed(2)} for ${ret >= 0 ? 'a ' : ''}${ret >= 0 ? '+' : ''}${ret.toFixed(1)}% ${pnl >= 0 ? 'gain' : 'loss'} (${pnl >= 0 ? '+' : '−'}$${Math.abs(pnl).toFixed(0)}) because it ${reasonNice}.`;
          }
          // Open / entry — describe why we got in.
          // Chicanery patterns are always called out explicitly (they're the central thesis).
          const srcs = t.sources || [];
          const chicSrcs   = srcs.filter(s => (s || '').toLowerCase().startsWith('chicanery:'));
          const normalSrcs = srcs.filter(s => !(s || '').toLowerCase().startsWith('chicanery:'));

          let openingClause;
          if (normalSrcs.length >= 5) {
            // Many signals: compress to a count + a few names
            const top = normalSrcs.slice(0, 4).map(s => SHORT_NOUN[s] || s);
            openingClause = `${normalSrcs.length} independent signals converged (${joinAnd(top)} and more)`;
          } else if (normalSrcs.length >= 1) {
            openingClause = joinAnd(normalSrcs.map(phraseFor).filter(Boolean));
          } else {
            openingClause = 'the chicanery pattern fired';
          }

          let chicClause = '';
          if (chicSrcs.length === 1) {
            chicClause = `, plus ${phraseFor(chicSrcs[0])}`;
          } else if (chicSrcs.length > 1) {
            const names = chicSrcs.map(s => (s.split(':')[1] || '').replace(/_/g, ' '));
            chicClause = `, plus ${chicSrcs.length} chicanery patterns lit up simultaneously (${names.join(', ')})`;
          }

          return `The <strong>${escapeHtml(strat)}</strong> strategy bought it at $${(t.entryPrice||0).toFixed(2)} because ${openingClause}${chicClause}.`;
        };

        const cardsHtml = shown.map(t => {
          const ticker = t.ticker || '';
          const name = tickerToName[ticker] || ticker;
          const isClosed = t.kind === 'closed';
          const dateISO = isClosed ? t.exitDate : t.entryDate;
          const ago = _agoString(dateISO);
          const action = isClosed
            ? ((t.pnl || 0) >= 0 ? 'WIN'  : 'LOSS')
            : 'BUY';
          const actionCls = isClosed
            ? ((t.pnl || 0) >= 0 ? 'ap-narr-tag--win'  : 'ap-narr-tag--loss')
            : 'ap-narr-tag--buy';
          return `
            <div class="ap-narr-row" data-ticker="${escapeHtml(ticker)}">
              <div class="ap-narr-head">
                <span class="ap-narr-tag ${actionCls}">${action}</span>
                <strong class="ap-narr-ticker">${escapeHtml(ticker)}</strong>
                <span class="ap-narr-name">${escapeHtml(name)}</span>
                <span class="ap-narr-when">${ago}</span>
              </div>
              <div class="ap-narr-sentence">${buildSentence(t)}</div>
            </div>
          `;
        }).join('');

        const moreNote = remainder > 0
          ? `<div class="ap-narr-more">+ ${remainder} more in the last 24 hours. Full list in the holdings table below.</div>`
          : '';

        const noClosesNote = !shown.some(t => t.kind === 'closed')
          ? `<div class="ap-narr-note">Nothing has closed yet. Positions need to hit stop, target, or max-hold to exit. Updates will appear here as soon as that happens.</div>`
          : '';

        return `
          <div class="ap-block ap-block--narrative">
            <div class="ap-block-h">
              <h3 class="ap-block-title">Last 24 hours</h3>
              <span class="ap-block-sub">${shown.length} trade${shown.length === 1 ? '' : 's'} · plain-English</span>
            </div>
            <div class="ap-narr-list">${cardsHtml}</div>
            ${moreNote}
            ${noClosesNote}
          </div>
        `;
      })()}

      <!-- CURRENT HOLDINGS — table of every open position, with WHY and PERFORMANCE -->
      ${(() => {
        const allTrades = (_regimeRunnerTrades && _regimeRunnerTrades.trades) || [];
        const openTrades = allTrades.filter(t => t.kind === 'open');
        if (!openTrades.length) return '';

        // Friendly source labels (short form for table compactness)
        const SHORT_SIG = {
          insider: 'insider', institutional: '13F', congress: 'congress',
          political: 'political', activist: 'activist', edgar: 'EDGAR',
          short_interest: 'short', uoa: 'UOA', supply_chain: 'supply',
          social_velocity: 'social', prediction: 'prediction',
        };
        const shortSig = (s) => {
          if (!s) return '';
          if (s.toLowerCase().startsWith('chicanery:')) {
            const sub = s.split(':')[1] || '';
            return '🕸️ ' + sub.replace(/_/g, ' ');
          }
          return SHORT_SIG[s] || s;
        };

        const _fmtDateShort = (iso) => {
          if (!iso) return '—';
          try {
            const d = new Date(iso + 'T12:00:00');
            const days = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
            const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
            return `${days[d.getDay()]} ${months[d.getMonth()]} ${d.getDate()}`;
          } catch (e) { return iso; }
        };

        const _shortRegime = (name) => (name || '')
          .replace('Smart-money convergence','smart-money')
          .replace('Ultra-fresh signals','ultra-fresh')
          .replace('Activist 13D filing','activist-13d')
          .replace('Forensic anomaly only','anomaly-edge')
          .replace('Mid-cap only convergence','mid-cap')
          .replace('Chicanery patterns','chicanery')
          .replace('Chicanery × Congress','chicanery×congress')
          .replace('Insider × Institutional','insider×inst')
          .replace('Institutional × Prediction','inst×prediction')
          .replace('Prediction × Insider × Institutional (model + 2)','model+inst+insider');

        // Build the rows
        const rows = openTrades.map(t => {
          const entry = t.entryPrice || 0;
          const now = t.currentPrice || entry;
          const pnlPct = entry ? ((now - entry) / entry * 100) : 0;
          const pnlDollar = (t.shares || 0) * (now - entry);
          const isStale = (entry > 0 && Math.abs(now - entry) < 0.001);
          // Compute days held from entry date
          let daysHeld = 0;
          try {
            const e = new Date(t.entryDate + 'T12:00:00');
            daysHeld = Math.floor((new Date() - e) / 86400000);
          } catch (err) {}
          return {
            ticker:    t.ticker || '',
            entryDate: t.entryDate,
            entry, now, pnlPct, pnlDollar, isStale, daysHeld,
            strategy:  _shortRegime(t.regimeName || t.regimeId),
            regimeId:  t.regimeId,
            sources:   t.sources || [],
          };
        });
        // Default sort: P&L desc (winners at top). Stale positions sort to the bottom.
        rows.sort((a, b) => {
          if (a.isStale !== b.isStale) return a.isStale ? 1 : -1;
          return b.pnlPct - a.pnlPct;
        });

        const totalUnrealized = rows.reduce((s, r) => s + r.pnlDollar, 0);
        const allStale = rows.every(r => r.isStale);

        // Display the why chips — first 4 sources, then "+N" if more
        const whyChipsHtml = (sources) => {
          const display = sources.slice(0, 4);
          const more = sources.length - display.length;
          const chips = display.map(s => `<span class="ap-hold-chip">${escapeHtml(shortSig(s))}</span>`).join('');
          const moreChip = more > 0 ? `<span class="ap-hold-chip ap-hold-chip--more" title="${sources.slice(4).map(escapeHtml).join(', ')}">+${more}</span>` : '';
          return chips + moreChip;
        };

        const rowsHtml = rows.map(r => `
          <tr class="ap-hold-row ap-hold-row--${r.pnlPct >= 0 ? 'up' : 'down'} ${r.isStale ? 'ap-hold-row--stale' : ''}" data-ticker="${escapeHtml(r.ticker)}">
            <td class="ap-hold-date">${_fmtDateShort(r.entryDate)}<span class="ap-hold-days">${r.daysHeld === 0 ? 'today' : r.daysHeld + 'd ago'}</span></td>
            <td class="ap-hold-ticker"><strong>${escapeHtml(r.ticker)}</strong></td>
            <td class="ap-hold-strat">${escapeHtml(r.strategy)}</td>
            <td class="ap-row-num ap-hold-px">$${r.entry.toFixed(2)}</td>
            <td class="ap-row-num ap-hold-px">$${r.now.toFixed(2)}${r.isStale ? '<span class="ap-hold-stale">stale</span>' : ''}</td>
            <td class="ap-row-num ap-hold-pnl ${r.pnlPct >= 0 ? 'bull' : 'bear'}">
              <div class="ap-hold-pnl-pct">${r.pnlPct >= 0 ? '+' : ''}${r.pnlPct.toFixed(2)}%</div>
              <div class="ap-hold-pnl-dollar">${r.pnlDollar >= 0 ? '+' : '−'}$${Math.abs(r.pnlDollar).toFixed(2)}</div>
            </td>
            <td class="ap-hold-why">${whyChipsHtml(r.sources)}</td>
          </tr>
        `).join('');

        const sub = allStale
          ? `${rows.length} positions · prices stale (market closed) · sorted by strategy`
          : `${rows.length} positions · sorted by P&amp;L · unrealized total ${totalUnrealized >= 0 ? '+' : '−'}$${Math.abs(totalUnrealized).toFixed(0)}`;

        return `
          <div class="ap-block ap-block--holdings">
            <div class="ap-block-h">
              <h3 class="ap-block-title">What's in the book right now</h3>
              <span class="ap-block-sub">${sub}</span>
            </div>
            <div class="ap-holdings-scroll">
              <table class="ap-holdings">
                <thead>
                  <tr>
                    <th>Bought</th>
                    <th>Ticker</th>
                    <th>Strategy</th>
                    <th class="ap-row-num">Entry</th>
                    <th class="ap-row-num">Now</th>
                    <th class="ap-row-num">P&amp;L</th>
                    <th>Why</th>
                  </tr>
                </thead>
                <tbody>${rowsHtml}</tbody>
              </table>
            </div>
          </div>
        `;
      })()}

      ${positionsBlock}

      <!-- BLOCK 4: TRADE LEDGER — every entry & exit autopilot has made -->
      ${(() => {
        const all = (_regimeRunnerTrades && _regimeRunnerTrades.trades) || [];
        const totalClosed = (_regimeRunnerTrades && _regimeRunnerTrades.totalClosed) || 0;
        const totalOpen   = (_regimeRunnerTrades && _regimeRunnerTrades.totalOpen) || 0;
        // Filter
        let rows = all;
        if (_ledgerFilter === 'closed') rows = rows.filter(r => r.kind === 'closed');
        else if (_ledgerFilter === 'open') rows = rows.filter(r => r.kind === 'open');
        else if (_ledgerFilter && _ledgerFilter.startsWith('regime:')) {
          const rid = _ledgerFilter.split(':')[1];
          rows = rows.filter(r => r.regimeId === rid);
        }
        const total = rows.length;
        const shown = rows.slice(0, _ledgerLimit);

        const filterChip = (key, label, count) => {
          const active = (_ledgerFilter === key) ? 'is-active' : '';
          return `<button type="button" class="ap-ledger-chip ${active}" data-filter="${escapeHtml(key)}">${escapeHtml(label)}<span class="ap-ledger-chip-n">${count}</span></button>`;
        };

        // Per-regime counts for the filter chips
        const perRegime = {};
        all.forEach(r => { perRegime[r.regimeId] = (perRegime[r.regimeId] || 0) + 1; });

        // One row per ACTION (buy or sell), not per trade. Closed trades
        // produce 2 rows (BUY + SELL); open positions produce 1 (BUY).
        // 5 columns: Date · Action · Ticker (strategy) · Price · Why/Result
        const _fmtFriendlyDate = (iso) => {
          if (!iso) return '—';
          try {
            const d = new Date(iso + 'T12:00:00');
            const days = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
            const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
            return `${days[d.getDay()]} ${months[d.getMonth()]} ${d.getDate()}`;
          } catch (e) { return iso; }
        };

        const _whyText = (srcs) => {
          if (!srcs || !srcs.length) return 'manual';
          return srcs.slice(0, 4).join(' + ');
        };

        const tradeActionRows = (t) => {
          const isClosed = t.kind === 'closed';
          const sources = t.sources || [];
          const buyRow = `
            <tr class="ap-ledger-row ap-ledger-row--buy" data-ticker="${escapeHtml(t.ticker || '')}">
              <td class="ap-ledger-date">${_fmtFriendlyDate(t.entryDate)}</td>
              <td><span class="ap-ledger-action ap-ledger-action--buy">BOUGHT</span></td>
              <td><strong>${escapeHtml(t.ticker || '')}</strong><span class="ap-ledger-strat-inline"> · ${escapeHtml(t.regimeName || t.regimeId)}</span></td>
              <td class="ap-ledger-price">$${(t.entryPrice || 0).toFixed(2)}</td>
              <td class="ap-ledger-why"><span class="ap-ledger-because">because:</span> ${escapeHtml(_whyText(sources))}</td>
            </tr>
          `;
          if (!isClosed) {
            // Open position — add a "holding" row showing current state
            const now = t.currentPrice || t.entryPrice || 0;
            const entry = t.entryPrice || 0;
            const pnl = entry ? ((now - entry) / entry * 100) : 0;
            const pnlCls = pnl >= 0 ? 'bull' : 'bear';
            const holdRow = `
              <tr class="ap-ledger-row ap-ledger-row--hold" data-ticker="${escapeHtml(t.ticker || '')}">
                <td class="ap-ledger-date">— now —</td>
                <td><span class="ap-ledger-action ap-ledger-action--hold">HOLDING</span></td>
                <td>${escapeHtml(t.ticker || '')}</td>
                <td class="ap-ledger-price">$${now.toFixed(2)} ${t.isStale ? '<span class="ap-ledger-stale">stale</span>' : `<span class="${pnlCls}">(${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)}%)</span>`}</td>
                <td class="ap-ledger-why ap-ledger-why--meta">stop $${(t.stopLoss || 0).toFixed(2)} · target $${(t.takeProfit || 0).toFixed(2)}</td>
              </tr>
            `;
            return buyRow + holdRow;
          }
          // Closed: add SELL row underneath BUY
          const ret = t.returnPct || 0;
          const retCls = ret >= 0 ? 'bull' : 'bear';
          const pnl = t.pnl || 0;
          const pnlCls = pnl >= 0 ? 'bull' : 'bear';
          const reasonText = {
            'stop': 'hit stop-loss',
            'target': 'hit profit target',
            'max_hold': 'max hold time reached',
            'max-hold': 'max hold time reached',
            'still_open_at_end': 'forced close',
          }[t.exitReason] || (t.exitReason || 'unknown');
          const sellRow = `
            <tr class="ap-ledger-row ap-ledger-row--sell" data-ticker="${escapeHtml(t.ticker || '')}">
              <td class="ap-ledger-date">${_fmtFriendlyDate(t.exitDate)}</td>
              <td><span class="ap-ledger-action ap-ledger-action--sell">SOLD</span></td>
              <td>${escapeHtml(t.ticker || '')}</td>
              <td class="ap-ledger-price">$${(t.exitPrice || 0).toFixed(2)} <span class="${retCls}">(${ret >= 0 ? '+' : ''}${ret.toFixed(2)}%)</span></td>
              <td class="ap-ledger-why"><span class="${pnlCls}">${pnl >= 0 ? '+' : '−'}$${Math.abs(pnl).toFixed(2)}</span> · ${escapeHtml(reasonText)}${t.alphaPct != null ? ` · α ${t.alphaPct >= 0 ? '+' : ''}${t.alphaPct.toFixed(1)}pp` : ''}</td>
            </tr>
          `;
          return buyRow + sellRow;
        };

        return `
          <div class="ap-block ap-block--ledger">
            <div class="ap-block-h">
              <h3 class="ap-block-title">Every trade autopilot has made</h3>
              <span class="ap-block-sub">${totalClosed} closed · ${totalOpen} open · click ticker for detail</span>
            </div>
            <div class="ap-ledger-filters">
              ${filterChip('all', 'All', all.length)}
              ${filterChip('closed', 'Closed', totalClosed)}
              ${filterChip('open', 'Open', totalOpen)}
              ${Object.entries(perRegime).map(([rid, n]) => filterChip('regime:' + rid, rid.replace('smart-money-convergence','SMC').replace('ultra-fresh','Ultra').replace('activist-13d','13D').replace('anomaly-edge','AE').replace('mid-cap-only','Mid'), n)).join('')}
            </div>
            <table class="ap-ledger ap-ledger--blotter">
              <thead><tr>
                <th>Date</th>
                <th>Action</th>
                <th>Ticker (strategy)</th>
                <th class="ap-row-num">Price</th>
                <th>Why / Result</th>
              </tr></thead>
              <tbody>${shown.map(tradeActionRows).join('') || '<tr><td colspan="5" class="ap-ledger-empty">No trades yet.</td></tr>'}</tbody>
            </table>
            ${total > _ledgerLimit ? `<button type="button" class="ap-btn ap-btn--ghost ap-ledger-more" id="rr-ledger-more">Show all ${total}</button>` : ''}
          </div>
        `;
      })()}

      <!-- COMPACT FOOTER -->
      <div class="ap-footer">
        <button type="button" class="ap-btn ap-btn--ghost" id="rr-show-positions">${showPosLabel}</button>
        <span class="ap-footer-spacer"></span>
        <button type="button" class="ap-btn ap-btn--ghost" id="rr-trigger-entry" title="Force entry cycle now">Run entry</button>
        <button type="button" class="ap-btn ap-btn--theme" id="rr-theme-toggle" title="${curTheme === 'dark' ? 'Light mode' : 'Dark mode'}">${themeIcon}</button>
      </div>
    `;

    document.getElementById('rr-trigger-entry')?.addEventListener('click', () => _triggerRegimeCycle('entry'));
    document.getElementById('rr-theme-toggle')?.addEventListener('click', _toggleAutopilotTheme);
    document.getElementById('rr-show-positions')?.addEventListener('click', () => {
      _showAutopilotPositions = !_showAutopilotPositions;
      renderRegimeRunner();
    });
    document.getElementById('rr-ledger-more')?.addEventListener('click', () => {
      _ledgerLimit = _ledgerLimit + 50;
      renderRegimeRunner();
    });
    el.querySelectorAll('.ap-ledger-chip[data-filter]').forEach(btn => {
      btn.addEventListener('click', () => {
        _ledgerFilter = btn.dataset.filter;
        _ledgerLimit = 25;
        renderRegimeRunner();
      });
    });
    el.querySelectorAll('.ap-ledger-row[data-ticker]').forEach(row => {
      row.addEventListener('click', () => {
        const t = row.dataset.ticker;
        if (t && typeof openDetailByTicker === 'function') openDetailByTicker(t);
      });
    });
    document.getElementById('rr-resume-all')?.addEventListener('click', async () => {
      if (!confirm('Resume all halted regimes?')) return;
      try {
        await fetchJSON(`${CGI_BIN}/api.py/regimes/runner/resume`);
        if (typeof showToast === 'function') showToast('All halts cleared', 'success');
        fetchRegimeRunner();
      } catch (e) {
        if (typeof showToast === 'function') showToast(`Resume failed: ${e}`, 'error');
      }
    });
    el.querySelectorAll('.ap-pos[data-ticker]').forEach(card => {
      card.addEventListener('click', () => {
        const t = card.dataset.ticker;
        if (t && typeof openDetailByTicker === 'function') openDetailByTicker(t);
      });
    });
    // Current Holdings table rows are click-to-detail too
    el.querySelectorAll('.ap-hold-row[data-ticker]').forEach(row => {
      row.addEventListener('click', () => {
        const t = row.dataset.ticker;
        if (t && typeof openDetailByTicker === 'function') openDetailByTicker(t);
      });
    });
    // Last-24h narrative cards are click-to-detail too
    el.querySelectorAll('.ap-narr-row[data-ticker]').forEach(row => {
      row.addEventListener('click', () => {
        const t = row.dataset.ticker;
        if (t && typeof openDetailByTicker === 'function') openDetailByTicker(t);
      });
    });
    // Signal Constellation: click a node to filter the dashboard to that signal
    el.querySelectorAll('.ap-sig-node[data-sig]').forEach(node => {
      node.addEventListener('click', () => {
        const sig = node.dataset.sig;
        _apSignalFilter = (_apSignalFilter === sig) ? null : sig;
        renderRegimeRunner();
      });
    });
    document.getElementById('rr-sigfilter-clear')?.addEventListener('click', () => {
      _apSignalFilter = null;
      renderRegimeRunner();
    });

    // === Game-feel: countdown, number tween, trade flashes, curve hover, tier celebration, achievements ===
    _apStartCountdown();
    _apTweenHeadline(aggRet);
    _apDetectNewTrades((_regimeRunnerTrades && _regimeRunnerTrades.trades) || []);
    _apAttachCurveHover();
    _apCheckTierCrossing();
    _apCheckSniperEngagement();
    // Compute alphaPp + maxDD again here (cheap) for the achievement check
    try {
      const _allT = (_regimeRunnerTrades && _regimeRunnerTrades.trades) || [];
      const _closed = _allT.filter(t => t.kind === 'closed' && t.exitDate);
      const _startCap = (agg.capital || 50000);
      const _curEq = (agg.totalEquity || _startCap);
      const _portRet = _startCap ? (_curEq - _startCap) / _startCap * 100 : 0;
      const _spyHist = (_regimeRunnerSpy && _regimeRunnerSpy.history) || [];
      const _spyRet = (_spyHist.length >= 2) ? ((_spyHist[_spyHist.length-1].close - _spyHist[0].close) / _spyHist[0].close * 100) : 0;
      const _alphaPp = _portRet - _spyRet;
      // Quick max DD pass on cumulative running P&L
      const _byDate = {};
      _closed.forEach(t => { _byDate[t.exitDate] = (_byDate[t.exitDate] || 0) + (t.pnl || 0); });
      const _dates = Object.keys(_byDate).sort();
      let _peak = _startCap, _running = _startCap, _maxDD = 0;
      _dates.forEach(d => { _running += _byDate[d]; _peak = Math.max(_peak, _running); const dd = ((_running - _peak) / _peak) * 100; if (dd < _maxDD) _maxDD = dd; });
      _apCheckAchievements(_allT, _alphaPp, _maxDD);
    } catch (e) { console.warn('achievement check failed', e); }
  }
  window.renderRegimeRunner = renderRegimeRunner;

  // === Game-feel helpers ===
  let _apCountdownInterval = null;
  function _apStartCountdown() {
    if (_apCountdownInterval) clearInterval(_apCountdownInterval);
    const tick = () => {
      const el = document.getElementById('rr-countdown');
      if (!el) { clearInterval(_apCountdownInterval); _apCountdownInterval = null; return; }
      const entryT = el.dataset.target;
      const exitT  = el.dataset.exitTarget;
      const now = new Date();
      let bestMs = Infinity, label = 'NEXT SCAN';
      if (entryT) {
        const diff = new Date(entryT) - now;
        if (diff > 0 && diff < bestMs) { bestMs = diff; label = 'NEXT ENTRY'; }
      }
      if (exitT) {
        const diff = new Date(exitT) - now;
        if (diff > 0 && diff < bestMs) { bestMs = diff; label = 'NEXT EXIT'; }
      }
      const labelEl = el.querySelector('.ap-countdown-label');
      const timeEl  = el.querySelector('.ap-countdown-time');
      if (labelEl) labelEl.textContent = label;
      if (!isFinite(bestMs) || bestMs <= 0) { if (timeEl) timeEl.textContent = 'pending'; return; }
      const h = Math.floor(bestMs / 3600000);
      const m = Math.floor((bestMs % 3600000) / 60000);
      const s = Math.floor((bestMs % 60000) / 1000);
      const txt = h > 0
        ? `${h}h ${String(m).padStart(2,'0')}m`
        : `${m}:${String(s).padStart(2,'0')}`;
      if (timeEl) timeEl.textContent = txt;
      // Pulse when under 60 seconds
      if (bestMs < 60000) el.classList.add('ap-countdown--imminent');
      else el.classList.remove('ap-countdown--imminent');
    };
    tick();
    _apCountdownInterval = setInterval(tick, 1000);
  }

  let _apLastHeadline = null;
  function _apTweenHeadline(toVal) {
    const el = document.getElementById('rr-headline-num');
    if (!el) return;
    const fromVal = (_apLastHeadline == null) ? toVal : _apLastHeadline;
    _apLastHeadline = toVal;
    if (Math.abs(fromVal - toVal) < 0.005) {
      el.textContent = (toVal >= 0 ? '+' : '') + toVal.toFixed(2) + '%';
      return;
    }
    // Pixar note: anticipation (compress) → overshoot → settle.
    el.classList.add('ap-headline-num--anticipate');
    setTimeout(() => {
      el.classList.remove('ap-headline-num--anticipate');
      el.classList.add('ap-headline-num--release');
      const start = performance.now();
      const dur = 720;
      const fmt = (v) => (v >= 0 ? '+' : '') + v.toFixed(2) + '%';
      // easeOutBack — overshoots target by ~5% before settling
      const c1 = 1.20, c3 = c1 + 1;
      const step = (t) => {
        const p = Math.min(1, (t - start) / dur);
        const eased = 1 + c3 * Math.pow(p - 1, 3) + c1 * Math.pow(p - 1, 2);
        const cur = fromVal + (toVal - fromVal) * eased;
        el.textContent = fmt(cur);
        if (p < 1) requestAnimationFrame(step);
        else setTimeout(() => el.classList.remove('ap-headline-num--release'), 200);
      };
      requestAnimationFrame(step);
    }, 130);
  }

  // === Milestone celebration: confetti + centered toast when alpha tier crosses up ===
  const _AP_TIER_ORDER = ['lose','flat','beat','strong','excep','legend'];
  const _AP_TIER_LABELS = {
    lose: 'LOSING TO MARKET', flat: 'FLAT', beat: 'BEATING THE MARKET',
    strong: 'STRONG ALPHA', excep: 'EXCEPTIONAL', legend: 'LEGENDARY',
  };
  function _apCheckTierCrossing() {
    const badge = document.querySelector('.ap-tier-badge');
    if (!badge) return;
    const m = badge.className.match(/ap-tier-badge--(\w+)/);
    if (!m) return;
    const currentTier = m[1];
    let prevTier;
    try { prevTier = localStorage.getItem('apLastAlphaTier'); } catch (e) { prevTier = null; }
    const curIdx = _AP_TIER_ORDER.indexOf(currentTier);
    const prevIdx = _AP_TIER_ORDER.indexOf(prevTier || '');
    if (curIdx > prevIdx && prevIdx >= 0) {
      // Crossed UP. Celebrate.
      _apFireMilestoneCelebration(_AP_TIER_LABELS[currentTier] || currentTier.toUpperCase());
    }
    try { localStorage.setItem('apLastAlphaTier', currentTier); } catch (e) {}
  }

  // === SNIPER ENGAGEMENT ALERT ===
  // The sniper taking a position is a rare, high-conviction event. Alert hard:
  // a persistent banner (survives refresh until dismissed) + a browser notification
  // (fires even when the tab is backgrounded). "Don't miss the shot."
  let _apSniperBannerShownFor = null;
  function _apCheckSniperEngagement() {
    const sn = _regimeSniper;
    const engagements = (sn && sn.engagements) || [];
    if (!engagements.length) return;
    const newest = engagements[0];   // sorted desc by ts server-side
    let lastAcked;
    try { lastAcked = localStorage.getItem('apSniperLastAck'); } catch (e) { lastAcked = null; }
    // First-ever load: snapshot without alerting (avoid alerting on history)
    if (lastAcked === null) {
      try { localStorage.setItem('apSniperLastAck', newest.id); } catch (e) {}
      return;
    }
    if (newest.id === lastAcked) return;            // already seen
    if (_apSniperBannerShownFor === newest.id) return;  // banner already up this session
    _apSniperBannerShownFor = newest.id;
    // Count how many new engagements since last ack
    const ackIdx = engagements.findIndex(e => e.id === lastAcked);
    const fresh = ackIdx === -1 ? engagements.slice(0, 5) : engagements.slice(0, ackIdx);
    _apFireSniperAlert(fresh);
  }

  function _apFireSniperAlert(engagements) {
    const lead = engagements[0];
    const more = engagements.length - 1;
    const sizeStr = lead.sizePct != null ? `${lead.sizePct}% of book` : '';
    const patternStr = (lead.pattern || '').replace('_', ' ');
    const priceStr = lead.price != null ? `$${Number(lead.price).toFixed(2)}` : '';
    const headline = `🎯 SNIPER ENGAGED — ${lead.ticker}`;
    const detail = `Bought ${lead.ticker} ${priceStr} · ${sizeStr}${patternStr ? ' · ' + patternStr : ''}${more > 0 ? ` (+${more} more)` : ''}`;

    // 1. Browser notification (works when tab is backgrounded)
    try {
      if ('Notification' in window) {
        if (Notification.permission === 'granted') {
          new Notification(headline, { body: detail, tag: 'sniper-' + lead.id, requireInteraction: true });
        } else if (Notification.permission !== 'denied') {
          Notification.requestPermission().then(p => {
            if (p === 'granted') new Notification(headline, { body: detail, tag: 'sniper-' + lead.id, requireInteraction: true });
          });
        }
      }
    } catch (e) {}

    // 2. Persistent in-app banner (survives re-render, dismiss to ack)
    const existing = document.getElementById('rr-sniper-alert');
    if (existing) existing.remove();
    const el = document.createElement('div');
    el.id = 'rr-sniper-alert';
    el.className = 'ap-sniper-alert';
    el.innerHTML = `
      <div class="ap-sniper-alert-pulse"></div>
      <div class="ap-sniper-alert-icon">🎯</div>
      <div class="ap-sniper-alert-body">
        <div class="ap-sniper-alert-h">SNIPER ENGAGED</div>
        <div class="ap-sniper-alert-d"><strong>${(lead.ticker||'').replace(/[<>&]/g,'')}</strong> ${priceStr} · ${sizeStr}${patternStr ? ' · ' + patternStr.replace(/[<>&]/g,'') : ''}${more > 0 ? ` <span class="ap-sniper-alert-more">+${more} more</span>` : ''}</div>
      </div>
      <button type="button" class="ap-sniper-alert-x" title="Acknowledge">Got it ✓</button>
    `;
    document.body.appendChild(el);
    el.querySelector('.ap-sniper-alert-x')?.addEventListener('click', () => {
      try { localStorage.setItem('apSniperLastAck', lead.id); } catch (e) {}
      el.classList.add('ap-sniper-alert--out');
      setTimeout(() => el.remove(), 350);
    });

    // 3. Reuse the big centered celebration for visual punch
    if (typeof _apBigEvent === 'function') {
      _apBigEvent({ kind: 'entry', ticker: lead.ticker, price: lead.price,
                    strategy: 'THE SNIPER', sources: lead.sources || [] });
    }
    if (typeof _apSpawnConfetti === 'function') _apSpawnConfetti();
  }

  function _apFireMilestoneCelebration(label) {
    // Big centered toast banner
    const banner = document.createElement('div');
    banner.className = 'ap-milestone-banner';
    banner.innerHTML = `
      <div class="ap-milestone-icon">🏆</div>
      <div class="ap-milestone-body">
        <div class="ap-milestone-h">TIER UP</div>
        <div class="ap-milestone-l">${label.replace(/[<>&]/g,'')}</div>
      </div>
    `;
    document.body.appendChild(banner);
    setTimeout(() => banner.classList.add('ap-milestone-banner--out'), 2800);
    setTimeout(() => banner.remove(), 3400);
    _apSpawnConfetti();
  }

  function _apSpawnConfetti() {
    const colors = ['#22c55e','#16a34a','#fbbf24','#f59e0b','#6366f1','#ec4899','#06b6d4'];
    const layer = document.createElement('div');
    layer.className = 'ap-confetti-layer';
    document.body.appendChild(layer);
    const N = 90;
    for (let i = 0; i < N; i++) {
      const p = document.createElement('div');
      p.className = 'ap-confetti';
      const size = 6 + Math.random() * 8;
      const left = Math.random() * 100;
      const delay = Math.random() * 0.35;
      const duration = 1.6 + Math.random() * 1.6;
      const drift = (Math.random() - 0.5) * 220;
      const rot = (Math.random() - 0.5) * 720;
      p.style.cssText = `
        left: ${left}%;
        width: ${size}px; height: ${size * 0.6}px;
        background: ${colors[i % colors.length]};
        animation: ap-confetti-fall ${duration}s cubic-bezier(0.34, 0.5, 0.6, 1) ${delay}s forwards;
        --drift: ${drift}px; --rot: ${rot}deg;
      `;
      layer.appendChild(p);
    }
    setTimeout(() => layer.remove(), 4200);
  }

  let _apLastTradeKeys = null;
  function _apTradeKey(t) {
    return `${t.regimeId}|${t.ticker}|${t.entryDate}|${t.kind === 'closed' ? ('x:' + t.exitDate) : 'o'}`;
  }
  function _apDetectNewTrades(trades) {
    const currentKeys = new Set(trades.map(_apTradeKey));
    // First render: just snapshot, don't flash everything
    if (_apLastTradeKeys === null) { _apLastTradeKeys = currentKeys; return; }
    const newOnes = [];
    currentKeys.forEach(k => { if (!_apLastTradeKeys.has(k)) {
      const t = trades.find(tt => _apTradeKey(tt) === k);
      if (t) newOnes.push(t);
    }});
    _apLastTradeKeys = currentKeys;
    // Cap at 4 flashes per refresh to avoid overflow
    newOnes.slice(0, 4).forEach((t, i) => setTimeout(() => _apTradeFlash(t), i * 250));
  }

  function _apAttachCurveHover() {
    const svg = document.getElementById('rr-perf-svg');
    const d   = window._apPerfCurve;
    if (!svg || !d) return;
    const cursor   = document.getElementById('rr-perf-cursor');
    const cPort    = document.getElementById('rr-perf-cursor-port');
    const cSpy     = document.getElementById('rr-perf-cursor-spy');
    const tip      = document.getElementById('rr-perf-tooltip');
    if (!cursor || !cPort || !cSpy || !tip) return;
    const tipDate  = tip.querySelector('.ap-perf-tip-date');
    const tipPortV = tip.querySelector('.ap-perf-tip-v--port');
    const tipSpyV  = tip.querySelector('.ap-perf-tip-v--spy');
    const tipAlphaV= tip.querySelector('.ap-perf-tip-v--alpha');

    const onMove = (e) => {
      const rect = svg.getBoundingClientRect();
      const xRel = e.clientX - rect.left;
      // Convert pixel x → viewBox x
      const xVB = (xRel / rect.width) * d.W;
      // Find nearest point index
      let bestI = 0, bestD = Infinity;
      for (let i = 0; i < d.n; i++) {
        const px = d.PAD_X + i * d.xStep;
        const dd = Math.abs(px - xVB);
        if (dd < bestD) { bestD = dd; bestI = i; }
      }
      const px = d.PAD_X + bestI * d.xStep;
      const port = d.portPoints[bestI];
      const spy  = d.spyPoints[bestI];
      const portY = (d.H - d.PAD_B) - ((port.value - d.yMin) / d.yRange) * (d.H - d.PAD_T - d.PAD_B);
      const spyY  = (d.H - d.PAD_B) - ((spy.value  - d.yMin) / d.yRange) * (d.H - d.PAD_T - d.PAD_B);
      cursor.setAttribute('x1', px); cursor.setAttribute('x2', px);
      cursor.style.opacity = 1;
      cPort.setAttribute('cx', px); cPort.setAttribute('cy', portY); cPort.style.opacity = 1;
      cSpy.setAttribute('cx', px);  cSpy.setAttribute('cy', spyY);   cSpy.style.opacity = 1;

      // Format and position tooltip
      const portPct = ((port.value - d.startCapital) / d.startCapital) * 100;
      const spyPct  = ((spy.value  - d.startCapital) / d.startCapital) * 100;
      const alphaPct = portPct - spyPct;
      tipDate.textContent = port.date || '—';
      tipPortV.textContent = `$${port.value.toLocaleString(undefined, {maximumFractionDigits:0})} (${portPct >= 0 ? '+' : ''}${portPct.toFixed(2)}%)`;
      tipSpyV.textContent  = `$${spy.value.toLocaleString(undefined,  {maximumFractionDigits:0})} (${spyPct  >= 0 ? '+' : ''}${spyPct.toFixed(2)}%)`;
      tipAlphaV.textContent = `${alphaPct >= 0 ? '+' : ''}${alphaPct.toFixed(2)} pp`;
      tipAlphaV.className = 'ap-perf-tip-v ap-perf-tip-v--alpha ' + (alphaPct >= 0 ? 'bull' : 'bear');
      // Position tooltip near cursor but clamp inside container
      const container = svg.parentElement;
      const cRect = container.getBoundingClientRect();
      let leftPx = (px / d.W) * rect.width + 14;
      const tipW = 160;
      if (leftPx + tipW > cRect.width - 8) leftPx = (px / d.W) * rect.width - tipW - 14;
      tip.style.left = `${Math.max(8, leftPx)}px`;
      tip.style.top  = `8px`;
      tip.style.opacity = 1;
    };
    const onLeave = () => {
      cursor.style.opacity = 0;
      cPort.style.opacity = 0;
      cSpy.style.opacity = 0;
      tip.style.opacity = 0;
    };
    svg.addEventListener('mousemove', onMove);
    svg.addEventListener('mouseleave', onLeave);
  }

  // Friendly labels for the signal sources used in popups
  const _AP_SIG_LABELS = {
    insider: 'Insider buys', institutional: '13F flows', congress: 'Congress',
    political: 'Political bets', activist: 'Activist 13D', edgar: 'EDGAR filings',
    short_interest: 'Short squeeze', uoa: 'Unusual options', supply_chain: 'Supply chain',
    social_velocity: 'Social velocity', prediction: 'Prediction model',
    'chicanery:power_triangle':   '🕸️ Power Triangle',
    'chicanery:spousal_conflict': '🕸️ Spousal Conflict',
    'chicanery:revolving_door':   '🕸️ Revolving Door',
    'chicanery:court_capture':    '🕸️ Court Capture',
    'chicanery:fara_convergence': '🕸️ FARA Convergence',
  };
  const _AP_SIG_BLURBS = {
    insider: 'Insiders (CFO, directors) bought their own stock — usually a confidence signal',
    institutional: 'Hedge funds & asset managers filed 13F increases — smart money rotating in',
    congress: 'A US Congress member disclosed a recent buy — political access trading',
    political: 'Prediction markets & PAC money lean bullish on a related catalyst',
    activist: 'A 13D filing — someone took >5% with intent to push change',
    edgar: 'Fresh material filing on EDGAR (8-K, S-1) within the freshness window',
    short_interest: 'Short interest spiked + price holding = potential squeeze setup',
    uoa: 'Unusual options activity — heavy call volume relative to baseline',
    supply_chain: 'Supplier or customer signaled accelerating demand',
    social_velocity: 'Mention velocity on social/forums jumped above baseline',
    prediction: 'Internal ML model scored this name as high-conviction',
    chicanery: 'Cross-source compromise patterns: company lobbies committee × member trades stock × committee has upcoming action. Power Triangle, Spousal Conflict, Revolving Door, Court Capture, FARA Convergence. The edge isn\'t clairvoyance — it\'s being inside the room.',
  };

  // === BIG centered event popup — the dopamine machine ===
  function _apBigEvent(cfg) {
    // cfg = { kind: 'entry'|'win'|'loss', ticker, price, strategy, sources, pnl, returnPct, exitReason, daysHeld }
    const layer = document.body;
    const card = document.createElement('div');
    card.className = `ap-bigevent ap-bigevent--${cfg.kind}`;
    const sources = cfg.sources || [];
    const combo = sources.length;
    const comboLabel = combo >= 10 ? 'FULL STACK COMBO'
                     : combo >= 8  ? 'SIGNAL STORM'
                     : combo >= 5  ? `${combo}-SIGNAL COMBO`
                     : null;
    const sigChipsHtml = sources.slice(0, 8).map((s, i) =>
      `<span class="ap-bigevent-chip" style="animation-delay:${(0.18 + i * 0.07).toFixed(2)}s">${(_AP_SIG_LABELS[s] || s).replace(/[<>&]/g,'')}</span>`
    ).join('');

    if (cfg.kind === 'entry') {
      card.innerHTML = `
        <div class="ap-bigevent-header">🎯 <span>INTEL LOCKED</span></div>
        <div class="ap-bigevent-ticker">${(cfg.ticker || '').toString().replace(/[<>&]/g,'')}</div>
        <div class="ap-bigevent-sub">Buy @ <strong>$${(cfg.price || 0).toFixed(2)}</strong> · ${(cfg.strategy || '').toString().replace(/[<>&]/g,'')}</div>
        <div class="ap-bigevent-chips">${sigChipsHtml}</div>
        ${comboLabel ? `<div class="ap-bigevent-combo">⚡ ${comboLabel}</div>` : ''}
      `;
    } else if (cfg.kind === 'win') {
      const pnlAbs = Math.abs(cfg.pnl || 0);
      const days = cfg.daysHeld ? ` in ${cfg.daysHeld} day${cfg.daysHeld > 1 ? 's' : ''}` : '';
      const credit = sources.length
        ? `${(_AP_SIG_LABELS[sources[0]] || sources[0])}${sources[1] ? ' + ' + (_AP_SIG_LABELS[sources[1]] || sources[1]) : ''} paid off`
        : 'Signal converged';
      card.innerHTML = `
        <div class="ap-bigevent-header">💰 <span>WIN</span></div>
        <div class="ap-bigevent-num">+$${pnlAbs.toFixed(0)}</div>
        <div class="ap-bigevent-sub"><strong>${(cfg.ticker || '').toString().replace(/[<>&]/g,'')}</strong> · ${(cfg.returnPct || 0) >= 0 ? '+' : ''}${(cfg.returnPct || 0).toFixed(2)}%${days}</div>
        <div class="ap-bigevent-credit">${credit.replace(/[<>&]/g,'')}</div>
      `;
      _apFlashScreen('rgba(34,197,94,0.18)');
      _apSpawnConfetti();
    } else if (cfg.kind === 'loss') {
      const pnlAbs = Math.abs(cfg.pnl || 0);
      const reasonNice = ({ stop: 'Stop-loss hit', target: 'Target', max_hold: 'Max-hold reached', 'max-hold': 'Max-hold reached' }[cfg.exitReason] || (cfg.exitReason || 'Closed'));
      card.innerHTML = `
        <div class="ap-bigevent-header">⛔ <span>STOPPED</span></div>
        <div class="ap-bigevent-num ap-bigevent-num--bear">−$${pnlAbs.toFixed(0)}</div>
        <div class="ap-bigevent-sub"><strong>${(cfg.ticker || '').toString().replace(/[<>&]/g,'')}</strong> · ${(cfg.returnPct || 0).toFixed(2)}%</div>
        <div class="ap-bigevent-credit">${reasonNice.replace(/[<>&]/g,'')}</div>
      `;
      _apFlashScreen('rgba(220,38,38,0.10)');
    }
    layer.appendChild(card);
    setTimeout(() => card.classList.add('ap-bigevent--out'), cfg.kind === 'win' ? 3600 : 3200);
    setTimeout(() => card.remove(), cfg.kind === 'win' ? 4200 : 3800);
  }

  function _apFlashScreen(color) {
    const flash = document.createElement('div');
    flash.className = 'ap-screen-flash';
    flash.style.background = color;
    document.body.appendChild(flash);
    setTimeout(() => flash.classList.add('ap-screen-flash--out'), 80);
    setTimeout(() => flash.remove(), 720);
  }

  // === Achievement system ===
  const _AP_ACHIEVEMENTS = [
    { id: 'first-win',   icon: '🩸', label: 'First Blood',           desc: 'Closed your first winning trade' },
    { id: 'streak-5',    icon: '🔥', label: 'Five In A Row',         desc: 'Won 5 trades in a row' },
    { id: 'streak-10',   icon: '🔥', label: 'Hot Hand',              desc: '10 wins in a row' },
    { id: 'streak-25',   icon: '🌋', label: 'On Fire',               desc: '25 wins in a row' },
    { id: 'streak-50',   icon: '💎', label: 'Untouchable',           desc: '50 wins in a row' },
    { id: 'profit-100',  icon: '💵', label: 'First Hundred',         desc: '$100 cumulative profit' },
    { id: 'profit-500',  icon: '💰', label: 'Halfway to a Grand',    desc: '$500 cumulative profit' },
    { id: 'profit-1000', icon: '🏆', label: 'Grand Master',          desc: '$1,000 cumulative profit' },
    { id: 'profit-5000', icon: '👑', label: 'High Roller',           desc: '$5,000 cumulative profit' },
    { id: 'all-signals', icon: '🧬', label: 'Polyglot',              desc: 'Traded on all 11 signal types' },
    { id: 'combo-5',     icon: '⚡', label: 'Combo Kid',              desc: '5-signal convergence on one trade' },
    { id: 'combo-8',     icon: '🌀', label: 'Signal Storm',          desc: '8-signal convergence' },
    { id: 'combo-10',    icon: '🎆', label: 'Full Stack',            desc: '10-signal convergence' },
    { id: 'beat-spy',    icon: '📈', label: 'Beating The Market',    desc: 'Crossed +1pp alpha vs SPY' },
    { id: 'no-dd',       icon: '🧘', label: 'Iron Stomach',          desc: 'Max drawdown stayed under 1%' },
  ];
  function _apCheckAchievements(trades, alphaPp, maxDD) {
    let stored = [];
    try { stored = JSON.parse(localStorage.getItem('apAchievements') || '[]'); } catch (e) {}
    const unlocked = new Set(stored);
    const isInit = localStorage.getItem('apAchievementsInit') === '1';
    const closed = trades.filter(t => t.kind === 'closed');
    const wins = closed.filter(t => (t.pnl || 0) > 0);
    const totalProfit = closed.reduce((s, t) => s + (t.pnl || 0), 0);
    const sorted = [...closed].sort((a, b) => (b.exitDate || '').localeCompare(a.exitDate || ''));
    let streak = 0;
    for (const t of sorted) { if ((t.pnl || 0) > 0) streak++; else break; }
    const sigSet = new Set();
    closed.forEach(t => (t.sources || []).forEach(s => sigSet.add(s)));
    const maxCombo = closed.reduce((m, t) => Math.max(m, (t.sources || []).length), 0);

    const conditions = {
      'first-win':   wins.length >= 1,
      'streak-5':    streak >= 5,
      'streak-10':   streak >= 10,
      'streak-25':   streak >= 25,
      'streak-50':   streak >= 50,
      'profit-100':  totalProfit >= 100,
      'profit-500':  totalProfit >= 500,
      'profit-1000': totalProfit >= 1000,
      'profit-5000': totalProfit >= 5000,
      'all-signals': sigSet.size >= 11,
      'combo-5':     maxCombo >= 5,
      'combo-8':     maxCombo >= 8,
      'combo-10':    maxCombo >= 10,
      'beat-spy':    alphaPp >= 1,
      'no-dd':       closed.length >= 20 && maxDD > -1,
    };

    const newly = [];
    _AP_ACHIEVEMENTS.forEach(a => {
      if (conditions[a.id] && !unlocked.has(a.id)) {
        unlocked.add(a.id);
        if (isInit) newly.push(a);  // only celebrate on subsequent runs
      }
    });
    try {
      localStorage.setItem('apAchievements', JSON.stringify([...unlocked]));
      localStorage.setItem('apAchievementsInit', '1');
    } catch (e) {}
    // On the very first load, fire the rarest already-earned achievement as a "here's where you stand" reveal
    if (!isInit) {
      const rarestEarned = _AP_ACHIEVEMENTS.slice().reverse().find(a => conditions[a.id]);
      if (rarestEarned) setTimeout(() => _apFireAchievement(rarestEarned), 1500);
    }
    newly.forEach((a, i) => setTimeout(() => _apFireAchievement(a), 1500 + i * 1300));
  }

  function _apFireAchievement(a) {
    const card = document.createElement('div');
    card.className = 'ap-achievement';
    card.innerHTML = `
      <div class="ap-achievement-ribbon">ACHIEVEMENT UNLOCKED</div>
      <div class="ap-achievement-body">
        <div class="ap-achievement-icon">${a.icon}</div>
        <div class="ap-achievement-text">
          <div class="ap-achievement-label">${a.label.replace(/[<>&]/g,'')}</div>
          <div class="ap-achievement-desc">${a.desc.replace(/[<>&]/g,'')}</div>
        </div>
      </div>
    `;
    document.body.appendChild(card);
    setTimeout(() => card.classList.add('ap-achievement--out'), 4400);
    setTimeout(() => card.remove(), 5000);
  }

  function _apTradeFlash(t) {
    // EQ surge: amplify the equalizer bars briefly so the engine "reacts" to the event
    const eq = document.querySelector('.ap-eqbars');
    if (eq) {
      eq.classList.add('ap-eqbars--surge');
      setTimeout(() => eq.classList.remove('ap-eqbars--surge'), 1400);
    }
    // Route to the big centered popup based on what kind of event this is
    if (t.kind === 'open') {
      _apBigEvent({
        kind: 'entry',
        ticker: t.ticker,
        price: t.entryPrice,
        strategy: (t.regimeName || t.regimeId || '').replace('Smart-money convergence','Smart-money').replace('Ultra-fresh signals','Ultra-fresh').replace('Activist 13D filing','Activist 13D').replace('Forensic anomaly only','Anomaly').replace('Mid-cap only convergence','Mid-cap'),
        sources: t.sources || [],
      });
      return;
    }
    if (t.kind === 'closed') {
      const isWin = (t.pnl || 0) > 0;
      _apBigEvent({
        kind: isWin ? 'win' : 'loss',
        ticker: t.ticker,
        pnl: t.pnl,
        returnPct: t.returnPct,
        sources: t.sources || [],
        exitReason: t.exitReason,
        daysHeld: t.daysHeld,
      });
      return;
    }
    // Fallback to the original corner toast
    let stack = document.getElementById('rr-toast-stack');
    if (!stack) {
      stack = document.createElement('div');
      stack.id = 'rr-toast-stack';
      stack.className = 'ap-toast-stack';
      document.body.appendChild(stack);
    }
    const isBuy = t.kind === 'open';
    const action = isBuy ? 'BOUGHT' : 'SOLD';
    const price = isBuy ? (t.entryPrice || 0) : (t.exitPrice || 0);
    const tone = isBuy ? 'buy' : ((t.pnl || 0) >= 0 ? 'win' : 'lose');
    const icon = isBuy ? '🟢' : ((t.pnl || 0) >= 0 ? '💰' : '🔴');
    const why = isBuy
      ? ((t.sources || []).slice(0, 3).join(' + ') || 'manual')
      : (`${(t.pnl || 0) >= 0 ? '+' : '−'}$${Math.abs(t.pnl || 0).toFixed(0)} · ${(t.exitReason || 'closed').replace('_', ' ')}`);
    const strat = (t.regimeName || t.regimeId || '').replace('Smart-money convergence','SMC').replace('Ultra-fresh signals','Ultra').replace('Activist 13D filing','13D').replace('Forensic anomaly only','AE').replace('Mid-cap only convergence','Mid');
    const el = document.createElement('div');
    el.className = `ap-toast ap-toast--${tone}`;
    el.innerHTML = `
      <div class="ap-toast-icon">${icon}</div>
      <div class="ap-toast-body">
        <div class="ap-toast-h"><strong>${action}</strong> ${(t.ticker || '').toString().replace(/[<>&]/g,'')} <span class="ap-toast-strat">${strat.replace(/[<>&]/g,'')}</span></div>
        <div class="ap-toast-px">$${price.toFixed(2)}</div>
        <div class="ap-toast-why">${why.toString().replace(/[<>&]/g,'')}</div>
      </div>
    `;
    stack.appendChild(el);
    setTimeout(() => {
      el.classList.add('ap-toast--out');
      setTimeout(() => el.remove(), 380);
    }, 5500);
  }

  // =============================================
  // UNIVERSAL DEPTH MODAL — opened by any [data-explain] element.
  // Each value of data-explain registers a builder function below; the body
  // is rendered fresh on open. Centralizes "why this number?" into one place.
  // =============================================
  const _explainBuilders = {};
  function registerExplain(key, builder) { _explainBuilders[key] = builder; }
  function _openExplain(key, ctx) {
    const bd = document.getElementById('explain-backdrop');
    const titleEl = document.getElementById('explain-title');
    const bodyEl  = document.getElementById('explain-body');
    if (!bd || !titleEl || !bodyEl) return;
    const builder = _explainBuilders[key];
    if (!builder) {
      titleEl.textContent = 'Details';
      bodyEl.innerHTML = `<div class="sniper-confirm-warn">No explanation registered for "${escapeHtml(key)}".</div>`;
    } else {
      try {
        const out = builder(ctx || {}) || {};
        titleEl.textContent = out.title || 'Details';
        bodyEl.innerHTML = out.html || '';
      } catch (e) {
        titleEl.textContent = 'Details';
        bodyEl.innerHTML = `<div class="sniper-confirm-warn">Couldn't build explanation: ${escapeHtml(String(e))}</div>`;
      }
    }
    bd.style.display = 'flex';
  }
  function _closeExplain() {
    const bd = document.getElementById('explain-backdrop');
    if (bd) bd.style.display = 'none';
  }

  // Wire global click delegation + close handlers (once)
  (function _wireExplainOnce() {
    const wire = () => {
      if (document._explainWired) return;
      document._explainWired = true;
      document.addEventListener('click', (e) => {
        const trigger = e.target.closest('[data-explain]');
        if (!trigger) return;
        e.preventDefault(); e.stopPropagation();
        const key = trigger.dataset.explain;
        const ctx = trigger.dataset.explainCtx ? JSON.parse(trigger.dataset.explainCtx) : {};
        _openExplain(key, ctx);
      });
      const x = document.getElementById('explain-x');
      const bd = document.getElementById('explain-backdrop');
      if (x) x.addEventListener('click', _closeExplain);
      if (bd) bd.addEventListener('click', (e) => { if (e.target === bd) _closeExplain(); });
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire);
    else wire();
  })();

  // ---- Builders for the (?) modal ----
  registerExplain('shenanigan', (ctx) => {
    const t = ctx.ticker || '';
    const deck = (typeof buildSniperDeck === 'function') ? buildSniperDeck() : null;
    const c = deck ? deck.deck.find(x => x.sig && x.sig.ticker === t) : null;
    if (!c) return { title: 'Shenanigan score', html: '<div class="sniper-confirm-warn">Card not in current deck.</div>' };
    const sig = c.sig || {};
    const an = c.anomaly || {};
    const score10 = Math.max(0, Math.min(10, Number(sig.score) || 0));
    const base = score10 * 10;
    const ov = an.overlays || {};
    const bonusItems = [];
    if (ov.cluster) bonusItems.push(['Cluster overlay', '+6']);
    if (ov.nexus) bonusItems.push([`Committee nexus (${ov.nexusScore || 6})`, `+${Math.min(8, ov.nexusScore || 6)}`]);
    if (ov.delay) bonusItems.push([`Late-filing delay (${ov.delayScore || 4})`, `+${Math.min(6, ov.delayScore || 4)}`]);
    if (ov.obbba) bonusItems.push([`OBBBA policy (${ov.obbbaScore || 3})`, `+${Math.min(5, ov.obbbaScore || 3)}`]);
    const penalties = [];
    if (c.mixed) penalties.push(['Mixed direction', '−15']);
    if (c.veryStale) penalties.push([`Stale ${c.ageDays}d (>30)`, '−25']);
    else if (c.stale) penalties.push([`Aging ${c.ageDays}d (>21)`, '−15']);
    else if ((sig.signalAge || 0) > 14) penalties.push([`Aging ${sig.signalAge}d (>14)`, '−8']);

    const row = (l, v, cls = '') => `<div class="sc-row"><span class="sc-l">${escapeHtml(l)}</span><span class="sc-v ${cls}">${escapeHtml(v)}</span></div>`;
    return {
      title: `${t} · shenanigan ${c.shenanigan}/100`,
      html: `
        <div class="sniper-confirm-plan">
          ${row('Base (signal score × 10)', `${score10.toFixed(1)} × 10 = ${base.toFixed(0)}`)}
          ${bonusItems.length ? bonusItems.map(([l, v]) => row(l, v, 'bull')).join('') : row('Forensic overlays', '0')}
          ${penalties.map(([l, v]) => row(l, v, 'bear')).join('')}
          <div class="sc-row sc-row-size"><span class="sc-l">Final shenanigan score</span><span class="sc-v">${c.shenanigan}/100</span></div>
        </div>
        <ul class="sniper-confirm-why">
          <li>Tier: <strong>${c.tier}</strong> (≥75 + 3 src for CONV-3; ≥50 + 2 src for CONV-2; ≥40 + 1 src + overlay for FORENSIC).</li>
          <li>Stale signals (&gt;21d) drop tier by one. Very stale (&gt;35d) forced to WATCH.</li>
          <li>${c.inBook ? 'Already in your book — see Holdings tab for exit verdict.' : 'Not in book — fresh recommendation.'}</li>
        </ul>
      `,
    };
  });

  registerExplain('alpha', () => {
    const r = _sniperReportCache || {};
    const s = r.summary || {};
    const stats = r.statistics || {};
    const fmt = (v, suffix = '') => v == null ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(2)}${suffix}`;
    return {
      title: 'Alpha vs SPY — what this number means',
      html: `
        <div class="sniper-confirm-plan">
          <div class="sc-row"><span class="sc-l">Closed trades</span><span class="sc-v">${s.tradesClosed || 0}</span></div>
          <div class="sc-row"><span class="sc-l">Avg trade return</span><span class="sc-v bull">${fmt(s.avgReturnPct, '%')}</span></div>
          <div class="sc-row"><span class="sc-l">Avg SPY return same window</span><span class="sc-v">${fmt(s.avgSpyPct, '%')}</span></div>
          <div class="sc-row sc-row-size"><span class="sc-l">Avg alpha per trade</span><span class="sc-v ${(s.avgAlphaPct || 0) >= 0 ? 'bull' : 'bear'}">${fmt(s.avgAlphaPct, 'pp')}</span></div>
          <div class="sc-row"><span class="sc-l">Cumulative alpha</span><span class="sc-v ${(s.cumulativeAlphaPP || 0) >= 0 ? 'bull' : 'bear'}">${fmt(s.cumulativeAlphaPP, 'pp')}</span></div>
        </div>
        <ul class="sniper-confirm-why">
          <li>Alpha is your trade return minus SPY's return over the same window.</li>
          <li>Positive cumulative alpha = beating buy-and-hold SPY across closed trades.</li>
          ${stats.n != null ? `<li>Significance: n=${stats.n} · t=${stats.tStat?.toFixed(2)} · p≈${stats.pApprox?.toFixed(2)}. ${(stats.n < 10 ? 'Need ~30 closed trades to call this real.' : (stats.pApprox != null && stats.pApprox < 0.05 ? 'Statistically significant.' : 'Not yet significant.'))}</li>` : ''}
          ${(stats.confidence95Low != null && stats.confidence95High != null) ? `<li>95% CI for true alpha: [${stats.confidence95Low.toFixed(1)}, ${stats.confidence95High.toFixed(1)}]pp.</li>` : ''}
        </ul>
      `,
    };
  });

  registerExplain('total-return', () => {
    const r = _sniperReportCache || {};
    const s = r.summary || {};
    return {
      title: 'Total return — composition',
      html: `
        <div class="sniper-confirm-plan">
          <div class="sc-row"><span class="sc-l">Starting capital</span><span class="sc-v">$${(s.capital || 0).toLocaleString()}</span></div>
          <div class="sc-row"><span class="sc-l">Realized P&L (closed trades)</span><span class="sc-v ${(s.realizedPnl || 0) >= 0 ? 'bull' : 'bear'}">${(s.realizedPnl || 0) >= 0 ? '+' : '−'}$${Math.abs(s.realizedPnl || 0).toFixed(2)}</span></div>
          <div class="sc-row"><span class="sc-l">Unrealized P&L (open positions)</span><span class="sc-v ${(s.unrealizedPnl || 0) >= 0 ? 'bull' : 'bear'}">${(s.unrealizedPnl || 0) >= 0 ? '+' : '−'}$${Math.abs(s.unrealizedPnl || 0).toFixed(2)}</span></div>
          <div class="sc-row sc-row-size"><span class="sc-l">Current total equity</span><span class="sc-v">$${(s.totalEquity || 0).toLocaleString(undefined, {maximumFractionDigits: 2})}</span></div>
          <div class="sc-row"><span class="sc-l">Total return</span><span class="sc-v ${(s.totalReturnPct || 0) >= 0 ? 'bull' : 'bear'}">${(s.totalReturnPct || 0) >= 0 ? '+' : ''}${(s.totalReturnPct || 0).toFixed(2)}%</span></div>
        </div>
        <ul class="sniper-confirm-why">
          <li>Total return = (current equity − starting capital) ÷ starting capital.</li>
          <li>Realized = closed trades. Unrealized = mark-to-market on open positions.</li>
          <li>This is a paper portfolio — no friction modeled beyond the 25 bps per round-trip used in alpha math.</li>
        </ul>
      `,
    };
  });

  // =============================================
  // WHAT CHANGED TODAY — one-line heartbeat ribbon at top of Intelligence.
  // Diffs the current snapshot against the previous one cached in localStorage.
  // The intent is to answer "what's different since I last looked?" in plain English.
  // =============================================
  const CHANGED_SNAP_KEY = 'changed_snapshot_v1';
  const CHANGED_DISMISS_KEY = 'changed_dismiss_date';

  function _changedTodaySnapshot() {
    const summary = _sniperSummaryCache || {};
    const report  = _sniperReportCache || {};
    const repSum  = report.summary || {};
    const closed  = (report.bestTrades || []).concat(report.worstTrades || []);
    return {
      timestamp: Date.now(),
      date: new Date().toISOString().slice(0, 10),
      totalEquity: summary.totalEquity ?? repSum.totalEquity ?? null,
      cash: summary.cash ?? null,
      openPositions: Array.from(_sniperHoldingsTickers).sort(),
      closedTradeCount: repSum.tradesClosed ?? summary.closedTrades ?? 0,
      passingSignals: (Array.isArray(tradeSignalsData) ? tradeSignalsData.filter(s => s.passesFilter).map(s => s.ticker) : []).sort(),
      cumAlphaPP: repSum.cumulativeAlphaPP ?? null,
    };
  }

  function _loadChangedSnap() {
    try { return JSON.parse(localStorage.getItem(CHANGED_SNAP_KEY) || 'null'); }
    catch (e) { return null; }
  }
  function _saveChangedSnap(snap) {
    try { localStorage.setItem(CHANGED_SNAP_KEY, JSON.stringify(snap)); } catch (e) {}
  }

  function _diffSnapshots(prev, curr) {
    if (!prev) return null;
    const lines = [];
    const prevSet = new Set(prev.openPositions || []);
    const currSet = new Set(curr.openPositions || []);
    const opened = [...currSet].filter(t => !prevSet.has(t));
    const closed = [...prevSet].filter(t => !currSet.has(t));

    if (opened.length) lines.push(`${opened.length} new position${opened.length === 1 ? '' : 's'} (${opened.slice(0,3).join(', ')}${opened.length > 3 ? '…' : ''})`);
    if (closed.length) lines.push(`${closed.length} closed (${closed.slice(0,3).join(', ')}${closed.length > 3 ? '…' : ''})`);

    if (curr.totalEquity != null && prev.totalEquity != null) {
      const eqDelta = curr.totalEquity - prev.totalEquity;
      if (Math.abs(eqDelta) >= 1) {
        const pct = prev.totalEquity > 0 ? (eqDelta / prev.totalEquity) * 100 : 0;
        lines.push(`Equity ${eqDelta >= 0 ? '+' : '−'}$${Math.abs(eqDelta).toLocaleString(undefined, { maximumFractionDigits: 0 })} (${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%)`);
      }
    }

    if (curr.cumAlphaPP != null && prev.cumAlphaPP != null) {
      const aDelta = curr.cumAlphaPP - prev.cumAlphaPP;
      if (Math.abs(aDelta) >= 0.01) lines.push(`Alpha ${aDelta >= 0 ? '+' : ''}${aDelta.toFixed(1)}pp`);
    }

    const prevSig = new Set(prev.passingSignals || []);
    const currSig = new Set(curr.passingSignals || []);
    const newSigs = [...currSig].filter(t => !prevSig.has(t));
    const goneSigs = [...prevSig].filter(t => !currSig.has(t));
    if (newSigs.length) lines.push(`${newSigs.length} new signal${newSigs.length === 1 ? '' : 's'} (${newSigs.slice(0,3).join(', ')}${newSigs.length > 3 ? '…' : ''})`);
    if (goneSigs.length) lines.push(`${goneSigs.length} signal${goneSigs.length === 1 ? '' : 's'} aged out (${goneSigs.slice(0,3).join(', ')}${goneSigs.length > 3 ? '…' : ''})`);

    return lines.length ? lines : null;
  }

  function renderChangedRibbon() {
    const ribbon = document.getElementById('changed-ribbon');
    const textEl = document.getElementById('changed-ribbon-text');
    const xBtn   = document.getElementById('changed-ribbon-x');
    if (!ribbon || !textEl) return;

    // Honor "dismissed today" preference
    const todayIso = new Date().toISOString().slice(0, 10);
    if (localStorage.getItem(CHANGED_DISMISS_KEY) === todayIso) {
      ribbon.style.display = 'none';
      return;
    }

    const prev = _loadChangedSnap();
    const curr = _changedTodaySnapshot();
    const lines = _diffSnapshots(prev, curr);

    // Always update the snapshot for next visit
    _saveChangedSnap(curr);

    if (!prev) {
      // First visit — friendly intro instead of empty ribbon
      textEl.textContent = `First snapshot saved · ${curr.openPositions.length} positions · ${curr.passingSignals.length} active signals · come back tomorrow for a diff`;
      ribbon.classList.remove('changed-ribbon--ok', 'changed-ribbon--warn', 'changed-ribbon--alert');
      ribbon.classList.add('changed-ribbon--neutral');
      ribbon.style.display = 'flex';
    } else if (!lines) {
      ribbon.style.display = 'none';
      return;
    } else {
      textEl.textContent = lines.join(' · ');
      // Tone — green if equity up, red if equity down meaningfully, neutral otherwise
      const eqDelta = (curr.totalEquity || 0) - (prev.totalEquity || 0);
      const tone = eqDelta > 0 ? 'ok' : eqDelta < -10 ? 'alert' : 'warn';
      ribbon.classList.remove('changed-ribbon--ok', 'changed-ribbon--warn', 'changed-ribbon--alert', 'changed-ribbon--neutral');
      ribbon.classList.add(`changed-ribbon--${tone}`);
      ribbon.style.display = 'flex';
    }

    if (xBtn && !xBtn._wired) {
      xBtn._wired = true;
      xBtn.addEventListener('click', () => {
        localStorage.setItem(CHANGED_DISMISS_KEY, new Date().toISOString().slice(0, 10));
        ribbon.style.display = 'none';
      });
    }
  }
  window.renderChangedRibbon = renderChangedRibbon;

  // =============================================
  // RISK STRIP — concentration, sector tilt, conviction mix.
  // Appended to the bottom of the Performance Dashboard grid as a separate row
  // so the eye sees the upside numbers first, then the risk reality check.
  // =============================================
  function _renderRiskStrip(grid, totalEquity) {
    if (!grid) return;
    const positions = _sniperPositionsCache || [];
    if (!positions.length || !totalEquity) return;

    // Build position-by-position risk math. Use current value (price × shares) where available.
    const enriched = positions.map(p => {
      const value = (p.currentPrice || p.entryPrice || 0) * (p.shares || 0);
      const sector = (p.sector || (typeof getCapTier === 'function' ? null : null)) || 'unknown';
      const conviction = (p.conviction || '').toLowerCase();
      return { ticker: p.ticker, value, sector, conviction };
    });

    // Concentration — top single position as % of equity
    const top = [...enriched].sort((a, b) => b.value - a.value)[0];
    const topPct = top ? (top.value / totalEquity) * 100 : 0;

    // Sector tilt — largest sector share
    const bySector = {};
    enriched.forEach(p => { bySector[p.sector] = (bySector[p.sector] || 0) + p.value; });
    const topSectorEntry = Object.entries(bySector).sort((a, b) => b[1] - a[1])[0];
    const topSector = topSectorEntry ? topSectorEntry[0] : '—';
    const topSectorPct = topSectorEntry ? (topSectorEntry[1] / totalEquity) * 100 : 0;

    // Conviction mix — % of book in full-convergence (the highest-confidence label)
    const fullConvVal = enriched.filter(p => /full|conv-3/.test(p.conviction)).reduce((s, p) => s + p.value, 0);
    const fullConvPct = (fullConvVal / totalEquity) * 100;

    // Total invested vs cash
    const investedPct = (enriched.reduce((s, p) => s + p.value, 0) / totalEquity) * 100;

    // Rules — flag breakers
    const concRule = topPct > 25;       // single position > 25% of equity
    const sectorRule = topSectorPct > 50; // single sector > 50%
    const investedRule = investedPct > 90; // <10% cash buffer

    const flag = (broken, ok = '✓', warn = '⚠') => broken ? `<span class="risk-flag bad">${warn}</span>` : `<span class="risk-flag good">${ok}</span>`;

    // Append a single risk row spanning the grid
    const card = document.createElement('div');
    card.className = 'perf-risk-strip';
    card.innerHTML = `
      <div class="risk-cell ${concRule ? 'risk-cell--bad' : ''}">
        <div class="risk-l">Top position</div>
        <div class="risk-v">${escapeHtml(top ? top.ticker : '—')} <span class="risk-sub">${topPct.toFixed(1)}% of equity</span></div>
        <div class="risk-rule">${flag(concRule)} rule: ≤25%</div>
      </div>
      <div class="risk-cell ${sectorRule ? 'risk-cell--bad' : ''}">
        <div class="risk-l">Top sector</div>
        <div class="risk-v">${escapeHtml(topSector)} <span class="risk-sub">${topSectorPct.toFixed(0)}%</span></div>
        <div class="risk-rule">${flag(sectorRule)} rule: ≤50%</div>
      </div>
      <div class="risk-cell">
        <div class="risk-l">Full-conviction share</div>
        <div class="risk-v">${fullConvPct.toFixed(0)}%</div>
        <div class="risk-rule">of invested capital</div>
      </div>
      <div class="risk-cell ${investedRule ? 'risk-cell--bad' : ''}">
        <div class="risk-l">Invested</div>
        <div class="risk-v">${investedPct.toFixed(0)}%</div>
        <div class="risk-rule">${flag(investedRule)} rule: ≤90%</div>
      </div>
    `;
    grid.appendChild(card);
  }

  // Performance attribution by signal source — answers "where is alpha coming from?"
  // Splits realized P&L by source tag on each closed trade. A trade with multiple
  // sources splits credit equally among them.
  function _renderAttributionRow(grid) {
    if (!grid) return;
    const rep = _sniperReportCache || {};
    const closed = (rep.bestTrades || []).concat(rep.worstTrades || []);
    if (!closed.length) return;

    const credit = {};
    let totalAttributed = 0;
    closed.forEach(t => {
      const pnl = (t.realizedPnl != null) ? t.realizedPnl : (t.pnl != null ? t.pnl : 0);
      const sources = Array.isArray(t.sources) && t.sources.length ? t.sources : ['manual'];
      const slice = pnl / sources.length;
      sources.forEach(s => { credit[s] = (credit[s] || 0) + slice; });
      totalAttributed += pnl;
    });

    const rows = Object.entries(credit).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).slice(0, 5);
    if (!rows.length) return;

    const card = document.createElement('div');
    card.className = 'perf-attribution';
    const inner = rows.map(([src, val]) => {
      const cls = val >= 0 ? 'bull' : 'bear';
      const pct = totalAttributed !== 0 ? (val / Math.abs(totalAttributed)) * 100 : 0;
      return `
        <div class="attrib-row">
          <span class="attrib-src">${escapeHtml(src)}</span>
          <div class="attrib-bar"><div class="attrib-bar-fill ${cls}" style="width:${Math.min(100, Math.abs(pct)).toFixed(0)}%;"></div></div>
          <span class="attrib-val ${cls}">${val >= 0 ? '+' : '−'}$${Math.abs(val).toFixed(2)}</span>
        </div>
      `;
    }).join('');
    card.innerHTML = `
      <div class="attrib-head">
        <div class="risk-l">Where alpha is coming from</div>
        <div class="risk-rule">Realized P&L attributed by signal source · ${closed.length} closed trades</div>
      </div>
      <div class="attrib-list">${inner}</div>
    `;
    grid.appendChild(card);
  }

  // =============================================
  // PERFORMANCE DASHBOARD — alpha + significance scorecard below the Sniper Board
  // =============================================
  function renderPerformanceDashboard() {
    const grid = document.getElementById('perf-dash-grid');
    const periodEl = document.getElementById('perf-dash-period');
    const honestyEl = document.getElementById('perf-dash-honesty');
    if (!grid) return;

    const ps = _sniperSummaryCache || null;
    const r  = _sniperReportCache || null;
    const summary = (r && r.summary) || null;
    const stats   = (r && r.statistics) || null;

    if (!ps && !summary) {
      grid.innerHTML = '<div style="color:var(--color-text-muted);padding:var(--space-4);font-family:var(--font-mono);font-size:12px;">Performance data unavailable.</div>';
      if (periodEl) periodEl.textContent = '';
      if (honestyEl) honestyEl.innerHTML = '';
      return;
    }

    // Pull numbers preferring report.summary (richer) over portfolio.summary (basic)
    const totalEquity   = (summary?.totalEquity ?? ps?.totalEquity) || 0;
    const totalReturn   = (summary?.totalReturnPct ?? ps?.totalReturn) || 0;
    const cash          = (ps?.cash) ?? 0;
    const realizedPnl   = (summary?.realizedPnl ?? ps?.realizedPnl) || 0;
    const unrealizedPnl = (summary?.unrealizedPnl ?? ps?.unrealizedPnl) || 0;
    const cumAlpha      = summary?.cumulativeAlphaPP;
    const avgAlpha      = summary?.avgAlphaPct;
    const avgSpy        = summary?.avgSpyPct;
    const winRate       = (summary?.hitRate ?? ps?.winRate);
    const sharpe        = summary?.sharpe;
    const sortino       = summary?.sortino;
    const tradesClosed  = (summary?.tradesClosed ?? ps?.closedTrades) || 0;
    const tradesOpen    = (summary?.tradesOpen ?? ps?.openPositions) || 0;
    const startDate     = summary?.startDate;
    const daysIn        = summary?.daysIntoExperiment;
    const daysLeft      = summary?.daysRemaining;

    const cls = (v) => (v == null) ? '' : (v >= 0 ? 'bullish' : 'bearish');
    const fmtPp = (v) => v == null ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(2)}pp`;
    const fmtPct = (v) => v == null ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`;
    const fmtMoney = (v) => v == null ? '—' : `$${Math.abs(v).toLocaleString(undefined, { maximumFractionDigits: 2 })}`;

    if (periodEl) {
      periodEl.textContent = startDate
        ? `Day ${daysIn} of ${(daysIn || 0) + (daysLeft || 0)} · started ${startDate}`
        : '';
    }

    // Six key cards — equity, total return, alpha vs SPY, realized P&L, unrealized P&L, win rate
    grid.innerHTML = `
      <div class="perf-card perf-card--lead">
        <div class="perf-l">Total equity</div>
        <div class="perf-v">${fmtMoney(totalEquity)}</div>
        <div class="perf-sub">Cash ${fmtMoney(cash)}</div>
      </div>
      <div class="perf-card">
        <div class="perf-l">Total return <button type="button" class="explain-q" data-explain="total-return" aria-label="Explain total return">?</button></div>
        <div class="perf-v ${cls(totalReturn)}">${fmtPct(totalReturn)}</div>
        <div class="perf-sub">vs starting capital</div>
      </div>
      <div class="perf-card perf-card--alpha">
        <div class="perf-l">Alpha vs SPY <button type="button" class="explain-q" data-explain="alpha" aria-label="Explain alpha">?</button></div>
        <div class="perf-v ${cls(cumAlpha)}">${cumAlpha == null ? '—' : (cumAlpha >= 0 ? '+' : '') + cumAlpha.toFixed(1) + 'pp'}</div>
        <div class="perf-sub">${avgAlpha != null ? `${fmtPp(avgAlpha)}/trade · SPY avg ${fmtPp(avgSpy)}` : 'No closed trades yet'}</div>
      </div>
      <div class="perf-card">
        <div class="perf-l">Realized P&L</div>
        <div class="perf-v ${cls(realizedPnl)}">${realizedPnl >= 0 ? '+' : '−'}${fmtMoney(realizedPnl)}</div>
        <div class="perf-sub">${tradesClosed} closed</div>
      </div>
      <div class="perf-card">
        <div class="perf-l">Unrealized P&L</div>
        <div class="perf-v ${cls(unrealizedPnl)}">${unrealizedPnl >= 0 ? '+' : '−'}${fmtMoney(unrealizedPnl)}</div>
        <div class="perf-sub">${tradesOpen} open</div>
      </div>
      <div class="perf-card">
        <div class="perf-l">Win rate · Sharpe</div>
        <div class="perf-v">${winRate == null ? '—' : winRate.toFixed(0) + '%'}<span class="perf-v-sep">·</span>${sharpe == null ? '—' : sharpe.toFixed(2)}</div>
        <div class="perf-sub">${sortino != null ? `Sortino ${sortino.toFixed(2)}` : ''}</div>
      </div>
    `;

    // Risk strip — concentration, sector tilt, conviction mix.
    // Computed from /paper/portfolio positions array which we cache in _sniperSummaryCache via the report fetch.
    try { _renderRiskStrip(grid, totalEquity); } catch (e) { console.warn('Risk strip render failed', e); }

    // Attribution row — which signal sources are pulling weight in your closed P&L.
    try { _renderAttributionRow(grid); } catch (e) { console.warn('Attribution render failed', e); }

    // Honesty / significance verdict — the most important single readout
    if (honestyEl) {
      if (!stats || stats.n == null) {
        honestyEl.innerHTML = '';
      } else {
        const n = stats.n;
        const t = stats.tStat;
        const p = stats.pApprox;
        const lo = stats.confidence95Low;
        const hi = stats.confidence95High;
        let verdict, tone;
        if (n < 10) {
          verdict = `n=${n} closed trades — directional read only. Need ~30 to call this real.`;
          tone = 'warn';
        } else if (p == null) {
          verdict = `n=${n} — significance test unavailable.`;
          tone = 'warn';
        } else if (p < 0.05) {
          verdict = `n=${n} · t=${t.toFixed(2)} · p≈${p.toFixed(2)} — alpha is statistically significant.`;
          tone = 'ok';
        } else if (p < 0.10) {
          verdict = `n=${n} · t=${t.toFixed(2)} · p≈${p.toFixed(2)} — borderline. Suggestive but not conclusive.`;
          tone = 'warn';
        } else {
          verdict = `n=${n} · t=${t.toFixed(2)} · p≈${p.toFixed(2)} — indistinguishable from luck so far.`;
          tone = 'stale';
        }
        honestyEl.innerHTML = `
          <div class="perf-honesty perf-honesty--${tone}">
            <div class="perf-honesty-headline">${escapeHtml(verdict)}</div>
            ${(lo != null && hi != null) ? `<div class="perf-honesty-ci">95% CI for true alpha: [${lo.toFixed(1)}, ${hi.toFixed(1)}]pp</div>` : ''}
          </div>
        `;
      }
    }
  }
  window.renderPerformanceDashboard = renderPerformanceDashboard;

  // =============================================
  // INTEL VIEW: HIDE NOISE BY DEFAULT
  // =============================================
  // Mark Intelligence as "clean" — Sniper Board and Performance Dashboard get the spotlight.
  // The "More analysis" toggle reveals the long tail of advanced sections.
  (function _markIntelClean() {
    const wire = () => {
      const view = document.getElementById('view-intelligence');
      if (view && !view.classList.contains('intel-clean')) view.classList.add('intel-clean');
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire);
    else wire();
  })();

  function renderTradeSignals() {
    // Refresh portfolio + report context (cash, alpha, significance) then render the Sniper Board.
    _refreshSniperContext().finally(() => {
      try { renderSniperBoard(); } catch (e) { console.warn('Sniper render failed', e); }
      try { renderPerformanceDashboard(); } catch (e) { console.warn('Perf dashboard render failed', e); }
      try { fetchAttribution(); } catch (e) { console.warn('Attribution fetch failed', e); }
      try { fetchRegimeRunner(); } catch (e) { console.warn('Regime runner fetch failed', e); }
      try { fetchRegimeLab(); } catch (e) { console.warn('Regime Lab fetch failed', e); }
      try { renderAlphaRead(); } catch (e) { console.warn('Alpha read render failed', e); }
      try { renderChangedRibbon(); } catch (e) { console.warn('Changed ribbon render failed', e); }
    });
    // No-op the legacy grid below — kept for safety only.
    const grid = document.getElementById('trade-signals-grid');
    const countEl = document.getElementById('trade-signals-count');
    if (false && grid) {
      // Legacy renderer disabled — Sniper Board owns this section now.
      if (!tradeSignalsData || tradeSignalsData.length === 0) {
        grid.innerHTML = '';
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
      // Also flip the Intelligence "clean" mode — when expanded, show all the
      // noise sections; when collapsed, only Sniper Board + Performance Dashboard.
      const view = document.getElementById('view-intelligence');
      if (view) {
        if (isVisible) view.classList.add('intel-clean');
        else view.classList.remove('intel-clean');
      }
      btn.setAttribute('aria-expanded', String(!isVisible));
      btn.querySelector('.toggle-label').textContent = isVisible ? 'More analysis' : 'Less analysis';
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
      // Fetch holdings exit-engine state + the paper portfolio summary in parallel
      // so we can show cash, realized P&L, and total equity alongside open positions.
      const [data, paper] = await Promise.all([
        fetchJSON(`${CGI_BIN}/api.py/holdings/monitor`),
        fetchJSON(`${CGI_BIN}/api.py/paper/portfolio`).catch(() => null),
      ]);
      if (data && data.holdings !== undefined) {
        if (paper && paper.summary) data.paperSummary = paper.summary;
        renderHoldingsMonitor(data);
      }
    } catch (e) {
      console.warn('Holdings monitor fetch failed:', e);
    }
  }

  // Render a compact "What to do with what you own" verdict list on the Today page.
  // Pulls from the same holdings/monitor data the Holdings tab uses, so verdicts
  // never disagree across views.
  function renderTodayHoldings(data) {
    const list = document.getElementById('today-holdings-list');
    const hint = document.getElementById('today-holdings-hint');
    if (!list) return;
    const holdings = (data && data.holdings) || [];
    if (!holdings.length) {
      list.innerHTML = '<div class="today-holdings-empty">No open positions. The Sniper Board above will show new opportunities.</div>';
      if (hint) hint.textContent = '';
      return;
    }
    // Verdict mapping — use the exit-rules-engine output verbatim
    const verdictFor = (h) => {
      const sig = (h.exitSignal || '').toUpperCase();
      if (sig === 'EXIT')     return { verb: 'Exit',     tone: 'exit'   };
      if (sig === 'CONSIDER') return { verb: 'Trim',     tone: 'trim'   };
      if (sig === 'WATCH')    return { verb: 'Watch',    tone: 'watch'  };
      return                         { verb: 'Hold',     tone: 'hold'   };
    };
    const order = { exit: 0, trim: 1, watch: 2, hold: 3 };
    const sorted = [...holdings].sort((a, b) => {
      const va = verdictFor(a), vb = verdictFor(b);
      const oa = order[va.tone] ?? 9, ob = order[vb.tone] ?? 9;
      if (oa !== ob) return oa - ob;
      return (b.unrealizedPnl || 0) - (a.unrealizedPnl || 0);
    });

    const counts = { exit: 0, trim: 0, watch: 0, hold: 0 };
    sorted.forEach(h => { counts[verdictFor(h).tone]++; });

    if (hint) {
      const parts = [];
      if (counts.exit) parts.push(`${counts.exit} EXIT`);
      if (counts.trim) parts.push(`${counts.trim} TRIM`);
      if (counts.watch) parts.push(`${counts.watch} WATCH`);
      if (counts.hold) parts.push(`${counts.hold} HOLD`);
      hint.textContent = parts.join(' · ');
    }

    list.innerHTML = sorted.map(h => {
      const v = verdictFor(h);
      const pnlCls = (h.unrealizedPnl || 0) >= 0 ? 'bull' : 'bear';
      const pnlStr = `${h.unrealizedPnl >= 0 ? '+' : ''}$${Math.abs(h.unrealizedPnl || 0).toFixed(2)} · ${(h.unrealizedPct || 0) >= 0 ? '+' : ''}${(h.unrealizedPct || 0).toFixed(2)}%`;
      const reasons = (h.exitReasons || []).slice(0, 2);
      const reasonStr = reasons.length ? reasons.join(' · ') : (
        v.tone === 'hold' ? 'No exit triggers — running'
        : v.tone === 'watch' ? 'Approaching exit window'
        : 'See Holdings for full thesis'
      );
      const ageStr = h.ageDays != null ? `${h.ageDays}d` : '';
      const alphaStr = (h.alphaPct != null) ? `α ${h.alphaPct >= 0 ? '+' : ''}${h.alphaPct.toFixed(1)}pp` : '';
      const meta = [ageStr, alphaStr].filter(Boolean).join(' · ');
      return `
        <div class="th-row th-row--${v.tone}" data-ticker="${escapeHtml(h.ticker || '')}" tabindex="0" role="button" aria-label="Open ${escapeHtml(h.ticker || '')} detail">
          <span class="th-verb th-verb--${v.tone}">${v.verb}</span>
          <span class="th-ticker">${escapeHtml(h.ticker || '')}</span>
          <span class="th-reason">${escapeHtml(reasonStr)}</span>
          <span class="th-meta">${escapeHtml(meta)}</span>
          <span class="th-pnl th-pnl--${pnlCls}">${escapeHtml(pnlStr)}</span>
        </div>
      `;
    }).join('');

    // Wire row clicks once
    if (!list._wiredClicks) {
      list._wiredClicks = true;
      list.addEventListener('click', (e) => {
        const row = e.target.closest('.th-row[data-ticker]');
        if (!row) return;
        const ticker = row.dataset.ticker;
        if (ticker && typeof openDetailByTicker === 'function') openDetailByTicker(ticker);
      });
      list.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const row = e.target.closest('.th-row[data-ticker]');
        if (!row) return;
        e.preventDefault();
        const ticker = row.dataset.ticker;
        if (ticker && typeof openDetailByTicker === 'function') openDetailByTicker(ticker);
      });
    }
  }

  function renderHoldingsMonitor(data) {
    // Side-effect: also refresh the compact "Today" verdict list on the Intelligence view.
    try { renderTodayHoldings(data); } catch (e) { console.warn('Today holdings render failed', e); }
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
        // Totals strip across all holdings.
        // Prefer the server's full portfolio summary (cash + realized P&L + total
        // equity) when available; fall back to position-only math otherwise.
        const totalUnreal = holdings.reduce((a, h) => a + (h.unrealizedPnl || 0), 0);
        const totalValue  = holdings.reduce((a, h) => a + ((h.currentPrice || h.entryPrice || 0) * (h.shares || 0)), 0);
        const totalCost   = holdings.reduce((a, h) => a + ((h.entryPrice || 0) * (h.shares || 0)), 0);
        const ps = data.paperSummary || null;
        const cash         = ps ? (ps.cash || 0) : null;
        const realizedPnl  = ps ? (ps.realizedPnl || 0) : null;
        const totalEquity  = ps ? (ps.totalEquity || (cash || 0) + totalValue) : null;
        const totalReturn  = ps ? (ps.totalReturn || 0) : null;
        const closedCount  = ps ? (ps.closedTrades || 0) : null;
        const winRate      = ps ? ps.winRate : null;
        const portReturn   = totalCost > 0 ? (totalUnreal / totalCost) * 100 : 0;
        const unrealCls    = totalUnreal >= 0 ? 'bullish' : 'bearish';
        const realCls      = (realizedPnl || 0) >= 0 ? 'bullish' : 'bearish';
        const totalCls     = (totalReturn || 0) >= 0 ? 'bullish' : 'bearish';
        if (viewTotals) {
          // When we have the full summary, show portfolio-level numbers up front
          // and keep the position-only numbers as a secondary row.
          if (ps) {
            viewTotals.innerHTML = `
              <div class="hv-total-card"><div class="hv-total-label">Total equity</div><div class="hv-total-value">$${totalEquity.toLocaleString(undefined,{maximumFractionDigits:2})}</div></div>
              <div class="hv-total-card"><div class="hv-total-label">Total return</div><div class="hv-total-value ${totalCls}">${totalReturn >= 0 ? '+' : ''}${totalReturn.toFixed(2)}%</div></div>
              <div class="hv-total-card"><div class="hv-total-label">Cash</div><div class="hv-total-value">$${cash.toLocaleString(undefined,{maximumFractionDigits:2})}</div></div>
              <div class="hv-total-card"><div class="hv-total-label">Realized P&L</div><div class="hv-total-value ${realCls}" title="${closedCount || 0} closed trade${closedCount===1?'':'s'}${winRate!=null?` · ${winRate.toFixed(0)}% win rate`:''}">${realizedPnl >= 0 ? '+' : ''}$${Math.abs(realizedPnl).toLocaleString(undefined,{maximumFractionDigits:2})}<span class="hv-total-sub">${closedCount || 0} closed</span></div></div>
              <div class="hv-total-card"><div class="hv-total-label">Open positions</div><div class="hv-total-value">${holdings.length}<span class="hv-total-sub">$${totalValue.toLocaleString(undefined,{maximumFractionDigits:2})} value</span></div></div>
              <div class="hv-total-card"><div class="hv-total-label">Unrealized P&L</div><div class="hv-total-value ${unrealCls}">${totalUnreal >= 0 ? '+' : ''}$${Math.abs(totalUnreal).toFixed(2)}<span class="hv-total-sub">${portReturn >= 0 ? '+' : ''}${portReturn.toFixed(2)}% on cost</span></div></div>
            `;
          } else {
            // Fallback: position-only view (no server summary available)
            viewTotals.innerHTML = `
              <div class="hv-total-card"><div class="hv-total-label">Positions</div><div class="hv-total-value">${holdings.length}</div></div>
              <div class="hv-total-card"><div class="hv-total-label">Cost basis</div><div class="hv-total-value">$${totalCost.toFixed(2)}</div></div>
              <div class="hv-total-card"><div class="hv-total-label">Current value</div><div class="hv-total-value">$${totalValue.toFixed(2)}</div></div>
              <div class="hv-total-card"><div class="hv-total-label">Unrealized P&L</div><div class="hv-total-value ${unrealCls}">${totalUnreal >= 0 ? '+' : ''}$${Math.abs(totalUnreal).toFixed(2)}</div></div>
              <div class="hv-total-card"><div class="hv-total-label">Return</div><div class="hv-total-value ${unrealCls}">${portReturn >= 0 ? '+' : ''}${portReturn.toFixed(2)}%</div></div>
            `;
          }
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

    // ===== M&A SNAPSHOT =====
    // The view a banker actually wants: EV multiples, leverage, FCF yield, ownership.
    // Each cell carries a small color cue (green=cheap/strong, red=expensive/weak, neutral=normal).
    const _evMultColor = (mult, lo, hi) => {
      if (mult === null || mult === undefined) return '';
      if (mult <= lo) return 'mna-good';
      if (mult >= hi) return 'mna-bad';
      return 'mna-ok';
    };
    const _leverageColor = (lev) => {
      if (lev === null || lev === undefined) return '';
      if (lev < 0)   return 'mna-good';   // net cash
      if (lev <= 2)  return 'mna-good';
      if (lev <= 4)  return 'mna-ok';
      return 'mna-bad';
    };

    // Net debt formatting: show "Net Cash" if negative, prefix '-' otherwise
    const netDebt = q.netDebt;
    const netDebtStr = (netDebt === null || netDebt === undefined) ? '—'
      : netDebt < 0 ? `Net Cash ${_fmtLargeNum(-netDebt)}`
      : `${_fmtLargeNum(netDebt)}`;
    const netDebtCls = (netDebt === null || netDebt === undefined) ? '' : (netDebt < 0 ? 'mna-good' : '');

    const mnaCells = [
      // Valuation row — what a buyer pays
      { row: 'val', label: 'Enterprise Value', val: _fmtLargeNum(q.enterpriseValue) },
      { row: 'val', label: 'EV / EBITDA', val: q.evToEbitda != null ? `${q.evToEbitda.toFixed(1)}x` : '—', cls: _evMultColor(q.evToEbitda, 8, 18) },
      { row: 'val', label: 'EV / Revenue', val: q.evToRevenue != null ? `${q.evToRevenue.toFixed(2)}x` : '—', cls: _evMultColor(q.evToRevenue, 2, 8) },
      { row: 'val', label: 'P / B', val: q.priceToBook != null ? `${q.priceToBook.toFixed(2)}x` : '—' },
      { row: 'val', label: 'P / S', val: q.priceToSales != null ? `${q.priceToSales.toFixed(2)}x` : '—' },
      { row: 'val', label: 'PEG', val: q.pegRatio != null ? `${q.pegRatio.toFixed(2)}x` : '—', cls: _evMultColor(q.pegRatio, 1, 2) },

      // Operating & balance sheet — leverage, cash flow, returns
      { row: 'op', label: 'EBITDA', val: _fmtLargeNum(q.ebitda) },
      { row: 'op', label: 'EBITDA Margin', val: _fmtPct(q.ebitdaMargins) },
      { row: 'op', label: 'Net Debt', val: netDebtStr, cls: netDebtCls },
      { row: 'op', label: 'Net Debt / EBITDA', val: q.netDebtToEbitda != null ? `${q.netDebtToEbitda.toFixed(1)}x` : '—', cls: _leverageColor(q.netDebtToEbitda) },
      { row: 'op', label: 'FCF Yield', val: q.fcfYield != null ? `${(q.fcfYield * 100).toFixed(1)}%` : '—', cls: q.fcfYield > 0.06 ? 'mna-good' : '' },
      { row: 'op', label: 'Op. Cashflow', val: _fmtLargeNum(q.operatingCashflow) },
      { row: 'op', label: 'ROE', val: _fmtPct(q.returnOnEquity) },
      { row: 'op', label: 'ROA', val: _fmtPct(q.returnOnAssets) },

      // Ownership & structure — who owns it, can a deal happen
      { row: 'own', label: 'Insider Ownership', val: _fmtPct(q.heldPercentInsiders) },
      { row: 'own', label: 'Institutional Own.', val: _fmtPct(q.heldPercentInstitutions) },
      { row: 'own', label: 'Shares O/S', val: _fmtLargeNum(q.sharesOutstanding) },
      { row: 'own', label: 'Float', val: _fmtLargeNum(q.floatShares) },
      { row: 'own', label: 'Book Value', val: q.bookValue != null ? `$${_fmtNum(q.bookValue)}` : '—' },
      { row: 'own', label: 'Earnings Growth', val: _fmtPct(q.earningsGrowth) },
    ];

    const _mnaRowHtml = (rowKey, title) => {
      const cells = mnaCells.filter(c => c.row === rowKey);
      return `
        <div class="mna-row">
          <div class="mna-row-label">${title}</div>
          <div class="mna-cells">
            ${cells.map(c => `
              <div class="mna-cell">
                <div class="mna-cell-l">${c.label}</div>
                <div class="mna-cell-v ${c.cls || ''}">${c.val}</div>
              </div>`).join('')}
          </div>
        </div>
      `;
    };

    const mnaSnapshotHtml = `
      <div class="tr-section tr-mna">
        <div class="tr-section-label">M&amp;A Snapshot <span class="mna-section-hint">— banker-grade fundamentals; color = cheap/normal/expensive</span></div>
        ${_mnaRowHtml('val', 'Valuation')}
        ${_mnaRowHtml('op',  'Operating & Balance Sheet')}
        ${_mnaRowHtml('own', 'Ownership & Structure')}
      </div>
    `;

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

        ${mnaSnapshotHtml}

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

  // Hash router — lets external links (e.g. MassCap Hub quick-actions) deep-link
  // into a specific view. Examples:
  //   http://localhost:8765/#view=holdings
  //   http://localhost:8765/#view=alpha-edge
  function _applyHashView() {
    const hash = (location.hash || '').replace(/^#/, '');
    if (!hash) return;
    // Parse "view=foo" or just "foo"
    let view = null;
    if (hash.includes('=')) {
      const params = new URLSearchParams(hash);
      view = params.get('view');
    } else {
      view = hash;
    }
    if (!view) return;
    const btn = document.querySelector(`[data-view="${view}"]`);
    if (btn && btn.click) btn.click();
  }

  // Relocate the retired equity-execution sections out of the Intelligence view
  // and into the dedicated "Equity (Paused)" tab. The sections keep their IDs, so
  // their render functions (renderRegimeRunner, renderSniperBoard, etc.) keep
  // populating them by ID regardless of which view they now live in. Idempotent.
  function _buildEquityTab() {
    const target = document.getElementById('view-equity');
    if (!target) return;
    // Direct-child equity sections (these sit before the collapsible wrapper).
    const ids = [
      'regime-runner-section',        // autopilot hero (fleet status + signal-usage constellation)
      'pnl-ribbon',                   // equity P&L ribbon
      'auto-trader-section',          // auto-trader queue
      'paper-portfolio-section',      // equity paper book
      'performance-analysis-section', // equity performance
    ];
    ids.forEach(id => {
      const el = document.getElementById(id);
      if (el && el.parentElement !== target) target.appendChild(el);
    });
    // The "Manual book + research panels" collapsible wraps the Sniper Board +
    // holdings/perf/attribution/regime-lab/alpha-read sections. Move the whole
    // wrapper so it isn't left orphaned (empty) in the Intelligence view.
    const manual = document.querySelector('#view-equity .manual-collapse, .view-intelligence .manual-collapse, .manual-collapse');
    if (manual && manual.parentElement !== target) target.appendChild(manual);
  }

  function setupEventListeners() {
    // Apply any incoming hash before view buttons are wired up below
    // (the click handler also gets attached, so future hash changes work too).
    setTimeout(_applyHashView, 0);
    window.addEventListener('hashchange', _applyHashView);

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
        const veq = document.getElementById('view-equity');
        if (veq) veq.style.display = currentView === 'equity' ? '' : 'none';
        if (currentView === 'terminal') renderTimelineChart();
        if (currentView === 'alpha-edge') renderAlphaEdge();
        if (currentView === 'backtest') renderBacktestView();
        if (currentView === 'holdings') fetchHoldingsMonitor();
        if (currentView === 'equity') { try { fetchRegimeRunner(); } catch (_) {} }
      });
    });
    // Relocate the retired equity-execution sections into the Equity (Paused) tab.
    _buildEquityTab();
    setTimeout(_buildEquityTab, 1500);  // backstop in case a late layout pass re-touches the DOM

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

    // Universal: any ticker click in Alpha Edge opens the FULL detail page
    // (convergence breakdown + score + Yahoo quote + news + chart). This replaces
    // the cramped Alpha drill modal — same data, lots more room.
    const _gotoDetail = (ticker) => {
      if (!ticker) return;
      if (typeof openDetailByTicker === 'function') openDetailByTicker(ticker);
      else if (typeof openDetail === 'function') openDetail(ticker);
    };

    // ---- Ticker link ----
    const tickerLink = e.target.closest('.ticker-link');
    if (tickerLink) {
      e.stopPropagation();
      _gotoDetail(tickerLink.dataset.ticker);
      return;
    }

    // ---- Alpha signal cards ----
    const signalCard = e.target.closest('.alpha-signal-card');
    if (signalCard) { _gotoDetail(signalCard.dataset.ticker); return; }

    // ---- Nexus table rows ----
    const nexusTr = e.target.closest('#nexus-tbody tr');
    if (nexusTr) { _gotoDetail(nexusTr.dataset.ticker); return; }

    // ---- Cluster table rows ----
    const clusterTr = e.target.closest('#cluster-tbody tr');
    if (clusterTr) { _gotoDetail(clusterTr.dataset.ticker); return; }

    // ---- OBBBA cards ----
    const obbbaCard = e.target.closest('.obbba-card');
    if (obbbaCard) { _gotoDetail(obbbaCard.dataset.ticker); return; }

    // ---- Delay table rows ----
    const delayTr = e.target.closest('#delay-tbody tr');
    if (delayTr) { _gotoDetail(delayTr.dataset.ticker); return; }

    // ---- Anomaly cards ----
    const anomalyCard = e.target.closest('.anomaly-card');
    if (anomalyCard) {
      const ticker = anomalyCard.dataset.ticker
        || (anomalyCard.querySelector('.anomaly-ticker-tag') && anomalyCard.querySelector('.anomaly-ticker-tag').dataset.ticker);
      _gotoDetail(ticker);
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
    cot: [],
    cotConfluences: [],
    // Prediction-market desks (A/B/C)
    pmStructuralArb: [],
    pmStructuralMeta: null,
    pmDisagreements: [],
    pmLeadlagIdeas: [],
    pmLeadlagStudy: null,
    pmLeadlagMeta: null,
    pmBooks: [],
    pmBooksAggregate: null,
    pmBacktest: null,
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
      const [nexusResult, clusterResult, obbbaResult, delayResult, pmResult, arbResult, cotResult, confResult] = await Promise.allSettled([
        fetchJSON(`${CGI_BIN}/api.py/committee-nexus?limit=100`),
        fetchJSON(`${CGI_BIN}/api.py/cluster-buys?limit=50`),
        fetchJSON(`${CGI_BIN}/api.py/obbba-beneficiaries?limit=50`),
        fetchJSON(`${CGI_BIN}/api.py/filing-delay-flags?limit=100`),
        fetchJSON(`${CGI_BIN}/api.py/pm-expressions?limit=30`),
        fetchJSON(`${CGI_BIN}/api.py/merger-arb`),
        fetchJSON(`${CGI_BIN}/api.py/commodities/cot`),
        fetchJSON(`${CGI_BIN}/api.py/commodities/cross-asset`),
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
      if (cotResult.status === 'fulfilled' && cotResult.value) {
        alphaEdgeData.cot = cotResult.value.cot || [];
      }
      if (confResult.status === 'fulfilled' && confResult.value) {
        alphaEdgeData.cotConfluences = confResult.value.confluences || [];
      }

      // Prediction-market desks (A/B/C) — fetched together, independent of the above.
      try {
        const [structResult, disagreeResult, leadlagResult, pmBooksResult, btResult] = await Promise.allSettled([
          fetchJSON(`${CGI_BIN}/api.py/pm/structural-arb?limit=80`),
          fetchJSON(`${CGI_BIN}/api.py/pm/merger-disagreement`),
          fetchJSON(`${CGI_BIN}/api.py/pm/leadlag`),
          fetchJSON(`${CGI_BIN}/api.py/pm/books/status-all`),
          fetchJSON(`${CGI_BIN}/api.py/pm/backtest`),
        ]);
        if (btResult.status === 'fulfilled' && btResult.value) alphaEdgeData.pmBacktest = btResult.value;
        if (structResult.status === 'fulfilled' && structResult.value) {
          alphaEdgeData.pmStructuralArb = structResult.value.arbs || [];
          alphaEdgeData.pmStructuralMeta = structResult.value.meta || null;
        }
        if (disagreeResult.status === 'fulfilled' && disagreeResult.value) {
          alphaEdgeData.pmDisagreements = disagreeResult.value.disagreements || [];
        }
        if (leadlagResult.status === 'fulfilled' && leadlagResult.value) {
          alphaEdgeData.pmLeadlagIdeas = leadlagResult.value.ideas || [];
          alphaEdgeData.pmLeadlagStudy = leadlagResult.value.study || null;
          alphaEdgeData.pmLeadlagMeta = leadlagResult.value.meta || null;
        }
        if (pmBooksResult.status === 'fulfilled' && pmBooksResult.value) {
          alphaEdgeData.pmBooks = pmBooksResult.value.books || [];
          alphaEdgeData.pmBooksAggregate = pmBooksResult.value.aggregate || null;
        }
      } catch (e) {
        console.warn('PM desks load failed:', e);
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
    // KILL SWITCH: the cramped Alpha drill modal was never useful — reroute every
    // caller (legacy and current) to the full ticker detail page, which has the
    // real convergence breakdown + Yahoo Finance quote + news + chart.
    if (typeof openDetailByTicker === 'function') {
      try { openDetailByTicker(ticker); return; } catch (_) { /* fall through */ }
    }
    if (typeof openDetail === 'function') {
      try { openDetail(ticker); return; } catch (_) { /* fall through */ }
    }
    // Last-resort fallback (should not be reached): legacy drill modal.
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
    try { renderPmBooksScoreboard(); } catch (e) { console.warn('Alpha Edge: PM books render failed', e); }
    try { renderPmLeadlag(); } catch (e) { console.warn('Alpha Edge: PM lead-lag render failed', e); }
    try { renderPmDisagreement(); } catch (e) { console.warn('Alpha Edge: PM disagreement render failed', e); }
    try { renderPmStructuralArb(); } catch (e) { console.warn('Alpha Edge: PM structural render failed', e); }
    try { renderPmBacktest(); } catch (e) { console.warn('Alpha Edge: PM backtest render failed', e); }
    try { renderCommoditiesCot(); } catch (e) { console.warn('Alpha Edge: COT render failed', e); }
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
  // PREDICTION-MARKET DESKS (A / B / C)
  // =============================================================
  function renderPmBooksScoreboard() {
    const el = document.getElementById('pmbooks-scoreboard');
    if (!el) return;
    const books = alphaEdgeData.pmBooks || [];
    const agg = alphaEdgeData.pmBooksAggregate;
    if (!books.length) {
      el.innerHTML = '<div class="pm-loading">No PM books yet. They initialize at $10k on the first scheduler cycle.</div>';
      return;
    }
    const fmt = (n) => (n||0).toLocaleString(undefined, {minimumFractionDigits:2, maximumFractionDigits:2});
    const card = (b) => {
      const bk = b.book || {};
      const ret = bk.totalReturnPct || 0;
      const cls = ret > 0 ? 'pos' : ret < 0 ? 'neg' : '';
      const halted = b.halt ? `<span class="pm-halt-badge" title="${escapeHtml(b.halt.reason||'halted')}">HALTED</span>` : '';
      return `<div class="pm-book-chip ${cls}">
        <div class="pm-book-chip-head"><span class="pm-book-chip-name">${escapeHtml(b.label||b.bookId||'')}</span>${halted}</div>
        <div class="pm-book-chip-eq">$${fmt(bk.totalEquity)}</div>
        <div class="pm-book-chip-ret ${cls}">${ret>0?'+':''}${ret.toFixed(2)}%</div>
        <div class="pm-book-chip-stats">${bk.openPositions||0} open · ${bk.closedTrades||0} closed · ${bk.winRate!=null?bk.winRate.toFixed(0)+'% win':'—'}</div>
      </div>`;
    };
    let aggHtml = '';
    if (agg) {
      const ar = agg.totalReturnPct || 0;
      const acl = ar > 0 ? 'pos' : ar < 0 ? 'neg' : '';
      aggHtml = `<div class="pm-book-chip agg ${acl}">
        <div class="pm-book-chip-head"><span class="pm-book-chip-name">Combined</span></div>
        <div class="pm-book-chip-eq">$${fmt(agg.totalEquity)}</div>
        <div class="pm-book-chip-ret ${acl}">${ar>0?'+':''}${ar.toFixed(2)}%</div>
        <div class="pm-book-chip-stats">${agg.books||0} books · $${(agg.capital||0).toLocaleString()} deployed</div>
      </div>`;
    }
    el.innerHTML = books.map(card).join('') + aggHtml;
  }

  function renderPmLeadlag() {
    const studyEl = document.getElementById('pm-leadlag-study');
    const grid = document.getElementById('pm-leadlag-grid');
    if (!grid) return;
    const ideas = alphaEdgeData.pmLeadlagIdeas || [];
    const study = alphaEdgeData.pmLeadlagStudy;
    const meta = alphaEdgeData.pmLeadlagMeta;
    if (studyEl) {
      if (study && study.ready && study.horizons) {
        const h = study.horizons;
        const cell = (k) => (h[k] && h[k].avgDriftPp != null)
          ? `<span class="pm-ll-stat"><span class="pm-ll-stat-k">${k}</span> <strong class="${h[k].avgDriftPp>=0?'pos':'neg'}">${h[k].avgDriftPp>=0?'+':''}${h[k].avgDriftPp}pp</strong> <span class="muted">${h[k].hitRate!=null?h[k].hitRate+'% up · n='+h[k].n:''}</span></span>`
          : `<span class="pm-ll-stat"><span class="pm-ll-stat-k">${k}</span> <span class="muted">n/a</span></span>`;
        studyEl.innerHTML = `<div class="pm-ll-study-title">Lead-lag study · forward PM drift after strong (score ≥ 8) signal days · ${study.strongSignalDays||0} signal days</div>
          <div class="pm-ll-study-row">${cell('1d')}${cell('3d')}${cell('7d')}</div>`;
      } else {
        studyEl.innerHTML = `<div class="pm-ll-study-building">${escapeHtml((study&&study.note)||'Building probability history…')}</div>`;
      }
    }
    if (!ideas.length) {
      grid.innerHTML = '<div class="pm-loading">No lead-lag ideas yet. These surface when convergence signals map to live PM contracts.</div>';
      return;
    }
    const actCount = (meta && meta.actionable_count) || 0;
    const minEdge = (meta && meta.min_edge_pp) || 8;
    grid.innerHTML = `<div class="pm-ll-meta">${ideas.length} ideas · ${actCount} actionable (edge ≥ ${minEdge}pp, auto-traded by pm-leadlag)</div>` +
      ideas.slice(0,20).map(i => {
        const edge = i.edge_pp || 0;
        const actCls = edge >= minEdge ? 'pm-ll-act' : '';
        const ecls = edge > 0 ? 'pos' : 'neg';
        const sp = ((i.signal_implied_prob||0)*100).toFixed(0);
        const pm = ((i.pm_implied_prob||0)*100).toFixed(0);
        const plat = (i.platform||'').toLowerCase().includes('kalshi') ? 'kalshi' : 'poly';
        return `<div class="pm-ll-row ${actCls}">
          <span class="pm-expr-platform ${plat}">${(i.platform||'').toUpperCase()}</span>
          <span class="pm-ll-q" title="${escapeHtml(i.question||'')}">${escapeHtml((i.question||'').slice(0,80))}${(i.question||'').length>80?'…':''}</span>
          <span class="pm-ll-probs">sig <strong>${sp}%</strong> vs mkt <strong>${pm}%</strong></span>
          <span class="pm-ll-side">${i.target_side||'YES'} @ ${((+i.target_price)||0).toFixed(2)}</span>
          <span class="pm-ll-edge ${ecls}">${edge>0?'+':''}${edge.toFixed(1)}pp</span>
        </div>`;
      }).join('');
  }

  function renderPmDisagreement() {
    const grid = document.getElementById('pm-disagree-grid');
    if (!grid) return;
    const ds = alphaEdgeData.pmDisagreements || [];
    if (!ds.length) {
      grid.innerHTML = '<div class="pm-loading">No pending deals with a PM contract to compare.</div>';
      return;
    }
    const probCell = (label, v) => `<div class="pm-dis-prob"><div class="pm-dis-prob-l">${label}</div><div class="pm-dis-prob-v">${v!=null?(v*100).toFixed(0)+'%':'—'}</div></div>`;
    grid.innerHTML = ds.map(d => {
      const gap = d.gap_pp || 0;
      const gcl = gap >= 10 ? 'edge-strong' : gap >= 6 ? 'edge-mod' : 'edge-weak';
      const exprs = (d.expression_options||[]).slice(0,4).map(o =>
        `<span class="pm-dis-expr" title="${escapeHtml(o.notes||'')}">${escapeHtml(o.venue||'')}</span>`).join('');
      return `<div class="pm-dis-card ${gcl}">
        <div class="pm-dis-head">
          <span class="pm-dis-deal">${escapeHtml(d.deal_id||'')} <span class="muted">${escapeHtml(d.target||'')}${d.acquirer?' / '+escapeHtml(d.acquirer):''}</span></span>
          <span class="pm-dis-gap">${gap.toFixed(1)}pp gap</span>
        </div>
        <div class="pm-dis-probs">
          ${probCell('Equity-implied', d.equity_implied)}
          ${probCell('PM price', d.pm_implied)}
          ${probCell('Our view', d.our_view)}
          <div class="pm-dis-cheap ${d.cheap_side==='YES'?'buy':'sell'}">Buy ${d.cheap_side||'—'}</div>
        </div>
        <div class="pm-dis-note">${escapeHtml(d.cheap_note||'')}</div>
        ${exprs?`<div class="pm-dis-exprs">${exprs}</div>`:''}
        ${d.pm_question?`<div class="pm-dis-q muted">${escapeHtml(d.pm_question)}</div>`:''}
      </div>`;
    }).join('');
  }

  function renderPmStructuralArb() {
    const metaEl = document.getElementById('pm-structural-meta');
    const grid = document.getElementById('pm-structural-grid');
    if (!grid) return;
    const arbs = alphaEdgeData.pmStructuralArb || [];
    const meta = alphaEdgeData.pmStructuralMeta;
    if (metaEl) {
      if (meta && meta.live === false) metaEl.innerHTML = escapeHtml(meta.note||'No live data.');
      else if (meta) metaEl.innerHTML = `${arbs.length} candidate mispricing${arbs.length===1?'':'s'} · ${meta.events_scanned||0} live events scanned · ${escapeHtml(meta.note||'')}`;
      else metaEl.innerHTML = '';
    }
    if (!arbs.length) {
      const note = (meta && meta.live === false)
        ? escapeHtml(meta.note || 'No live Polymarket data available.')
        : 'No structural mispricings clearing the haircut right now.';
      grid.innerHTML = `<div class="pm-loading">${note}</div>`;
      return;
    }
    const typeLabel = { 'dutch-book-under':'Dutch book', 'dutch-book-over':'Dutch book', 'monotonicity':'Dominated order', 'duplicate':'Duplicate' };
    grid.innerHTML = arbs.map(a => {
      const net = a.net_edge != null ? (a.net_edge*100).toFixed(1) : '—';
      const gross = a.gross_edge != null ? (a.gross_edge*100).toFixed(1) : '—';
      const legs = (a.legs||[]).slice(0,6).map(l => `<span class="pm-struct-leg" title="${escapeHtml(l.q||'')}">${escapeHtml((l.q||'').slice(0,40))}${(l.q||'').length>40?'…':''} <strong>${((+l.yes)||0).toFixed(2)}</strong></span>`).join('');
      return `<div class="pm-struct-row">
        <div class="pm-struct-top">
          <span class="pm-struct-type t-${a.type}">${typeLabel[a.type]||a.type}</span>
          <span class="pm-struct-event" title="${escapeHtml(a.event||'')}">${escapeHtml((a.event||'').slice(0,90))}</span>
          <span class="pm-struct-edge ${(a.net_edge||0)>0?'pos':'neg'}">${net}¢ net <span class="muted">(${gross}¢ gross)</span></span>
        </div>
        ${a.detail?`<div class="pm-struct-detail">${escapeHtml(a.detail)}</div>`:''}
        ${a.sum_yes!=null?`<div class="pm-struct-detail">${a.n_outcomes} legs · Yes basket sums to $${(+a.sum_yes).toFixed(2)}</div>`:''}
        ${legs?`<div class="pm-struct-legs">${legs}</div>`:''}
        <div class="pm-struct-action">▸ ${escapeHtml(a.action||'')}</div>
        <div class="pm-struct-caveat">⚠ ${escapeHtml(a.caveat||'')}</div>
      </div>`;
    }).join('');
  }

  // =============================================================
  // PM STRATEGY BACKTEST
  // =============================================================
  async function runPmBacktest() {
    const btn = document.getElementById('pm-bt-run');
    const status = document.getElementById('pm-bt-status');
    if (btn) { btn.disabled = true; btn.textContent = 'Running...'; }
    if (status) status.textContent = 'Replaying historical Polymarket prices (1 to 2 minutes)...';
    try {
      const res = await fetchJSON(`${CGI_BIN}/api.py/pm/backtest?refresh=1`, { timeoutMs: 240000 });
      if (res) alphaEdgeData.pmBacktest = res;
    } catch (e) {
      if (status) status.textContent = 'Backtest failed: ' + (e?.message || e);
    }
    if (btn) { btn.disabled = false; btn.textContent = 'Re-run Backtest'; }
    renderPmBacktest();
  }

  function renderPmBacktest() {
    const grid = document.getElementById('pm-bt-grid');
    const status = document.getElementById('pm-bt-status');
    const btn = document.getElementById('pm-bt-run');
    if (btn && !btn._wired) { btn._wired = true; btn.onclick = runPmBacktest; }
    if (!grid) return;
    const bt = alphaEdgeData.pmBacktest;
    if (!bt || bt.notRun) {
      grid.innerHTML = `<div class="pm-loading">${escapeHtml((bt && bt.note) || 'Backtest not run yet. Click Run Backtest (takes 1 to 2 minutes the first time).')}</div>`;
      return;
    }
    if (status) status.textContent = bt.generatedAt ? `Last run ${new Date(bt.generatedAt).toLocaleString()}${bt.cached ? ' (cached)' : ''}` : '';
    if (btn && btn.textContent === 'Run Backtest') btn.textContent = 'Re-run Backtest';

    const pp = (v) => v == null ? '—' : `${v >= 0 ? '+' : ''}${v}pp`;
    const verdict = (ok, txt) => `<span class="pm-bt-verdict ${ok ? 'ok' : 'no'}">${txt}</span>`;

    // Desk C — lead-lag
    const ll = bt.leadlag || {};
    let cBlock = '';
    if (ll.feasible && ll.horizons) {
      const rows = Object.entries(ll.horizons).filter(([k, v]) => v && v.n).map(([k, v]) =>
        `<tr><td>${k}</td><td class="${v.edgePp >= 0 ? 'pos' : 'neg'}">${pp(v.edgePp)}</td><td>${pp(v.signalDriftPp)}</td><td>${pp(v.baselineDriftPp)}</td><td>${v.hitRate}%</td><td>${v.n}</td></tr>`).join('');
      cBlock = `<table class="pm-bt-table"><thead><tr><th>Horizon</th><th>Edge vs base</th><th>Signal drift</th><th>Baseline</th><th>Hit</th><th>n</th></tr></thead><tbody>${rows}</tbody></table>`;
    } else {
      const cov = (ll.coverage || []).filter(c => c.signalDays || c.contractMatches);
      const covRows = cov.map(c =>
        `<tr><td>${c.theme}</td><td class="${c.signalDays ? 'pos' : 'muted'}">${c.signalDays}</td><td class="${c.contractMatches ? 'pos' : 'muted'}">${c.contractMatches}</td><td>${c.tested ? 'yes' : '—'}</td></tr>`).join('');
      cBlock = `<table class="pm-bt-table"><thead><tr><th>Theme</th><th>Signal days</th><th>PM contracts</th><th>Tested</th></tr></thead><tbody>${covRows}</tbody></table>`;
    }
    const cs = ll.coverageSummary;

    // Desk A — structural persistence
    const st = bt.structural || {};
    let aBlock = '';
    if (st.feasible) {
      const ev = (st.perEvent || []).slice(0, 6).map(e =>
        `<tr><td title="${escapeHtml(e.event || '')}">${escapeHtml((e.event || '').slice(0, 46))}</td><td>${e.mispricedPct}%</td><td>${e.avgEpisodeDays ?? '—'}d</td></tr>`).join('');
      aBlock = `<div class="pm-bt-stats">
          <span><b>${st.mispricedDayPct}%</b> of days had a tradable edge</span>
          <span><b>${st.avgEpisodeDays ?? '—'}d</b> avg episode (max ${st.maxEpisodeDays}d)</span>
          <span class="muted">${st.eventsTested} events, ${st.daysObserved} day-obs</span>
        </div>
        <table class="pm-bt-table"><thead><tr><th>Event</th><th>Mispriced days</th><th>Avg episode</th></tr></thead><tbody>${ev}</tbody></table>`;
    } else {
      aBlock = `<div class="pm-loading">${escapeHtml(st.note || 'Not feasible.')}</div>`;
    }

    // Desk B — merger arb feasibility
    const mb = bt.mergerarb || {};

    grid.innerHTML = `
      <div class="pm-bt-desk">
        <div class="pm-bt-desk-head"><span class="pm-desk-tag">C</span> Signal Lead-Lag ${verdict(ll.feasible, ll.feasible ? 'measured' : 'not testable')}</div>
        ${cs ? `<div class="pm-bt-sub muted">${cs.themesWithSignals} themes have signals · ${cs.themesWithContracts} have a liquid PM contract · <b class="${cs.themesWithBoth ? 'pos' : 'neg'}">${cs.themesWithBoth} have both</b></div>` : ''}
        ${cBlock}
        <div class="pm-bt-note">${escapeHtml(ll.note || '')}</div>
      </div>
      <div class="pm-bt-desk">
        <div class="pm-bt-desk-head"><span class="pm-desk-tag">A</span> Structural Persistence ${verdict(st.feasible, st.feasible ? 'measured' : 'not testable')}</div>
        ${aBlock}
        <div class="pm-bt-note">${escapeHtml(st.note || '')}</div>
      </div>
      <div class="pm-bt-desk">
        <div class="pm-bt-desk-head"><span class="pm-desk-tag">B</span> Merger Arb ${verdict(mb.feasible, mb.feasible ? 'measured' : 'insufficient data')}</div>
        <div class="pm-bt-sub muted">Resolved acquisition markets found: <b>${mb.resolvedMarketsFound ?? 0}</b></div>
        <div class="pm-bt-note">${escapeHtml(mb.note || '')}</div>
      </div>`;
  }

  // =============================================================
  // COMMODITIES — CFTC COT positioning + cross-asset confluence
  // =============================================================
  function renderCommoditiesCot() {
    const grid = document.getElementById('cot-grid');
    const conf = document.getElementById('cot-confluences');
    const meta = document.getElementById('cot-meta');
    if (!grid || !conf) return;

    const cot = alphaEdgeData.cot || [];
    const confs = alphaEdgeData.cotConfluences || [];

    if (meta) {
      const extremes = cot.filter(c => c.commercialSignal || c.specSignal).length;
      const reportDate = cot.length ? cot[0].reportDate : '—';
      meta.innerHTML = `${cot.length} contracts tracked · ${extremes} at positioning extreme · ${confs.length} cross-asset confluence${confs.length===1?'':'s'} · latest CFTC report ${reportDate}`;
    }

    // Confluences (top of section, only when present)
    if (!confs.length) {
      conf.innerHTML = '';
    } else {
      conf.innerHTML = `<div class="arb-section-h" style="margin-bottom:var(--space-2)">Multi-asset confluences (commodity positioning + equity convergence)</div>` +
        confs.map(c => {
          const dir = c.direction || 'bullish';
          const eqs = (c.matchedEquities||[]).map(e =>
            `<span class="cot-eq-chip" title="${escapeHtml((e.sources||[]).join(', '))}"><strong>${e.ticker}</strong><span class="eq-score">${(+e.score).toFixed(1)}</span></span>`
          ).join('');
          const etfs = (c.tradableETFs||[]).map(t => `<span class="cot-etf-chip">${t}</span>`).join('');
          const cs = c.commoditySignal || {};
          const commPct = cs.commercialPercentile != null ? `${cs.commercialPercentile.toFixed(0)}th pctl commercials` : '';
          return `<div class="cot-conf-card ${dir}">
            <div class="cot-conf-head">
              <div>
                <span class="cot-conf-name">${escapeHtml(c.commodity)}</span>
                <span class="cot-conf-dir ${dir}" style="margin-left:8px">${dir.toUpperCase()}</span>
              </div>
              <span class="cot-conf-score">score ${(+c.convergenceScore).toFixed(1)}</span>
            </div>
            <div class="cot-conf-thesis">${escapeHtml(c.thesis||'')}</div>
            <div class="cot-conf-eqs"><span class="cot-conf-label">Equity confirms</span>${eqs}</div>
            <div class="cot-conf-etfs" style="margin-top:6px"><span class="cot-conf-label">Tradable ETFs</span>${etfs}</div>
            <div style="margin-top:6px; font-size:11px; color:var(--color-text-muted); font-family:var(--font-mono);">${escapeHtml(commPct)}</div>
          </div>`;
        }).join('');
    }

    // All COT extremes (compact cards)
    if (!cot.length) {
      grid.innerHTML = '<div style="color:var(--color-text-muted);padding:var(--space-6);text-align:center;font-family:var(--font-mono);font-size:var(--text-sm);">No COT data — CFTC API may be temporarily unreachable.</div>';
      return;
    }

    grid.innerHTML = cot.map(c => {
      const cs = c.commercialSignal;
      const ss = c.specSignal;
      const cardClass = cs ? `signal-${cs.direction}` : (ss ? 'signal-neutral' : 'signal-neutral');
      const commPct = c.commercialPercentile;
      const specPct = c.specPercentile;
      const commPctCls = commPct >= 80 ? 'extreme-bull' : (commPct <= 20 ? 'extreme-bear' : '');
      const specPctCls = specPct >= 80 ? 'extreme-bear' : (specPct <= 20 ? 'extreme-bull' : ''); // contrarian

      const signalText = cs
        ? `Commercials ${cs.direction} — ${commPct.toFixed(0)}th percentile (${cs.strength.toFixed(0)} strength)`
        : ss ? `Specs crowded ${ss.direction === 'bullish' ? 'short → contrarian buy' : 'long → contrarian sell'}` : 'No extreme positioning';
      const signalCls = cs ? cs.direction : (ss ? ss.direction : 'neutral');

      const etfs = (c.etfs || []).slice(0, 4).map(t => `<span class="cot-etf-chip">${t}</span>`).join('');

      return `<div class="cot-card ${cardClass}">
        <div class="cot-card-head">
          <span class="cot-card-name">${escapeHtml(c.label)}</span>
          <span class="cot-card-date">${escapeHtml(c.reportDate||'')}</span>
        </div>
        <div class="cot-bars">
          <span class="cot-bars-label">Commercials</span>
          <div class="cot-bar-track"><div class="cot-bar-fill"></div><div class="cot-bar-marker" style="left:${commPct}%"></div></div>
          <span class="cot-bars-pct ${commPctCls}">${commPct.toFixed(0)}</span>
          <span class="cot-bars-label">Specs</span>
          <div class="cot-bar-track"><div class="cot-bar-fill"></div><div class="cot-bar-marker" style="left:${specPct}%"></div></div>
          <span class="cot-bars-pct ${specPctCls}">${specPct.toFixed(0)}</span>
        </div>
        <div class="cot-card-signal ${signalCls}">${escapeHtml(signalText)}</div>
        ${etfs ? `<div class="cot-card-etfs">${etfs}</div>` : ''}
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
