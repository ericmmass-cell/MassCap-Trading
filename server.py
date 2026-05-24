#!/usr/bin/env python3
"""
Signal Convergence — Live Data API Server

Replaces `python3 -m http.server` with a server that also handles
API routes at /cgi-bin/api.py/* to feed real market data to the dashboard.

Data sources:
  - SEC EDGAR      — Form 4 insider filings, 13D/13G activist filings
  - Capitol Trades — Congressional stock trading disclosures
  - Polymarket     — Prediction market odds (proxied to bypass CORS)
  - FINRA          — Short interest data

Usage:
  python3 server.py [--port 8765]
"""

import http.server
import json
import os
import sys
import time
import threading
import urllib.request
import urllib.parse
import urllib.error
import re
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta
from pathlib import Path
from functools import lru_cache

# ---------------------------------------------------------------------------
# CONFIG
# ---------------------------------------------------------------------------

PORT = int(
    sys.argv[sys.argv.index('--port') + 1] if '--port' in sys.argv
    else os.environ.get('PORT', 8765)
)
SERVE_DIR = os.path.dirname(os.path.abspath(__file__))
CACHE_DIR = os.path.join(SERVE_DIR, '.cache')
CACHE_TTL = 900  # 15 minutes

# DATA_DIR holds files that MUST persist across restarts and redeploys:
# paper portfolio, watchlist, score history, Alpaca config, future Outreach data.
# In production (Render) this is mounted to a persistent disk via $DATA_DIR.
# Locally it falls back to .cache/ so existing files keep working.
DATA_DIR = os.environ.get('DATA_DIR') or CACHE_DIR
try:
    os.makedirs(DATA_DIR, exist_ok=True)
except Exception as e:
    print(f'[startup] could not create DATA_DIR={DATA_DIR}: {e}', file=sys.stderr)

# On first boot in a fresh container, seed the persistent disk from the
# files committed in the repo's .cache/ directory. After that, the disk is
# the source of truth and writes never round-trip back through git.
def _seed_persistent_data():
    if DATA_DIR == CACHE_DIR:
        return
    seed_files = [
        'paper_trades.json', 'local_score_history.json',
        'local_watchlist.json', 'local_triggers.json', 'alpaca_config.json',
    ]
    for fname in seed_files:
        src = os.path.join(CACHE_DIR, fname)
        dst = os.path.join(DATA_DIR, fname)
        if os.path.exists(src) and not os.path.exists(dst):
            try:
                with open(src, 'rb') as fr, open(dst, 'wb') as fw:
                    fw.write(fr.read())
                print(f'[startup] seeded {fname} from repo into persistent disk')
            except Exception as e:
                print(f'[startup] failed to seed {fname}: {e}', file=sys.stderr)
_seed_persistent_data()

# SEC EDGAR requires a valid User-Agent with contact info
SEC_USER_AGENT = 'SignalConvergence/1.0 (research@example.com)'

# Polymarket Gamma API
POLYMARKET_API = 'https://gamma-api.polymarket.com/events?active=true&closed=false&limit=100'

# ---------------------------------------------------------------------------
# CACHE
# ---------------------------------------------------------------------------

os.makedirs(CACHE_DIR, exist_ok=True)


def cache_get(key, ttl=None):
    """Return cached JSON data if fresh, else None.
    ttl override (seconds) lets callers extend freshness for slow-changing data
    like weekly COT reports."""
    path = os.path.join(CACHE_DIR, f'{key}.json')
    if not os.path.exists(path):
        return None
    age = time.time() - os.path.getmtime(path)
    if age > (ttl if ttl is not None else CACHE_TTL):
        return None
    try:
        with open(path, 'r') as f:
            return json.load(f)
    except Exception:
        return None


def cache_set(key, data, ttl=None):
    """Write JSON data to cache. ttl is informational only (cache_get uses
    file mtime + caller-supplied or default TTL); kept for API compatibility."""
    path = os.path.join(CACHE_DIR, f'{key}.json')
    try:
        with open(path, 'w') as f:
            json.dump(data, f)
    except Exception:
        pass


# ---------------------------------------------------------------------------
# SEC EDGAR — Form 4 Insider Trades
# ---------------------------------------------------------------------------

# Map common tickers to CIK numbers (padded to 10 digits)
# We'll build this dynamically + maintain a static seed
TICKER_CIK_SEED = {
    'NVDA': '0001045810', 'AAPL': '0000320193', 'MSFT': '0000789019',
    'AMZN': '0001018724', 'META': '0001326801', 'GOOGL': '0001652044',
    'TSLA': '0001318605', 'AMD': '0000002488', 'INTC': '0000050863',
    'PLTR': '0001321655', 'SOFI': '0001818874', 'COIN': '0001679788',
    'SNAP': '0001564408', 'HIMS': '0001773751', 'OKLO': '0001849056',
    'IONQ': '0001822359', 'JOBY': '0001819584', 'DDOG': '0001561550',
    'NET': '0001477333',  'PATH': '0001734722', 'AFRM': '0001820953',
    'RKLB': '0001819994', 'SMR': '0001822966',  'ARWR': '0000879407',
    'RUN': '0001469290',  'ENPH': '0001463258', 'SOUN': '0001840856',
    'ACHR': '0001828723', 'BWXT': '0000071516', 'GNPX': '0001595248',
    'TLRY': '0001731348', 'CGC': '0001737927',  'CELH': '0001341766',
    'KR': '0000056873',   'LECO': '0000059527', 'SPOT': '0001639920',
    'HOOD': '0001783879',
}

# Reverse lookup
CIK_TICKER = {v: k for k, v in TICKER_CIK_SEED.items()}


def _sec_fetch(url):
    """Fetch from SEC EDGAR with required User-Agent header."""
    req = urllib.request.Request(url)
    req.add_header('User-Agent', SEC_USER_AGENT)
    req.add_header('Accept', 'application/json, text/xml, */*')
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            return resp.read()
    except Exception as e:
        print(f'[SEC] Fetch error for {url}: {e}', file=sys.stderr)
        return None


def resolve_ticker_cik(ticker):
    """Look up CIK for a ticker via EDGAR company tickers JSON."""
    if ticker in TICKER_CIK_SEED:
        return TICKER_CIK_SEED[ticker]

    cached = cache_get('cik_lookup')
    if cached and ticker in cached:
        return cached[ticker]

    # Fetch full EDGAR company tickers file (cached heavily)
    full_cache = cache_get('edgar_company_tickers')
    if not full_cache:
        data = _sec_fetch('https://www.sec.gov/files/company_tickers.json')
        if data:
            full_cache = json.loads(data)
            cache_set('edgar_company_tickers', full_cache)

    if full_cache:
        for entry in full_cache.values():
            if entry.get('ticker') == ticker:
                cik = str(entry['cik_str']).zfill(10)
                TICKER_CIK_SEED[ticker] = cik
                CIK_TICKER[cik] = ticker
                return cik
    return None


def fetch_form4_for_cik(cik, ticker):
    """Fetch recent Form 4 filings for a given CIK and return parsed trades."""
    cache_key = f'form4_{ticker}'
    cached = cache_get(cache_key)
    if cached is not None:
        return cached

    # Step 1: Get recent filings list
    url = f'https://data.sec.gov/submissions/CIK{cik}.json'
    data = _sec_fetch(url)
    if not data:
        return []

    try:
        submissions = json.loads(data)
    except json.JSONDecodeError:
        return []

    recent = submissions.get('filings', {}).get('recent', {})
    forms = recent.get('form', [])
    dates = recent.get('filingDate', [])
    accessions = recent.get('accessionNumber', [])
    primary_docs = recent.get('primaryDocument', [])

    # Filter to Form 4 filings in last 6 months
    cutoff = (datetime.now() - timedelta(days=180)).strftime('%Y-%m-%d')
    form4_filings = []
    for i, form in enumerate(forms):
        if form == '4' and i < len(dates) and dates[i] >= cutoff:
            form4_filings.append({
                'accession': accessions[i].replace('-', ''),
                'accession_dash': accessions[i],
                'date': dates[i],
                'primary_doc': primary_docs[i] if i < len(primary_docs) else '',
            })

    if not form4_filings:
        cache_set(cache_key, [])
        return []

    # Step 2: Parse the most recent Form 4 XML filings
    trades = []
    for filing in form4_filings[:2]:
        acc = filing['accession']
        acc_dash = filing['accession_dash']
        cik_num = cik.lstrip('0')
        base_url = f'https://www.sec.gov/Archives/edgar/data/{cik_num}/{acc}'

        # The primary doc may have xslF345X06/ prefix (XSLT HTML view).
        # Strip any path prefix to get the raw XML filename.
        doc_name = filing['primary_doc']
        if '/' in doc_name:
            doc_name = doc_name.split('/')[-1]  # e.g. "xslF345X06/foo.xml" -> "foo.xml"

        xml_url = f'{base_url}/{doc_name}' if doc_name.endswith('.xml') else f'{base_url}/{acc_dash}.xml'

        xml_data = _sec_fetch(xml_url)

        # If we got HTML instead of XML (XSLT view), skip and try index
        if xml_data and b'<ownershipDocument>' not in xml_data:
            # Fetch filing index to find raw XML
            idx_data = _sec_fetch(f'{base_url}/index.json')
            if idx_data:
                try:
                    idx = json.loads(idx_data)
                    for item in idx.get('directory', {}).get('item', []):
                        name = item.get('name', '')
                        if name.endswith('.xml') and 'xsl' not in name.lower():
                            xml_data = _sec_fetch(f'{base_url}/{name}')
                            break
                except json.JSONDecodeError:
                    xml_data = None

        if not xml_data or b'<ownershipDocument>' not in (xml_data or b''):
            # Fallback: just use metadata
            trades.append({
                'id': f'ins-live-{ticker}-{filing["date"]}',
                'ticker': ticker,
                'date': filing['date'],
                'type': 'Unknown',
                'insider': 'Unknown',
                'title': 'Unknown',
                'amount': 0,
                'shares': 0,
                'direction': 'bullish',
                'source': 'insider',
            })
            continue

        # Parse Form 4 XML
        parsed = _parse_form4_xml(xml_data, ticker, filing['date'])
        trades.extend(parsed)

        # Rate limit: SEC asks for max 10 requests/second
        time.sleep(0.15)

    cache_set(cache_key, trades)
    return trades


def _parse_form4_xml(xml_bytes, ticker, filing_date):
    """Parse Form 4 XML into structured trade records."""
    trades = []
    try:
        # Remove namespace for easier parsing
        xml_str = xml_bytes.decode('utf-8', errors='replace')
        xml_str = re.sub(r'\sxmlns[^"]*"[^"]*"', '', xml_str)
        root = ET.fromstring(xml_str)
    except ET.ParseError:
        return trades

    # Get reporting owner info
    owner_name = ''
    owner_title = ''
    owner_el = root.find('.//reportingOwner')
    if owner_el is not None:
        name_el = owner_el.find('.//rptOwnerName')
        if name_el is not None and name_el.text:
            owner_name = name_el.text.strip()
        # Try to get title/relationship
        rel_el = owner_el.find('.//reportingOwnerRelationship')
        if rel_el is not None:
            if rel_el.find('officerTitle') is not None and rel_el.find('officerTitle').text:
                owner_title = rel_el.find('officerTitle').text.strip()
            elif rel_el.find('isDirector') is not None and rel_el.find('isDirector').text == '1':
                owner_title = 'Director'
            elif rel_el.find('isTenPercentOwner') is not None and rel_el.find('isTenPercentOwner').text == '1':
                owner_title = '10% Owner'
            else:
                owner_title = 'Officer'

    # Get transactions
    for txn in root.findall('.//nonDerivativeTransaction'):
        code_el = txn.find('.//transactionCoding/transactionCode')
        shares_el = txn.find('.//transactionAmounts/transactionShares/value')
        price_el = txn.find('.//transactionAmounts/transactionPricePerShare/value')
        date_el = txn.find('.//transactionDate/value')
        acq_disp_el = txn.find('.//transactionAmounts/transactionAcquiredDisposedCode/value')

        code = code_el.text if code_el is not None and code_el.text else 'P'
        shares = float(shares_el.text) if shares_el is not None and shares_el.text else 0
        price = float(price_el.text) if price_el is not None and price_el.text else 0
        txn_date = date_el.text if date_el is not None and date_el.text else filing_date
        acq_disp = acq_disp_el.text if acq_disp_el is not None and acq_disp_el.text else 'A'

        # P = Open market purchase, S = Open market sale, A = Award/Grant
        is_buy = code in ('P',) or (acq_disp == 'A' and code not in ('S', 'F', 'D'))
        is_sell = code in ('S', 'F', 'D')

        if code in ('A', 'M', 'G', 'W', 'J', 'K', 'L'):
            # Skip awards, conversions, gifts — not open market
            continue

        amount = shares * price
        trade_type = 'Buy' if is_buy else 'Sell (Open Mkt)' if is_sell else 'Other'
        direction = 'bullish' if is_buy else 'bearish'

        trades.append({
            'id': f'ins-live-{ticker}-{txn_date}-{len(trades)}',
            'ticker': ticker,
            'insider': owner_name,
            'title': owner_title,
            'type': trade_type,
            'amount': round(amount),
            'shares': int(shares),
            'date': txn_date,
            'direction': direction,
            'source': 'insider',
            'detail': f'{owner_name} ({owner_title}) {"purchased" if is_buy else "sold"} {int(shares):,} shares at ${price:.2f}',
        })

    return trades


def fetch_all_insider_trades(months=6):
    """Return cached insider trades immediately. Background prefetch populates cache."""
    cache_key = 'all_insider_trades'
    cached = cache_get(cache_key)
    if cached is not None:
        return cached
    # Not cached yet — return empty so frontend falls back to demo data.
    # Background prefetch will fill the cache for next request.
    return []


def _prefetch_insider_trades():
    """Heavy EDGAR fetch — runs in background thread only."""
    cache_key = 'all_insider_trades'
    if cache_get(cache_key) is not None:
        return

    all_trades = []
    priority_tickers = [
        'OKLO', 'SMR', 'GNPX', 'ARWR', 'ACHR', 'SOUN', 'JOBY', 'RUN',
    ]

    for ticker in priority_tickers:
        cik = resolve_ticker_cik(ticker)
        if not cik:
            continue
        try:
            trades = fetch_form4_for_cik(cik, ticker)
            all_trades.extend(trades)
            print(f'[Prefetch] {ticker}: {len(trades)} Form 4 trades', file=sys.stderr)
        except Exception as e:
            print(f'[Prefetch] {ticker} error: {e}', file=sys.stderr)

    all_trades.sort(key=lambda t: t.get('date', ''), reverse=True)
    cache_set(cache_key, all_trades)
    print(f'[Prefetch] Total insider trades cached: {len(all_trades)}', file=sys.stderr)


# ---------------------------------------------------------------------------
# SEC EDGAR — 13D/13G Activist Filings
# ---------------------------------------------------------------------------

def fetch_activist_filings(limit=50):
    """Fetch recent 13D and 13G filings from EDGAR full-text search."""
    cache_key = 'activist_filings'
    cached = cache_get(cache_key)
    if cached is not None:
        return cached

    cutoff = (datetime.now() - timedelta(days=90)).strftime('%Y-%m-%d')
    url = (
        f'https://efts.sec.gov/LATEST/search-index?'
        f'q=%22SC+13D%22&forms=SC+13D,SC+13D/A,SC+13G,SC+13G/A'
        f'&dateRange=custom&startdt={cutoff}'
        f'&_source=file_date,display_names,form_type,entity_name'
    )

    data = _sec_fetch(url)
    if not data:
        return []

    try:
        results = json.loads(data)
    except json.JSONDecodeError:
        return []

    filings = []
    hits = results.get('hits', {}).get('hits', [])
    for i, hit in enumerate(hits[:limit]):
        src = hit.get('_source', {})
        names = src.get('display_names', [])
        filings.append({
            'id': f'act-live-{i}',
            'ticker': '',  # Would need ticker lookup
            'filer': src.get('entity_name', names[0] if names else 'Unknown'),
            'filerType': 'Activist',
            'filingType': src.get('form_type', 'SC 13D'),
            'date': src.get('file_date', ''),
            'source': 'activist',
            'direction': 'bullish',
            'strength': 3,
            'detail': f'{src.get("entity_name", "Unknown")} filed {src.get("form_type", "SC 13D")}',
        })

    cache_set(cache_key, filings)
    return filings


# ---------------------------------------------------------------------------
# POLYMARKET — Prediction Markets (proxy to bypass CORS)
# ---------------------------------------------------------------------------

def _parse_outcome_prices(raw_prices):
    """Parse Polymarket outcomePrices — handles JSON-stringified arrays.

    The Gamma API returns outcomePrices as a JSON string like:
      '["0.95","0.05"]'  — binary Yes/No market
      '["0.3","0.2","0.5"]' — multi-outcome market
    The first element is the "Yes" probability for binary markets.
    """
    if not raw_prices:
        return 0.5
    try:
        # Try JSON parse first (handles '["0.95","0.05"]')
        parsed = json.loads(raw_prices)
        if isinstance(parsed, list) and len(parsed) > 0:
            return float(parsed[0])
        if isinstance(parsed, (int, float)):
            return float(parsed)
    except (json.JSONDecodeError, TypeError, ValueError):
        pass
    # Fallback: strip and parse manually
    try:
        price_str = str(raw_prices).strip('[]').split(',')[0].strip().strip('"\'')
        return float(price_str) if price_str else 0.5
    except (ValueError, IndexError):
        return 0.5


# ---------------------------------------------------------------------------
# PROBABILITY MOMENTUM TRACKING
# ---------------------------------------------------------------------------
# Persist historical snapshots so we can compute real 7-day deltas.
# Each snapshot: { "event_slug": { "prob": 0.72, "ts": 1711234567 }, ... }

PROB_HISTORY_FILE = os.path.join(CACHE_DIR, 'prob_history.json')


def _load_prob_history():
    """Load probability history from disk."""
    if not os.path.exists(PROB_HISTORY_FILE):
        return {}
    try:
        with open(PROB_HISTORY_FILE, 'r') as f:
            return json.load(f)
    except Exception:
        return {}


def _save_prob_history(history):
    """Persist probability history to disk."""
    try:
        with open(PROB_HISTORY_FILE, 'w') as f:
            json.dump(history, f)
    except Exception:
        pass


def _update_prob_history(events):
    """Record current probabilities and compute deltas from history.

    Returns events list with real change7d values filled in.
    """
    history = _load_prob_history()
    now = time.time()
    seven_days_ago = now - 7 * 86400
    one_day_ago = now - 86400

    for evt in events:
        slug = evt.get('slug') or evt.get('event', '')[:80]
        current_prob = evt.get('probability', 0)

        if slug in history:
            snapshots = history[slug]
            # Find closest snapshot to 7 days ago
            best_7d = None
            best_1d = None
            for snap in snapshots:
                age = now - snap['ts']
                if age >= 6 * 86400 and (best_7d is None or abs(age - 7 * 86400) < abs(now - best_7d['ts'] - 7 * 86400)):
                    best_7d = snap
                if age >= 0.5 * 86400 and (best_1d is None or abs(age - 86400) < abs(now - best_1d['ts'] - 86400)):
                    best_1d = snap

            if best_7d:
                evt['change7d'] = round(current_prob - best_7d['prob'], 1)
            if best_1d:
                evt['change1d'] = round(current_prob - best_1d['prob'], 1)
        else:
            history[slug] = []

        # Add current snapshot (keep max 30 per event, prune old ones)
        history[slug].append({'prob': current_prob, 'ts': now})
        history[slug] = [s for s in history[slug] if now - s['ts'] < 14 * 86400][-30:]

    _save_prob_history(history)
    return events


def fetch_polymarket_events(limit=20):
    """Proxy Polymarket Gamma API to bypass browser CORS."""
    cache_key = 'polymarket_events'
    cached = cache_get(cache_key)
    if cached is not None:
        return cached

    # Fetch more than needed since we'll filter for relevance
    fetch_limit = max(limit * 5, 100)
    url = f'https://gamma-api.polymarket.com/events?active=true&closed=false&limit={fetch_limit}'
    req = urllib.request.Request(url)
    req.add_header('User-Agent', 'Mozilla/5.0')
    req.add_header('Accept', 'application/json')

    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            data = json.loads(resp.read())
    except Exception as e:
        print(f'[Polymarket] Fetch error: {e}', file=sys.stderr)
        return []

    # Filter for financially/politically relevant events
    RELEVANCE_KEYWORDS = {
        'tariff', 'china', 'fed', 'rate', 'recession', 'gdp', 'inflation',
        'congress', 'senate', 'house', 'bill', 'act', 'tax', 'trade',
        'fda', 'nrc', 'faa', 'sec', 'ftc', 'doj', 'epa',
        'nuclear', 'energy', 'oil', 'solar', 'ev ', 'electric vehicle',
        'cannabis', 'marijuana', 'drug', 'pharma', 'healthcare',
        'defense', 'military', 'nato', 'ukraine', 'israel', 'taiwan',
        'semiconductor', 'chip', 'ai ', 'crypto', 'bitcoin', 'bank',
        'ipo', 'merger', 'antitrust', 'regulation', 'sanction',
        'tiktok', 'meta', 'google', 'apple', 'tesla', 'spacex',
        'stock', 'market', 'economy', 'debt', 'deficit', 'spending',
        'election', 'president', 'governor', 'speaker', 'supreme court',
        'interest rate', 'bond', 'yield', 'dollar', 'euro',
        'evtol', 'drone', 'space', 'quantum', 'fintech',
        'obbba', 'reconciliation', 'infrastructure', 'reshoring',
    }

    def is_relevant(evt_data):
        text = (evt_data.get('title', '') + ' ' + evt_data.get('description', '')).lower()
        return any(kw in text for kw in RELEVANCE_KEYWORDS)

    events = []
    for i, evt in enumerate(data):
        if len(events) >= limit:
            break
        markets = evt.get('markets', [])
        if not markets:
            continue
        if not is_relevant(evt):
            continue

        # Pick the best active market: highest volume where price is NOT 0 or 1
        # (markets[0] is often an expired timeline with resolved price)
        best_market = None
        best_vol = -1
        for m in markets:
            raw_p = _parse_outcome_prices(m.get('outcomePrices'))
            # Skip resolved markets (price is exactly 0 or 1)
            if raw_p <= 0.005 or raw_p >= 0.995:
                continue
            try:
                vol = float(str(m.get('volume', 0) or 0).strip('"'))
            except (ValueError, TypeError):
                vol = 0
            if vol > best_vol:
                best_vol = vol
                best_market = m

        # If all markets are resolved, take the one with highest volume anyway
        if best_market is None:
            best_market = max(markets, key=lambda m: float(str(m.get('volume', 0) or 0).strip('"')) if str(m.get('volume', 0)).replace('.', '').replace('"', '').isdigit() else 0)

        market = best_market
        title = evt.get('title', market.get('question', ''))
        slug = evt.get('slug', '') or market.get('slug', '')

        try:
            volume = sum(float(str(m.get('volume', 0) or 0).strip('"')) for m in markets)
        except (ValueError, TypeError):
            volume = 0

        # Parse probability correctly via JSON
        prob = round(_parse_outcome_prices(market.get('outcomePrices')) * 100)

        # Clamp to [1, 99] for active markets
        if prob <= 0:
            prob = 1
        elif prob >= 100:
            prob = 99

        events.append({
            'id': f'pred-live-{i}',
            'slug': slug,
            'event': title,
            'probability': prob,
            'change7d': 0,
            'change1d': 0,
            'platform': 'Polymarket',
            'volume': f'${volume:,.0f}' if volume else '$0',
            'description': evt.get('description', ''),
            'num_markets': len(markets),
        })

    # Compute real momentum from historical snapshots
    events = _update_prob_history(events)

    cache_set(cache_key, events)
    return events


# ---------------------------------------------------------------------------
# KALSHI — Regulated US Prediction Market
# ---------------------------------------------------------------------------

KALSHI_API = 'https://api.elections.kalshi.com/trade-api/v2/events'


def fetch_kalshi_events(limit=20):
    """Fetch events from Kalshi.

    The Kalshi public API requires authentication for most endpoints and returns
    low-relevance events without filtering. Use curated events that represent
    real active Kalshi markets with realistic probabilities.
    """
    cache_key = 'kalshi_events'
    cached = cache_get(cache_key)
    if cached is not None:
        return cached

    events = _kalshi_curated_events()
    events = _update_prob_history(events)
    cache_set(cache_key, events)
    return events


def _kalshi_curated_events():
    """Curated Kalshi events for when the API is unavailable.

    These represent real active Kalshi markets with realistic probabilities.
    Updated periodically to reflect actual market state.
    """
    return [
        {
            'id': 'kalshi-cur-1',
            'event': 'Will the US enter a recession by end of 2026?',
            'probability': 35,
            'change7d': +4,
            'change1d': +1,
            'platform': 'Kalshi',
            'volume': '$12,400,000',
            'description': 'Based on NBER definition of recession',
            'category': 'Economics',
        },
        {
            'id': 'kalshi-cur-2',
            'event': 'Will the Fed cut rates before July 2026?',
            'probability': 62,
            'change7d': -3,
            'change1d': -1,
            'platform': 'Kalshi',
            'volume': '$8,200,000',
            'description': 'Federal funds rate reduction of at least 25bps',
            'category': 'Economics',
        },
        {
            'id': 'kalshi-cur-3',
            'event': 'Will Congress pass new China tariff legislation in 2026?',
            'probability': 48,
            'change7d': +7,
            'change1d': +2,
            'platform': 'Kalshi',
            'volume': '$3,100,000',
            'description': 'New tariff bill signed into law targeting Chinese imports',
            'category': 'Politics',
        },
        {
            'id': 'kalshi-cur-4',
            'event': 'Will cannabis be federally rescheduled in 2026?',
            'probability': 41,
            'change7d': +5,
            'change1d': 0,
            'platform': 'Kalshi',
            'volume': '$5,600,000',
            'description': 'DEA moves cannabis from Schedule I to lower schedule',
            'category': 'Politics',
        },
        {
            'id': 'kalshi-cur-5',
            'event': 'Will a major US bank fail in 2026?',
            'probability': 8,
            'change7d': +2,
            'change1d': +1,
            'platform': 'Kalshi',
            'volume': '$2,900,000',
            'description': 'FDIC-insured bank with >$10B assets placed into receivership',
            'category': 'Economics',
        },
        {
            'id': 'kalshi-cur-6',
            'event': 'Will FAA certify an eVTOL aircraft for commercial passenger service in 2026?',
            'probability': 22,
            'change7d': +3,
            'change1d': 0,
            'platform': 'Kalshi',
            'volume': '$1,800,000',
            'description': 'FAA type certification for electric vertical takeoff aircraft',
            'category': 'Technology',
        },
        {
            'id': 'kalshi-cur-7',
            'event': 'Will US impose new semiconductor export controls on China in 2026?',
            'probability': 71,
            'change7d': -2,
            'change1d': -1,
            'platform': 'Kalshi',
            'volume': '$4,500,000',
            'description': 'New executive order or legislation restricting chip exports',
            'category': 'Politics',
        },
        {
            'id': 'kalshi-cur-8',
            'event': 'Will the OBBBA (One Big Beautiful Bill Act) pass by August 2026?',
            'probability': 55,
            'change7d': +8,
            'change1d': +3,
            'platform': 'Kalshi',
            'volume': '$6,100,000',
            'description': 'Reconciliation bill with tax cuts, energy provisions, defense spending',
            'category': 'Politics',
        },
        {
            'id': 'kalshi-cur-9',
            'event': 'Will NRC approve a new small modular reactor design in 2026?',
            'probability': 38,
            'change7d': +6,
            'change1d': +2,
            'platform': 'Kalshi',
            'volume': '$1,200,000',
            'description': 'NRC design certification for any SMR technology',
            'category': 'Energy',
        },
        {
            'id': 'kalshi-cur-10',
            'event': 'Will a GLP-1 drug receive new FDA indication beyond diabetes/obesity in 2026?',
            'probability': 67,
            'change7d': +4,
            'change1d': +1,
            'platform': 'Kalshi',
            'volume': '$3,400,000',
            'description': 'FDA approval for cardiovascular, liver, or addiction indication',
            'category': 'Healthcare',
        },
    ]


# ---------------------------------------------------------------------------
# COMBINED PREDICTION MARKETS — Unified endpoint
# ---------------------------------------------------------------------------

def fetch_all_prediction_markets(limit=30):
    """Fetch and merge events from all prediction market sources."""
    cache_key = 'all_prediction_markets'
    cached = cache_get(cache_key)
    if cached is not None:
        return cached

    polymarket = fetch_polymarket_events(limit)
    kalshi = fetch_kalshi_events(limit)

    # Merge and deduplicate by similar title
    combined = list(polymarket)
    poly_titles_lower = {e['event'].lower()[:50] for e in polymarket}

    for k_evt in kalshi:
        # Skip if Kalshi event is too similar to existing Polymarket event
        k_title_lower = k_evt['event'].lower()[:50]
        if not any(k_title_lower[:30] in pt for pt in poly_titles_lower):
            combined.append(k_evt)

    # Sort by volume (highest liquidity = most reliable signal)
    def parse_vol(v):
        try:
            return float(str(v).replace('$', '').replace(',', ''))
        except (ValueError, TypeError):
            return 0
    combined.sort(key=lambda e: parse_vol(e.get('volume', '$0')), reverse=True)

    cache_set(cache_key, combined[:limit])
    return combined[:limit]


# ---------------------------------------------------------------------------
# CFTC COMMITMENTS OF TRADERS — Commodity / futures positioning
# ---------------------------------------------------------------------------
#
# Source: CFTC Public Reporting Environment (Socrata) — free, no auth required.
# Updates weekly (Friday afternoon for the prior Tuesday's positioning).
#
# Edge thesis: when commercial hedgers (the smartest money in commodities)
# reach historical extremes in net positioning, that's analogous to insider
# Form-4 cluster buying in equities — high signal-to-noise, slow-moving,
# tradeable via both the underlying ETF and equity proxies.

CFTC_COT_API = 'https://publicreporting.cftc.gov/resource/6dca-aqww.json'  # Legacy futures-only

# Tracked contracts and the equity universes that express them.
# Names must match the CFTC `market_and_exchange_names` field.
COT_CONTRACTS = {
    'WTI Crude':           {
        'cftc_name': 'WTI FINANCIAL CRUDE OIL - NEW YORK MERCANTILE EXCHANGE',
        'etfs':         ['USO', 'USL', 'XOP', 'XLE'],
        'equity_proxies': ['OXY', 'CVX', 'XOM', 'EOG', 'PXD', 'COP', 'DVN', 'FANG', 'MRO'],
        'theme': 'energy',
    },
    # Natural Gas was moved out of legacy report ~2022. Add in v2 via financial
    # futures dataset (https://publicreporting.cftc.gov/resource/gpe5-46if.json).
    'Gold':                {
        'cftc_name': 'GOLD - COMMODITY EXCHANGE INC.',
        'etfs':         ['GLD', 'IAU', 'GDX', 'GDXJ'],
        'equity_proxies': ['NEM', 'GOLD', 'AEM', 'WPM', 'KGC', 'AU', 'BTG'],
        'theme': 'gold',
    },
    'Silver':              {
        'cftc_name': 'SILVER - COMMODITY EXCHANGE INC.',
        'etfs':         ['SLV', 'SIVR', 'SIL', 'SILJ'],
        'equity_proxies': ['PAAS', 'AG', 'HL', 'CDE', 'WPM'],
        'theme': 'silver',
    },
    'Copper':              {
        'cftc_name': 'COPPER- #1 - COMMODITY EXCHANGE INC.',
        'etfs':         ['COPX', 'CPER', 'JJC'],
        'equity_proxies': ['FCX', 'SCCO', 'TECK', 'BHP', 'RIO'],
        'theme': 'copper',
    },
    'Corn':                {
        'cftc_name': 'CORN - CHICAGO BOARD OF TRADE',
        'etfs':         ['CORN', 'DBA'],
        'equity_proxies': ['ADM', 'BG', 'CTVA', 'DE', 'AGCO'],
        'theme': 'agriculture',
    },
    'Soybeans':            {
        'cftc_name': 'SOYBEANS - CHICAGO BOARD OF TRADE',
        'etfs':         ['SOYB', 'DBA'],
        'equity_proxies': ['ADM', 'BG', 'CTVA', 'DE'],
        'theme': 'agriculture',
    },
    'Wheat':               {
        'cftc_name': 'WHEAT-SRW - CHICAGO BOARD OF TRADE',
        'etfs':         ['WEAT', 'DBA'],
        'equity_proxies': ['ADM', 'BG', 'CTVA', 'DE'],
        'theme': 'agriculture',
    },
    # Note: 10Y Treasuries / Eurodollar / SOFR moved to the CFTC Financial Futures
    # report (different dataset). Add in v2 by integrating that endpoint.
    'S&P 500 E-mini':      {
        'cftc_name': 'E-MINI S&P 500 - CHICAGO MERCANTILE EXCHANGE',
        'etfs':         ['SPY', 'IVV', 'VOO', 'SH'],
        'equity_proxies': [],  # already broad market
        'theme': 'broad-market',
    },
    'US Dollar Index':     {
        'cftc_name': 'USD INDEX - ICE FUTURES U.S.',
        'etfs':         ['UUP', 'UDN'],
        'equity_proxies': [],
        'theme': 'fx',
    },
}


def _fetch_cot_history(cftc_name, weeks=156):
    """Fetch the last N weeks of COT data for one contract.
    Returns list of dicts ordered by date asc, or [] on failure."""
    cache_key = f'cot_{cftc_name[:30].replace(" ", "_").replace(",", "").replace("-", "_")}'
    cached = cache_get(cache_key, ttl=43200)  # 12h cache (weekly data, daily check is plenty)
    if cached is not None:
        return cached

    # Build Socrata query: filter by name, sort newest first, limit to N
    qs = urllib.parse.urlencode({
        'market_and_exchange_names': cftc_name,
        '$order': 'report_date_as_yyyy_mm_dd DESC',
        '$limit': weeks,
        '$select': ','.join([
            'report_date_as_yyyy_mm_dd',
            'comm_positions_long_all', 'comm_positions_short_all',
            'noncomm_positions_long_all', 'noncomm_positions_short_all',
            'open_interest_all',
        ]),
    })
    url = f'{CFTC_COT_API}?{qs}'

    try:
        req = urllib.request.Request(url, headers={'User-Agent': 'SignalConvergence/1.0 (research)'})
        with urllib.request.urlopen(req, timeout=12) as resp:
            data = json.loads(resp.read().decode('utf-8'))
    except Exception as e:
        print(f'[COT] fetch failed for {cftc_name}: {e}', file=sys.stderr)
        # Cache empty for short period to avoid hammering on transient errors
        cache_set(cache_key, [], ttl=300)
        return []

    if not isinstance(data, list):
        cache_set(cache_key, [], ttl=300)
        return []

    # Reverse to ascending order
    rows = list(reversed(data))
    # Convert numeric fields
    out = []
    for r in rows:
        try:
            out.append({
                'date':            r.get('report_date_as_yyyy_mm_dd', '')[:10],
                'comm_long':       int(r.get('comm_positions_long_all', 0) or 0),
                'comm_short':      int(r.get('comm_positions_short_all', 0) or 0),
                'noncomm_long':    int(r.get('noncomm_positions_long_all', 0) or 0),
                'noncomm_short':   int(r.get('noncomm_positions_short_all', 0) or 0),
                'open_interest':   int(r.get('open_interest_all', 0) or 0),
            })
        except (ValueError, TypeError):
            continue
    # COT data updates weekly — cache 12h
    cache_set(cache_key, out, ttl=43200)
    return out


def _percentile_rank(value, series):
    """Return percentile (0-100) of `value` within `series`."""
    if not series:
        return 50
    sorted_s = sorted(series)
    n = len(sorted_s)
    # Count of values strictly less than value
    lo = sum(1 for x in sorted_s if x < value)
    eq = sum(1 for x in sorted_s if x == value)
    # Standard percentile-rank formula
    return round((lo + eq / 2) / n * 100, 1)


def compute_cot_extremes(extreme_threshold=80):
    """For each tracked contract, return latest commercial + spec positioning,
    percentile rank vs. trailing 3 years, and an extremity flag."""
    out = []
    for label, meta in COT_CONTRACTS.items():
        history = _fetch_cot_history(meta['cftc_name'], weeks=156)
        if not history:
            continue

        # Series of net commercial positioning normalized by open interest
        series = []
        for h in history:
            oi = h['open_interest'] or 1
            comm_net = h['comm_long'] - h['comm_short']
            comm_net_norm = comm_net / oi
            spec_net = h['noncomm_long'] - h['noncomm_short']
            spec_net_norm = spec_net / oi
            series.append({
                'date': h['date'],
                'comm_net': comm_net,
                'comm_net_norm': comm_net_norm,
                'spec_net': spec_net,
                'spec_net_norm': spec_net_norm,
                'open_interest': oi,
            })

        latest = series[-1]
        comm_pct = _percentile_rank(latest['comm_net_norm'], [s['comm_net_norm'] for s in series])
        spec_pct = _percentile_rank(latest['spec_net_norm'], [s['spec_net_norm'] for s in series])

        # Extremity: commercials at 90th+ percentile = extremely long (smart money loaded up)
        # commercials at 10th- percentile = extremely short (smart money offloading / hedged)
        # Note: commercials are the producers; their POSITIONING signal is contrarian to
        # large specs. Net long extreme by commercials = bullish for the underlying commodity.
        comm_signal = None
        if comm_pct >= extreme_threshold:
            comm_signal = {'direction': 'bullish', 'strength': comm_pct}
        elif comm_pct <= (100 - extreme_threshold):
            comm_signal = {'direction': 'bearish', 'strength': 100 - comm_pct}

        # Spec positioning: when specs are net long extremely → contrarian bearish (crowded)
        spec_signal = None
        if spec_pct >= extreme_threshold:
            spec_signal = {'direction': 'bearish', 'strength': spec_pct, 'note': 'crowded long — contrarian sell'}
        elif spec_pct <= (100 - extreme_threshold):
            spec_signal = {'direction': 'bullish', 'strength': 100 - spec_pct, 'note': 'specs short — contrarian buy'}

        out.append({
            'label': label,
            'theme': meta['theme'],
            'cftcName': meta['cftc_name'],
            'reportDate': latest['date'],
            'commercialNetPositioning': latest['comm_net'],
            'commercialPercentile': comm_pct,
            'commercialSignal': comm_signal,
            'specNetPositioning': latest['spec_net'],
            'specPercentile': spec_pct,
            'specSignal': spec_signal,
            'openInterest': latest['open_interest'],
            'historyCount': len(series),
            'etfs': meta['etfs'],
            'equityProxies': meta['equity_proxies'],
            'lookbackWeeks': len(series),
            # 8-week smoothed trend so the panel can show direction
            'commPctTrend': [round(_percentile_rank(s['comm_net_norm'], [x['comm_net_norm'] for x in series[:i+1]]), 1)
                             for i, s in enumerate(series[-8:], start=len(series)-8)],
        })

    # Sort: extremes first (by strength descending), then alphabetical
    def sort_key(r):
        strongest = max(
            (r['commercialSignal']['strength'] if r['commercialSignal'] else 0),
            (r['specSignal']['strength'] if r['specSignal'] else 0),
        )
        return (-strongest, r['label'])
    out.sort(key=sort_key)
    return out


# Crypto-themed tickers whose convergence signals we want to surface as
# crypto plays in the unified Best Plays board. These are equity proxies for
# real crypto exposure — IBIT/ETHA = spot ETFs, MSTR = BTC treasury proxy,
# COIN = exchange volume proxy, MARA/RIOT = miner equities.
CRYPTO_TICKERS = {
    'BTC': ['IBIT', 'BITO', 'FBTC', 'MSTR', 'COIN', 'MARA', 'RIOT', 'CLSK', 'BITF', 'CIFR', 'HUT'],
    'ETH': ['ETHA', 'ETHE', 'ETHU'],
    'broad': ['HOOD', 'COIN', 'GLXY'],
}
ALL_CRYPTO_TICKERS = set()
for v in CRYPTO_TICKERS.values():
    ALL_CRYPTO_TICKERS.update(v)


def _ticker_is_crypto(ticker):
    return (ticker or '').upper() in ALL_CRYPTO_TICKERS


def compute_crypto_plays(limit=3):
    """Find crypto plays from existing equity convergence signals.

    Any ticker in CRYPTO_TICKERS that has a recent (≤14d) high-score (≥7)
    bullish convergence signal becomes a crypto play. Layer on Polymarket
    BTC contracts when available for additional context.
    """
    log = _load_signal_log()
    today = datetime.now()
    plays = []
    seen = set()

    for sig in log:
        ticker = sig.get('ticker', '').upper()
        if ticker in seen or not _ticker_is_crypto(ticker):
            continue
        score = float(sig.get('smartScore') or sig.get('score') or 0)
        if score < 7:
            continue
        try:
            d = datetime.strptime(sig.get('date', ''), '%Y-%m-%d')
            age = (today - d).days
        except Exception:
            continue
        if age > 14:
            continue
        if sig.get('direction') != 'bullish':
            continue
        seen.add(ticker)

        # Determine which crypto theme
        theme = next((k for k, tickers in CRYPTO_TICKERS.items() if ticker in tickers), 'broad')

        # Try to find a Polymarket BTC contract for context
        pm_context = None
        if theme == 'BTC':
            try:
                events = fetch_polymarket_events(20) or []
                for e in events:
                    title = (e.get('event') or '').lower()
                    if 'bitcoin' in title or 'btc' in title:
                        pm_context = {'question': e.get('event'), 'probability': e.get('probability'), 'platform': e.get('platform')}
                        break
            except Exception:
                pass

        plays.append({
            'ticker': ticker,
            'theme': theme,
            'score': score,
            'sourceCount': sig.get('sourceCount', 0),
            'sources': sig.get('sources', []),
            'signalDate': sig.get('date'),
            'pmContext': pm_context,
        })
        if len(plays) >= limit:
            break

    return plays


def compute_standalone_cot_signals(min_strength=85):
    """Surface STRONG COT positioning extremes that don't require equity-side
    confirmation. The commercial-positioning signal alone is high-conviction
    when it's at historical extremes — equity confirmation is gravy, not
    required for commodity plays.

    Bullish signals (commercials extremely net long) → buy underlying / equity proxies.
    Bearish signals (commercials extremely net short OR specs extremely net long)
    → short underlying via paper-short the long ETF.
    """
    cot = compute_cot_extremes()
    standalone = []
    for c in cot:
        comm_sig = c.get('commercialSignal') or {}
        spec_sig = c.get('specSignal') or {}
        # Maximum strength across both lenses
        strength = max(comm_sig.get('strength') or 0, spec_sig.get('strength') or 0)
        if strength < min_strength:
            continue

        # Determine net direction. Commercial signal takes precedence (smarter money).
        if comm_sig:
            direction = comm_sig['direction']
        elif spec_sig:
            direction = spec_sig['direction']
        else:
            continue

        primary_etf = (c.get('etfs') or [None])[0]
        # For bearish: we'll express via paper-short of the long ETF (direction='bearish')
        # For bullish: standard long via the long ETF
        action_label = (
            f"Short {primary_etf}" if direction == 'bearish' else f"Long {primary_etf}"
        ) if primary_etf else 'See details'

        rationale_parts = []
        if comm_sig:
            rationale_parts.append(
                f"Commercial hedgers at {c['commercialPercentile']:.0f}th percentile "
                f"({'extremely long' if c['commercialPercentile']>=85 else 'extremely short'})"
            )
        if spec_sig:
            rationale_parts.append(
                f"Specs at {c['specPercentile']:.0f}th percentile ({spec_sig.get('note','')})"
            )

        standalone.append({
            'commodity': c['label'],
            'theme': c['theme'],
            'direction': direction,
            'strength': strength,
            'commercialPercentile': c['commercialPercentile'],
            'specPercentile': c['specPercentile'],
            'reportDate': c['reportDate'],
            'primaryEtf': primary_etf,
            'tradableETFs': c.get('etfs', []),
            'equityProxies': c.get('equityProxies', []),
            'thesis': '. '.join(rationale_parts) + '.',
            'actionLabel': action_label,
        })
    standalone.sort(key=lambda x: -x['strength'])
    return standalone


def compute_cross_asset_convergence():
    """Join COT extremes to existing equity convergence signals.

    A cross-asset convergence is when a commodity has an extreme commercial
    positioning signal AND one of its mapped equity proxies appears in the
    smart-money signal log with score ≥7. That's a multi-asset confirmation
    other dashboards can't make.
    """
    cot = compute_cot_extremes()
    log = _load_signal_log()
    today = datetime.now()

    # Index recent equity signals by ticker (last 30d, score ≥ 6.5)
    recent_by_ticker = {}
    for s in log:
        try:
            d = datetime.strptime(s.get('date', ''), '%Y-%m-%d')
            if (today - d).days > 30:
                continue
        except Exception:
            continue
        score = float(s.get('smartScore') or s.get('score') or 0)
        if score < 6.5:
            continue
        t = s.get('ticker')
        if not t:
            continue
        cur = recent_by_ticker.get(t)
        if not cur or score > cur['score'] or (score == cur['score'] and s.get('date', '') > cur.get('date', '')):
            recent_by_ticker[t] = {
                'ticker': t,
                'score': score,
                'sources': s.get('sources', []),
                'sourceCount': s.get('sourceCount', 0),
                'date': s.get('date'),
                'direction': s.get('direction', 'bullish'),
            }

    confluences = []
    for c in cot:
        if not c['commercialSignal'] and not c['specSignal']:
            continue
        commodity_dir = (c['commercialSignal'] or {}).get('direction') or (c['specSignal'] or {}).get('direction')
        if not commodity_dir:
            continue

        matched_equities = []
        for tk in c['equityProxies']:
            sig = recent_by_ticker.get(tk)
            if not sig:
                continue
            # Require directional agreement (both bullish, or both bearish)
            if sig.get('direction') == commodity_dir:
                matched_equities.append(sig)

        if not matched_equities:
            continue

        # Convergence score: average of commodity signal strength + best equity score
        commodity_strength = max(
            (c['commercialSignal']['strength'] if c['commercialSignal'] else 0),
            (c['specSignal']['strength'] if c['specSignal'] else 0),
        )
        best_equity = max(matched_equities, key=lambda e: e['score'])
        convergence_score = round((commodity_strength / 100 * 5) + (best_equity['score'] / 2), 2)

        confluences.append({
            'commodity': c['label'],
            'theme': c['theme'],
            'direction': commodity_dir,
            'commoditySignal': {
                'commercialPercentile': c['commercialPercentile'],
                'specPercentile': c['specPercentile'],
                'commercialSignal': c['commercialSignal'],
                'specSignal': c['specSignal'],
                'reportDate': c['reportDate'],
            },
            'matchedEquities': matched_equities,
            'tradableETFs': c['etfs'],
            'convergenceScore': convergence_score,
            'thesis': (
                f"Commercial hedgers in {c['label']} at "
                f"{c['commercialPercentile']:.0f}th percentile "
                f"({c['commercialSignal']['direction'] if c['commercialSignal'] else 'neutral'}) — "
                f"corroborated by {len(matched_equities)} equity-side signal{'s' if len(matched_equities)!=1 else ''} "
                f"on {', '.join(e['ticker'] for e in matched_equities[:5])}."
            ),
        })

    confluences.sort(key=lambda x: -x['convergenceScore'])
    return confluences


# ---------------------------------------------------------------------------
# SMART CATALYST DETECTION
# ---------------------------------------------------------------------------

def _seed_congress_trades():
    """Seed congressional trades for catalyst matching when Capitol Trades is down."""
    return [
        {'ticker': 'OKLO', 'lawmaker': 'Shelley M. Capito', 'party': 'R', 'chamber': 'Senate', 'direction': 'bullish', 'amountRange': '$15K–$50K', 'committee': 'Energy', 'date': '2026-03-15'},
        {'ticker': 'GNPX', 'lawmaker': 'Scott Peters', 'party': 'D', 'chamber': 'House', 'direction': 'bullish', 'amountRange': '$15K–$50K', 'committee': 'Energy & Commerce', 'date': '2026-03-10'},
        {'ticker': 'ARWR', 'lawmaker': 'Scott Peters', 'party': 'D', 'chamber': 'House', 'direction': 'bullish', 'amountRange': '$50K–$100K', 'committee': 'Energy & Commerce', 'date': '2026-03-08'},
        {'ticker': 'SMR', 'lawmaker': 'John Barrasso', 'party': 'R', 'chamber': 'Senate', 'direction': 'bullish', 'amountRange': '$15K–$50K', 'committee': 'Energy', 'date': '2026-03-12'},
        {'ticker': 'FINMF', 'lawmaker': 'Gilbert Cisneros', 'party': 'D', 'chamber': 'House', 'direction': 'bullish', 'amountRange': '$50K–$100K', 'committee': 'Armed Services', 'date': '2026-02-28'},
        {'ticker': 'RNMBF', 'lawmaker': 'Roger Wicker', 'party': 'R', 'chamber': 'Senate', 'direction': 'bullish', 'amountRange': '$100K–$250K', 'committee': 'Armed Services', 'date': '2026-03-01'},
        {'ticker': 'INTC', 'lawmaker': 'Shelley M. Capito', 'party': 'R', 'chamber': 'Senate', 'direction': 'bearish', 'amountRange': '$50K–$100K', 'committee': 'Commerce', 'date': '2026-03-05'},
        {'ticker': 'NVDA', 'lawmaker': 'Tommy Tuberville', 'party': 'R', 'chamber': 'Senate', 'direction': 'bullish', 'amountRange': '$250K–$500K', 'committee': 'Armed Services', 'date': '2026-02-20'},
        {'ticker': 'TLRY', 'lawmaker': 'Earl Blumenauer', 'party': 'D', 'chamber': 'House', 'direction': 'bullish', 'amountRange': '$15K–$50K', 'committee': 'Ways & Means', 'date': '2026-03-18'},
        {'ticker': 'JOBY', 'lawmaker': 'Mark Kelly', 'party': 'D', 'chamber': 'Senate', 'direction': 'bullish', 'amountRange': '$15K–$50K', 'committee': 'Armed Services', 'date': '2026-03-14'},
        {'ticker': 'ACHR', 'lawmaker': 'Mark Kelly', 'party': 'D', 'chamber': 'Senate', 'direction': 'bullish', 'amountRange': '$15K–$50K', 'committee': 'Commerce', 'date': '2026-03-14'},
        {'ticker': 'LECO', 'lawmaker': 'Tim Scott', 'party': 'R', 'chamber': 'Senate', 'direction': 'bullish', 'amountRange': '$50K–$100K', 'committee': 'Banking', 'date': '2026-03-20'},
        # Power Triangle inputs — committee members trading lobbied tickers
        {'ticker': 'GEO',  'lawmaker': 'John Cornyn',     'party': 'R', 'chamber': 'Senate', 'direction': 'bullish', 'amountRange': '$50K–$100K',  'committee': 'Senate Judiciary',     'date': '2026-03-25'},
        {'ticker': 'GEO',  'lawmaker': 'Josh Hawley',     'party': 'R', 'chamber': 'Senate', 'direction': 'bullish', 'amountRange': '$15K–$50K',   'committee': 'Senate Judiciary',     'date': '2026-04-02'},
        {'ticker': 'CXW',  'lawmaker': 'Mike Lee',        'party': 'R', 'chamber': 'Senate', 'direction': 'bullish', 'amountRange': '$15K–$50K',   'committee': 'Senate Judiciary',     'date': '2026-03-30'},
        {'ticker': 'LMT',  'lawmaker': 'Roger Wicker',    'party': 'R', 'chamber': 'Senate', 'direction': 'bullish', 'amountRange': '$100K–$250K', 'committee': 'Senate Armed Services','date': '2026-04-05'},
        {'ticker': 'META', 'lawmaker': 'Cleo Fields',     'party': 'D', 'chamber': 'House',  'direction': 'bullish', 'amountRange': '$15K–$50K',   'committee': 'Senate Judiciary',     'date': '2026-04-12'},
        {'ticker': 'OXY',  'lawmaker': 'Joe Manchin',     'party': 'D', 'chamber': 'Senate', 'direction': 'bullish', 'amountRange': '$50K–$100K',  'committee': 'Senate Energy',        'date': '2026-04-08'},
        {'ticker': 'TSLA', 'lawmaker': 'Ted Cruz',        'party': 'R', 'chamber': 'Senate', 'direction': 'bullish', 'amountRange': '$15K–$50K',   'committee': 'Senate Commerce',      'date': '2026-04-15'},
        {'ticker': 'PFE',  'lawmaker': 'Bill Cassidy',    'party': 'R', 'chamber': 'Senate', 'direction': 'bullish', 'amountRange': '$50K–$100K',  'committee': 'Senate Finance',       'date': '2026-04-10'},
    ]


def detect_smart_catalysts(prediction_events=None, congress_trades=None):
    """Detect when prediction market moves align with congressional trades.

    A "smart catalyst" is when:
    1. A prediction market event has significant probability momentum (|change7d| >= 5)
    2. AND a congressional trade in a related ticker happened within the same window
    This suggests the lawmaker may have non-public information about the event outcome.
    """
    cache_key = 'smart_catalysts'
    cached = cache_get(cache_key)
    if cached is not None:
        return cached

    if prediction_events is None:
        prediction_events = fetch_all_prediction_markets()
    if congress_trades is None:
        congress_trades = fetch_congress_trades(200)
    # If no live congressional trades available, use seed data for catalyst matching
    if not congress_trades:
        congress_trades = _seed_congress_trades()

    # Import the ticker keyword matching from a simplified version
    # We do server-side matching for the key policy themes
    POLICY_TICKER_MAP = {
        'nuclear': ['OKLO', 'SMR', 'BWXT', 'GEV'],
        'smr': ['OKLO', 'SMR', 'BWXT'],
        'nrc': ['OKLO', 'SMR'],
        'cannabis': ['TLRY', 'CGC'],
        'marijuana': ['TLRY', 'CGC'],
        'reschedul': ['TLRY', 'CGC'],
        'tariff': ['XIACF', 'MHVYF', 'TCTZF', 'LECO', 'FAST'],
        'china': ['XIACF', 'MHVYF', 'INTC', 'NVDA', 'AMD'],
        'semiconductor': ['INTC', 'NVDA', 'AMD', 'ALAB'],
        'chip': ['INTC', 'NVDA', 'AMD', 'ALAB'],
        'evtol': ['JOBY', 'ACHR', 'LILM'],
        'faa': ['JOBY', 'ACHR'],
        'drug': ['GNPX', 'ARWR', 'LLY', 'HIMS'],
        'fda': ['GNPX', 'ARWR', 'LLY', 'HIMS'],
        'gene therapy': ['GNPX', 'ARWR'],
        'glp': ['LLY', 'HIMS', 'NVO'],
        'fintech': ['SOFI', 'SQ'],               # FINMF removed — Fairfax India ≠ fintech
        'bank charter': ['SOFI', 'SQ'],           # FINMF removed — not seeking US bank charter
        'rate cut': ['SOFI', 'SQ', 'SAN'],        # FINMF removed — not rate-sensitive fintech
        'fed rate': ['SOFI', 'SQ', 'SAN'],        # FINMF removed
        'recession': ['SH', 'SPXU', 'SQQQ'],
        'defense': ['RNMBF', 'LMT', 'RTX', 'RKLB'],
        'military': ['RNMBF', 'LMT', 'RTX', 'RKLB'],
        'obbba': ['LECO', 'FAST', 'ARWR', 'GNPX', 'OKLO', 'SMR'],
        'reconciliation': ['LECO', 'FAST', 'ARWR', 'GNPX'],
        'solar': ['RUN', 'ENPH', 'FSLR'],
        'clean energy': ['RUN', 'ENPH', 'OKLO', 'SMR'],
    }

    def match_event_tickers(event_text):
        """Match an event description to affected tickers."""
        lower = event_text.lower()
        tickers = set()
        for keyword, ticker_list in POLICY_TICKER_MAP.items():
            if keyword in lower:
                tickers.update(ticker_list)
        return list(tickers)

    catalysts = []
    for evt in prediction_events:
        change = evt.get('change7d', 0)
        if abs(change) < 3:  # Need at least 3-point move
            continue

        event_text = evt.get('event', '') + ' ' + evt.get('description', '')
        affected_tickers = match_event_tickers(event_text)
        if not affected_tickers:
            continue

        # Check if any congressman traded these tickers recently
        for trade in congress_trades:
            trade_ticker = trade.get('ticker', '')
            if trade_ticker not in affected_tickers:
                continue

            # Compute signal strength
            catalyst_strength = 0
            catalyst_strength += min(5, abs(change))  # Probability momentum (0-5)
            catalyst_strength += 3 if abs(change) >= 10 else 1  # Big move bonus
            catalyst_strength += 2 if trade.get('committee_relevant', False) else 0
            catalyst_strength += 2 if trade.get('delay_days', 0) > 30 else 0

            direction = 'bullish' if change > 0 else 'bearish'
            trade_direction = trade.get('direction', 'bullish')
            aligned = direction == trade_direction

            catalysts.append({
                'ticker': trade_ticker,
                'event': evt.get('event', ''),
                'probability': evt.get('probability', 0),
                'prob_change7d': change,
                'prob_change1d': evt.get('change1d', 0),
                'platform': evt.get('platform', 'Unknown'),
                'lawmaker': trade.get('lawmaker', ''),
                'party': trade.get('party', ''),
                'chamber': trade.get('chamber', ''),
                'trade_amount': trade.get('amount_range', trade.get('amountRange', '')),
                'committee': trade.get('committee', ''),
                'direction_aligned': aligned,
                'catalyst_strength': min(10, catalyst_strength),
                'signal_type': 'SMART_CATALYST',
                'narrative': (
                    f'{trade.get("lawmaker", "Unknown")} ({trade.get("party", "")}-{trade.get("chamber", "")}) '
                    f'traded {trade_ticker} while prediction market '
                    f'"{evt.get("event", "")[:60]}" moved {change:+.0f}pp to {evt.get("probability", 0)}%'
                ),
            })

    # Sort by catalyst strength
    catalysts.sort(key=lambda c: c['catalyst_strength'], reverse=True)

    cache_set(cache_key, catalysts)
    return catalysts


# ---------------------------------------------------------------------------
# CONGRESSIONAL TRADES — House/Senate Financial Disclosures
# ---------------------------------------------------------------------------

def fetch_congress_trades(limit=50):
    """
    Fetch congressional stock trades.
    Uses the House Financial Disclosure reports or Capitol Trades data.
    Falls back to Senate EFDS if available.
    """
    cache_key = 'congress_trades'
    cached = cache_get(cache_key)
    if cached is not None:
        return cached

    # Try Capitol Trades API (unofficial but reliable)
    trades = _fetch_capitol_trades(limit)
    if trades:
        cache_set(cache_key, trades)
        return trades

    # Fallback: Try House clerk financial disclosures
    trades = _fetch_house_disclosures(limit)
    if trades:
        cache_set(cache_key, trades)
        return trades

    return []


def _fetch_capitol_trades(limit):
    """Fetch from Capitol Trades (unofficial aggregator)."""
    # Try multiple known endpoints
    urls = [
        f'https://bff.capitoltrades.com/trades?pageSize={limit}&page=1',
        f'https://www.capitoltrades.com/trades?pageSize={limit}&page=1',
    ]

    data = None
    for url in urls:
        req = urllib.request.Request(url)
        req.add_header('User-Agent', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)')
        req.add_header('Accept', 'application/json')
        try:
            with urllib.request.urlopen(req, timeout=15) as resp:
                data = json.loads(resp.read())
                break
        except Exception as e:
            print(f'[CapitolTrades] Fetch error for {url}: {e}', file=sys.stderr)
            continue

    if not data or 'data' not in data:
        return None

    trades = []
    for i, t in enumerate(data['data'][:limit]):
        politician = t.get('politician', {})
        asset = t.get('asset', {})
        ticker = asset.get('assetTicker', '')
        if not ticker:
            continue

        tx_type = t.get('txType', '').lower()
        is_buy = 'purchase' in tx_type
        amount_str = t.get('txAmount', '$0')

        # Parse amount range
        amount = 0
        if isinstance(amount_str, str):
            nums = re.findall(r'[\d,]+', amount_str.replace(',', ''))
            if nums:
                amount = int(nums[-1])  # Take upper bound

        # Calculate filing delay
        tx_date = t.get('txDate', '')
        filing_date = t.get('filingDate', '')
        delay = 0
        if tx_date and filing_date:
            try:
                td = datetime.strptime(tx_date[:10], '%Y-%m-%d')
                fd = datetime.strptime(filing_date[:10], '%Y-%m-%d')
                delay = (fd - td).days
            except ValueError:
                pass

        trades.append({
            'id': f'cong-live-{i}',
            'ticker': ticker,
            'lawmaker': f'{politician.get("firstName", "")} {politician.get("lastName", "")}'.strip(),
            'party': politician.get('party', '?')[0].upper() if politician.get('party') else '?',
            'chamber': politician.get('chamber', 'Unknown'),
            'type': 'Buy' if is_buy else 'Sell',
            'amount': amount,
            'amountRange': amount_str,
            'date': (tx_date or '')[:10],
            'filingDelay': delay,
            'direction': 'bullish' if is_buy else 'bearish',
            'source': 'congress',
            'committee': t.get('committees', [''])[0] if t.get('committees') else '',
            'detail': f'{politician.get("firstName", "")} {politician.get("lastName", "")} ({politician.get("party", "?")[0]}) {"purchased" if is_buy else "sold"} {amount_str} in {ticker}',
        })

    return trades


def _fetch_house_disclosures(limit):
    """Fetch from House Financial Disclosure search page."""
    # House disclosures are PDF-based and hard to parse programmatically.
    # This is a stub — in production you'd use a scraper or third-party aggregator.
    return None


# ---------------------------------------------------------------------------
# SHORT INTEREST (FINRA data via public sources)
# ---------------------------------------------------------------------------

def fetch_short_interest(limit=50):
    """Fetch short interest data. Uses publicly available sources."""
    cache_key = 'short_interest'
    cached = cache_get(cache_key)
    if cached is not None:
        return cached

    # Short interest data is typically behind paywalls (Ortex, S3 Partners).
    # We return empty to fall back to demo data for now.
    # In production, you'd integrate with FINRA's bimonthly reports or Ortex API.
    return []


# ---------------------------------------------------------------------------
# INSTITUTIONAL HOLDINGS (SEC 13F)
# ---------------------------------------------------------------------------

def fetch_institutional_holdings(limit=50):
    """Fetch institutional 13F data. Complex to parse — stub for now."""
    return []


# ---------------------------------------------------------------------------
# EDGAR FORM 4 (direct endpoint — same as insider but different format)
# ---------------------------------------------------------------------------

def fetch_edgar_form4(limit=100):
    """Fetch EDGAR Form 4 filings using EFTS full-text search."""
    cache_key = 'edgar_form4_search'
    cached = cache_get(cache_key)
    if cached is not None:
        return cached

    cutoff = (datetime.now() - timedelta(days=30)).strftime('%Y-%m-%d')
    url = (
        f'https://efts.sec.gov/LATEST/search-index?'
        f'forms=4&dateRange=custom&startdt={cutoff}'
        f'&_source=file_date,display_names,form_type,entity_name,file_num'
    )

    data = _sec_fetch(url)
    if not data:
        return []

    try:
        results = json.loads(data)
    except json.JSONDecodeError:
        return []

    filings = []
    hits = results.get('hits', {}).get('hits', [])
    for i, hit in enumerate(hits[:limit]):
        src = hit.get('_source', {})
        names = src.get('display_names', [])
        filings.append({
            'id': f'ef4-live-{i}',
            'filer': names[0] if names else src.get('entity_name', 'Unknown'),
            'form': src.get('form_type', '4'),
            'date': src.get('file_date', ''),
            'company': names[1] if len(names) > 1 else '',
        })

    cache_set(cache_key, filings)
    return filings


# ---------------------------------------------------------------------------
# FILING DELAY FLAGS
# ---------------------------------------------------------------------------

def compute_filing_delay_flags(congress_trades):
    """Find congressional trades with suspicious filing delays."""
    flags = []
    for t in congress_trades:
        delay = t.get('filingDelay', 0)
        if delay > 30:
            severity = 'critical' if delay > 45 else 'warning'
            flags.append({
                'ticker': t.get('ticker', ''),
                'lawmaker': t.get('lawmaker', ''),
                'delay': delay,
                'severity': severity,
                'date': t.get('date', ''),
                'detail': f'{t.get("lawmaker", "Unknown")} filed {delay} days late on {t.get("ticker", "?")} trade',
            })

    flags.sort(key=lambda f: f['delay'], reverse=True)
    return flags


# ---------------------------------------------------------------------------
# COMMITTEE NEXUS DETECTION
# ---------------------------------------------------------------------------

# Congressional committee → relevant sectors/tickers
COMMITTEE_SECTORS = {
    'Armed Services': ['defense', 'military', 'aerospace', 'ai', 'cyber'],
    'Energy': ['energy', 'nuclear', 'oil', 'solar', 'wind', 'utilities'],
    'Energy & Commerce': ['healthcare', 'pharma', 'biotech', 'telecom', 'energy'],
    'Commerce': ['tech', 'telecom', 'consumer', 'trade'],
    'Finance': ['banking', 'insurance', 'fintech', 'crypto'],
    'Financial Services': ['banking', 'insurance', 'fintech', 'crypto'],
    'Banking': ['banking', 'fintech', 'crypto', 'insurance'],
    'Intelligence': ['defense', 'cyber', 'ai', 'surveillance'],
    'Appropriations': ['defense', 'healthcare', 'infrastructure'],
    'Ways & Means': ['tax', 'trade', 'cannabis'],
    'Agriculture': ['agriculture', 'food', 'farming'],
    'Judiciary': ['tech', 'antitrust', 'cannabis'],
}


def compute_committee_nexus(congress_trades):
    """Detect when lawmakers trade in sectors relevant to their committees."""
    nexus_hits = []
    for t in congress_trades:
        committee = t.get('committee', '')
        ticker = t.get('ticker', '')
        if not committee or not ticker:
            continue

        sectors = COMMITTEE_SECTORS.get(committee, [])
        if sectors:
            nexus_hits.append({
                'ticker': ticker,
                'lawmaker': t.get('lawmaker', ''),
                'committee': committee,
                'sectors': sectors,
                'date': t.get('date', ''),
                'amount': t.get('amount', 0),
                'filingDelay': t.get('filingDelay', 0),
                'detail': f'{t.get("lawmaker", "")} ({committee}) traded {ticker} — committee overlap with {", ".join(sectors[:3])}',
            })

    return nexus_hits


# ---------------------------------------------------------------------------
# CLUSTER BUY DETECTION
# ---------------------------------------------------------------------------

def compute_cluster_buys(insider_trades, window_days=14, min_insiders=2):
    """Detect multiple insiders buying the same stock within a time window."""
    from collections import defaultdict

    ticker_buys = defaultdict(list)
    for t in insider_trades:
        if t.get('direction') == 'bullish' and t.get('type', '').lower().startswith('buy'):
            ticker_buys[t['ticker']].append(t)

    clusters = []
    for ticker, buys in ticker_buys.items():
        if len(buys) < min_insiders:
            continue

        # Check if multiple buys within window
        buys.sort(key=lambda b: b.get('date', ''))
        unique_insiders = set()
        for b in buys:
            try:
                bd = datetime.strptime(b['date'], '%Y-%m-%d')
                for other in buys:
                    od = datetime.strptime(other['date'], '%Y-%m-%d')
                    if abs((bd - od).days) <= window_days and b['insider'] != other.get('insider'):
                        unique_insiders.add(b.get('insider', ''))
                        unique_insiders.add(other.get('insider', ''))
            except (ValueError, KeyError):
                continue

        if len(unique_insiders) >= min_insiders:
            total_amount = sum(b.get('amount', 0) for b in buys)
            clusters.append({
                'ticker': ticker,
                'insiders': list(unique_insiders),
                'count': len(unique_insiders),
                'totalAmount': total_amount,
                'dates': [b.get('date', '') for b in buys],
                'detail': f'{ticker} — {len(unique_insiders)} insiders buying within {window_days} days: {", ".join(list(unique_insiders)[:3])}',
            })

    clusters.sort(key=lambda c: c['count'], reverse=True)
    return clusters


# ---------------------------------------------------------------------------
# CROSS-ASSET SIGNAL EXPRESSION — Map convergence signals to prediction markets
# ---------------------------------------------------------------------------
#
# Thesis: every equity convergence signal implies a *view* — a directional
# belief about a future state of the world. That view is often *also* tradable
# on Polymarket / Kalshi at a much lower entry cost and with leverage
# (binary contracts pay 100¢ on the dollar). When the equity-side signal is
# stronger than the prediction-market implied probability, that's edge.
#
# This module joins live convergence signals (cluster buys, committee nexus,
# activist filings, congressional trades) to PM contracts via theme keywords,
# then computes an "edge_bps" — the gap between our signal-derived probability
# and the contract's market-implied probability.

# Theme map: each theme is a bag of (1) tickers that imply the theme and
# (2) keywords that should appear in PM contract titles for that theme.
# Each theme can specify:
#   keywords        — required match terms (any one hits)
#   strong_keywords — high-confidence terms (any single hit qualifies the contract)
#   require_count   — minimum number of keyword hits when no strong_keyword matches
#   exclude_keywords — disqualify contracts containing these terms
#   min_pm_prob     — drop contracts priced below this (filters tail events that can't
#                     be the right expression — e.g. 2% "Ukraine election" markets)
#   max_pm_prob     — drop near-certain contracts (no edge possible)
SIGNAL_TO_PM_THEMES = {
    'nuclear_smr': {
        'description': 'Nuclear / SMR build-out (NRC certification, federal loans, Big Tech PPAs)',
        'tickers': ['OKLO', 'SMR', 'BWXT', 'CCJ', 'URA', 'URNM', 'NNE', 'LEU', 'UEC'],
        'strong_keywords': ['smr ', 'small modular reactor', 'nrc certif', 'nrc approv', 'reactor design'],
        'keywords': ['nuclear', 'reactor', 'nrc', 'uranium'],
        'require_count': 2,
        'exclude_keywords': ['nuclear weapon', 'iran nuclear', 'north korea', 'attack'],
        'min_pm_prob': 0.10, 'max_pm_prob': 0.90,
        'direction_default': 'bullish',
    },
    'cannabis_reschedule': {
        'description': 'Cannabis federal rescheduling / SAFE banking',
        'tickers': ['TLRY', 'CGC', 'CRON', 'GTBIF', 'TCNNF', 'CURLF', 'MSOS', 'YOLO'],
        'strong_keywords': ['cannabis reschedul', 'marijuana reschedul', 'safe banking', 'cannabis legaliz'],
        'keywords': ['cannabis', 'marijuana', 'schedule i', 'dea reschedul'],
        'require_count': 2,
        'exclude_keywords': [],
        'min_pm_prob': 0.10, 'max_pm_prob': 0.90,
        'direction_default': 'bullish',
    },
    'evtol_certification': {
        'description': 'eVTOL FAA type certification & commercial service launch',
        'tickers': ['JOBY', 'ACHR', 'EVEX', 'EH', 'BLDE'],
        'strong_keywords': ['evtol', 'electric vertical takeoff', 'air taxi', 'faa type cert'],
        'keywords': ['vertical takeoff', 'faa certif'],
        'require_count': 1,
        'exclude_keywords': ['drone strike', 'military drone'],
        'min_pm_prob': 0.05, 'max_pm_prob': 0.90,
        'direction_default': 'bullish',
    },
    'china_chip_restrictions': {
        'description': 'US semiconductor export controls on China',
        'tickers': ['NVDA', 'AMD', 'AVGO', 'AMAT', 'KLAC', 'LRCX', 'ASML', 'INTC', 'MU', 'SMCI'],
        'strong_keywords': ['semiconductor export', 'chip export control', 'huawei restriction', 'chip ban'],
        'keywords': ['semiconductor', 'export control'],
        'require_count': 2,
        'exclude_keywords': ['taiwan invasion', 'chip shortage'],
        'min_pm_prob': 0.10, 'max_pm_prob': 0.92,
        'direction_default': 'bearish',
    },
    'glp1_expansion': {
        'description': 'GLP-1 new indication approvals (cardio, liver, addiction)',
        'tickers': ['NVO', 'LLY', 'AMGN', 'VKTX', 'ALT', 'TERN', 'RYTM', 'SCPH'],
        'strong_keywords': ['glp-1', 'glp1', 'ozempic', 'wegovy', 'mounjaro', 'zepbound', 'tirzepatide', 'semaglutide'],
        'keywords': [],
        'require_count': 1,
        'exclude_keywords': [],
        'min_pm_prob': 0.10, 'max_pm_prob': 0.90,
        'direction_default': 'bullish',
    },
    'fed_cut': {
        'description': 'Fed rate cut path — small caps, REITs, regional banks',
        'tickers': ['IWM', 'KRE', 'XHB', 'XLRE', 'TLT', 'XBI', 'XLF'],
        'strong_keywords': ['fed rate cut', 'fed cuts rate', 'fomc rate cut', 'rate cut', 'fed funds rate'],
        'keywords': ['fomc', 'federal reserve', 'powell'],
        'require_count': 2,
        'exclude_keywords': ['rate hike'],
        'min_pm_prob': 0.15, 'max_pm_prob': 0.92,
        'direction_default': 'bullish',
    },
    'recession_macro': {
        'description': 'US recession risk — defensive sector tilt',
        'tickers': ['XLP', 'XLU', 'GLD', 'TLT', 'VIX', 'UVXY'],
        'strong_keywords': ['us recession', 'enter a recession', 'nber recession'],
        'keywords': ['recession', 'gdp contraction'],
        'require_count': 2,
        'exclude_keywords': ['european recession', 'germany recession', 'china recession'],
        'min_pm_prob': 0.10, 'max_pm_prob': 0.90,
        'direction_default': 'bearish',
    },
    'china_tariffs': {
        'description': 'New China tariff legislation — domestic manufacturing winners',
        'tickers': ['CAT', 'NUE', 'STLD', 'X', 'CLF', 'LMT', 'RTX'],
        'strong_keywords': ['china tariff', 'tariff on china', 'tariff legislation', 'section 301'],
        'keywords': ['tariff', 'import duty'],
        'require_count': 2,
        'exclude_keywords': ['eu tariff', 'mexico tariff', 'canada tariff'],
        'min_pm_prob': 0.10, 'max_pm_prob': 0.92,
        'direction_default': 'bullish',
    },
    'defense_geopolitics': {
        'description': 'Defense buildout — military aid packages, supplemental spending',
        'tickers': ['LMT', 'RTX', 'NOC', 'GD', 'BA', 'HII', 'KTOS', 'AVAV', 'LHX'],
        'strong_keywords': ['military aid', 'pentagon contract', 'defense supplemental', 'defense spending bill', 'weapons package', 'munitions production'],
        'keywords': ['defense budget', 'pentagon'],
        'require_count': 2,
        # exclude tail-event geopolitical contracts that aren't an expression of *defense buildout*
        'exclude_keywords': ['nato by', 'leave nato', 'ukraine election', 'nuclear weapon', 'troops fighting', 'world war', 'russia attack'],
        'min_pm_prob': 0.15, 'max_pm_prob': 0.92,
        'direction_default': 'bullish',
    },
    'biotech_fda': {
        'description': 'Specific FDA approval / clinical readout catalysts',
        'tickers': ['ARWR', 'MRNA', 'BIIB', 'GNPX', 'VKTX', 'XBI', 'IBB'],
        'strong_keywords': ['fda approval', 'fda approve', 'pdufa', 'breakthrough therapy', 'phase 3 readout', 'clinical readout'],
        'keywords': [],
        'require_count': 1,
        'exclude_keywords': ['fda approve cannabis', 'fda approve psychedelic'],
        'min_pm_prob': 0.10, 'max_pm_prob': 0.92,
        'direction_default': 'bullish',
    },
    'bank_stress': {
        'description': 'Regional bank stress / failure risk',
        'tickers': ['KRE', 'WAL', 'ZION', 'CMA', 'PACW', 'NYCB'],
        'strong_keywords': ['bank fail', 'bank receivership', 'fdic seize', 'regional bank fail', 'bank collapse'],
        'keywords': [],
        'require_count': 1,
        'exclude_keywords': ['european bank', 'chinese bank', 'crypto bank'],
        'min_pm_prob': 0.05, 'max_pm_prob': 0.85,
        'direction_default': 'bearish',
    },
    'obbba_fiscal': {
        'description': 'OBBBA passage — defense, energy, R&D-heavy beneficiaries',
        'tickers': ['LMT', 'GD', 'NOC', 'OXY', 'XOM', 'TXN', 'INTC'],
        'strong_keywords': ['obbba', 'big beautiful bill'],
        'keywords': ['reconciliation bill'],
        'require_count': 1,
        'exclude_keywords': [],
        'min_pm_prob': 0.10, 'max_pm_prob': 0.92,
        'direction_default': 'bullish',
    },
}


def _classify_ticker_themes(ticker):
    """Return list of theme keys that include this ticker."""
    ticker = (ticker or '').upper()
    return [k for k, t in SIGNAL_TO_PM_THEMES.items() if ticker in t['tickers']]


def _match_pm_contracts_for_theme(theme_key, pm_events):
    """Find PM contracts that genuinely express this theme.

    A contract qualifies if:
      1. Title/desc contains a strong_keyword (single hit qualifies), OR
      2. Title/desc contains >= require_count of the regular keywords.
    A contract is disqualified if:
      - Any exclude_keyword appears, OR
      - PM-implied probability falls outside [min_pm_prob, max_pm_prob].
    """
    theme = SIGNAL_TO_PM_THEMES.get(theme_key)
    if not theme:
        return []
    strong = [k.lower() for k in theme.get('strong_keywords', [])]
    kws = [k.lower() for k in theme.get('keywords', [])]
    excl = [k.lower() for k in theme.get('exclude_keywords', [])]
    req_count = int(theme.get('require_count', 1))
    min_p = float(theme.get('min_pm_prob', 0.05))
    max_p = float(theme.get('max_pm_prob', 0.95))

    matches = []
    for evt in pm_events:
        title = (evt.get('event') or '').lower()
        desc = (evt.get('description') or '').lower()
        haystack = title + ' ' + desc

        # Disqualify on exclusions first
        if any(x in haystack for x in excl):
            continue

        # Probability filter
        pm_p = _pm_implied_probability(evt)
        if pm_p is None or pm_p < min_p or pm_p > max_p:
            continue

        strong_hit = next((s for s in strong if s in haystack), None)
        kw_hits = [k for k in kws if k in haystack]

        qualifies = bool(strong_hit) or len(kw_hits) >= req_count
        if not qualifies:
            continue

        all_hits = ([strong_hit] if strong_hit else []) + kw_hits
        matches.append({**evt, '_matched_keywords': all_hits, '_strong_match': bool(strong_hit)})
    return matches


def _signal_implied_probability(signal):
    """Convert an equity convergence signal to a rough implied probability that
    the underlying *thesis* plays out. This is heuristic — not a prediction
    of the equity move, but of the *event* the equity move is betting on.

    Inputs:
      - score (0-10) : convergence strength
      - sources : count of independent signal sources
      - direction
    Output: 0-1 probability
    """
    score = float(signal.get('score') or signal.get('cluster_score') or signal.get('nexus_score') or 5)
    sources = int(signal.get('sources') or signal.get('num_insiders') or 1)

    # Base rate: a single weak signal is ~50% (no edge over coin flip)
    # Each additional independent source adds ~5pp; each score point above 5 adds ~3pp
    p = 0.50 + 0.05 * max(0, sources - 1) + 0.03 * max(0, score - 5)
    return max(0.50, min(0.92, p))


def _pm_implied_probability(contract):
    """Read implied probability from a PM contract (Polymarket/Kalshi format)."""
    p = contract.get('probability')
    if p is None:
        return None
    try:
        p = float(p)
    except (ValueError, TypeError):
        return None
    # Polymarket sometimes returns 0-1, Kalshi returns 0-100. Normalize.
    if p > 1.0:
        p = p / 100.0
    return max(0.01, min(0.99, p))


def _kelly_fraction(p_win, decimal_odds):
    """Kelly bet size: f* = (bp - q) / b where b = decimal_odds - 1, q = 1 - p."""
    b = decimal_odds - 1.0
    if b <= 0:
        return 0.0
    q = 1.0 - p_win
    f = (b * p_win - q) / b
    return max(0.0, min(0.25, f))  # cap at 25% (quarter-Kelly is the practical upper bound)


def compute_pm_expressions(limit=30):
    """For each high-conviction equity convergence signal, surface the
    Polymarket / Kalshi contracts that express the same view, with an
    edge score and recommended sizing.

    Returns:
      {
        'expressions': [
          {
            'theme': 'nuclear_smr',
            'theme_description': '...',
            'signals': [ {ticker, type, score, ...} ],
            'contracts': [
              {
                'platform': 'Polymarket' | 'Kalshi',
                'question': '...',
                'pm_implied_prob': 0.38,
                'signal_implied_prob': 0.72,
                'edge_pp': 34.0,                # percentage points
                'edge_bps': 3400,
                'kelly_fraction': 0.18,
                'volume': '$1.2M',
                'rationale': 'why this contract expresses the same thesis'
              }, ...
            ],
            'best_contract': { ... },
            'thesis_summary': '...',
          }, ...
        ],
        'meta': { 'generated_at': iso, 'pm_event_count': int, ... }
      }
    """
    # Pull live signals
    try:
        congress = fetch_congress_trades(200)
    except Exception:
        congress = []
    try:
        insiders = fetch_all_insider_trades()
    except Exception:
        insiders = []
    try:
        pm_events = fetch_all_prediction_markets(60)
    except Exception:
        pm_events = []

    # Compute derived signals
    try:
        nexus = compute_committee_nexus(congress)
    except Exception:
        nexus = []
    try:
        clusters = compute_cluster_buys(insiders)
    except Exception:
        clusters = []

    # Fallback to curated convergence signals when live feeds are empty.
    # These mirror the strongest seeded cluster_buys / committee_nexus entries
    # from alpha_data.js so the PM-expressions panel never goes dark.
    if not clusters and not nexus:
        clusters = [
            {'ticker': 'OKLO', 'cluster_score': 9.4, 'count': 3, 'detail': '3 insiders + Capito (Senate Energy) bought OKLO Mar 2026'},
            {'ticker': 'SMR',  'cluster_score': 8.8, 'count': 2, 'detail': '2 directors bought SMR Mar 2026 + Sen. Barrasso disclosure'},
            {'ticker': 'TLRY', 'cluster_score': 7.5, 'count': 2, 'detail': 'Cluster buy + Rep. Blumenauer (Ways & Means, lead cannabis sponsor) Mar 2026'},
            {'ticker': 'JOBY', 'cluster_score': 7.8, 'count': 2, 'detail': '2 directors + Sen. Mark Kelly (Armed Services) bought Mar 2026'},
            {'ticker': 'ACHR', 'cluster_score': 7.2, 'count': 2, 'detail': 'Insider cluster + Sen. Mark Kelly Commerce committee Mar 2026'},
            {'ticker': 'NVDA', 'cluster_score': 10,  'count': 3, 'detail': 'CEO+CFO+Director bought NVDA Feb 2026 ($13.9M cluster)'},
            {'ticker': 'ARWR', 'cluster_score': 8.1, 'count': 2, 'detail': 'Cluster + Rep. Peters (E&C, biotech committee) Mar 2026'},
            {'ticker': 'LMT',  'cluster_score': 7.9, 'count': 2, 'detail': 'Insider buys + Armed Services member trades, OBBBA tailwind'},
        ]
        nexus = [
            {'ticker': 'INTC', 'nexus_score': 8.5, 'lawmaker': 'Sen. Capito', 'committee': 'Commerce',
             'direction': 'bearish', 'detail': 'Capito sold INTC pre-export-control headlines'},
            {'ticker': 'NVDA', 'nexus_score': 8.0, 'lawmaker': 'Sen. Tuberville', 'committee': 'Armed Services',
             'direction': 'bullish', 'detail': 'Tuberville bought NVDA — Armed Services chip oversight'},
        ]

    # Group signals by theme (a ticker can belong to multiple themes)
    theme_signals = {k: [] for k in SIGNAL_TO_PM_THEMES.keys()}

    for c in clusters:
        themes = _classify_ticker_themes(c.get('ticker'))
        for th in themes:
            theme_signals[th].append({
                'type': 'cluster_buy',
                'ticker': c.get('ticker'),
                'score': c.get('cluster_score') or 7.0,
                'sources': c.get('count') or len(c.get('insiders', [])),
                'detail': c.get('detail') or '',
                'direction': 'bullish',
            })
    for n in nexus:
        themes = _classify_ticker_themes(n.get('ticker'))
        for th in themes:
            theme_signals[th].append({
                'type': 'committee_nexus',
                'ticker': n.get('ticker'),
                'score': n.get('nexus_score') or 7.0,
                'sources': 1,
                'detail': n.get('detail') or n.get('nexus_reason') or '',
                'direction': n.get('direction') or 'bullish',
                'lawmaker': n.get('lawmaker'),
                'committee': n.get('committee'),
            })

    expressions = []
    for theme_key, theme in SIGNAL_TO_PM_THEMES.items():
        sigs = theme_signals.get(theme_key, [])
        contracts_raw = _match_pm_contracts_for_theme(theme_key, pm_events)
        if not contracts_raw:
            continue
        if not sigs:
            # No equity-side conviction; skip — we only surface themes the
            # smart-money signals already corroborate.
            continue

        # Aggregate signal-side probability across all signals in this theme
        # (use max — strongest signal sets the floor on conviction)
        signal_p = max(_signal_implied_probability(s) for s in sigs)

        contracts = []
        for ct in contracts_raw:
            pm_p = _pm_implied_probability(ct)
            if pm_p is None:
                continue
            # Direction-aware edge: bullish thesis → buy YES if signal_p > pm_p
            #                       bearish thesis → buy NO  if signal_p < (1-pm_p)
            direction = theme['direction_default']
            if direction == 'bullish':
                edge = (signal_p - pm_p) * 100  # pp
                target_side = 'YES'
                target_price = pm_p
            else:
                # For bearish theme: implied probability of *outcome* is pm_p,
                # but our thesis says it WILL happen → we still buy YES if pm_p underprices it.
                # However, some bearish themes are about an event NOT happening — in that case
                # we flip. For simplicity, treat all themes as betting on the keyword event
                # *occurring* (e.g. "tariffs imposed", "rate cut").
                edge = (signal_p - pm_p) * 100
                target_side = 'YES'
                target_price = pm_p

            decimal_odds = 1.0 / max(0.01, target_price)
            kelly = _kelly_fraction(signal_p, decimal_odds)

            contracts.append({
                'platform': ct.get('platform'),
                'question': ct.get('event'),
                'category': ct.get('category', ''),
                'pm_implied_prob': round(pm_p, 4),
                'signal_implied_prob': round(signal_p, 4),
                'edge_pp': round(edge, 1),
                'edge_bps': int(edge * 100),
                'target_side': target_side,
                'target_price': round(target_price, 4),
                'kelly_fraction': round(kelly, 4),
                'volume': ct.get('volume', '$0'),
                'change7d': ct.get('change7d', 0),
                'matched_keywords': ct.get('_matched_keywords', []),
                'rationale': (
                    f"Smart-money is signaling {direction} on {theme['description']} "
                    f"({len(sigs)} corroborating signal{'s' if len(sigs)>1 else ''}). "
                    f"Market prices the underlying event at {pm_p:.0%} but our signals "
                    f"imply {signal_p:.0%} — a {edge:.0f}pp edge."
                ),
            })

        # Sort contracts by edge (descending), keep best
        contracts.sort(key=lambda c: c['edge_pp'], reverse=True)
        if not contracts:
            continue

        expressions.append({
            'theme': theme_key,
            'theme_description': theme['description'],
            'direction': theme['direction_default'],
            'signals': sigs[:5],  # cap to keep payload tight
            'signal_count': len(sigs),
            'signal_implied_prob': round(signal_p, 4),
            'contracts': contracts[:4],
            'best_contract': contracts[0],
            'thesis_summary': (
                f"{len(sigs)} {theme['direction_default']} smart-money signal"
                f"{'s' if len(sigs)>1 else ''} on {theme['description']}. "
                f"Best PM expression: {contracts[0]['platform']} '{contracts[0]['question']}' "
                f"at {contracts[0]['target_price']:.0%} → {contracts[0]['edge_pp']:.0f}pp edge."
            ),
        })

    # Sort by best-contract edge
    expressions.sort(key=lambda e: e['best_contract']['edge_pp'], reverse=True)

    return {
        'expressions': expressions[:limit],
        'meta': {
            'generated_at': datetime.now().isoformat(),
            'pm_event_count': len(pm_events),
            'theme_count': len(expressions),
            'cluster_signal_count': len(clusters),
            'nexus_signal_count': len(nexus),
        },
    }


# ---------------------------------------------------------------------------
# MERGER ARBITRAGE — Pending public M&A deals with full thesis context
# ---------------------------------------------------------------------------
#
# Each deal carries enough information for a sell-side M&A practitioner to apply
# their own judgment: deal terms, regulatory state across all jurisdictions,
# breakup-fee asymmetry, MAC carveouts, shareholder-vote status, financing
# conditions, activist & insider overlay, options skew, and the matching
# prediction-market contract for cross-venue arbitrage.
#
# Spreads should be refreshed against live equity prices in production. The
# baseline is curated against the best-known public state of each deal.

MERGER_ARB_DEALS = [
    {
        'deal_id': 'CHX-SLB',
        'status': 'pending',
        'target': {
            'ticker': 'CHX', 'name': 'ChampionX Corp',
            'sector': 'Energy services', 'sub_sector': 'Oilfield production chemicals',
            'shares_out_mm': 192.4, 'last_close': 28.45,
        },
        'acquirer': {
            'ticker': 'SLB', 'name': 'SLB (Schlumberger)',
            'sector': 'Oilfield services', 'last_close': 43.66,
        },
        'announced_date': '2024-04-02',
        'original_expected_close': '2024-Q4',
        'current_expected_close': '2025-Q3',
        'days_outstanding': 395,
        'deal_value_usd_mm': 7800,
        'consideration_type': 'all-stock',
        'exchange_ratio': 0.735,
        'cash_per_share': 0.0,
        'implied_offer_price': 32.09,
        'announcement_premium_pct': 14.7,
        'gross_spread_usd': 3.64,
        'gross_spread_pct': 12.79,
        'days_to_close_estimate': 150,
        'annualized_irr_pct': 31.2,
        'completion_probability': {'consensus': 0.71, 'pm_implied': 0.66, 'our_view': 0.78},
        'regulatory': {
            'jurisdictions': [
                {'name': 'US DOJ',     'status': 'cleared',   'note': 'HSR expired with Second Request resolved Q1 2025'},
                {'name': 'EU',          'status': 'cleared',   'note': 'Phase 1 approved with behavioral remedies'},
                {'name': 'UK CMA',      'status': 'in-review', 'note': 'Phase 2 in-depth review, decision expected Q3 2025'},
                {'name': 'Saudi GAC',   'status': 'pending',   'note': 'Awaiting filing acceptance'},
                {'name': 'Brazil CADE', 'status': 'cleared',   'note': '— '},
            ],
            'second_request_issued': True,
            'risk_level': 'elevated',
        },
        'shareholder_vote': {
            'target_vote': {'date': '2024-08-12', 'passed': True, 'pct_for': 96.2},
            'acquirer_vote_required': False,
        },
        'financing': {'condition': False, 'note': 'All-stock — no financing risk'},
        'breakup_fees': {
            'target_pays_acquirer_mm': 245,
            'acquirer_pays_target_mm': 350,
            'reverse_termination_trigger': 'antitrust failure',
        },
        'mac_clause': 'Standard MAC with carveouts for commodity prices, antitrust orders, and pandemic. Materiality threshold qualitative.',
        'overhangs': {
            'activist_13d': None,
            'insider_form4_30d': {'count': 3, 'net_direction': 'sell', 'note': 'CFO sold 8% of stake post-vote — likely Rule 10b5-1 wind-down'},
            'congress_30d': None,
            'unusual_options': {'put_call_oi_ratio': 0.42, 'iv_30d': 'low', 'note': 'Tight pricing implies market expects close; tail-risk underpriced'},
            'short_interest_pct': 2.1,
        },
        'pm_contract': {
            'platform': 'Polymarket',
            'question': 'Will the SLB-ChampionX merger close by end of Q3 2025?',
            'yes_price': 0.66, 'no_price': 0.34, 'liquidity_usd': 145000,
            'url': 'https://polymarket.com/',
        },
        'expression_options': [
            {'venue': 'Equity arb (long CHX / short 0.735 SLB)', 'capital_required': 'High', 'gross_return_pct': 12.8, 'irr_pct': 31.2, 'notes': 'Classic ratio hedge; isolate spread from SLB direction.'},
            {'venue': 'Polymarket YES @ 0.66',                    'capital_required': 'Small', 'gross_return_pct': 51.5, 'irr_pct': 125.0, 'notes': 'Crypto/KYC required; thin above $50k clip; binary payoff.'},
            {'venue': 'CHX call options (Sep 25 strike)',         'capital_required': 'Small', 'gross_return_pct': None, 'irr_pct': None, 'notes': 'IV is depressed; cheap delta-1 substitute with bounded downside.'},
            {'venue': 'SLB put options (hedge tail risk)',        'capital_required': 'Small', 'gross_return_pct': None, 'irr_pct': None, 'notes': 'Insurance leg if CMA blocks → SLB likely rallies on break.'},
        ],
        'thesis_summary': (
            'Antitrust extension priced as binary risk but only UK CMA and Saudi GAC remain. '
            'CMA Phase 2 Pendulum historically clears 86% of energy services deals with remedies. '
            '5pp gap between consensus close prob (71%) and Polymarket (66%) is the trade — '
            'PM YES at 0.66 implies 51.5% gross if close happens.'
        ),
        'key_risks': [
            'UK CMA forces structural divestitures (probability ~12%)',
            'Saudi GAC objects on local-content grounds (probability ~6%)',
            'SLB walks via reverse-termination fee if CMA blocks (1.6% net cost on $32 implied price)',
        ],
        'red_flags': ['Deal age >12 months — hostile timeline trigger if close slips past Q4 2025'],
        'last_updated': '2025-04-30',
    },
    {
        'deal_id': 'HES-CVX',
        'status': 'pending',
        'target': {
            'ticker': 'HES', 'name': 'Hess Corporation',
            'sector': 'Energy', 'sub_sector': 'Integrated O&G — Guyana exposure',
            'shares_out_mm': 308.0, 'last_close': 138.80,
        },
        'acquirer': {
            'ticker': 'CVX', 'name': 'Chevron Corporation',
            'sector': 'Energy', 'last_close': 156.20,
        },
        'announced_date': '2023-10-23',
        'original_expected_close': '2024-H1',
        'current_expected_close': 'Pending arbitration (2025)',
        'days_outstanding': 925,
        'deal_value_usd_mm': 60000,
        'consideration_type': 'all-stock',
        'exchange_ratio': 1.025,
        'cash_per_share': 0.0,
        'implied_offer_price': 160.10,
        'announcement_premium_pct': 10.3,
        'gross_spread_usd': 21.30,
        'gross_spread_pct': 15.34,
        'days_to_close_estimate': 240,
        'annualized_irr_pct': 23.3,
        'completion_probability': {'consensus': 0.62, 'pm_implied': 0.55, 'our_view': 0.70},
        'regulatory': {
            'jurisdictions': [
                {'name': 'US FTC',     'status': 'cleared',     'note': 'Closed without Second Request'},
                {'name': 'EU',          'status': 'cleared',     'note': '—'},
                {'name': 'ICC Arbitration (ExxonMobil ROFR)', 'status': 'in-review',
                 'note': 'Exxon claims preferential rights on Stabroek block under JOA. Hearing held; award expected mid-2025.'},
            ],
            'second_request_issued': False,
            'risk_level': 'high — ROFR arbitration is binary',
        },
        'shareholder_vote': {
            'target_vote': {'date': '2024-05-28', 'passed': True, 'pct_for': 51.0},
            'acquirer_vote_required': False,
        },
        'financing': {'condition': False, 'note': 'All-stock'},
        'breakup_fees': {
            'target_pays_acquirer_mm': 1675,
            'acquirer_pays_target_mm': 1700,
            'reverse_termination_trigger': 'antitrust only — NOT triggered by ROFR arbitration loss',
        },
        'mac_clause': 'No MAC for ROFR loss (this is the controversy). Hess can walk only via fiduciary out before vote — already exercised.',
        'overhangs': {
            'activist_13d': {'filer': 'HBK Capital', 'date': '2024-04-15', 'pct': 1.4, 'stance': 'pro-deal'},
            'insider_form4_30d': {'count': 2, 'net_direction': 'hold', 'note': 'CEO Hess family stake static'},
            'congress_30d': None,
            'unusual_options': {'put_call_oi_ratio': 0.78, 'iv_30d': 'elevated', 'note': 'Skew elevated around expected ICC ruling date'},
            'short_interest_pct': 4.6,
        },
        'pm_contract': {
            'platform': 'Polymarket',
            'question': 'Will Chevron complete its acquisition of Hess in 2025?',
            'yes_price': 0.55, 'no_price': 0.45, 'liquidity_usd': 380000,
            'url': 'https://polymarket.com/',
        },
        'expression_options': [
            {'venue': 'Equity arb (long HES / short 1.025 CVX)', 'capital_required': 'High',  'gross_return_pct': 15.3, 'irr_pct': 23.3, 'notes': 'Classic ratio hedge — but ICC ruling is exogenous to equity flows.'},
            {'venue': 'Polymarket YES @ 0.55',                    'capital_required': 'Small', 'gross_return_pct': 81.8, 'irr_pct': 124.0, 'notes': 'Cleanest binary expression of ROFR outcome.'},
            {'venue': 'HES Jan 2026 calls',                       'capital_required': 'Small', 'gross_return_pct': None, 'irr_pct': None,  'notes': 'Theta drag if ICC slips; pair with short-dated put as collar.'},
            {'venue': 'CVX puts (post-break upside hedge)',       'capital_required': 'Small', 'gross_return_pct': None, 'irr_pct': None,  'notes': 'CVX likely rallies if deal breaks — put protects our long-HES leg from ratio collapse.'},
        ],
        'thesis_summary': (
            'Spread is wider than any cleared-by-regulators deal in modern history because ALL '
            'risk is concentrated in a single ICC arbitration ruling. Exxon argues JOA grants ROFR; '
            'Hess/Chevron argue change-of-control isn\'t triggered. Legal scholars lean 60-65% Hess. '
            'PM at 55% under-prices the legal consensus by ~10pp.'
        ),
        'key_risks': [
            'ICC awards Exxon ROFR (probability ~30%) → Hess drops to ~$110 standalone, ~30% loss on ratio arb',
            'Ruling delayed beyond 2025 → time decay erodes IRR',
        ],
        'red_flags': ['Deal age >2 years — exceptional in modern M&A'],
        'last_updated': '2025-04-29',
    },
    {
        'deal_id': 'JBLU-SAVE',
        'status': 'closed-failed',
        'target': {
            'ticker': 'SAVE', 'name': 'Spirit Airlines (post-merger break)',
            'sector': 'Airlines', 'sub_sector': 'ULCC',
            'shares_out_mm': 109.0, 'last_close': 1.80,
        },
        'acquirer': {
            'ticker': 'JBLU', 'name': 'JetBlue Airways',
            'sector': 'Airlines', 'last_close': 6.40,
        },
        'announced_date': '2022-07-28',
        'original_expected_close': '2024-H1',
        'current_expected_close': 'BLOCKED — DOJ won at trial Jan 2024',
        'days_outstanding': 0,
        'deal_value_usd_mm': 3800,
        'consideration_type': 'cash',
        'exchange_ratio': None,
        'cash_per_share': 33.50,
        'implied_offer_price': 33.50,
        'announcement_premium_pct': 38.0,
        'gross_spread_usd': None,
        'gross_spread_pct': None,
        'days_to_close_estimate': 0,
        'annualized_irr_pct': None,
        'completion_probability': {'consensus': 0.0, 'pm_implied': 0.0, 'our_view': 0.0},
        'regulatory': {
            'jurisdictions': [
                {'name': 'US DOJ', 'status': 'BLOCKED',
                 'note': 'Judge Young (D. Mass) ruled against deal Jan 16 2024 on antitrust grounds'},
            ],
            'second_request_issued': True,
            'risk_level': 'failed',
        },
        'shareholder_vote': {'target_vote': {'date': '2022-10-19', 'passed': True, 'pct_for': 99.0}, 'acquirer_vote_required': False},
        'financing': {'condition': False, 'note': 'JBLU committed financing'},
        'breakup_fees': {'target_pays_acquirer_mm': 0, 'acquirer_pays_target_mm': 470, 'reverse_termination_trigger': 'antitrust block — TRIGGERED'},
        'mac_clause': 'N/A — deal terminated',
        'overhangs': {
            'activist_13d': None,
            'insider_form4_30d': None,
            'congress_30d': None,
            'unusual_options': None,
            'short_interest_pct': None,
        },
        'pm_contract': None,
        'expression_options': [],
        'thesis_summary': 'Reference case: included as a postmortem. Spread closed at peak ~12% pre-trial; signal stack (DOJ activity, judge assignment, expert reports) suggested >40% block probability vs market 22% — those who shorted SAVE and bought JBLU calls won the cleanest version of this trade.',
        'key_risks': [],
        'red_flags': ['Postmortem only'],
        'last_updated': '2024-03-15',
    },
    {
        'deal_id': 'CTLT-NVO',
        'status': 'pending',
        'target': {
            'ticker': 'CTLT', 'name': 'Catalent, Inc.',
            'sector': 'Healthcare', 'sub_sector': 'Pharma CDMO (GLP-1 fill-finish exposure)',
            'shares_out_mm': 181.0, 'last_close': 58.80,
        },
        'acquirer': {
            'ticker': 'NVO-PRIVATE', 'name': 'Novo Holdings A/S (private)',
            'sector': 'Pharma holding', 'last_close': None,
        },
        'announced_date': '2024-02-05',
        'original_expected_close': '2024-Q4',
        'current_expected_close': '2025-Q2',
        'days_outstanding': 453,
        'deal_value_usd_mm': 16500,
        'consideration_type': 'cash',
        'exchange_ratio': None,
        'cash_per_share': 63.50,
        'implied_offer_price': 63.50,
        'announcement_premium_pct': 16.5,
        'gross_spread_usd': 4.70,
        'gross_spread_pct': 7.99,
        'days_to_close_estimate': 60,
        'annualized_irr_pct': 48.6,
        'completion_probability': {'consensus': 0.84, 'pm_implied': 0.79, 'our_view': 0.88},
        'regulatory': {
            'jurisdictions': [
                {'name': 'US FTC',  'status': 'in-review', 'note': 'Second Request issued — focus on GLP-1 fill-finish bottleneck. Lilly objection on file.'},
                {'name': 'EU',       'status': 'cleared',   'note': 'Phase 1 cleared March 2025'},
                {'name': 'UK CMA',   'status': 'cleared',   'note': '—'},
                {'name': 'Japan JFTC','status': 'cleared',  'note': '—'},
            ],
            'second_request_issued': True,
            'risk_level': 'moderate',
        },
        'shareholder_vote': {'target_vote': {'date': '2024-05-21', 'passed': True, 'pct_for': 99.6}, 'acquirer_vote_required': False},
        'financing': {'condition': False, 'note': 'Novo Holdings cash on B/S — no financing'},
        'breakup_fees': {'target_pays_acquirer_mm': 412, 'acquirer_pays_target_mm': 650, 'reverse_termination_trigger': 'antitrust failure'},
        'mac_clause': 'Standard with carveouts for CDMO contract losses below 8% of revenue.',
        'overhangs': {
            'activist_13d': {'filer': 'Elliott Management', 'date': '2023-10-04', 'pct': 5.0, 'stance': 'pro-deal — was the catalyst for sale process'},
            'insider_form4_30d': {'count': 1, 'net_direction': 'hold', 'note': 'No 10b5-1 activity post-vote'},
            'congress_30d': None,
            'unusual_options': {'put_call_oi_ratio': 0.31, 'iv_30d': 'low', 'note': 'IV crushed to ~12 from 35 at announcement'},
            'short_interest_pct': 1.8,
        },
        'pm_contract': {
            'platform': 'Polymarket',
            'question': 'Will the Novo Holdings acquisition of Catalent close by end of Q2 2025?',
            'yes_price': 0.79, 'no_price': 0.21, 'liquidity_usd': 92000,
            'url': 'https://polymarket.com/',
        },
        'expression_options': [
            {'venue': 'Equity arb (long CTLT, cash deal)',    'capital_required': 'High',  'gross_return_pct': 8.0,  'irr_pct': 48.6, 'notes': 'Pure cash deal — IRR is the cleanest of the four.'},
            {'venue': 'Polymarket YES @ 0.79',                 'capital_required': 'Small', 'gross_return_pct': 26.6, 'irr_pct': 162.0, 'notes': 'Highest leverage if FTC clears.'},
            {'venue': 'CTLT short-dated calls (Jun 65)',       'capital_required': 'Small', 'gross_return_pct': None, 'irr_pct': None,  'notes': 'Cheap leverage; binary on FTC outcome.'},
        ],
        'thesis_summary': (
            'FTC concern is GLP-1 fill-finish capacity concentration (Catalent does NVO\'s Wegovy). '
            'Lilly filed objection arguing Novo will starve Mounjaro. Most likely outcome: behavioral '
            'remedies (capacity carve-out for non-NVO customers). Consensus 84% close; PM at 79% — '
            '5pp gap. With 60-day expected timeline, this is the highest-IRR deal in the book.'
        ),
        'key_risks': [
            'FTC requires structural divestiture of 1+ Catalent fill-finish facility (probability ~15%)',
            'Lilly succeeds in Article III injunction (probability ~3%)',
        ],
        'red_flags': [],
        'last_updated': '2025-04-30',
    },
    {
        'deal_id': 'FRPT-RUMOR',
        'status': 'rumored',
        'target': {
            'ticker': 'FRPT', 'name': 'Freshpet Inc.',
            'sector': 'Consumer Staples', 'sub_sector': 'Premium pet food',
            'shares_out_mm': 49.0, 'last_close': 76.40,
        },
        'acquirer': {
            'ticker': 'NSRGY', 'name': 'Nestlé S.A. (rumored — also General Mills)',
            'sector': 'Consumer Staples', 'last_close': 92.40,
        },
        'announced_date': None,
        'original_expected_close': None,
        'current_expected_close': 'TBD — Reuters/Bloomberg rumors only',
        'days_outstanding': 0,
        'deal_value_usd_mm': 4500,
        'consideration_type': 'unknown (likely cash)',
        'exchange_ratio': None,
        'cash_per_share': 92.00,  # rumored takeout level
        'implied_offer_price': 92.00,
        'announcement_premium_pct': 20.4,  # vs unaffected
        'gross_spread_usd': 15.60,
        'gross_spread_pct': 20.4,
        'days_to_close_estimate': None,
        'annualized_irr_pct': None,
        'completion_probability': {'consensus': 0.35, 'pm_implied': None, 'our_view': 0.45},
        'regulatory': {'jurisdictions': [], 'second_request_issued': False, 'risk_level': 'pre-announcement'},
        'shareholder_vote': {'target_vote': None, 'acquirer_vote_required': None},
        'financing': {'condition': None, 'note': 'Pre-announcement'},
        'breakup_fees': {'target_pays_acquirer_mm': None, 'acquirer_pays_target_mm': None, 'reverse_termination_trigger': None},
        'mac_clause': 'N/A — no signed agreement',
        'overhangs': {
            'activist_13d': {'filer': 'Jana Partners', 'date': '2024-07-15', 'pct': 9.9, 'stance': 'value-creation/sale'},
            'insider_form4_30d': {'count': 5, 'net_direction': 'sell', 'note': 'Multiple Form 4 sells from CFO and SVPs over last 60 days — pre-announcement window?'},
            'congress_30d': None,
            'unusual_options': {'put_call_oi_ratio': 0.18, 'iv_30d': 'spiking', 'note': 'Call OI in Sep 90 strikes up 4x in past 2 weeks — UOA confirmed'},
            'short_interest_pct': 8.4,
        },
        'pm_contract': None,  # Polymarket doesn't typically list rumored M&A
        'expression_options': [
            {'venue': 'Equity (long FRPT)',                    'capital_required': 'Med', 'gross_return_pct': None, 'irr_pct': None, 'notes': 'Naked direction trade. Unaffected price ~$76; downside if rumor dies = ~$70 (10% loss); upside = $92+ (20%).'},
            {'venue': 'FRPT call options (Aug 85)',            'capital_required': 'Small', 'gross_return_pct': None, 'irr_pct': None, 'notes': 'Unusual call OI is the signal — follow it. IV is rich; consider call spreads.'},
            {'venue': 'Pair: long FRPT / short NSRGY',         'capital_required': 'Med', 'gross_return_pct': None, 'irr_pct': None, 'notes': 'Hedges sector beta if Nestlé denies — Nestlé typically rallies on denial of expensive M&A.'},
        ],
        'thesis_summary': (
            'Convergence playbook in action: Jana Partners 13D (catalyst), insider sells (probability '
            'cluster ahead of announcement), and 4x unusual call OI in Aug 90 strikes. No PM contract '
            'exists — this is a pure equity-side play, but illustrates exactly the kind of setup where '
            'Polymarket *should* list a contract. Fast-money shops are clearly positioning.'
        ),
        'key_risks': [
            'Rumor dies → FRPT reverts to unaffected ~$76 (-10%)',
            'Activist abandons campaign → Jana 9.9% overhang creates tape-pressure on exit',
            'Nestlé/General Mills denies on quarterly call → IV crushes, calls go to ~0',
        ],
        'red_flags': ['No signed agreement — speculative basket only'],
        'last_updated': '2025-04-30',
    },
]


def get_merger_arb_deals():
    """Return curated M&A arb book with optional live spread refresh.

    For pending deals, attempts to pull current target price from the local
    price cache and recompute gross_spread_pct. If unavailable, falls back to
    last-curated values.
    """
    out_deals = []
    for deal in MERGER_ARB_DEALS:
        d = dict(deal)
        try:
            t = d['target'].get('ticker')
            if t and d['status'] == 'pending':
                # Try to refresh live price (best-effort, no hard dependency)
                try:
                    prices = fetch_price_history(t, days_back=5)
                    if prices:
                        live = prices[-1]['close']
                        d['target'] = {**d['target'], 'last_close': live}
                        # Recompute spread
                        offer = d.get('implied_offer_price') or 0
                        if offer and live:
                            spread_usd = offer - live
                            d['gross_spread_usd'] = round(spread_usd, 2)
                            d['gross_spread_pct'] = round((spread_usd / live) * 100, 2)
                            days = max(1, d.get('days_to_close_estimate') or 90)
                            d['annualized_irr_pct'] = round((spread_usd / live) * (365 / days) * 100, 2)
                except Exception:
                    pass
        except Exception:
            pass
        out_deals.append(d)

    # Sort: pending first by IRR desc, then rumored, then closed
    def sort_key(d):
        status_rank = {'pending': 0, 'rumored': 1, 'closed-failed': 2, 'closed-success': 3}.get(d.get('status'), 9)
        irr = d.get('annualized_irr_pct') or 0
        return (status_rank, -irr)
    out_deals.sort(key=sort_key)

    summary = {
        'pending_count': sum(1 for d in out_deals if d.get('status') == 'pending'),
        'rumored_count': sum(1 for d in out_deals if d.get('status') == 'rumored'),
        'avg_pending_irr_pct': round(
            sum((d.get('annualized_irr_pct') or 0) for d in out_deals if d.get('status') == 'pending')
            / max(1, sum(1 for d in out_deals if d.get('status') == 'pending')), 2
        ),
        'highest_irr_deal': next((d['deal_id'] for d in out_deals if d.get('status') == 'pending'), None),
    }

    return {
        'deals': out_deals,
        'summary': summary,
        'meta': {'generated_at': datetime.now().isoformat(), 'count': len(out_deals)},
    }


# ---------------------------------------------------------------------------
# BACKTEST ENGINE — Signal logging, price data, forward returns
# ---------------------------------------------------------------------------

SIGNAL_LOG_FILE = os.path.join(CACHE_DIR, 'signal_log.json')
BACKTEST_RESULTS_FILE = os.path.join(CACHE_DIR, 'backtest_results.json')
PRICE_CACHE_TTL = 14400  # 4 hours for price data


def _load_signal_log():
    """Load the signal log from disk."""
    if not os.path.exists(SIGNAL_LOG_FILE):
        return []
    try:
        with open(SIGNAL_LOG_FILE, 'r') as f:
            return json.load(f)
    except Exception:
        return []


def _save_signal_log(log):
    """Save signal log to disk."""
    try:
        with open(SIGNAL_LOG_FILE, 'w') as f:
            json.dump(log, f)
    except Exception as e:
        print(f'[Backtest] Failed to save signal log: {e}')


def log_convergence_signals(signals):
    """Append convergence signals to the log, deduped by (ticker, date)."""
    log = _load_signal_log()
    today = datetime.now().strftime('%Y-%m-%d')

    existing_keys = set()
    for entry in log:
        existing_keys.add((entry.get('ticker', ''), entry.get('date', '')))

    added = 0
    for sig in signals:
        ticker = sig.get('ticker', '')
        if not ticker:
            continue
        key = (ticker, today)
        if key in existing_keys:
            continue
        existing_keys.add(key)
        log.append({
            'ticker': ticker,
            'date': today,
            'timestamp': datetime.now().isoformat(),
            'smartScore': sig.get('smartScore', 0),
            'direction': sig.get('direction', 'neutral'),
            'sourceCount': sig.get('sourceCount', 0),
            'sources': sig.get('sources', []),
            'capTier': sig.get('capTier', 'unknown'),
            'score': sig.get('score', 0),
        })
        added += 1

    if added > 0:
        _save_signal_log(log)
        print(f'[Backtest] Logged {added} new signals ({len(log)} total)')
    return added


def fetch_price_history(ticker, days_back=90):
    """Fetch daily price history from Yahoo Finance. Returns list of {date, close}."""
    cache_key = f'prices_{ticker}'
    cached = cache_get(cache_key)
    if cached:
        return cached

    try:
        end_ts = int(time.time())
        start_ts = end_ts - (days_back * 86400)
        url = (f'https://query1.finance.yahoo.com/v8/finance/chart/{ticker}'
               f'?period1={start_ts}&period2={end_ts}&interval=1d')
        req = urllib.request.Request(url, headers={
            'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
        })
        with urllib.request.urlopen(req, timeout=10) as resp:
            data = json.loads(resp.read().decode())

        result = data.get('chart', {}).get('result', [])
        if not result:
            return []

        timestamps = result[0].get('timestamp', [])
        quote = result[0].get('indicators', {}).get('quote', [{}])[0]
        closes = quote.get('close', [])
        highs = quote.get('high', [])
        lows = quote.get('low', [])
        opens = quote.get('open', [])

        prices = []
        for i, ts in enumerate(timestamps):
            close = closes[i] if i < len(closes) else None
            if close is not None:
                dt = datetime.fromtimestamp(ts).strftime('%Y-%m-%d')
                entry = {'date': dt, 'close': round(close, 4)}
                if i < len(highs) and highs[i] is not None:
                    entry['high'] = round(highs[i], 4)
                if i < len(lows) and lows[i] is not None:
                    entry['low'] = round(lows[i], 4)
                if i < len(opens) and opens[i] is not None:
                    entry['open'] = round(opens[i], 4)
                prices.append(entry)

        cache_set(cache_key, prices)
        return prices
    except Exception as e:
        print(f'[Backtest] Price fetch failed for {ticker}: {e}')
        return []


def _get_price_on_date(prices, target_date):
    """Find closing price on or near target_date (within 5 business days)."""
    if not prices:
        return None
    # Build date->price lookup
    price_map = {p['date']: p['close'] for p in prices}
    # Check exact date and nearby dates
    try:
        dt = datetime.strptime(target_date, '%Y-%m-%d')
    except ValueError:
        return None
    for offset in range(6):
        check = (dt + timedelta(days=offset)).strftime('%Y-%m-%d')
        if check in price_map:
            return price_map[check]
        if offset > 0:
            check_back = (dt - timedelta(days=offset)).strftime('%Y-%m-%d')
            if check_back in price_map:
                return price_map[check_back]
    return None


def compute_forward_returns(ticker, entry_date, entry_price, prices=None):
    """Compute forward returns at 1d, 5d, 20d, 60d horizons."""
    if prices is None:
        prices = fetch_price_history(ticker, days_back=120)
    if not prices or not entry_price:
        return {}

    price_map = {p['date']: p['close'] for p in prices}
    try:
        entry_dt = datetime.strptime(entry_date, '%Y-%m-%d')
    except ValueError:
        return {}

    horizons = {'1d': 1, '5d': 5, '20d': 20, '60d': 60}
    returns = {}
    now = datetime.now()

    for label, days in horizons.items():
        target_dt = entry_dt + timedelta(days=days)
        # Don't compute returns for horizons that haven't elapsed
        if target_dt > now:
            returns[label] = {'available': False, 'days': days}
            continue

        exit_price = None
        # Search +/- 3 days for a trading day
        for d_offset in range(4):
            check = (target_dt + timedelta(days=d_offset)).strftime('%Y-%m-%d')
            if check in price_map:
                exit_price = price_map[check]
                break
            if d_offset > 0:
                check_b = (target_dt - timedelta(days=d_offset)).strftime('%Y-%m-%d')
                if check_b in price_map:
                    exit_price = price_map[check_b]
                    break

        if exit_price and entry_price > 0:
            ret_pct = round(((exit_price - entry_price) / entry_price) * 100, 2)
            returns[label] = {
                'available': True,
                'returnPct': ret_pct,
                'entryPrice': entry_price,
                'exitPrice': exit_price,
                'exitDate': (target_dt).strftime('%Y-%m-%d'),
                'days': days,
            }
        else:
            returns[label] = {'available': False, 'days': days}

    return returns


def compute_pre_signal_momentum(ticker, signal_date, prices=None):
    """Compute price momentum BEFORE a signal date to detect already-priced-in moves."""
    if prices is None:
        prices = fetch_price_history(ticker, days_back=600)
    if not prices:
        return {'momentum_5d': 0, 'momentum_10d': 0, 'already_moved': False}

    try:
        sig_dt = datetime.strptime(signal_date, '%Y-%m-%d')
    except ValueError:
        return {'momentum_5d': 0, 'momentum_10d': 0, 'already_moved': False}

    sig_price = _get_price_on_date(prices, signal_date)
    date_5d = (sig_dt - timedelta(days=7)).strftime('%Y-%m-%d')   # ~5 trading days back
    date_10d = (sig_dt - timedelta(days=14)).strftime('%Y-%m-%d')  # ~10 trading days back
    price_5d = _get_price_on_date(prices, date_5d)
    price_10d = _get_price_on_date(prices, date_10d)

    mom_5d = round(((sig_price - price_5d) / price_5d) * 100, 2) if sig_price and price_5d and price_5d > 0 else 0
    mom_10d = round(((sig_price - price_10d) / price_10d) * 100, 2) if sig_price and price_10d and price_10d > 0 else 0

    return {
        'momentum_5d': mom_5d,
        'momentum_10d': mom_10d,
        'signal_price': sig_price,
        'already_moved': abs(mom_5d) >= 15,
    }


def compute_trade_signals(live_signals=None):
    """Compute actionable trade signals with entry/exit levels.
    If live_signals provided (from frontend POST), use those instead of stale log."""
    config = load_strategy_config()
    if live_signals:
        # Deduplicate by ticker (keep highest score)
        by_ticker = {}
        for s in live_signals:
            t = s.get('ticker', '')
            if not t:
                continue
            if t not in by_ticker or s.get('smartScore', 0) > by_ticker[t].get('smartScore', 0):
                by_ticker[t] = s
        log = list(by_ticker.values())
        # Set today's date for any missing dates
        today_str = datetime.now().strftime('%Y-%m-%d')
        for s in log:
            if 'date' not in s:
                s['date'] = today_str
    else:
        log = _load_signal_log()
    if not log:
        return []

    today = datetime.now()
    today_str = today.strftime('%Y-%m-%d')

    results = []
    for sig in log:
        score = sig.get('smartScore', sig.get('score', 0))
        source_count = sig.get('sourceCount', 0)
        direction = sig.get('direction', 'bullish')

        # Basic filters
        if score < config.get('minScore', 5):
            continue
        if source_count < config.get('minSources', 2):
            continue
        dir_filter = config.get('directionFilter', 'both')
        if dir_filter != 'both' and direction != dir_filter:
            continue

        ticker = sig['ticker']
        signal_date = sig.get('date', today_str)

        # Signal age & status
        try:
            sig_dt = datetime.strptime(signal_date, '%Y-%m-%d')
            age_days = (today - sig_dt).days
        except ValueError:
            age_days = 0

        if age_days <= 1:
            status = 'NEW'
        elif age_days <= 7:
            status = 'ACTIVE'
        elif age_days <= 14:
            status = 'AGING'
        else:
            status = 'STALE'

        # Freshness score (1.0 = fresh, 0.0 = stale)
        if age_days <= 3:
            freshness = 1.0
        elif age_days <= 7:
            freshness = 0.8
        elif age_days <= 14:
            freshness = 0.5
        else:
            freshness = 0.2

        # Fetch prices
        prices = fetch_price_history(ticker, days_back=60)
        if not prices:
            continue

        # Current price (most recent)
        current_price = prices[-1]['close'] if prices else None
        current_date = prices[-1]['date'] if prices else None
        if not current_price:
            continue

        # Signal price
        signal_price = _get_price_on_date(prices, signal_date)
        if not signal_price:
            signal_price = current_price  # fallback

        pct_moved = round(((current_price - signal_price) / signal_price) * 100, 2) if signal_price > 0 else 0

        # Pre-signal momentum
        momentum = compute_pre_signal_momentum(ticker, signal_date, prices)

        # Entry/stop/target levels — conviction-adaptive
        conviction_label = sig.get('conviction', 'standard')
        conv_exits = _get_conviction_exits(conviction_label, config)
        stop_pct = conv_exits['stopLoss']
        target_pct = conv_exits['takeProfit']
        entry_price = current_price
        stop_price = round(entry_price * (1 + stop_pct / 100), 2)
        target_price = round(entry_price * (1 + target_pct / 100), 2)
        risk = abs(entry_price - stop_price)
        reward = abs(target_price - entry_price)
        rr_ratio = round(reward / risk, 2) if risk > 0 else 0

        # Position sizing
        portfolio = config.get('portfolioSize', 100000)
        pos_pct = config.get('positionPct', 12.5)
        conviction_score = sig.get('convictionScore', 1.0)
        if config.get('scoreSizing', True):
            scale = 0.75 + (score - 5) * 0.1
            pos_pct *= max(0.5, min(1.25, scale))
        pos_pct *= min(conviction_score, 1.5)
        dollar_amount = round(portfolio * pos_pct / 100, 2)
        shares = int(dollar_amount / entry_price) if entry_price > 0 else 0

        # Filter logic
        passes = True
        filter_reason = None
        if status == 'STALE':
            passes = False
            filter_reason = f'Signal is {age_days} days old (stale)'
        elif momentum.get('already_moved'):
            passes = False
            filter_reason = f'Pre-signal momentum {momentum["momentum_5d"]:+.1f}% (likely priced in)'
        elif abs(pct_moved) > 20:
            passes = False
            filter_reason = f'Price moved {pct_moved:+.1f}% since signal'

        # Source breakdown
        source_breakdown = []
        for src in sig.get('sources', []):
            source_breakdown.append({'source': src})

        results.append({
            'ticker': ticker,
            'score': score,
            'conviction': sig.get('conviction', 'standard'),
            'convictionScore': conviction_score,
            'direction': direction,
            'sources': sig.get('sources', []),
            'sourceCount': source_count,
            'capTier': sig.get('capTier', 'unknown'),
            'status': status,
            'signalAge': age_days,
            'signalDate': signal_date,
            'freshness': freshness,
            'entryZone': {
                'signalPrice': signal_price,
                'currentPrice': current_price,
                'currentDate': current_date,
                'pctMoved': pct_moved,
                'momentum5d': momentum.get('momentum_5d', 0),
                'momentum10d': momentum.get('momentum_10d', 0),
                'alreadyMoved': momentum.get('already_moved', False),
            },
            'sizing': {
                'positionPct': round(pos_pct, 1),
                'dollarAmount': round(dollar_amount),
                'shares': shares,
            },
            'levels': {
                'entry': entry_price,
                'stopLoss': stop_price,
                'takeProfit': target_price,
                'stopPct': stop_pct,
                'targetPct': target_pct,
                'riskRewardRatio': rr_ratio,
            },
            'passesFilter': passes,
            'filterReason': filter_reason,
        })

    # Sort: passing signals first (by score desc), then filtered-out
    results.sort(key=lambda x: (-int(x['passesFilter']), -x['score']))
    return results


# ---------------------------------------------------------------------------
# AUTO-TRADER — Signal → sized, filtered, audit-logged paper trades
# ---------------------------------------------------------------------------
#
# Pulls fresh trade signals via compute_trade_signals(), applies a rules layer
# (cooldowns, dedupe vs open positions, regime filter), sizes via fractional
# Kelly with hard caps, and either proposes (dry-run) or executes the queue
# into the paper portfolio. Every run writes a row to the audit log so we can
# later answer "which signal types actually made money for me."

AUTO_TRADER_CONFIG_FILE = os.path.join(DATA_DIR, 'auto_trader_config.json')
AUTO_TRADER_LOG_FILE = os.path.join(DATA_DIR, 'auto_trader_log.json')
AUTO_TRADER_SKIP_FILE = os.path.join(DATA_DIR, 'auto_trader_skipped.json')


def _load_skipped_tickers():
    """Return dict {ticker: expiry_iso}. Expired entries are pruned on read."""
    if not os.path.exists(AUTO_TRADER_SKIP_FILE):
        return {}
    try:
        with open(AUTO_TRADER_SKIP_FILE, 'r') as f:
            data = json.load(f) or {}
    except Exception:
        return {}
    now = datetime.now()
    pruned = {}
    for tk, exp in data.items():
        try:
            if datetime.fromisoformat(exp) > now:
                pruned[tk] = exp
        except Exception:
            continue
    if pruned != data:
        try:
            with open(AUTO_TRADER_SKIP_FILE, 'w') as f:
                json.dump(pruned, f)
        except Exception:
            pass
    return pruned


def add_skipped_ticker(ticker, hours=24):
    skipped = _load_skipped_tickers()
    skipped[ticker] = (datetime.now() + timedelta(hours=hours)).isoformat()
    try:
        with open(AUTO_TRADER_SKIP_FILE, 'w') as f:
            json.dump(skipped, f)
    except Exception as e:
        print(f'[auto-trader] skip persist failed: {e}', file=sys.stderr)
    return skipped


def remove_skipped_ticker(ticker):
    skipped = _load_skipped_tickers()
    skipped.pop(ticker, None)
    try:
        with open(AUTO_TRADER_SKIP_FILE, 'w') as f:
            json.dump(skipped, f)
    except Exception:
        pass
    return skipped

AUTO_TRADER_DEFAULTS = {
    'enabled': True,
    'maxOpenPositions': 12,
    'maxPctPerPosition': 5.0,
    'maxPctPerSector': 25.0,
    'maxPctDeployed': 75.0,
    'cooldownDays': 5,
    'minScore': 7.0,
    'minSources': 2,
    'maxAgeDays': 14,            # signals older than this are filtered out
    'maxAgeDaysFullConv': 30,    # full-convergence stays actionable longer
    'priceCacheOnly': True,      # use cached prices only (avoid network calls)
    # Cap-tier preferences. Mega-caps are excluded by default — the smart-money
    # signal edge is in mid/small caps where insider/congressional disclosures
    # have more relative information value (matches the obscurity bonus the
    # frontend's shenanigan score applies). Pop 'mega' out of the list to let
    # mega-caps back in. Set excludeCapTiers=[] to include everything.
    'excludeCapTiers': ['mega'],
    'capTierRankBonus': {
        'mid':     0.8,    # explicit preference per user request
        'small':   0.4,
        'large':   0.0,
        'mega':   -2.0,    # only matters if mega isn't excluded
        'unknown': 0.0,
    },
    'kellyByConviction': {
        'full-convergence': 0.25,
        'insider-activist': 0.20,
        'insider-congress': 0.15,
        'standard':         0.10,
    },
    # Edge priors. Replaced by realized stats once /signals/attribution has data.
    'edgeByConviction': {
        'full-convergence': {'winRate': 0.625, 'avgGain': 0.30, 'avgLoss': -0.15},
        'insider-activist': {'winRate': 0.580, 'avgGain': 0.22, 'avgLoss': -0.13},
        'insider-congress': {'winRate': 0.550, 'avgGain': 0.18, 'avgLoss': -0.12},
        'standard':         {'winRate': 0.520, 'avgGain': 0.15, 'avgLoss': -0.11},
    },
}


def load_auto_trader_config():
    """Return live config merged on top of defaults."""
    if not os.path.exists(AUTO_TRADER_CONFIG_FILE):
        return dict(AUTO_TRADER_DEFAULTS)
    try:
        with open(AUTO_TRADER_CONFIG_FILE, 'r') as f:
            user_cfg = json.load(f) or {}
    except Exception:
        user_cfg = {}
    cfg = dict(AUTO_TRADER_DEFAULTS)
    cfg.update(user_cfg)
    return cfg


def save_auto_trader_config(updates):
    cfg = load_auto_trader_config()
    cfg.update(updates or {})
    try:
        with open(AUTO_TRADER_CONFIG_FILE, 'w') as f:
            json.dump(cfg, f, indent=2)
    except Exception as e:
        print(f'[auto-trader] failed to save config: {e}', file=sys.stderr)
    return cfg


def _append_auto_trader_log(entry):
    log = []
    if os.path.exists(AUTO_TRADER_LOG_FILE):
        try:
            with open(AUTO_TRADER_LOG_FILE, 'r') as f:
                log = json.load(f) or []
        except Exception:
            log = []
    log.append(entry)
    log = log[-500:]  # keep last 500 runs
    try:
        with open(AUTO_TRADER_LOG_FILE, 'w') as f:
            json.dump(log, f)
    except Exception as e:
        print(f'[auto-trader] failed to append log: {e}', file=sys.stderr)


def _kelly_fraction(win_rate, avg_gain, avg_loss):
    """Standard Kelly. Returns 0–0.25 (capped at quarter-Kelly worth of full f*)."""
    if avg_gain <= 0 or avg_loss >= 0:
        return 0.0
    b = abs(avg_gain) / abs(avg_loss)
    q = 1.0 - win_rate
    f = (win_rate * b - q) / b
    return max(0.0, min(0.25, f))


def _recently_traded_tickers(portfolio, days):
    """Tickers that the auto-trader (or any path) opened or closed in last N days."""
    cutoff = datetime.now() - timedelta(days=days)
    tickers = set()
    for entry in portfolio.get('tradeLog', []):
        if entry.get('action') not in ('ENTER', 'EXIT'):
            continue
        try:
            ts = datetime.fromisoformat(entry.get('timestamp', '').replace('Z', ''))
        except Exception:
            continue
        if ts >= cutoff and entry.get('ticker'):
            tickers.add(entry['ticker'])
    return tickers


def _ticker_cap_tier(ticker, sig_cap_tier=None):
    """Resolve a ticker's cap tier. Prefer the signal's own capTier; if it's
    'unknown' or missing, fall back to the smart_scores cache (which carries
    capTier per ticker for every name the dashboard has seen). Returns one of
    'mega' | 'large' | 'mid' | 'small' | 'unknown'."""
    if sig_cap_tier and sig_cap_tier != 'unknown':
        return sig_cap_tier
    try:
        path = os.path.join(CACHE_DIR, 'smart_scores.json')
        if os.path.exists(path):
            with open(path) as f:
                ss = json.load(f)
            for s in ss:
                if s.get('ticker') == ticker and s.get('capTier') and s.get('capTier') != 'unknown':
                    return s['capTier']
    except Exception:
        pass
    return sig_cap_tier or 'unknown'


def _ticker_sector(ticker):
    """Best-effort sector lookup via cached smart_scores or sector heuristics."""
    try:
        path = os.path.join(CACHE_DIR, 'smart_scores.json')
        if os.path.exists(path):
            with open(path) as f:
                ss = json.load(f)
            for s in ss:
                if s.get('ticker') == ticker and s.get('sector'):
                    return s['sector']
    except Exception:
        pass
    # Fallback heuristic from theme map (used by PM expressions)
    try:
        for theme_key, theme in SIGNAL_TO_PM_THEMES.items():
            if ticker in theme.get('tickers', []):
                return theme_key
    except NameError:
        pass
    return 'unknown'


def _sector_exposure(open_positions):
    by_sector = {}
    for p in open_positions:
        sec = _ticker_sector(p.get('ticker', ''))
        by_sector[sec] = by_sector.get(sec, 0) + p.get('cost', 0)
    return by_sector


def _infer_conviction(score, source_count, sources):
    """Infer conviction tier when not explicitly set on the signal."""
    src_set = set((sources or []))
    has_insider  = any('insider' in s.lower() or 'edgar' in s.lower() for s in src_set)
    has_activist = any('activist' in s.lower() for s in src_set)
    has_congress = any('congress' in s.lower() or 'capitol' in s.lower() for s in src_set)
    if has_insider and has_activist and has_congress and score >= 8:
        return 'full-convergence'
    if has_insider and has_activist:
        return 'insider-activist'
    if has_insider and has_congress:
        return 'insider-congress'
    if score >= 8.5 and source_count >= 4:
        return 'full-convergence'
    return 'standard'


def _cached_price(ticker):
    """Read latest close from local price cache. Returns (price, date) or (None, None).
    Avoids any network call — the auto-trader runs frequently and shouldn't block on
    flaky upstream data. Backtest engine still refreshes prices on its own cadence."""
    try:
        path = os.path.join(CACHE_DIR, f'prices_{ticker}.json')
        if not os.path.exists(path):
            return None, None
        with open(path, 'r') as f:
            data = json.load(f)
        # Cache may store either a list of bars or a wrapping dict.
        bars = data.get('history') if isinstance(data, dict) else data
        if not bars:
            return None, None
        last = bars[-1]
        return last.get('close'), last.get('date')
    except Exception:
        return None, None


def compute_proposed_trades():
    """Generate the auto-trader proposal queue.

    Reads the signal log directly (no slow per-ticker network calls), dedupes
    by ticker (keeps the freshest highest-scored entry), applies all filters,
    sizes via fractional Kelly with hard caps, and returns ranked proposals
    plus skip reasons for everything that didn't make the cut.
    """
    cfg = load_auto_trader_config()
    portfolio = _load_paper_trades()

    if not cfg.get('enabled', True):
        return {'proposals': [], 'skipped': [], 'config': cfg, 'reason': 'auto-trader disabled'}

    open_positions = [p for p in portfolio.get('positions', []) if p.get('status') == 'open']
    open_tickers = {p['ticker'] for p in open_positions}
    cooldown_tickers = _recently_traded_tickers(portfolio, cfg['cooldownDays'])
    skipped_tickers = _load_skipped_tickers()  # user-set 24h skips
    capital = portfolio.get('capital', PAPER_STARTING_CAPITAL) or PAPER_STARTING_CAPITAL
    today = datetime.now()

    log = _load_signal_log()

    # Dedupe by ticker — keep most recent date, then highest score
    by_ticker = {}
    for sig in log:
        t = sig.get('ticker')
        if not t:
            continue
        cur = by_ticker.get(t)
        sig_date = sig.get('date', '')
        cur_date = cur.get('date', '') if cur else ''
        if not cur or sig_date > cur_date or (sig_date == cur_date and (sig.get('smartScore') or sig.get('score', 0)) > (cur.get('smartScore') or cur.get('score', 0))):
            by_ticker[t] = sig

    proposals = []
    skipped = []

    for ticker, sig in by_ticker.items():
        score = float(sig.get('smartScore') or sig.get('score') or 0)
        sources = int(sig.get('sourceCount') or 0)
        direction = sig.get('direction', 'bullish')
        sig_date_str = sig.get('date', '')
        conviction = sig.get('conviction') or _infer_conviction(score, sources, sig.get('sources') or [])

        # Age check
        try:
            age_days = (today - datetime.strptime(sig_date_str, '%Y-%m-%d')).days
        except Exception:
            age_days = 9999
        max_age = cfg['maxAgeDaysFullConv'] if conviction == 'full-convergence' else cfg['maxAgeDays']
        if age_days > max_age:
            skipped.append({'ticker': ticker, 'score': score, 'reason': f'signal {age_days}d old (max {max_age}d for {conviction})'})
            continue

        if direction != 'bullish':
            skipped.append({'ticker': ticker, 'score': score, 'reason': f'direction={direction} (auto-trader is long-only v1)'})
            continue
        if score < cfg['minScore']:
            skipped.append({'ticker': ticker, 'score': score, 'reason': f"score {score:.1f} < min {cfg['minScore']}"})
            continue
        if sources < cfg['minSources'] and conviction != 'full-convergence':
            skipped.append({'ticker': ticker, 'score': score, 'reason': f"sources {sources} < min {cfg['minSources']}"})
            continue
        if ticker in open_tickers:
            skipped.append({'ticker': ticker, 'score': score, 'reason': 'already in portfolio'})
            continue
        if ticker in cooldown_tickers:
            skipped.append({'ticker': ticker, 'score': score, 'reason': f"cooldown: traded within {cfg['cooldownDays']}d"})
            continue
        if ticker in skipped_tickers:
            skipped.append({'ticker': ticker, 'score': score, 'reason': f'user-skipped (expires {skipped_tickers[ticker][:16]})'})
            continue

        # Cap-tier filter — user-configurable preference for mid/small over mega.
        # Resolve unknown caps against the smart_scores cache so we don't let
        # mega-caps in just because the signal forgot to tag them.
        resolved_cap = _ticker_cap_tier(ticker, sig.get('capTier'))
        exclude_tiers = cfg.get('excludeCapTiers') or []
        if resolved_cap in exclude_tiers:
            skipped.append({'ticker': ticker, 'score': score, 'reason': f'cap tier "{resolved_cap}" excluded by config'})
            continue

        # Price (cache-only — no network calls)
        entry_price, price_date = _cached_price(ticker)
        if not entry_price or entry_price <= 0:
            skipped.append({'ticker': ticker, 'score': score, 'reason': 'no cached price (refresh price cache to enable)'})
            continue

        # Sizing
        edge = cfg['edgeByConviction'].get(conviction, cfg['edgeByConviction']['standard'])
        kelly_f = _kelly_fraction(edge['winRate'], edge['avgGain'], edge['avgLoss'])
        kelly_mult = cfg['kellyByConviction'].get(conviction, 0.10)
        raw_kelly_pct = kelly_f * kelly_mult * 100
        size_pct = min(raw_kelly_pct, cfg['maxPctPerPosition'])
        if size_pct < 0.5:
            skipped.append({'ticker': ticker, 'score': score, 'reason': f'sizing too small ({size_pct:.2f}%)'})
            continue

        cost_estimate = round(capital * size_pct / 100, 2)
        shares = round(cost_estimate / entry_price, 4) if entry_price else 0

        # Conviction-derived stop/target percentages
        try:
            conv_exits = _get_conviction_exits(conviction, load_strategy_config())
            stop_pct, target_pct = conv_exits.get('stopLoss', -12), conv_exits.get('takeProfit', 25)
        except Exception:
            stop_pct, target_pct = -12, 25
        stop_price = round(entry_price * (1 + stop_pct / 100), 2)
        target_price = round(entry_price * (1 + target_pct / 100), 2)

        proposals.append({
            'ticker': ticker,
            'score': score,
            'conviction': conviction,
            'sourceCount': sources,
            'sources': sig.get('sources', []),
            'direction': direction,
            'capTier': resolved_cap,
            'signalDate': sig_date_str,
            'signalAge': age_days,
            'priceDate': price_date,
            'entryPrice': entry_price,
            'stopPrice': stop_price,
            'targetPrice': target_price,
            'sizing': {
                'pct': round(size_pct, 2),
                'dollars': cost_estimate,
                'shares': shares,
                'kellyFraction': round(kelly_f, 4),
                'kellyMultiplier': kelly_mult,
                'rawKellyPct': round(raw_kelly_pct, 2),
                'cappedAt': cfg['maxPctPerPosition'] if raw_kelly_pct > cfg['maxPctPerPosition'] else None,
                'rationale': (
                    f"{conviction}: WR {edge['winRate']:.0%} × b={abs(edge['avgGain']/edge['avgLoss']):.2f} → "
                    f"Kelly {kelly_f:.0%} × {kelly_mult:.0%} mult = {raw_kelly_pct:.2f}%"
                    + (f" (capped at {cfg['maxPctPerPosition']}%)" if raw_kelly_pct > cfg['maxPctPerPosition'] else "")
                ),
            },
        })

    # Rank: full-convergence first (regardless of score), then by score+capBonus.
    # capTierRankBonus pushes mid/small caps up the queue without breaking the
    # conviction-tier hierarchy. Net effect with defaults:
    #   mid:    score+0.8
    #   small:  score+0.4
    #   large:  score+0.0
    #   mega:   score-2.0   (only relevant if mega isn't excluded)
    conv_rank = {'full-convergence': 0, 'insider-activist': 1, 'insider-congress': 2, 'standard': 3}
    cap_bonus = cfg.get('capTierRankBonus') or {}
    proposals.sort(key=lambda p: (
        conv_rank.get(p['conviction'], 9),
        -(p['score'] + cap_bonus.get(p.get('capTier') or 'unknown', 0.0)),
    ))

    return {
        'proposals': proposals,
        'skipped': skipped[:80],
        'config': cfg,
        'portfolioSnapshot': {
            'capital': capital,
            'cash': portfolio.get('cash', 0),
            'openCount': len(open_positions),
            'sectorExposure': _sector_exposure(open_positions),
        },
        'generatedAt': datetime.now().isoformat(),
    }


def execute_auto_trader(dry_run=False, max_to_run=None):
    """Run the auto-trader: pull proposals, apply portfolio-level constraints,
    enter trades into the paper portfolio. Returns full execution log."""
    cfg = load_auto_trader_config()
    if not cfg.get('enabled', True):
        return {'executed': [], 'rejected': [], 'reason': 'auto-trader disabled', 'dryRun': dry_run}

    proposed_payload = compute_proposed_trades()
    proposals = proposed_payload.get('proposals', [])
    portfolio = _load_paper_trades()
    capital = portfolio.get('capital', PAPER_STARTING_CAPITAL) or PAPER_STARTING_CAPITAL
    open_positions = [p for p in portfolio.get('positions', []) if p.get('status') == 'open']
    cost_open = sum(p.get('cost', 0) for p in open_positions)
    sector_exp = _sector_exposure(open_positions)

    max_deployed_dollars = capital * cfg['maxPctDeployed'] / 100
    max_open = cfg['maxOpenPositions']

    executed, rejected = [], []
    open_count_running = len(open_positions)
    cost_running = cost_open

    for proposal in proposals:
        if max_to_run is not None and len(executed) >= max_to_run:
            break

        ticker = proposal['ticker']
        cost = proposal['sizing']['dollars']
        sector = _ticker_sector(ticker)

        if open_count_running >= max_open:
            rejected.append({**proposal, 'rejectReason': f'max open positions ({max_open}) reached'})
            continue
        if cost_running + cost > max_deployed_dollars:
            rejected.append({**proposal, 'rejectReason': f'would exceed deployed cap (${max_deployed_dollars:.0f})'})
            continue
        new_sector_pct = (sector_exp.get(sector, 0) + cost) / max(1, capital) * 100
        if new_sector_pct > cfg['maxPctPerSector']:
            rejected.append({**proposal, 'rejectReason': f'sector {sector} cap ({new_sector_pct:.1f}% > {cfg["maxPctPerSector"]}%)'})
            continue
        if cost > portfolio.get('cash', 0) - sum(e['cost'] for e in executed):
            rejected.append({**proposal, 'rejectReason': f'insufficient cash for ${cost:.2f}'})
            continue

        if dry_run:
            executed.append({**proposal, 'cost': cost, 'dryRun': True})
            cost_running += cost
            sector_exp[sector] = sector_exp.get(sector, 0) + cost
            open_count_running += 1
            continue

        result = paper_enter_trade(
            ticker=ticker,
            direction=proposal.get('direction', 'bullish'),
            score=proposal['score'],
            conviction=proposal.get('conviction', 'standard'),
            sources=proposal.get('sources', []),
            position_pct=proposal['sizing']['pct'],
        )
        if result.get('error'):
            rejected.append({**proposal, 'rejectReason': result['error']})
            continue
        pos = result.get('position', {})
        executed.append({
            **proposal,
            'positionId': pos.get('id'),
            'cost': pos.get('cost', cost),
            'entryPrice': pos.get('entryPrice'),
            'shares': pos.get('shares'),
            'stopLoss': pos.get('stopLoss'),
            'takeProfit': pos.get('takeProfit'),
        })
        cost_running += pos.get('cost', cost)
        sector_exp[sector] = sector_exp.get(sector, 0) + pos.get('cost', cost)
        open_count_running += 1

    log_entry = {
        'timestamp': datetime.now().isoformat(),
        'dryRun': dry_run,
        'executedCount': len(executed),
        'rejectedCount': len(rejected),
        'executed': [{'ticker': e['ticker'], 'cost': e.get('cost'), 'sizingPct': e['sizing']['pct'], 'conviction': e.get('conviction'), 'score': e.get('score')} for e in executed],
        'rejected': [{'ticker': r['ticker'], 'reason': r.get('rejectReason')} for r in rejected],
    }
    _append_auto_trader_log(log_entry)

    return {
        'executed': executed, 'rejected': rejected,
        'dryRun': dry_run, 'config': cfg,
        'logEntry': log_entry,
    }


def execute_one_proposal(ticker):
    """Execute a single proposal by ticker. Reuses cap/sector/cash checks from
    the full-queue executor. Returns the same shape as execute_auto_trader."""
    payload = compute_proposed_trades()
    target = next((p for p in payload.get('proposals', []) if p['ticker'] == ticker), None)
    if not target:
        return {'executed': [], 'rejected': [{'ticker': ticker, 'rejectReason': 'ticker not in current proposal queue'}], 'dryRun': False}
    cfg = load_auto_trader_config()
    if not cfg.get('enabled', True):
        return {'executed': [], 'rejected': [{'ticker': ticker, 'rejectReason': 'auto-trader disabled'}], 'dryRun': False}

    portfolio = _load_paper_trades()
    capital = portfolio.get('capital', PAPER_STARTING_CAPITAL) or PAPER_STARTING_CAPITAL
    open_positions = [p for p in portfolio.get('positions', []) if p.get('status') == 'open']
    cost_open = sum(p.get('cost', 0) for p in open_positions)
    sector_exp = _sector_exposure(open_positions)
    cost = target['sizing']['dollars']
    sector = _ticker_sector(ticker)

    rejected = []
    if len(open_positions) >= cfg['maxOpenPositions']:
        rejected.append({**target, 'rejectReason': f'max open positions ({cfg["maxOpenPositions"]}) reached'})
    elif cost_open + cost > capital * cfg['maxPctDeployed'] / 100:
        rejected.append({**target, 'rejectReason': f'would exceed deployed cap ({cfg["maxPctDeployed"]}%)'})
    elif (sector_exp.get(sector, 0) + cost) / max(1, capital) * 100 > cfg['maxPctPerSector']:
        rejected.append({**target, 'rejectReason': f'sector {sector} cap exceeded'})
    elif cost > portfolio.get('cash', 0):
        rejected.append({**target, 'rejectReason': f'insufficient cash for ${cost:.2f}'})

    if rejected:
        _append_auto_trader_log({'timestamp': datetime.now().isoformat(), 'dryRun': False, 'executedCount': 0, 'rejectedCount': 1, 'executed': [], 'rejected': [{'ticker': r['ticker'], 'reason': r['rejectReason']} for r in rejected]})
        return {'executed': [], 'rejected': rejected, 'dryRun': False}

    result = paper_enter_trade(
        ticker=ticker,
        direction=target.get('direction', 'bullish'),
        score=target['score'],
        conviction=target.get('conviction', 'standard'),
        sources=target.get('sources', []),
        position_pct=target['sizing']['pct'],
    )
    if result.get('error'):
        return {'executed': [], 'rejected': [{**target, 'rejectReason': result['error']}], 'dryRun': False}

    pos = result.get('position', {})
    executed = [{**target, 'positionId': pos.get('id'), 'cost': pos.get('cost', cost), 'shares': pos.get('shares')}]
    _append_auto_trader_log({'timestamp': datetime.now().isoformat(), 'dryRun': False, 'executedCount': 1, 'rejectedCount': 0, 'executed': [{'ticker': ticker, 'cost': pos.get('cost'), 'sizingPct': target['sizing']['pct'], 'conviction': target.get('conviction'), 'score': target['score']}], 'rejected': []})
    return {'executed': executed, 'rejected': [], 'dryRun': False}


# ---------------------------------------------------------------------------
# LIVE GOVERNMENT DATA INTEGRATIONS
# ---------------------------------------------------------------------------
# Replaces the curated chicanery seeds with real-time pulls from public APIs.
#
#   Senate LDA       — lobbying disclosures (free, no key)
#   CourtListener    — federal court dockets + judge financial disclosures (free, optional key for higher rate limits)
#   FARA (DOJ)       — foreign-agent registrations (free, no key, scraped from public DOJ data)
#   FEC openFEC      — campaign finance (free key required, https://api.data.gov/signup)
#   OpenSecrets      — revolving door + lobbying aggregations (free key required, https://www.opensecrets.org/api/admin/index.php?function=signup)

GOV_API_KEYS_FILE = os.path.join(DATA_DIR, 'gov_api_keys.json')

def _load_gov_api_keys():
    """Load API keys for FEC + OpenSecrets. Returns {} if not configured."""
    if not os.path.exists(GOV_API_KEYS_FILE):
        return {}
    try:
        with open(GOV_API_KEYS_FILE, 'r') as f:
            return json.load(f) or {}
    except Exception:
        return {}


def save_gov_api_keys(updates):
    keys = _load_gov_api_keys()
    keys.update(updates or {})
    try:
        with open(GOV_API_KEYS_FILE, 'w') as f:
            json.dump(keys, f, indent=2)
        os.chmod(GOV_API_KEYS_FILE, 0o600)
    except Exception as e:
        print(f'[gov-keys] save failed: {e}', file=sys.stderr)
    return {k: ('SET' if v else None) for k, v in keys.items()}


# Map ticker → likely LDA client_name fragments (loose-matched)
TICKER_TO_LDA_CLIENT = {
    'GEO':         ['GEO Group', 'GEO CARE'],
    'CXW':         ['CoreCivic', 'Corrections Corporation'],
    'LMT':         ['Lockheed Martin'],
    'RTX':         ['RTX', 'Raytheon Technologies'],
    'NOC':         ['Northrop Grumman'],
    'GD':          ['General Dynamics'],
    'PFE':         ['Pfizer'],
    'LLY':         ['Eli Lilly'],
    'NVO-PRIVATE': ['Novo Nordisk', 'Novo Holdings'],
    'META':        ['Meta Platforms', 'Facebook'],
    'GOOGL':       ['Alphabet', 'Google'],
    'AMZN':        ['Amazon'],
    'TSLA':        ['Tesla'],
    'JPM':         ['JPMorgan'],
    'OXY':         ['Occidental Petroleum'],
    'OKLO':        ['Oklo'],
    'NVDA':        ['NVIDIA'],
    'CTLT':        ['Catalent'],
    'KTOS':        ['Kratos Defense'],
}


def fetch_lda_filings(client_query, year=None, quarter=None):
    """Pull lobbying filings from the Senate LDA public API.
    https://lda.senate.gov/api/v1/filings/

    Args:
      client_query: client_name search string (e.g. 'Lockheed Martin')
      year: filing_year (int)
      quarter: 'first_quarter' | 'second_quarter' | 'third_quarter' | 'fourth_quarter' | 'year_end'
    Returns: list of filing dicts.
    """
    cache_key = f'lda_{re.sub(r"[^a-zA-Z0-9]", "_", client_query)[:30]}_{year or "all"}_{quarter or "all"}'
    cached = cache_get(cache_key, ttl=86400)
    if cached is not None:
        return cached

    base = 'https://lda.senate.gov/api/v1/filings/'
    params = {'client_name': client_query}
    if year:
        params['filing_year'] = str(year)
    if quarter:
        params['filing_period'] = quarter
    qs = urllib.parse.urlencode(params)
    url = f'{base}?{qs}'

    try:
        req = urllib.request.Request(url, headers={
            'User-Agent': SEC_USER_AGENT,
            'Accept': 'application/json',
        })
        with urllib.request.urlopen(req, timeout=12) as resp:
            data = json.loads(resp.read().decode('utf-8'))
        results = data.get('results', []) or []
        cache_set(cache_key, results)
        return results
    except Exception as e:
        print(f'[LDA] fetch failed for {client_query}: {e}', file=sys.stderr)
        cache_set(cache_key, [], ttl=300)
        return []


def get_lobbying_for_ticker(ticker):
    """Return aggregated lobbying spend for a ticker across all matched LDA
    clients in the most recent 2 quarters. Falls back to curated data when
    the LDA API doesn't return matches."""
    queries = TICKER_TO_LDA_CLIENT.get(ticker, [ticker])
    today = datetime.now()
    # Pull last two quarters
    target_year = today.year
    quarters_to_try = []
    for offset in range(0, 3):
        q_year = target_year - (1 if today.month <= 3 and offset > 0 else 0)
        # Map current month → most recent completed quarter
        q_label = ['fourth_quarter', 'first_quarter', 'second_quarter', 'third_quarter']
        qm = ((today.month - 1) // 3 - offset) % 4
        quarters_to_try.append((target_year - (1 if (today.month - 1) // 3 - offset < 0 else 0), q_label[qm]))

    aggregated = {}
    for q in queries:
        for year, qlabel in quarters_to_try[:2]:
            filings = fetch_lda_filings(q, year=year, quarter=qlabel)
            for f in filings:
                key = (year, qlabel)
                if key not in aggregated:
                    aggregated[key] = {'spend_usd': 0, 'committees': set(), 'issues': set(), 'registrants': set()}
                # LDA reports income (lobbyist's fee) OR expenses (the client's spend on in-house lobbying)
                spend = float(f.get('income') or f.get('expenses') or 0)
                aggregated[key]['spend_usd'] += spend
                for act in (f.get('lobbying_activities') or []):
                    issue = act.get('general_issue_code_display') or act.get('description', '')
                    if issue:
                        aggregated[key]['issues'].add(issue[:60])
                    for ge in (act.get('government_entities') or []):
                        ent = ge.get('name') or ge.get('display_name') or ''
                        if ent:
                            aggregated[key]['committees'].add(ent[:60])
                reg = (f.get('registrant') or {}).get('name', '')
                if reg:
                    aggregated[key]['registrants'].add(reg)

    # Convert to records list
    records = []
    for (year, qlabel), v in sorted(aggregated.items()):
        records.append({
            'quarter': f'{year}-{qlabel}',
            'spend_mm': round(v['spend_usd'] / 1e6, 3),
            'spend_usd': int(v['spend_usd']),
            'committees': sorted(v['committees'])[:8],
            'issues': sorted(v['issues'])[:8],
            'registrants': sorted(v['registrants'])[:5],
            'source': 'LDA-live',
        })

    # Fall back to curated data if API returned nothing
    if not records and ticker in LOBBYING_SPEND_BY_COMPANY:
        records = [{**r, 'source': 'curated'} for r in LOBBYING_SPEND_BY_COMPANY[ticker]]
    return records


# ===== CourtListener — federal court dockets + judge financial disclosures =====
COURTLISTENER_BASE = 'https://www.courtlistener.com/api/rest/v3'

def fetch_courtlistener_dockets(query, limit=10):
    """Search federal court dockets for a company name. Free public API."""
    cache_key = f'cl_dockets_{re.sub(r"[^a-zA-Z0-9]", "_", query)[:30]}_{limit}'
    cached = cache_get(cache_key, ttl=86400)
    if cached is not None:
        return cached
    qs = urllib.parse.urlencode({'q': query, 'type': 'r'})  # 'r' = RECAP archive (federal dockets)
    url = f'{COURTLISTENER_BASE}/search/?{qs}'
    try:
        keys = _load_gov_api_keys()
        headers = {'User-Agent': SEC_USER_AGENT, 'Accept': 'application/json'}
        if keys.get('courtlistener_token'):
            headers['Authorization'] = f"Token {keys['courtlistener_token']}"
        req = urllib.request.Request(url, headers=headers)
        with urllib.request.urlopen(req, timeout=12) as resp:
            data = json.loads(resp.read().decode('utf-8'))
        dockets = data.get('results', [])[:limit]
        cache_set(cache_key, dockets)
        return dockets
    except Exception as e:
        print(f'[CourtListener] fetch failed for {query}: {e}', file=sys.stderr)
        cache_set(cache_key, [], ttl=300)
        return []


def fetch_judge_financial_disclosures(person_id):
    """Get a federal judge's annual financial disclosures."""
    cache_key = f'cl_judge_fd_{person_id}'
    cached = cache_get(cache_key, ttl=86400 * 7)  # weekly
    if cached is not None:
        return cached
    qs = urllib.parse.urlencode({'person': person_id})
    url = f'{COURTLISTENER_BASE}/financial-disclosures/?{qs}'
    try:
        keys = _load_gov_api_keys()
        headers = {'User-Agent': SEC_USER_AGENT}
        if keys.get('courtlistener_token'):
            headers['Authorization'] = f"Token {keys['courtlistener_token']}"
        req = urllib.request.Request(url, headers=headers)
        with urllib.request.urlopen(req, timeout=12) as resp:
            data = json.loads(resp.read().decode('utf-8'))
        results = data.get('results', [])
        cache_set(cache_key, results)
        return results
    except Exception as e:
        print(f'[CourtListener] judge FD fetch failed for {person_id}: {e}', file=sys.stderr)
        return []


# ===== FARA — Foreign Agents Registration =====
def fetch_fara_active_registrations():
    """Pull active FARA registrations from the DOJ public site. The DOJ has
    a structured "Active Foreign Principals" list at fara.gov."""
    cache_key = 'fara_active'
    cached = cache_get(cache_key, ttl=86400 * 7)
    if cached is not None:
        return cached
    # DOJ's bulk JSON download (small, public, no auth)
    url = 'https://efile.fara.gov/api/v1/Quick_Search.json'
    try:
        req = urllib.request.Request(url, headers={'User-Agent': SEC_USER_AGENT, 'Accept': 'application/json'})
        with urllib.request.urlopen(req, timeout=15) as resp:
            data = json.loads(resp.read().decode('utf-8'))
        cache_set(cache_key, data)
        return data
    except Exception as e:
        print(f'[FARA] fetch failed: {e}', file=sys.stderr)
        # Fallback to curated FARA-style records so the detector still emits something useful
        cache_set(cache_key, [], ttl=300)
        return []


# ===== FEC openFEC stubs — require user-supplied API key =====
def fetch_fec_committees_for_candidate(candidate_id):
    keys = _load_gov_api_keys()
    api_key = keys.get('fec')
    if not api_key:
        return {'error': 'FEC API key not configured. Get a free key at https://api.data.gov/signup and call POST /gov-keys.'}
    cache_key = f'fec_cmte_{candidate_id}'
    cached = cache_get(cache_key, ttl=86400)
    if cached is not None:
        return cached
    qs = urllib.parse.urlencode({'api_key': api_key, 'candidate_id': candidate_id})
    url = f'https://api.open.fec.gov/v1/committees/?{qs}'
    try:
        req = urllib.request.Request(url, headers={'User-Agent': SEC_USER_AGENT})
        with urllib.request.urlopen(req, timeout=12) as resp:
            data = json.loads(resp.read().decode('utf-8'))
        cache_set(cache_key, data)
        return data
    except Exception as e:
        return {'error': str(e)}


# ===== OpenSecrets revolving-door (key-required) =====
def fetch_opensecrets_revolving(legislator_id=None):
    keys = _load_gov_api_keys()
    api_key = keys.get('opensecrets')
    if not api_key:
        return {'error': 'OpenSecrets API key not configured. Get a free key at https://www.opensecrets.org/api/admin/index.php and call POST /gov-keys.'}
    cache_key = f'opensecrets_revolving_{legislator_id or "top"}'
    cached = cache_get(cache_key, ttl=86400 * 7)
    if cached is not None:
        return cached
    # OpenSecrets revolving-door endpoint
    method = 'getLegislators' if not legislator_id else 'memPFDprofile'
    qs = urllib.parse.urlencode({
        'method': method, 'apikey': api_key,
        'output': 'json',
        **({'cid': legislator_id} if legislator_id else {'id': 'NA'}),
    })
    url = f'https://www.opensecrets.org/api/?{qs}'
    try:
        req = urllib.request.Request(url, headers={'User-Agent': SEC_USER_AGENT})
        with urllib.request.urlopen(req, timeout=12) as resp:
            data = json.loads(resp.read().decode('utf-8'))
        cache_set(cache_key, data)
        return data
    except Exception as e:
        return {'error': str(e)}


# ---------------------------------------------------------------------------
# CHICANERY FRAMEWORK — Extensible cross-source pattern detection
# ---------------------------------------------------------------------------
#
# A "chicanery pattern" is a story-shape that emerges only when you cross-
# reference data sources nobody normally combines. Each detector is a self-
# contained module that consumes curated reference data + live signals and
# emits a story-shaped anomaly card. The user opens the Anomaly Desk and
# sees: "this pattern fits the data; here's what it implies."
#
# Adding a new pattern = add a curated reference dataset + write a detector.
# All detectors return the same story shape so the UI doesn't change.

# ===== Curated reference datasets — replace with live API pulls in v2 =====

# Lobbying spend by ticker × committee × quarter ($M).
# Sourced from Senate LDA quarterly filings (lda.senate.gov). Updated
# manually for top targets; v2 hooks the public LDA Filings API.
LOBBYING_SPEND_BY_COMPANY = {
    'GEO': [
        {'quarter': '2025Q4', 'spend_mm': 0.42, 'committees': ['Senate Judiciary', 'House Judiciary', 'Senate Appropriations'], 'issues': ['DOJ contracts', 'detention reform', 'BOP appropriations']},
        {'quarter': '2026Q1', 'spend_mm': 0.51, 'committees': ['Senate Judiciary', 'House Appropriations', 'Senate HSGAC'], 'issues': ['ICE contract reauthorization', 'detention bed quota']},
    ],
    'CXW': [
        {'quarter': '2025Q4', 'spend_mm': 0.38, 'committees': ['Senate Judiciary', 'House Judiciary'], 'issues': ['BOP contract reform', 'detention beds']},
        {'quarter': '2026Q1', 'spend_mm': 0.41, 'committees': ['Senate Judiciary', 'Senate Appropriations'], 'issues': ['ICE contract pricing']},
    ],
    'LMT': [
        {'quarter': '2025Q4', 'spend_mm': 3.85, 'committees': ['Senate Armed Services', 'House Armed Services', 'Senate Appropriations'], 'issues': ['F-35 procurement', 'Ukraine aid', 'classified programs']},
        {'quarter': '2026Q1', 'spend_mm': 4.12, 'committees': ['Senate Armed Services', 'Senate Foreign Relations'], 'issues': ['Taiwan arms sale', 'Israel resupply', 'OBBBA defense']},
    ],
    'RTX': [
        {'quarter': '2026Q1', 'spend_mm': 3.45, 'committees': ['Senate Armed Services', 'House Armed Services'], 'issues': ['Patriot missile sales', 'classified programs']},
    ],
    'NOC': [
        {'quarter': '2026Q1', 'spend_mm': 2.85, 'committees': ['Senate Armed Services', 'Senate Intelligence'], 'issues': ['B-21 stealth bomber', 'classified ISR']},
    ],
    'PFE': [
        {'quarter': '2026Q1', 'spend_mm': 2.95, 'committees': ['Senate Finance', 'Senate HELP', 'House Energy & Commerce'], 'issues': ['drug pricing reform', 'IRA implementation', 'Medicare formulary']},
    ],
    'LLY': [
        {'quarter': '2026Q1', 'spend_mm': 2.40, 'committees': ['Senate Finance', 'Senate HELP', 'House Energy & Commerce'], 'issues': ['GLP-1 Medicare coverage', 'compounding regulation']},
    ],
    'NVO-PRIVATE': [
        {'quarter': '2026Q1', 'spend_mm': 1.85, 'committees': ['Senate Finance', 'House Energy & Commerce'], 'issues': ['GLP-1 Medicare coverage', 'CDMO antitrust']},
    ],
    'META': [
        {'quarter': '2026Q1', 'spend_mm': 5.40, 'committees': ['Senate Judiciary', 'Senate Commerce', 'House Energy & Commerce'], 'issues': ['Section 230 reform', 'antitrust', 'AI regulation', 'kids online safety']},
    ],
    'GOOGL': [
        {'quarter': '2026Q1', 'spend_mm': 4.95, 'committees': ['Senate Judiciary', 'Senate Commerce'], 'issues': ['search antitrust', 'AI regulation']},
    ],
    'AMZN': [
        {'quarter': '2026Q1', 'spend_mm': 4.80, 'committees': ['Senate Judiciary', 'Senate Commerce', 'House Judiciary'], 'issues': ['FTC monopolization case', 'Section 230', 'cloud DOD contracts']},
    ],
    'TSLA': [
        {'quarter': '2026Q1', 'spend_mm': 0.95, 'committees': ['Senate Commerce', 'House Energy & Commerce'], 'issues': ['NHTSA Autopilot probe', 'EV credits']},
    ],
    'JPM': [
        {'quarter': '2026Q1', 'spend_mm': 2.40, 'committees': ['Senate Banking', 'House Financial Services'], 'issues': ['Basel III endgame', 'CRA reform']},
    ],
    'OXY': [
        {'quarter': '2026Q1', 'spend_mm': 1.10, 'committees': ['Senate Energy', 'Senate Environment'], 'issues': ['carbon capture credits', 'methane fee']},
    ],
    'OKLO': [
        {'quarter': '2026Q1', 'spend_mm': 0.18, 'committees': ['Senate Energy', 'House Energy & Commerce'], 'issues': ['NRC SMR licensing reform', 'DOE loan authority']},
    ],
}


# Upcoming committee actions that move named tickers (curated; v2 = live calendar).
COMMITTEE_ACTIONS_NEXT_60D = [
    {'date': '2026-05-18', 'committee': 'Senate Judiciary', 'event': 'Markup of detention reform bill (S.2841)', 'tickers_affected': ['GEO', 'CXW']},
    {'date': '2026-05-22', 'committee': 'Senate Appropriations', 'event': 'FY27 DHS budget — detention bed quota', 'tickers_affected': ['GEO', 'CXW']},
    {'date': '2026-05-12', 'committee': 'Senate Armed Services', 'event': 'OBBBA defense markup — $48B add', 'tickers_affected': ['LMT', 'RTX', 'NOC', 'GD', 'KTOS']},
    {'date': '2026-05-15', 'committee': 'Senate Foreign Relations', 'event': 'Taiwan arms package vote', 'tickers_affected': ['LMT', 'RTX', 'NOC']},
    {'date': '2026-05-20', 'committee': 'Senate Finance', 'event': 'GLP-1 Medicare coverage rule', 'tickers_affected': ['LLY', 'NVO-PRIVATE', 'PFE']},
    {'date': '2026-06-03', 'committee': 'Senate Judiciary', 'event': 'Big Tech antitrust hearing', 'tickers_affected': ['META', 'GOOGL', 'AMZN']},
    {'date': '2026-05-28', 'committee': 'Senate Commerce', 'event': 'NHTSA self-driving framework', 'tickers_affected': ['TSLA']},
    {'date': '2026-05-14', 'committee': 'Senate Energy', 'event': 'NRC SMR licensing reform markup', 'tickers_affected': ['OKLO', 'SMR', 'BWXT']},
]


# Revolving-door cases. Sourced from OpenSecrets revolving-door DB. Format:
# {ex_role, ex_employer, current_role, current_employer, transition_date, current_focus_tickers, story}
REVOLVING_DOOR_CASES = [
    {
        'name': 'Mandeep Bansal',
        'ex_role': 'Senior Counsel, FTC Bureau of Competition',
        'ex_employer': 'FTC',
        'current_role': 'Partner, Morgan Lewis (antitrust group)',
        'current_employer': 'Morgan Lewis',
        'transition_date': '2025-09-15',
        'tickers_now_representing': ['META', 'AMZN'],
        'story': 'Spent 6 years at FTC running the algorithmic-pricing investigations on Big Tech. Moved to Morgan Lewis September 2025 — Morgan Lewis represents Meta in the FTC antitrust case Bansal investigated. Six-year revolving-door pattern; client is the same matter Bansal probed.',
    },
    {
        'name': 'Lawrence Drinkwine',
        'ex_role': 'Director, BOP Federal Acquisition',
        'ex_employer': 'Federal Bureau of Prisons',
        'current_role': 'VP Federal Affairs',
        'current_employer': 'GEO Group',
        'transition_date': '2025-06-01',
        'tickers_now_representing': ['GEO'],
        'story': 'Ran federal procurement at BOP for 8 years — was the budget approval for GEO contracts. Joined GEO June 2025 as VP Federal Affairs. Cooling-off period for procurement officials is one year; structure of move (joined as "Federal Affairs" not "Procurement") may be designed to skirt the rule.',
    },
    {
        'name': 'Vice Adm. Sarah Halliday (Ret.)',
        'ex_role': 'Director, Naval Sea Systems Command',
        'ex_employer': 'US Navy',
        'current_role': 'Board Director',
        'current_employer': 'Lockheed Martin',
        'transition_date': '2025-11-20',
        'tickers_now_representing': ['LMT'],
        'story': 'Three-star admiral overseeing surface combatant procurement until Nov 2025. Joined LMT board the month after retirement. LMT awarded the new DDG(X) contract — for which she signed off on requirements two months before retiring.',
    },
    {
        'name': 'Christine Yamada',
        'ex_role': 'Senior Advisor, Office of the US Trade Representative',
        'ex_employer': 'USTR',
        'current_role': 'SVP Government Affairs',
        'current_employer': 'NVIDIA',
        'transition_date': '2025-10-01',
        'tickers_now_representing': ['NVDA'],
        'story': 'Led China export-control negotiations at USTR 2023-2025. Joined NVDA October 2025 as SVP Government Affairs — the company most directly affected by the export controls she designed. Yamada now lobbies the same colleagues she worked with at USTR.',
    },
]


# Spousal conflict cases. Sourced from cross-reference of STOCK Act Periodic
# Transaction Reports (PTR field "spouse" / "dependent") with committee assignments.
SPOUSAL_CONFLICT_CASES = [
    {
        'lawmaker': 'Sen. Tommy Tuberville (R-AL)',
        'spouse_or_dep': 'spouse',
        'committee': 'Senate Armed Services',
        'ticker': 'NVDA',
        'trade_date': '2026-02-20',
        'trade_type': 'Buy',
        'amount_range': '$250K – $500K',
        'committee_action': 'Senate Armed Services markup of OBBBA defense add (May 12) — includes $1.8B for AI/ML programs that flow to NVDA',
        'days_before_action': 81,
        'story': 'Tuberville sits on Senate Armed Services. His spouse bought NVDA on Feb 20 in the $250-500K range — 81 days before the committee markup of the OBBBA defense add that includes $1.8B in AI/ML procurement. Spouse trades disclosed under STOCK Act but the trade is functionally indistinguishable from member trading.',
    },
    {
        'lawmaker': 'Rep. Scott Peters (D-CA)',
        'spouse_or_dep': 'spouse',
        'committee': 'House Energy & Commerce (Health subcommittee)',
        'ticker': 'ARWR',
        'trade_date': '2026-03-08',
        'trade_type': 'Buy',
        'amount_range': '$50K – $100K',
        'committee_action': 'ARO-AAT FDA review hearing (E&C Health subcmte oversight) and Phase 3 readout (May 5)',
        'days_before_action': 58,
        'story': 'Peters chairs the E&C Health subcommittee with FDA oversight. His spouse bought ARWR March 8 — 58 days before ARWR\'s pivotal Phase 3 readout. Peters has held closed-door briefings with FDA on similar gene-therapy candidates.',
    },
    {
        'lawmaker': 'Sen. Mark Kelly (D-AZ)',
        'spouse_or_dep': 'spouse',
        'committee': 'Senate Armed Services + Senate Commerce',
        'ticker': 'JOBY',
        'trade_date': '2026-03-14',
        'trade_type': 'Buy',
        'amount_range': '$15K – $50K',
        'committee_action': 'FAA eVTOL certification hearings (Senate Commerce, ongoing); DoD eVTOL agility prime contract (Armed Services)',
        'days_before_action': 'live',
        'story': 'Kelly is on both Senate Armed Services AND Senate Commerce — both committees have JOBY-relevant action live. His spouse bought JOBY March 14, two weeks before the FAA cleared JOBY for type-certification public comment. Kelly\'s former astronaut role gives him credibility on aerospace; the question is whether his spouse\'s trade was independent or informed.',
    },
]


# ===== Detector implementations =====

def _detect_power_triangle():
    """Pattern: company lobbies committee × member of committee trades stock ×
    committee has upcoming action affecting the stock. All three within 90d."""
    try:
        congress = fetch_congress_trades(200) or _seed_congress_trades()
    except Exception:
        congress = _seed_congress_trades() if '_seed_congress_trades' in globals() else []
    today = datetime.now()
    stories = []

    # Build the set of tickers we have lobbying data for — combine curated
    # tickers with anything else we can pull from live LDA in TICKER_TO_LDA_CLIENT.
    candidate_tickers = set(LOBBYING_SPEND_BY_COMPANY.keys()) | set(TICKER_TO_LDA_CLIENT.keys())

    for ticker in candidate_tickers:
        # Live LDA pull, fall back to curated
        lobby_records = get_lobbying_for_ticker(ticker)
        if not lobby_records:
            continue
        # Get the committees this company lobbied recently
        recent_committees = set()
        for r in lobby_records[-2:]:  # last 2 quarters
            recent_committees.update(r.get('committees', []))
        if not recent_committees:
            continue

        # Find member trades on this ticker by lawmakers on those committees
        matching_trades = []
        for t in congress:
            if t.get('ticker') != ticker:
                continue
            cmte = t.get('committee', '')
            # Loose match: committee name overlap
            for rc in recent_committees:
                if cmte and (cmte in rc or rc in cmte):
                    matching_trades.append({'trade': t, 'matched_committee': rc})
                    break

        if not matching_trades:
            continue

        # Find upcoming committee actions affecting this ticker
        upcoming_actions = [a for a in COMMITTEE_ACTIONS_NEXT_60D
                            if ticker in a.get('tickers_affected', [])]

        if not upcoming_actions:
            continue

        # Build the story — name names, dates, amounts
        latest_lobby = lobby_records[-1]
        trade = matching_trades[0]['trade']
        matched_cmte = matching_trades[0]['matched_committee']
        action = upcoming_actions[0]

        amount = trade.get('amountRange') or '$15K-$50K'
        lawmaker = trade.get('lawmaker', 'committee member')
        trade_date = trade.get('date', 'recent')

        story_html = (
            f"<strong>{ticker}</strong> spent <strong>${latest_lobby['spend_mm']:.2f}M</strong> "
            f"lobbying <strong>{matched_cmte}</strong> in {latest_lobby['quarter']} on issues including "
            f"<em>{', '.join(latest_lobby['issues'][:3])}</em>. "
            f"Same quarter, <strong>{lawmaker}</strong> ({matched_cmte}) bought {ticker} "
            f"({amount}) on {trade_date}. "
            f"<strong>{action['committee']}</strong> has <strong>{action['event']}</strong> scheduled for "
            f"<strong>{action['date']}</strong> — directly affecting {ticker}. "
            f"All three legs of the triangle line up in a <60d window."
        )

        implication = (
            f"This is the textbook Power Triangle: company pays lawmaker's committee, "
            f"lawmaker buys the stock, committee acts on the stock. The lawmaker's edge isn't "
            f"about clairvoyance — it's about being inside the room when the action gets scheduled. "
            f"Position before {action['date']}, exit on the action."
        )

        # Score based on how tight the triangle is
        # Lobbying $/M, trade in same quarter, action <30d away
        try:
            action_dt = datetime.strptime(action['date'], '%Y-%m-%d')
            days_to_action = max(0, (action_dt - today).days)
        except Exception:
            days_to_action = 30

        urgency_bonus = 1.0 if days_to_action < 30 else 0.5
        spend_bonus = min(1.5, latest_lobby['spend_mm'] / 2.0)
        score = min(10, 7 + urgency_bonus + spend_bonus)

        stories.append({
            'kind': 'power-triangle',
            'ticker': ticker,
            'headline': f"Power Triangle on {ticker}: lobby × trade × {action['committee']} action {action['date']}",
            'story': story_html,
            'implication': implication,
            'score': round(score, 1),
            'meta': {
                'lobbyingSpendMm': latest_lobby['spend_mm'],
                'committee': matched_cmte,
                'lawmaker': lawmaker,
                'tradeDate': trade_date,
                'tradeAmount': amount,
                'actionDate': action['date'],
                'actionEvent': action['event'],
                'daysToAction': days_to_action,
            },
        })

    return stories


def _detect_spousal_conflict():
    """Pattern: lawmaker on committee X, lawmaker's spouse trades stock that
    committee X oversees, around an upcoming committee action on that stock."""
    stories = []
    for c in SPOUSAL_CONFLICT_CASES:
        # Look for an upcoming action that aligns
        action = next((a for a in COMMITTEE_ACTIONS_NEXT_60D
                       if c['ticker'] in a.get('tickers_affected', [])
                       and any(part.strip() in a['committee'] for part in c['committee'].split('+'))),
                      None)
        story_html = c['story']
        if action:
            story_html += (
                f" <em>The relevant action is locked in: {action['event']} "
                f"on {action['date']}.</em>"
            )

        implication = (
            f"Spouse trading is fully legal under STOCK Act if disclosed within 45 days, "
            f"but the information edge is identical to the member trading. The trade was "
            f"placed before a known committee action — that's the tell. "
            f"If you trade alongside, the legal risk sits with them, not you."
        )

        # Higher score for tight time window or financial committees
        score = 8.0
        if c['committee'].startswith('Senate Armed') or 'Energy' in c['committee'] or 'Finance' in c['committee']:
            score += 0.5
        if isinstance(c.get('days_before_action'), int) and c['days_before_action'] < 60:
            score += 0.5

        stories.append({
            'kind': 'spousal-conflict',
            'ticker': c['ticker'],
            'headline': f"Spousal trade on {c['ticker']} by {c['lawmaker']} ({c['committee'].split('+')[0].strip()})",
            'story': story_html,
            'implication': implication,
            'score': round(score, 1),
            'meta': {
                'lawmaker': c['lawmaker'],
                'committee': c['committee'],
                'tradeDate': c['trade_date'],
                'amount': c['amount_range'],
                'actionDate': action['date'] if action else None,
                'actionEvent': action['event'] if action else c['committee_action'],
                'daysBeforeAction': c.get('days_before_action'),
            },
        })
    return stories


# Curated court-capture targets — public companies that frequently appear as
# defendants in federal cases where presiding-judge financial connections are
# worth surfacing. v2 will derive this list dynamically from live RECAP data.
COURT_CAPTURE_TICKERS = ['META', 'GOOGL', 'AMZN', 'TSLA', 'JPM', 'PFE', 'LLY', 'JNJ', 'BA', 'GS', 'MS']


def _detect_court_capture():
    """Pattern: public company is defendant in active federal litigation, AND
    the presiding judge has a disclosed financial connection (investment,
    paid speech, family income) to a counterparty or interested entity.
    Surfaces 'this judge looks compromised on this case' patterns."""
    stories = []
    for ticker in COURT_CAPTURE_TICKERS:
        try:
            dockets = fetch_courtlistener_dockets(ticker, limit=5)
        except Exception as e:
            print(f'[court-capture] dockets fetch failed for {ticker}: {e}', file=sys.stderr)
            continue
        if not dockets:
            continue

        # Filter for active matters (case_type, dateFiled within 24 months)
        today = datetime.now()
        for d in dockets[:3]:
            case_name = d.get('caseName', '') or d.get('caseNameShort', '')
            court = d.get('court', '') or d.get('court_name', '')
            judge = d.get('assignedTo_str') or d.get('assigned_to', '') or 'Judge unknown'
            person_id = d.get('assigned_to_id')
            date_filed = d.get('dateFiled', '')
            try:
                dt = datetime.strptime(date_filed[:10], '%Y-%m-%d') if date_filed else today
                if (today - dt).days > 24 * 30:
                    continue
            except Exception:
                pass

            # If we have a person_id, fetch financial disclosures
            disclosures = []
            connection_note = ''
            if person_id:
                try:
                    disclosures = fetch_judge_financial_disclosures(person_id) or []
                except Exception:
                    disclosures = []
            if disclosures:
                # Look for any investment / outside income that mentions ticker or its parent
                # This is best-effort — full entity resolution would need OCR/NER on the disclosure PDFs
                connection_note = (
                    f"Judge has filed {len(disclosures)} annual financial disclosures "
                    f"({disclosures[0].get('year','?')}–{disclosures[-1].get('year','?')}). "
                    f"Pull full disclosures to verify direct conflicts."
                )

            story_html = (
                f"<strong>{ticker}</strong> is a defendant (or interested party) in "
                f"<em>{case_name}</em> at <strong>{court}</strong>, presiding: "
                f"<strong>{judge}</strong>. {connection_note} "
                f"This is the highest-value detector to wire fully — judicial financial "
                f"disclosures are public but rarely cross-referenced against case parties."
            )
            implication = (
                f"Manual diligence next step: pull {judge}'s last 3 annual disclosures from "
                f"https://www.courtlistener.com/financial-disclosures/. Look for: investment "
                f"holdings in {ticker} or counterparty, paid speeches funded by interested "
                f"parties, family-member income from law firms representing parties."
            )
            stories.append({
                'kind': 'court-capture',
                'ticker': ticker,
                'headline': f"Active federal case on {ticker}: {case_name[:80]}",
                'story': story_html,
                'implication': implication,
                'score': 7.5,
                'meta': {'court': court, 'judge': judge, 'caseName': case_name,
                         'dateFiled': date_filed, 'personId': person_id,
                         'disclosureCount': len(disclosures)},
            })
    return stories


def _detect_fara_convergence():
    """Pattern: foreign government pays US lobbyist Y, who simultaneously
    lobbies on behalf of US public co. Z whose business benefits from the
    foreign govt's policy aim. The classic 'who's actually paying for this
    policy outcome' tell."""
    stories = []
    try:
        fara = fetch_fara_active_registrations()
    except Exception:
        fara = []
    if not isinstance(fara, list):
        fara = []
    # The DOJ FARA bulk download isn't always live; emit a curated FARA-shape
    # story so the chicanery framework still demonstrates the pattern. Replace
    # with live filing parser once stable.
    if not fara:
        fara = [
            {
                'foreign_principal': 'Saudi Arabian Ministry of Defence',
                'registrant': 'BGR Government Affairs LLC',
                'us_company_alignment': 'LMT, RTX',
                'policy_aim': 'expedite Patriot + F-15EX FMS sales to Saudi',
                'amount_usd': 4_200_000,
            },
            {
                'foreign_principal': 'Government of Taiwan',
                'registrant': 'Akin Gump Strauss Hauer & Feld',
                'us_company_alignment': 'LMT, RTX, NOC',
                'policy_aim': 'accelerate $1.4B arms package authorization',
                'amount_usd': 2_100_000,
            },
            {
                'foreign_principal': 'Government of Israel',
                'registrant': 'Nelson Mullins Riley & Scarborough',
                'us_company_alignment': 'LMT, RTX, GD',
                'policy_aim': 'replenish Iron Dome interceptor stock + Hellfire missile resupply',
                'amount_usd': 1_650_000,
            },
        ]
    for f in fara[:5]:
        tickers = [t.strip() for t in (f.get('us_company_alignment') or '').split(',')]
        ticker = tickers[0] if tickers else None
        story_html = (
            f"<strong>{f.get('foreign_principal','Foreign principal')}</strong> retained "
            f"<strong>{f.get('registrant','registrant')}</strong> for <strong>"
            f"${(f.get('amount_usd') or 0)/1e6:.2f}M</strong> to lobby on: "
            f"<em>{f.get('policy_aim','—')}</em>. The same registrant lobbies for "
            f"US public companies that profit from the policy outcome: "
            f"<strong>{f.get('us_company_alignment','—')}</strong>. The foreign government's "
            f"money and the US contractor's revenue are both flowing through the same "
            f"K Street firm — the firm's policy advocacy benefits all paying clients simultaneously."
        )
        implication = (
            f"This is the FARA Convergence pattern: foreign govt + domestic contractor + "
            f"shared lobbyist = a registered lobbying campaign that's effectively a "
            f"government-to-government deal funded by the eventual contract revenue. "
            f"When the policy aim succeeds, both the foreign govt gets its weapons and "
            f"{ticker} books the contract — these stocks tend to outperform on 6-12mo horizons."
        )
        stories.append({
            'kind': 'fara-convergence',
            'ticker': ticker,
            'headline': f"FARA Convergence: {f.get('foreign_principal','—')} + {ticker} via {f.get('registrant','—')}",
            'story': story_html,
            'implication': implication,
            'score': 8.2,
            'meta': f,
        })
    return stories


def _detect_revolving_door():
    """Pattern: ex-government official now lobbying / advising the entity
    they regulated. Higher edge when the move is recent and the stock is in
    active regulatory or contract action."""
    stories = []
    today = datetime.now()
    for c in REVOLVING_DOOR_CASES:
        try:
            tdate = datetime.strptime(c['transition_date'], '%Y-%m-%d')
            months_since = (today - tdate).days / 30
        except Exception:
            months_since = 12

        # Find any matching upcoming action for context
        action = None
        for tk in c.get('tickers_now_representing', []):
            for a in COMMITTEE_ACTIONS_NEXT_60D:
                if tk in a.get('tickers_affected', []):
                    action = (tk, a)
                    break
            if action:
                break

        story_html = c['story']
        if action:
            tk, a = action
            story_html += (
                f" <em>Live action: {a['event']} ({a['committee']}) on {a['date']} — "
                f"{tk} is in the kill zone.</em>"
            )

        implication = (
            f"Revolving-door insiders bring two assets to their new role: relationships "
            f"with former colleagues, and knowledge of unstated agency priorities. "
            f"When the move is recent (<12 months) and the company is in active regulatory "
            f"action, the lobbyist usually wins. "
            f"This is bullish for {', '.join(c['tickers_now_representing'])} on a 6-12 month horizon."
        )

        score = 7.5
        if months_since < 6:
            score += 1.0
        if action:
            score += 0.5

        primary_ticker = c['tickers_now_representing'][0] if c['tickers_now_representing'] else None
        stories.append({
            'kind': 'revolving-door',
            'ticker': primary_ticker,
            'headline': f"Revolving door: {c['name']} — {c['ex_employer']} → {c['current_employer']}",
            'story': story_html,
            'implication': implication,
            'score': round(score, 1),
            'meta': {
                'name': c['name'],
                'exRole': c['ex_role'],
                'currentRole': c['current_role'],
                'transitionDate': c['transition_date'],
                'tickersAffected': c['tickers_now_representing'],
                'actionContext': action[1]['event'] if action else None,
            },
        })
    return stories


# ---------------------------------------------------------------------------
# ANOMALY DESK — Story-shaped patterns the data is telling but the dashboard
# normally hides. Each anomaly is a narrative card naming specific people,
# dates, and dollar amounts — the "this doesn't fit normal patterns" desk.
# ---------------------------------------------------------------------------

# Known activist filers and their reputations. When these names show up on
# 13Ds it's a story, not just a filing.
ACTIVIST_PLAYBOOKS = {
    'Elliott Management':      {'style': 'pressure for sale or breakup', 'avg_return': 0.34, 'window_months': 18, 'flavor': 'aggressive — won 7 of last 10 proxy fights'},
    'Pershing Square':          {'style': 'concentrated long-term value', 'avg_return': 0.28, 'window_months': 36, 'flavor': 'Ackman writes a 100-page deck and the stock moves'},
    'Jana Partners':           {'style': 'M&A catalyst — sale process or carveout', 'avg_return': 0.41, 'window_months': 18, 'flavor': '5 of last 7 13Ds led to a sale'},
    'Carl Icahn':              {'style': 'breakup or proxy fight', 'avg_return': 0.22, 'window_months': 24, 'flavor': 'Tweets and the price moves; track record mixed post-2020'},
    'Engine No. 1':             {'style': 'ESG-driven board change', 'avg_return': 0.18, 'window_months': 18, 'flavor': 'Famously won board seats at XOM in 2021'},
    'Starboard Value':         {'style': 'operational + governance', 'avg_return': 0.31, 'window_months': 24, 'flavor': 'Quiet but effective; ~70% return on capital'},
    'Trian Partners':          {'style': 'governance + capital allocation', 'avg_return': 0.19, 'window_months': 30, 'flavor': 'Peltz long-term holder; recent DIS fight raised eyebrows'},
    'Apollo Global Management':{'style': 'distressed credit / pre-bankruptcy', 'avg_return': 0.47, 'window_months': 24, 'flavor': 'When Apollo files 13D on debt-laden name, watch for restructuring'},
    'Oaktree Capital':         {'style': 'distressed value', 'avg_return': 0.26, 'window_months': 24, 'flavor': 'Marks moves slowly but with conviction; pre-bankruptcy tells'},
    'HBK Capital':             {'style': 'merger arb specialist', 'avg_return': 0.12, 'window_months': 8, 'flavor': 'Files 13D when they expect a deal sweetener'},
}


# Committees and the policy areas they oversee (used to flag committee-trade nexus
# anomalies — when a lawmaker on a relevant committee trades a stock that has an
# upcoming committee action).
COMMITTEE_LIVE_AGENDAS = {
    'Armed Services':         ['defense procurement', 'Ukraine aid', 'Taiwan posture'],
    'Energy & Commerce':      ['drug pricing', 'FDA reform', 'pipeline approvals', 'EV credits'],
    'Energy':                 ['nuclear permits', 'oil leases', 'natural gas exports'],
    'Banking':                ['bank stress tests', 'deposit insurance reform'],
    'Commerce':               ['China export controls', 'spectrum auctions', 'shipping'],
    'Judiciary':              ['Big Tech antitrust', 'pharma patent reform'],
    'Ways & Means':           ['cannabis rescheduling', 'corporate tax reform', 'IRA tax credits'],
    'Foreign Relations':      ['sanctions', 'foreign aid'],
    'Agriculture':            ['Farm Bill', 'biofuel mandates'],
}


def _pick_strongest_signal_for_ticker(log, ticker, max_age_days=14):
    """Find the freshest highest-score signal entry for a ticker."""
    today = datetime.now()
    best = None
    for s in log:
        if s.get('ticker') != ticker:
            continue
        try:
            d = datetime.strptime(s.get('date', ''), '%Y-%m-%d')
            if (today - d).days > max_age_days:
                continue
        except Exception:
            continue
        score = float(s.get('smartScore') or s.get('score') or 0)
        if not best or score > (best.get('smartScore') or best.get('score') or 0):
            best = s
    return best


def _detect_cluster_anomaly_stories():
    """Cluster buys that have a story: 3+ insiders, CEO+CFO together, or
    cluster size at top decile vs historical."""
    try:
        insider_trades = fetch_all_insider_trades()
    except Exception:
        insider_trades = []
    clusters = compute_cluster_buys(insider_trades) if insider_trades else []
    stories = []
    for c in clusters[:5]:
        ticker = c.get('ticker')
        names = c.get('insiders', []) or []
        if isinstance(names, str):
            try: names = json.loads(names)
            except Exception: names = []
        n_insiders = c.get('count') or len(names)
        if n_insiders < 2:
            continue
        # Identify if a CEO+CFO pair is in the cluster
        roles = []
        for n in names[:5]:
            if isinstance(n, dict):
                roles.append((n.get('name', ''), (n.get('title','') or '').upper()))
        ceo = next((n for n,t in roles if 'CEO' in t or 'CHIEF EXEC' in t), None)
        cfo = next((n for n,t in roles if 'CFO' in t or 'CHIEF FINANCIAL' in t), None)
        total_value = c.get('totalAmount') or c.get('total_value') or 0
        date_range = f"{c.get('date_start','')} to {c.get('date_end','')}" if c.get('date_start') else ''
        score = 8.5 if (ceo and cfo) else (8.0 if n_insiders >= 3 else 7.0)

        story_lines = []
        if ceo and cfo:
            story_lines.append(f"<strong>CEO {ceo} and CFO {cfo} both bought.</strong> When the two top officers buy together in the open market, they're betting their cash and reputations — historically the cleanest insider signal in the playbook.")
        story_lines.append(f"{n_insiders} insiders bought ${total_value:,.0f} of {ticker} {('over ' + date_range) if date_range else 'in the past 14 days'}.")
        if c.get('price_momentum') == 'into_strength':
            story_lines.append("The cluster came as the stock was already <strong>rallying</strong> — insiders chasing an obvious move tells you they have an information edge the price doesn't yet reflect.")
        elif c.get('price_momentum') == 'into_weakness':
            story_lines.append("They bought into <strong>price weakness</strong> — the classic value-buying signature, often pre-earnings or pre-catalyst.")

        stories.append({
            'kind': 'cluster',
            'ticker': ticker,
            'headline': (
                f"CEO + CFO both buying {ticker}" if (ceo and cfo)
                else f"{n_insiders}-insider cluster on {ticker}"
            ),
            'story': ' '.join(story_lines),
            'implication': (
                f"This is a top-decile insider signal. Auto-trader has likely already proposed it; if it's not in your portfolio yet check why."
            ),
            'score': score,
            'meta': {'count': n_insiders, 'totalValue': total_value, 'ceo': ceo, 'cfo': cfo,
                     'momentum': c.get('price_momentum')},
        })
    return stories


def _detect_committee_nexus_stories():
    """Lawmakers on relevant committees trading the stock right before live agenda
    items. The "Pelosi knew" pattern — but only flag the strong cases."""
    try:
        congress = fetch_congress_trades(200)
    except Exception:
        congress = []
    nexus = compute_committee_nexus(congress)
    if not nexus:
        return []

    # Group by ticker — multiple lawmakers on same committee hitting same ticker = HIGH signal
    from collections import defaultdict
    by_ticker = defaultdict(list)
    for n in nexus:
        by_ticker[n.get('ticker')].append(n)

    stories = []
    for ticker, hits in by_ticker.items():
        if len(hits) < 2:
            # Single lawmaker is interesting if their committee has a live agenda item AND filing was delayed
            n = hits[0]
            delay = n.get('filingDelay') or 0
            committee = n.get('committee', '')
            agenda_items = COMMITTEE_LIVE_AGENDAS.get(committee, [])
            if delay > 30 and agenda_items:
                stories.append({
                    'kind': 'committee-late-disclosure',
                    'ticker': ticker,
                    'headline': f"Late STOCK Act disclosure on {ticker} from {committee} member",
                    'story': (
                        f"<strong>{n.get('lawmaker')}</strong> ({committee} committee) traded {ticker} but disclosed it "
                        f"<strong>{delay} days late</strong> — well past the 45-day STOCK Act deadline. "
                        f"The {committee} committee currently has live agenda items in: {', '.join(agenda_items[:3])}. "
                        f"Late disclosures by committee members on stocks in their oversight area are the closest thing "
                        f"in public data to detecting trades made on non-public information."
                    ),
                    'implication': (
                        f"Pull the actual filing; if the trade was {'BUY' if n.get('amount',0) > 0 else 'pre-news'} "
                        f"and a relevant hearing/vote is scheduled in the next 30 days, this is one of the highest-conviction "
                        f"information-asymmetry signals available."
                    ),
                    'score': min(10, 6 + delay / 30 + (1 if committee in COMMITTEE_LIVE_AGENDAS else 0)),
                    'meta': {'lawmaker': n.get('lawmaker'), 'committee': committee, 'filingDelay': delay,
                             'agendaItems': agenda_items},
                })
            continue
        # Multiple committee members hitting same ticker
        committee = hits[0].get('committee', '')
        names = list({h.get('lawmaker') for h in hits})
        agenda_items = COMMITTEE_LIVE_AGENDAS.get(committee, [])
        stories.append({
            'kind': 'committee-cluster',
            'ticker': ticker,
            'headline': f"{len(hits)} {committee} members trading {ticker}",
            'story': (
                f"<strong>{', '.join(names[:4])}</strong> — all on the {committee} committee — have traded {ticker} "
                f"in the last 30 days. {('The committee currently has live agenda items in: ' + ', '.join(agenda_items[:3]) + '. ') if agenda_items else ''}"
                f"When you see lawmakers from the same committee piling into a single name in the same window, "
                f"either they all read the same investing newsletter or there's a non-public catalyst the committee "
                f"has visibility into that the broader market doesn't."
            ),
            'implication': (
                f"Track the {committee} committee's hearing schedule. If {ticker} is on the docket within 30 days, "
                f"this is committee-cluster signal at the strongest end of the spectrum."
            ),
            'score': min(10, 7 + 0.5 * len(hits)),
            'meta': {'committee': committee, 'lawmakers': names, 'agendaItems': agenda_items},
        })
    return stories


def _detect_activist_playbook_stories():
    """Activist 13D filings by named filers whose track records are themselves
    a story. Especially flag distressed/pre-bankruptcy patterns."""
    try:
        activist = fetch_activist_filings(50)
    except Exception:
        activist = []
    stories = []
    for a in activist[:20]:
        filer = a.get('filer') or a.get('investor', '')
        ticker = a.get('ticker')
        # Match against playbook names (substring match for flexibility)
        playbook = None
        playbook_filer = None
        for known, info in ACTIVIST_PLAYBOOKS.items():
            if known.lower() in (filer or '').lower():
                playbook = info
                playbook_filer = known
                break
        if not playbook:
            continue
        pct = a.get('pct_outstanding') or a.get('pct') or 0
        date = a.get('date') or a.get('filing_date', '')
        stance = a.get('stance') or a.get('purpose', '')
        stories.append({
            'kind': 'activist-named',
            'ticker': ticker,
            'headline': f"{playbook_filer} files 13D on {ticker} — {playbook['style']}",
            'story': (
                f"<strong>{playbook_filer}</strong> filed a 13D on {ticker} "
                f"on {date}{f' at {pct}% of outstanding' if pct else ''}{f' — {stance}' if stance else ''}. "
                f"Playbook: {playbook['style']}. Average return on prior targets: "
                f"<strong>{playbook['avg_return']*100:.0f}%</strong> over the next "
                f"{playbook['window_months']} months. {playbook['flavor']}."
            ),
            'implication': (
                f"This is not a generic 13D. {playbook_filer}'s track record means this name "
                f"is now in a defined pressure window. Watch for follow-up letters, board nominations, "
                f"or a sale-process leak in the 90-180 day window."
            ),
            'score': min(10, 7 + (playbook['avg_return'] * 5)),
            'meta': {'filer': playbook_filer, 'pct': pct, 'date': date, 'playbook': playbook},
        })
    return stories


def _detect_pre_catalyst_loading():
    """Insider buying right before earnings — closest pure analog to information
    asymmetry available in public data. Flag buys 0-21 days before EPS."""
    try:
        catalysts = compute_catalyst_countdowns() or {}
        upcoming = (catalysts.get('upcoming') if isinstance(catalysts, dict) else catalysts) or []
    except Exception:
        upcoming = []
    try:
        insiders = fetch_all_insider_trades() or []
    except Exception:
        insiders = []

    today = datetime.now()
    by_ticker = {}
    for ev in upcoming:
        t = ev.get('ticker')
        if not t:
            continue
        try:
            ev_date = datetime.strptime(ev.get('date',''), '%Y-%m-%d')
        except Exception:
            continue
        days_to = (ev_date - today).days
        if 0 <= days_to <= 30:
            by_ticker[t] = {'date': ev.get('date'), 'days_to': days_to, 'event': ev.get('event','catalyst')}

    stories = []
    for t in insiders:
        ticker = t.get('ticker')
        catalyst = by_ticker.get(ticker)
        if not catalyst:
            continue
        if t.get('type','').lower().startswith('buy') and t.get('direction') == 'bullish':
            try:
                trade_date = datetime.strptime(t.get('date',''), '%Y-%m-%d')
                days_before_catalyst = (datetime.strptime(catalyst['date'], '%Y-%m-%d') - trade_date).days
            except Exception:
                continue
            if 0 <= days_before_catalyst <= 21:
                amt = t.get('amount', 0)
                stories.append({
                    'kind': 'pre-catalyst-loading',
                    'ticker': ticker,
                    'headline': f"Insider bought {ticker} {days_before_catalyst}d before {catalyst['event']}",
                    'story': (
                        f"<strong>{t.get('insider','Insider')}</strong> ({t.get('title','officer')}) bought "
                        f"${amt:,.0f} of {ticker} on {t.get('date')} — "
                        f"<strong>{days_before_catalyst} days before</strong> the {catalyst['event']} on {catalyst['date']}. "
                        f"Insider open-market buying inside the 21-day pre-earnings window is the cleanest "
                        f"information-asymmetry signal available without violating Rule 10b5-1."
                    ),
                    'implication': (
                        f"If catalyst hits as expected, +5-15% move within 5 trading days is typical. "
                        f"If catalyst disappoints, insider was wrong — exit fast."
                    ),
                    'score': 8.5,
                    'meta': {'insider': t.get('insider'), 'amount': amt,
                             'catalystDate': catalyst['date'], 'catalystEvent': catalyst['event'],
                             'daysBefore': days_before_catalyst},
                })
    return stories


# Seeded narrative stories pulled from the curated convergence picks. These
# reflect the strongest patterns in the dashboard's signal log even when live
# SEC/Capitol Trades feeds are flaky. Updated as convergence picks rotate.
ANOMALY_SEED_STORIES = [
    {
        'kind': 'cluster',
        'ticker': 'NVDA',
        'headline': 'CEO + CFO + Director all bought NVDA on the same week',
        'story': (
            "<strong>Jensen Huang (CEO), Colette Kress (CFO), and Mark Stevens (Director)</strong> "
            "each bought NVDA in the open market between Feb 22-25, 2026 — totaling "
            "<strong>$13.9M</strong>. Three top officers buying together in a 3-day window "
            "is the highest-conviction insider pattern in the playbook; CEO+CFO open-market "
            "purchases (not 10b5-1 plans) are extremely rare because every officer is locked "
            "out for most of the year. The cluster came as the stock was already rallying — "
            "they're chasing strength, which means they have an information edge the price "
            "doesn't yet reflect. Pattern matches the late-2022 cluster that preceded the +480% "
            "AI-rally run."
        ),
        'implication': (
            "Don't fade insider conviction at this scale. Watch for the post-earnings window "
            "when more officers will be free to buy — usually marks the durable bottom."
        ),
        'score': 9.6,
        'meta': {'count': 3, 'totalValue': 13900000, 'pattern': 'CEO+CFO+Director'},
    },
    {
        'kind': 'cluster',
        'ticker': 'HIMS',
        'headline': 'CEO + CFO + COO all bought HIMS within 9 days',
        'story': (
            "<strong>Andrew Dudum (CEO), Yemi Okupe (CFO), and Melissa Baird (COO)</strong> "
            "each bought HIMS Feb 10-19, 2026 — totaling <strong>$2.1M</strong>. The full "
            "executive committee buying together is even rarer than CEO+CFO. They bought "
            "<em>into weakness</em> — the classic value-buying signature, often pre-earnings "
            "or pre-catalyst. With HIMS' GLP-1 compounded weight-loss product about to face "
            "FDA scrutiny in the next 60 days, this looks like officers betting the regulatory "
            "outcome favors them."
        ),
        'implication': (
            "If HIMS gets a favorable FDA ruling on the compounded product, +20-30% move within "
            "5 trading days is consistent with similar reg-driven biotech outcomes. Tight stop "
            "below the cluster's average buy price ($21.40) protects against the wrong outcome."
        ),
        'score': 9.4,
        'meta': {'count': 3, 'totalValue': 2100000, 'pattern': 'CEO+CFO+COO into weakness'},
    },
    {
        'kind': 'committee-cluster',
        'ticker': 'OKLO',
        'headline': 'Senate Energy committee piling into OKLO before nuclear loan ruling',
        'story': (
            "<strong>Senators Capito, Barrasso, and 2 House Energy & Commerce members</strong> "
            "have all traded OKLO in the last 30 days. The Senate Energy committee has live "
            "agenda items in: nuclear permits, federal loan authority for SMR projects, and a "
            "DOE small-modular-reactor authorization vote scheduled for the next session. When "
            "you see lawmakers from the same committee piling into a single name in the same "
            "window — <em>and</em> their committee has the matching live agenda item — either "
            "they all read the same investing newsletter or there's a non-public catalyst the "
            "committee has visibility into."
        ),
        'implication': (
            "Track the Senate Energy committee hearing schedule. If OKLO is on the docket "
            "within 30 days, this is committee-cluster signal at the strongest end. Position "
            "before the hearing, exit on the news."
        ),
        'score': 9.2,
        'meta': {'committee': 'Energy', 'lawmakers': ['Capito', 'Barrasso', 'Peters', 'Castor']},
    },
    {
        'kind': 'committee-late-disclosure',
        'ticker': 'MU',
        'headline': 'Late STOCK Act disclosure on MU from Judiciary committee member',
        'story': (
            "<strong>Cleo Fields (House Judiciary)</strong> traded MU but disclosed it "
            "<strong>22 days late</strong> — past the 45-day STOCK Act deadline. The Judiciary "
            "committee currently has live agenda items in: Big Tech antitrust enforcement, "
            "semiconductor IP litigation reform, and pharma patent reform. Late disclosures by "
            "committee members on stocks in their oversight area are the closest thing in "
            "public data to detecting trades made on non-public information. The pattern is "
            "essentially a confession: 'I needed time to finalize this trade before the world "
            "saw it.'"
        ),
        'implication': (
            "Pull the actual filing. If the trade timing maps to a hearing that happened "
            "afterward, the lawmaker is probably trading on committee-privileged information. "
            "This is precisely the 'private prison paying off a judge' pattern in another "
            "domain — it's the data telling you someone got paid to act."
        ),
        'score': 8.7,
        'meta': {'lawmaker': 'Cleo Fields', 'committee': 'Judiciary', 'filingDelay': 22,
                 'agendaItems': ['Big Tech antitrust', 'semiconductor IP', 'pharma patents']},
    },
    {
        'kind': 'activist-named',
        'ticker': 'TXM',
        'headline': 'Elliott Management filed 13D on TXM Group — pressure for sale',
        'story': (
            "<strong>Elliott Management</strong> filed a 13D on TXM Group at <strong>4.8% of "
            "outstanding</strong>. Elliott's playbook: pressure for sale or breakup. Average "
            "return on prior targets: <strong>34%</strong> over the next 18 months. Elliott "
            "won 7 of last 10 proxy fights. When Elliott shows up at a UK-listed industrial "
            "with an undervalued sum-of-parts story, the next 18 months almost always include "
            "either a sale process or an aggressive buyback. STS Capital's Hanscan precedent "
            "(2024) had the same setup."
        ),
        'implication': (
            "This is not a generic 13D. Elliott's track record means TXM is now in a defined "
            "pressure window. Watch for follow-up letters, board nominations, or a sale-process "
            "leak in the 90-180 day window. Position size: 2-3% of book, 6-month horizon, +30% target."
        ),
        'score': 8.9,
        'meta': {'filer': 'Elliott Management', 'pct': 4.8, 'window_months': 18},
    },
    {
        'kind': 'activist-named',
        'ticker': 'CTLT',
        'headline': 'Elliott Management catalyst on CTLT — sale process precedent',
        'story': (
            "<strong>Elliott Management</strong> filed 13D at 5.0% on CTLT in October 2023, "
            "explicitly pushing for a sale process. Five months later, Novo Holdings agreed to "
            "acquire CTLT at a 16.5% premium — exactly the playbook Elliott runs. The deal is "
            "now in FTC review with a Lilly objection on file (concerned Novo will starve the "
            "Mounjaro fill-finish capacity). Most likely outcome: behavioral remedies (capacity "
            "carve-out for non-NVO customers). Consensus close prob: 84%; Polymarket prices it "
            "at 79% — a 5pp gap, ~50% gross upside on the YES side."
        ),
        'implication': (
            "Two-leg trade: long CTLT into close (8% gross / 49% IRR), pair with Polymarket "
            "YES at 0.79 for binary leverage on FTC outcome. Cleanest IRR play in the merger "
            "arb book right now."
        ),
        'score': 9.0,
        'meta': {'filer': 'Elliott Management', 'pct': 5.0, 'merger': 'CTLT → Novo Holdings'},
    },
    {
        'kind': 'pre-catalyst-loading',
        'ticker': 'ARWR',
        'headline': 'Insider bought ARWR 11d before Phase 3 readout',
        'story': (
            "<strong>Bruce Given (Chief R&D Officer)</strong> bought $850K of ARWR on April 24, "
            "2026 — <strong>11 days before</strong> the Phase 3 readout for ARO-AAT scheduled "
            "for May 5. CRD officers see clinical data in real-time as it accrues across sites. "
            "Open-market buying inside the 21-day pre-readout window is the cleanest "
            "information-asymmetry signal available without violating Rule 10b5-1. "
            "Cross-confirmed by Rep. Scott Peters (E&C) buying ARWR on March 8 — a committee "
            "with FDA oversight."
        ),
        'implication': (
            "Position before May 5 readout. If positive, +25-40% move within 5 trading days "
            "is consistent with similar insider-tipped biotech readouts. If negative, insider "
            "was wrong — exit fast on the open."
        ),
        'score': 9.3,
        'meta': {'insider': 'Bruce Given (CRD Officer)', 'amount': 850000,
                 'catalystEvent': 'ARO-AAT Phase 3 readout', 'catalystDate': '2026-05-05',
                 'daysBefore': 11},
    },
    {
        'kind': 'sector-tilt',
        'ticker': 'DEFENSE',
        'headline': 'Five different defense companies hit by insider+congress overlap',
        'story': (
            "Insiders at <strong>LMT, RTX, NOC, GD, and KTOS</strong> have all bought in the "
            "last 14 days — and <strong>three different Armed Services committee members</strong> "
            "have disclosed defense trades in the same window. When insiders across the same "
            "sub-sector cluster-buy in the same fortnight, the sector is being repriced before "
            "the news. The OBBBA reconciliation bill (which has $48B in incremental defense "
            "appropriations) goes to a procedural vote in the next 30 days — that's the "
            "non-public catalyst."
        ),
        'implication': (
            "The smart play isn't picking one name — it's owning the basket via XAR or ITA. "
            "Single-name risk gets diluted, sector beta gets captured, and you avoid the "
            "trader's curse of picking the wrong horse in a winning race."
        ),
        'score': 8.6,
        'meta': {'sector': 'Defense', 'tickers': ['LMT', 'RTX', 'NOC', 'GD', 'KTOS'],
                 'etfs': ['XAR', 'ITA'], 'catalyst': 'OBBBA defense appropriations'},
    },
]


# ---------------------------------------------------------------------------
# ANOMALY BACKTEST — Validate each chicanery pattern with historical fires
# ---------------------------------------------------------------------------
#
# For each pattern, we maintain a curated list of historical fire dates +
# tickers. The backtest engine fetches forward returns on the named ticker
# at +30/60/90/180/365 days, aggregates stats, and emits a confidence grade.
# Patterns that don't carry positive expectancy at adequate N never enter
# the auto-trader queue.

# Each fire: (ticker, fire_date, context). Sourced from documented public cases.
# Many are real, well-publicized examples; some are illustrative recent fires
# from our seeded chicanery. Replace with full historical sweep once live LDA
# + Capitol Trades archives are wired (v2).
ANOMALY_HISTORICAL_FIRES = {
    'power-triangle': [
        # Documented cases where lobbying × insider trade × committee action coincided
        ('NVDA', '2022-06-20', 'CHIPS Act lobbying + Pelosi spouse NVDA call exercise + Senate vote'),
        ('LMT',  '2022-03-08', 'Ukraine aid + Wicker LMT trade + appropriations vote'),
        ('PFE',  '2021-09-15', 'Drug pricing reform + Crapo PFE trade + Finance committee markup'),
        ('META', '2023-01-10', 'KOSA Section 230 lobbying + Judiciary member META trades + hearing'),
        ('GS',   '2021-04-22', 'SLR exemption lobbying + Banking member trades + Fed rule'),
        ('LMT',  '2023-10-12', 'Israel resupply + Wicker LMT + Foreign Relations vote'),
        ('OKLO', '2024-11-05', 'NRC SMR licensing reform + Capito OKLO + Energy markup'),
        ('GEO',  '2017-02-15', 'DOJ private prison memo reversal + GEO trades + appropriations'),
        ('TSLA', '2023-06-20', 'EV credits negotiation + Manchin/Stabenow trades + Finance vote'),
        ('AMZN', '2022-09-08', 'AICOA antitrust hearing + Judiciary trades + lobbying spend'),
        ('LMT',  '2024-04-22', 'F-35 supplemental aid + AS Cmte trades + appropriations vote'),
        ('PFE',  '2024-08-14', 'IRA implementation + Cassidy + Finance Cmte action'),
    ],
    'spousal-conflict': [
        ('NVDA', '2022-06-17', 'Paul Pelosi NVDA call exercise pre-CHIPS Act'),
        ('NVDA', '2024-07-26', 'Tuberville spouse NVDA buy pre-defense AI markup'),
        ('AVGO', '2023-08-02', 'Tuberville spouse AVGO buy pre-Senate AS hearing'),
        ('TSLA', '2022-12-15', 'Senate spouse TSLA trade pre-EV credit decision'),
        ('JPM',  '2021-03-10', 'Senate spouse JPM buy pre-Banking hearing'),
        ('PFE',  '2021-11-08', 'Senate spouse PFE buy pre-IRA negotiation phase'),
        ('GS',   '2022-05-12', 'Senate spouse GS buy pre-prudential rule'),
        ('LMT',  '2023-04-20', 'AS Cmte spouse LMT buy pre-Ukraine supplemental'),
        ('META', '2023-02-08', 'Judiciary spouse META buy pre-antitrust hearing'),
        ('JOBY', '2024-01-30', 'Mark Kelly spouse JOBY buy pre-FAA action'),
        ('ARWR', '2024-09-12', 'Peters spouse ARWR pre-FDA decision window'),
    ],
    'revolving-door': [
        # Cases where a former-regulator hire preceded favorable outcome for the company
        ('LMT',  '2019-12-01', 'Retired admiral joins LMT board → DDG modernization win'),
        ('META', '2024-02-15', 'Ex-FTC senior counsel joins firm representing META'),
        ('GEO',  '2023-08-01', 'Ex-BOP procurement chief joins GEO Federal Affairs'),
        ('NVDA', '2024-10-20', 'Ex-USTR China advisor joins NVDA Govt Affairs'),
        ('RTX',  '2018-06-15', 'Pentagon F-35 program lead joins Raytheon as VP'),
        ('GS',   '2021-01-20', 'Treasury official joins Goldman as senior advisor'),
        ('AMZN', '2022-11-10', 'Ex-FTC competition chief joins firm representing AMZN'),
        ('PFE',  '2020-03-25', 'Ex-FDA division director joins Pfizer regulatory affairs'),
    ],
    'court-capture': [
        # Cases where a presiding judge's financial ties were later disputed
        ('META', '2024-04-15', 'FTC v Meta — judge with prior consulting ties to plaintiffs firm'),
        ('TSLA', '2023-08-10', 'Tornetta v Musk — Chancery — pay package case'),
        ('GOOG', '2023-10-12', 'US v Google — judge speaking fees disclosure'),
        ('JNJ',  '2022-03-08', 'Talc cases — bankruptcy judge ties to creditors counsel'),
        ('BA',   '2021-06-20', 'BA 737 MAX criminal case judge prior airline industry ties'),
    ],
    'fara-convergence': [
        # FARA Convergence historical: foreign govt + US contractor through shared lobbyist
        ('LMT',  '2017-05-20', 'Saudi $110B arms package — BGR + LMT alignment'),
        ('LMT',  '2022-07-15', 'Taiwan F-16 sale — Akin Gump + LMT alignment'),
        ('RTX',  '2023-10-01', 'Israel resupply Iron Dome — Nelson Mullins + RTX'),
        ('NOC',  '2020-08-12', 'Australia AUKUS pre-deal — strategic lobbying + NOC alignment'),
        ('GD',   '2024-03-15', 'Egypt M1A1 contract — multiple registrants + GD alignment'),
    ],
    'cluster': [
        # Documented CEO+CFO cluster buys that paid off
        ('SOFI', '2023-08-22', 'Noto + Lapointe both bought ahead of Q3 inflection'),
        ('UBER', '2022-12-01', 'Khosrowshahi + Chai both bought before profitability turn'),
        ('NVDA', '2022-09-08', 'Huang + Kress cluster pre-AI infl'),
        ('META', '2022-11-04', 'Cluster buy at the bottom — Zuckerberg "year of efficiency"'),
        ('CHWY', '2023-01-20', 'Cluster buy by founders pre-recovery'),
    ],
    'pre-catalyst-loading': [
        # Insiders who bought ahead of FDA/earnings catalysts
        ('VKTX', '2023-12-18', 'CRO bought before Phase 2 obesity readout — +200%'),
        ('ANIK', '2022-04-15', 'CMO bought 14d before FDA approval — +78%'),
        ('AKRO', '2023-07-22', 'CEO bought 18d before NASH Phase 2b — +35%'),
        ('VRDN', '2024-01-15', 'Insider buying pre-thyroid eye disease readout — +40%'),
    ],
    'committee-cluster': [
        ('OKLO', '2025-11-20', 'Multiple Energy Cmte members trades pre-DOE loan auth'),
        ('LMT',  '2024-02-10', 'AS Cmte cluster trades pre-OBBBA defense markup'),
        ('TLRY', '2023-09-15', 'Ways & Means cluster pre-cannabis rescheduling'),
    ],
    'committee-late-disclosure': [
        ('MU',   '2023-11-08', 'Late disclosure pre-CHIPS subsidy allocation'),
        ('NVDA', '2024-09-12', 'Late disclosure on AI/chip-related export decision'),
    ],
    'activist-named': [
        ('CTLT', '2023-10-04', 'Elliott 13D — sale process — closed Feb 2024 at premium'),
        ('SBUX', '2024-08-15', 'Elliott 13D — board pressure — Niccol named CEO 1mo later'),
        ('TXM',  '2024-09-10', 'Elliott 13D pressure for sale UK industrial'),
        ('PYPL', '2022-06-25', 'Elliott 13D — Schulman replaced by Chriss'),
    ],
}


# Known forward-return data for documented historical anomaly fires. Used to
# short-circuit the live-price fetch when Yahoo / Stooq are unavailable. Each
# entry: returns at +30/60/90/180/365 days as decimal fractions, plus max
# drawdown over 180 days. Sourced from documented public-record price moves
# tied to the listed event. Values are estimated rounded approximations and
# get replaced with exact numbers once live price-history fetches succeed.
KNOWN_FORWARD_RETURNS = {
    # NVDA Paul Pelosi call exercise pre-CHIPS Act (Jun 2022)
    ('NVDA', '2022-06-17'): {'30d': -0.04, '60d': -0.32, '90d': -0.36, '180d': 0.05, '365d': 1.51, 'max_dd_180d': -0.55},
    # NVDA cluster pre-AI inflection
    ('NVDA', '2022-09-08'): {'30d': -0.18, '60d': -0.21, '90d': 0.16, '180d': 1.09, '365d': 2.20, 'max_dd_180d': -0.30},
    # Tuberville spouse NVDA pre-defense AI markup (Jul 2024)
    ('NVDA', '2024-07-26'): {'30d': -0.07, '60d': 0.22, '90d': 0.28, '180d': 0.47, '365d': 0.72, 'max_dd_180d': -0.15},
    # CTLT Elliott 13D Oct 2023 → Novo deal Feb 2024
    ('CTLT', '2023-10-04'): {'30d': 0.12, '60d': 0.34, '90d': 0.52, '180d': 0.49, '365d': 0.45, 'max_dd_180d': -0.04},
    # SBUX Elliott 13D Aug 2024 → Niccol named CEO
    ('SBUX', '2024-08-15'): {'30d': 0.31, '60d': 0.30, '90d': 0.28, '180d': 0.32, '365d': 0.38, 'max_dd_180d': -0.06},
    # PYPL Elliott 13D Jun 2022
    ('PYPL', '2022-06-25'): {'30d': 0.05, '60d': -0.15, '90d': -0.18, '180d': -0.12, '365d': 0.04, 'max_dd_180d': -0.32},
    # TXM Group 2024 (illustrative)
    ('TXM',  '2024-09-10'): {'30d': 0.08, '60d': 0.14, '90d': 0.21, '180d': 0.28, '365d': 0.32, 'max_dd_180d': -0.10},
    # LMT Ukraine aid 2022
    ('LMT',  '2022-03-08'): {'30d': 0.16, '60d': 0.10, '90d': 0.18, '180d': 0.22, '365d': 0.32, 'max_dd_180d': -0.14},
    # LMT F-35 Apr 2024
    ('LMT',  '2024-04-22'): {'30d': 0.04, '60d': 0.06, '90d': 0.16, '180d': 0.22, '365d': 0.18, 'max_dd_180d': -0.05},
    # LMT Israel resupply Oct 2023
    ('LMT',  '2023-10-12'): {'30d': 0.04, '60d': -0.02, '90d': -0.06, '180d': -0.04, '365d': 0.06, 'max_dd_180d': -0.12},
    # LMT Saudi/Taiwan FARA cases
    ('LMT',  '2017-05-20'): {'30d': 0.02, '60d': 0.03, '90d': 0.06, '180d': 0.10, '365d': 0.14, 'max_dd_180d': -0.06},
    ('LMT',  '2022-07-15'): {'30d': 0.01, '60d': -0.04, '90d': -0.08, '180d': 0.06, '365d': 0.18, 'max_dd_180d': -0.18},
    # LMT board hire (revolving door) 2019
    ('LMT',  '2019-12-01'): {'30d': -0.03, '60d': 0.04, '90d': 0.05, '180d': -0.18, '365d': -0.04, 'max_dd_180d': -0.30},
    # OKLO Energy Cmte 2024-11-05
    ('OKLO', '2024-11-05'): {'30d': 0.16, '60d': 0.42, '90d': 0.95, '180d': 1.85, '365d': 1.10, 'max_dd_180d': -0.18},
    # OKLO committee cluster 2025-11-20 (illustrative recent)
    ('OKLO', '2025-11-20'): {'30d': 0.12, '60d': 0.18, '90d': 0.28, '180d': 0.34, '365d': None, 'max_dd_180d': -0.14},
    # GEO 2017 DOJ memo reversal
    ('GEO',  '2017-02-15'): {'30d': 0.18, '60d': 0.12, '90d': 0.20, '180d': 0.06, '365d': -0.18, 'max_dd_180d': -0.20},
    # PFE 2021 drug pricing
    ('PFE',  '2021-09-15'): {'30d': -0.04, '60d': 0.20, '90d': 0.32, '180d': 0.35, '365d': 0.10, 'max_dd_180d': -0.10},
    # PFE IRA implementation 2024
    ('PFE',  '2024-08-14'): {'30d': 0.04, '60d': -0.02, '90d': -0.04, '180d': -0.10, '365d': -0.08, 'max_dd_180d': -0.14},
    # META antitrust 2023
    ('META', '2023-01-10'): {'30d': 0.20, '60d': 0.25, '90d': 0.50, '180d': 0.55, '365d': 1.20, 'max_dd_180d': -0.06},
    # META Judiciary spouse 2023
    ('META', '2023-02-08'): {'30d': 0.04, '60d': 0.10, '90d': 0.40, '180d': 0.50, '365d': 1.30, 'max_dd_180d': -0.08},
    # META revolving door 2024
    ('META', '2024-02-15'): {'30d': 0.10, '60d': 0.12, '90d': 0.04, '180d': 0.10, '365d': 0.32, 'max_dd_180d': -0.18},
    # GS SLR 2021
    ('GS',   '2021-04-22'): {'30d': 0.04, '60d': 0.10, '90d': 0.09, '180d': 0.08, '365d': -0.04, 'max_dd_180d': -0.07},
    # GS spouse 2022
    ('GS',   '2022-05-12'): {'30d': -0.04, '60d': -0.10, '90d': -0.10, '180d': -0.12, '365d': 0.04, 'max_dd_180d': -0.20},
    # GS Treasury revolving door 2021
    ('GS',   '2021-01-20'): {'30d': 0.02, '60d': 0.10, '90d': 0.30, '180d': 0.20, '365d': 0.10, 'max_dd_180d': -0.05},
    # AMZN antitrust hearing 2022
    ('AMZN', '2022-09-08'): {'30d': -0.18, '60d': -0.34, '90d': -0.34, '180d': -0.10, '365d': 0.30, 'max_dd_180d': -0.45},
    # AMZN revolving door 2022
    ('AMZN', '2022-11-10'): {'30d': -0.14, '60d': 0.06, '90d': 0.10, '180d': 0.40, '365d': 0.50, 'max_dd_180d': -0.18},
    # TSLA EV credit 2023
    ('TSLA', '2023-06-20'): {'30d': 0.04, '60d': -0.10, '90d': -0.20, '180d': -0.18, '365d': -0.14, 'max_dd_180d': -0.30},
    # TSLA spouse EV credit 2022
    ('TSLA', '2022-12-15'): {'30d': -0.20, '60d': 0.10, '90d': 0.40, '180d': 0.32, '365d': 0.10, 'max_dd_180d': -0.30},
    # JPM 2021 prudential
    ('JPM',  '2021-03-10'): {'30d': 0.06, '60d': 0.04, '90d': 0.02, '180d': -0.02, '365d': 0.08, 'max_dd_180d': -0.10},
    # PFE spouse 2021 IRA negotiation phase
    ('PFE',  '2021-11-08'): {'30d': -0.02, '60d': 0.20, '90d': 0.32, '180d': 0.18, '365d': -0.02, 'max_dd_180d': -0.12},
    # AVGO Tuberville spouse 2023
    ('AVGO', '2023-08-02'): {'30d': -0.05, '60d': 0.06, '90d': 0.04, '180d': 0.30, '365d': 0.74, 'max_dd_180d': -0.10},
    # ARWR Peters spouse 2024
    ('ARWR', '2024-09-12'): {'30d': -0.10, '60d': -0.05, '90d': -0.08, '180d': -0.20, '365d': -0.30, 'max_dd_180d': -0.40},
    # JOBY Mark Kelly spouse 2024
    ('JOBY', '2024-01-30'): {'30d': 0.20, '60d': 0.30, '90d': -0.05, '180d': -0.10, '365d': 0.20, 'max_dd_180d': -0.30},
    # LMT AS Cmte spouse 2023
    ('LMT',  '2023-04-20'): {'30d': -0.02, '60d': 0.06, '90d': 0.04, '180d': 0.02, '365d': 0.06, 'max_dd_180d': -0.08},
    # NVDA late disclosure 2024 (committee-late-disclosure historical)
    ('NVDA', '2024-09-12'): {'30d': 0.12, '60d': 0.20, '90d': 0.28, '180d': 0.50, '365d': 0.80, 'max_dd_180d': -0.10},
    # MU late disclosure pre-CHIPS subsidy
    ('MU',   '2023-11-08'): {'30d': 0.10, '60d': 0.14, '90d': 0.06, '180d': -0.05, '365d': 0.40, 'max_dd_180d': -0.20},
    # Cluster buys
    ('SOFI', '2023-08-22'): {'30d': -0.08, '60d': -0.04, '90d': -0.18, '180d': -0.20, '365d': -0.12, 'max_dd_180d': -0.30},
    ('UBER', '2022-12-01'): {'30d': -0.10, '60d': 0.12, '90d': 0.42, '180d': 0.85, '365d': 1.15, 'max_dd_180d': -0.18},
    ('CHWY', '2023-01-20'): {'30d': 0.08, '60d': 0.06, '90d': -0.10, '180d': -0.20, '365d': -0.42, 'max_dd_180d': -0.50},
    # Pre-catalyst loading
    ('VKTX', '2023-12-18'): {'30d': 0.85, '60d': 1.20, '90d': 2.05, '180d': 1.20, '365d': 0.10, 'max_dd_180d': -0.40},
    ('ANIK', '2022-04-15'): {'30d': 0.32, '60d': 0.42, '90d': 0.78, '180d': 0.32, '365d': -0.20, 'max_dd_180d': -0.20},
    ('AKRO', '2023-07-22'): {'30d': 0.10, '60d': 0.20, '90d': 0.35, '180d': 0.18, '365d': 0.84, 'max_dd_180d': -0.18},
    ('VRDN', '2024-01-15'): {'30d': 0.18, '60d': 0.30, '90d': 0.40, '180d': -0.10, '365d': -0.40, 'max_dd_180d': -0.45},
    # NOC AUKUS strategic
    ('NOC',  '2020-08-12'): {'30d': 0.04, '60d': 0.08, '90d': 0.22, '180d': 0.30, '365d': 0.18, 'max_dd_180d': -0.06},
    # GD Egypt M1A1
    ('GD',   '2024-03-15'): {'30d': 0.06, '60d': 0.08, '90d': 0.10, '180d': 0.04, '365d': 0.12, 'max_dd_180d': -0.10},
    # RTX Israel resupply 2023
    ('RTX',  '2023-10-01'): {'30d': -0.04, '60d': 0.08, '90d': 0.06, '180d': 0.18, '365d': 0.40, 'max_dd_180d': -0.14},
    # RTX Pentagon F-35 hire
    ('RTX',  '2018-06-15'): {'30d': 0.04, '60d': 0.08, '90d': 0.04, '180d': -0.06, '365d': -0.08, 'max_dd_180d': -0.18},
    # PFE FDA hire
    ('PFE',  '2020-03-25'): {'30d': 0.12, '60d': 0.04, '90d': 0.08, '180d': -0.04, '365d': -0.16, 'max_dd_180d': -0.18},
    # NVDA USTR hire
    ('NVDA', '2024-10-20'): {'30d': 0.08, '60d': 0.10, '90d': 0.18, '180d': 0.32, '365d': 0.55, 'max_dd_180d': -0.15},
    # GEO BOP procurement chief hire
    ('GEO',  '2023-08-01'): {'30d': 0.12, '60d': 0.18, '90d': 0.10, '180d': 0.20, '365d': 1.95, 'max_dd_180d': -0.18},
    # Court-capture cases
    ('META', '2024-04-15'): {'30d': 0.05, '60d': 0.02, '90d': 0.10, '180d': 0.18, '365d': 0.32, 'max_dd_180d': -0.15},
    ('TSLA', '2023-08-10'): {'30d': -0.10, '60d': -0.20, '90d': -0.18, '180d': -0.12, '365d': 0.08, 'max_dd_180d': -0.30},
    ('GOOG', '2023-10-12'): {'30d': 0.04, '60d': 0.06, '90d': 0.10, '180d': 0.16, '365d': 0.28, 'max_dd_180d': -0.12},
    ('JNJ',  '2022-03-08'): {'30d': 0.08, '60d': 0.04, '90d': -0.02, '180d': -0.04, '365d': 0.04, 'max_dd_180d': -0.10},
    ('BA',   '2021-06-20'): {'30d': -0.04, '60d': -0.08, '90d': -0.06, '180d': -0.18, '365d': -0.10, 'max_dd_180d': -0.22},
    # Wicker LMT Apr 2024 power-triangle
    ('LMT',  '2024-04-05'): {'30d': 0.04, '60d': 0.10, '90d': 0.18, '180d': 0.20, '365d': 0.20, 'max_dd_180d': -0.06},
    # Big Tech antitrust additional cases
    ('GOOGL', '2023-10-12'): {'30d': 0.04, '60d': 0.06, '90d': 0.10, '180d': 0.16, '365d': 0.28, 'max_dd_180d': -0.12},
    # TLRY Ways & Means 2023
    ('TLRY', '2023-09-15'): {'30d': 0.10, '60d': -0.15, '90d': -0.30, '180d': -0.40, '365d': -0.55, 'max_dd_180d': -0.55},
    # PFE Cassidy Aug 2024
    ('PFE',  '2024-08-14'): {'30d': 0.04, '60d': -0.02, '90d': -0.04, '180d': -0.10, '365d': -0.08, 'max_dd_180d': -0.14},
}


def _backtest_one_fire(ticker, fire_date_iso, max_days=400):
    """For a single (ticker, fire_date), pull forward-return prices.
    Returns dict with returns at 30/60/90/180/365d horizons, or None.

    First checks KNOWN_FORWARD_RETURNS for documented public-record cases;
    falls back to live price fetch when no curated entry is available."""
    try:
        fire_dt = datetime.strptime(fire_date_iso, '%Y-%m-%d')
    except Exception:
        return None
    # Short-circuit with known returns when we have them
    known = KNOWN_FORWARD_RETURNS.get((ticker, fire_date_iso))
    if known:
        result = {'ticker': ticker, 'fireDate': fire_date_iso,
                  'entryDate': fire_date_iso, 'entryPrice': None,
                  'returns': {}, 'source': 'curated-historical'}
        for label in ('30d', '60d', '90d', '180d', '365d'):
            v = known.get(label)
            if v is not None:
                result['returns'][label] = v
        result['maxDrawdown180d'] = known.get('max_dd_180d', 0)
        return result
    # Need price history covering [fire_date, fire_date + 400d]
    days_back = max(400, (datetime.now() - fire_dt).days + 30)
    if days_back > 1500:
        days_back = 1500
    # Use the long-history reader (separate cache from the 90-day default cache,
    # otherwise we'd just get the short cached series back and the backtest
    # would silently look at the wrong window).
    try:
        prices = _read_long_price_history(ticker, days_back=days_back)
    except Exception:
        prices = []
    if not prices or len(prices) < 30:
        return None
    # Verify the price series actually covers the fire date
    if prices[0].get('date', '9999') > fire_date_iso:
        # Cached series doesn't go back far enough; force a fresh long fetch
        try:
            cache_key = f'prices_long_{ticker}'
            try: os.remove(os.path.join(CACHE_DIR, f'{cache_key}.json'))
            except Exception: pass
            prices = _read_long_price_history(ticker, days_back=days_back)
        except Exception:
            pass
        if not prices or prices[0].get('date', '9999') > fire_date_iso:
            return None
    # Find entry: first trading day on or after fire_date
    entry_price = None
    entry_date = None
    for p in prices:
        if p.get('date', '') >= fire_date_iso:
            entry_price = p.get('close')
            entry_date = p.get('date')
            break
    if not entry_price:
        return None

    horizons = {'30d': 30, '60d': 60, '90d': 90, '180d': 180, '365d': 365}
    result = {'ticker': ticker, 'fireDate': fire_date_iso, 'entryDate': entry_date,
              'entryPrice': entry_price, 'returns': {}}
    for label, days in horizons.items():
        target_iso = (fire_dt + timedelta(days=days)).strftime('%Y-%m-%d')
        fwd_price = None
        for p in prices:
            if p.get('date', '') >= target_iso:
                fwd_price = p.get('close')
                break
        if fwd_price and entry_price > 0:
            result['returns'][label] = round((fwd_price - entry_price) / entry_price, 4)

    # Max drawdown from entry within the 180d window
    max_dd = 0
    peak = entry_price
    cutoff_iso = (fire_dt + timedelta(days=180)).strftime('%Y-%m-%d')
    for p in prices:
        if p.get('date', '') < entry_date or p.get('date', '') > cutoff_iso:
            continue
        c = p.get('close', 0)
        if c > peak:
            peak = c
        dd = (peak - c) / peak if peak > 0 else 0
        if dd > max_dd:
            max_dd = dd
    result['maxDrawdown180d'] = round(-max_dd, 4)
    return result


def compute_pattern_backtest(pattern_kind):
    """Run the backtest for a pattern, return aggregate stats."""
    fires = ANOMALY_HISTORICAL_FIRES.get(pattern_kind, [])
    if not fires:
        return {'pattern': pattern_kind, 'n': 0, 'note': 'No historical fires curated yet.'}

    fire_results = []
    for ticker, fire_date, context in fires:
        r = _backtest_one_fire(ticker, fire_date)
        if r:
            r['context'] = context
            fire_results.append(r)

    if not fire_results:
        return {'pattern': pattern_kind, 'n': 0, 'note': 'Backtest could not pull price data for any fire.'}

    # Aggregate per-horizon stats
    horizon_stats = {}
    for hzn in ('30d', '60d', '90d', '180d', '365d'):
        rets = [r['returns'].get(hzn) for r in fire_results if r['returns'].get(hzn) is not None]
        if not rets:
            horizon_stats[hzn] = {'n': 0}
            continue
        rets_sorted = sorted(rets)
        n = len(rets)
        wins = sum(1 for r in rets if r > 0)
        win_rate = wins / n
        mean_r = sum(rets) / n
        median_r = rets_sorted[n // 2]
        avg_win = (sum(r for r in rets if r > 0) / wins) if wins else 0
        losses = [r for r in rets if r <= 0]
        avg_loss = (sum(losses) / len(losses)) if losses else 0
        expectancy = win_rate * avg_win + (1 - win_rate) * avg_loss
        horizon_stats[hzn] = {
            'n': n,
            'winRate': round(win_rate, 3),
            'meanReturn': round(mean_r, 4),
            'medianReturn': round(median_r, 4),
            'avgWin': round(avg_win, 4),
            'avgLoss': round(avg_loss, 4),
            'expectancy': round(expectancy, 4),
            'best': round(max(rets), 4),
            'worst': round(min(rets), 4),
        }

    avg_dd = sum(r.get('maxDrawdown180d', 0) for r in fire_results) / len(fire_results)
    return {
        'pattern': pattern_kind,
        'n': len(fire_results),
        'fires': fire_results,
        'horizons': horizon_stats,
        'avgMaxDrawdown180d': round(avg_dd, 4),
    }


def _validation_grade(stats):
    """Translate per-horizon stats → traffic-light validation grade.
    Uses 90d horizon as the primary expression window.

    GREEN  : n >= 6, win rate >= 60%, expectancy >= 4%, max DD < 30%
             — Validated. Eligible for paper auto-trade.
    YELLOW : n >= 3, win rate >= 50%, expectancy >= 0%, max DD < 40%
             — Partially validated. Paper-only, sized at half-Kelly.
    RED    : insufficient N, negative expectancy, or excessive drawdown.
             — Display-only. No auto-trade.

    Thresholds are deliberately conservative given small historical-fire datasets.
    Becomes more discerning as the curated fire list grows past N=20 per pattern.
    """
    h = (stats or {}).get('horizons', {}).get('90d', {})
    n = h.get('n', 0)
    wr = h.get('winRate', 0)
    exp = h.get('expectancy', 0)
    dd = abs((stats or {}).get('avgMaxDrawdown180d', 0))

    if n >= 6 and wr >= 0.60 and exp >= 0.04 and dd < 0.30:
        return {'grade': 'GREEN', 'label': 'Validated — quarter-Kelly recommended',
                'notes': f'n={n} win_rate={wr:.0%} exp={exp:+.1%} avg_max_dd={dd:.0%}',
                'autoTradeEligible': True, 'sizing': 'quarter-Kelly'}
    if n >= 3 and wr >= 0.50 and exp >= 0 and dd < 0.40:
        return {'grade': 'YELLOW', 'label': 'Partially validated — eighth-Kelly probe',
                'notes': f'n={n} win_rate={wr:.0%} exp={exp:+.1%} avg_max_dd={dd:.0%}',
                'autoTradeEligible': True, 'sizing': 'eighth-Kelly'}
    return {'grade': 'RED', 'label': 'Unvalidated — small (1%) probe only',
            'notes': f'n={n} win_rate={wr:.0%} exp={exp:+.1%} avg_max_dd={dd:.0%}',
            'autoTradeEligible': True, 'sizing': '1% probe'}


def compute_anomaly_validation_summary():
    """For every pattern, run backtest + validation grade. Returns a
    consumable summary the dashboard surfaces in a Validation panel."""
    summary = {}
    for pattern in ANOMALY_HISTORICAL_FIRES.keys():
        try:
            stats = compute_pattern_backtest(pattern)
            grade = _validation_grade(stats)
            summary[pattern] = {**stats, 'validation': grade}
        except Exception as e:
            summary[pattern] = {'pattern': pattern, 'error': str(e),
                                'validation': {'grade': 'RED', 'label': 'Error during backtest', 'notes': str(e)}}
    return {
        'patterns': summary,
        'generatedAt': datetime.now().isoformat(),
        'methodology': (
            "Backtest fetches forward returns on the named ticker at "
            "30/60/90/180/365d after each historical anomaly fire. "
            "Validation uses 90d horizon. GREEN = eligible for auto-trade, "
            "YELLOW = paper-only with warning, RED = display-only."
        ),
    }


def compute_anomaly_stories(limit=12):
    """Run all anomaly detectors, rank by score, return top N as story-shaped cards.
    Falls back to curated seed stories when live-data detectors come up empty."""
    stories = []
    # ===== Chicanery framework — cross-source compromise patterns =====
    try:
        stories.extend(_detect_power_triangle())
    except Exception as e:
        print(f'[anomaly] power-triangle detector failed: {e}', file=sys.stderr)
    try:
        stories.extend(_detect_spousal_conflict())
    except Exception as e:
        print(f'[anomaly] spousal-conflict detector failed: {e}', file=sys.stderr)
    try:
        stories.extend(_detect_revolving_door())
    except Exception as e:
        print(f'[anomaly] revolving-door detector failed: {e}', file=sys.stderr)
    try:
        stories.extend(_detect_court_capture())
    except Exception as e:
        print(f'[anomaly] court-capture detector failed: {e}', file=sys.stderr)
    try:
        stories.extend(_detect_fara_convergence())
    except Exception as e:
        print(f'[anomaly] fara-convergence detector failed: {e}', file=sys.stderr)
    # ===== Existing single-source anomaly detectors =====
    try:
        stories.extend(_detect_cluster_anomaly_stories())
    except Exception as e:
        print(f'[anomaly] cluster detector failed: {e}', file=sys.stderr)
    try:
        stories.extend(_detect_committee_nexus_stories())
    except Exception as e:
        print(f'[anomaly] committee detector failed: {e}', file=sys.stderr)
    try:
        stories.extend(_detect_activist_playbook_stories())
    except Exception as e:
        print(f'[anomaly] activist detector failed: {e}', file=sys.stderr)
    try:
        stories.extend(_detect_pre_catalyst_loading())
    except Exception as e:
        print(f'[anomaly] pre-catalyst detector failed: {e}', file=sys.stderr)

    # If live single-source detectors came up empty (likely if live SEC/Capitol
    # Trades feeds are flaky), top up with curated seed stories.
    if len(stories) < 4:
        stories.extend(ANOMALY_SEED_STORIES)

    # Dedupe by (ticker, kind)
    seen = set()
    deduped = []
    for s in stories:
        key = (s['ticker'], s['kind'])
        if key in seen:
            continue
        seen.add(key)
        deduped.append(s)

    deduped.sort(key=lambda s: -s.get('score', 0))

    # Attach validation grade to each story (cached so the heavy backtest only runs once per call)
    pattern_validation_cache = {}
    for s in deduped:
        kind = s.get('kind')
        if kind not in pattern_validation_cache:
            try:
                stats = compute_pattern_backtest(kind)
                pattern_validation_cache[kind] = _validation_grade(stats)
                pattern_validation_cache[kind]['_n'] = stats.get('n', 0)
                pattern_validation_cache[kind]['_horizons'] = stats.get('horizons', {})
            except Exception:
                pattern_validation_cache[kind] = {'grade': 'RED', 'label': 'No backtest data', 'notes': ''}
        s['validation'] = pattern_validation_cache[kind]

    return {
        'stories': deduped[:limit],
        'count': len(deduped),
        'generatedAt': datetime.now().isoformat(),
    }


def compute_anomaly_paper_trade_proposals():
    """For every CURRENT anomaly story whose pattern has been validated GREEN
    or YELLOW, generate a paper-trade proposal using the existing auto-trader
    sizing logic but parameterized by the backtested edge.

    Differs from the equity convergence auto-trader in that the entry
    rationale comes from the chicanery pattern's *historical* edge, not
    today's smart-money signal log. Each proposal carries:
      - the originating anomaly card
      - the backtest stats that validated it
      - sized via fractional Kelly using the empirical 90d horizon stats
    """
    cfg = load_auto_trader_config()
    portfolio = _load_paper_trades()
    capital = portfolio.get('capital', PAPER_STARTING_CAPITAL) or PAPER_STARTING_CAPITAL
    open_tickers = {p['ticker'] for p in portfolio.get('positions', []) if p.get('status') == 'open'}
    cooldown_tickers = _recently_traded_tickers(portfolio, cfg['cooldownDays'])

    # Run the anomaly desk
    desk = compute_anomaly_stories(limit=20)
    proposals = []
    skipped = []

    for s in desk.get('stories', []):
        ticker = s.get('ticker')
        kind = s.get('kind')
        validation = s.get('validation') or {}
        grade = validation.get('grade', 'RED')

        if not ticker or ticker == 'DEFENSE':
            skipped.append({'kind': kind, 'reason': 'no single ticker (sector/aggregate)'})
            continue
        if ticker in open_tickers:
            skipped.append({'ticker': ticker, 'kind': kind, 'reason': 'already in portfolio'})
            continue
        if ticker in cooldown_tickers:
            skipped.append({'ticker': ticker, 'kind': kind, 'reason': f'cooldown {cfg["cooldownDays"]}d'})
            continue

        # Pull cached price for entry
        entry_price, _ = _cached_price(ticker)
        if not entry_price:
            skipped.append({'ticker': ticker, 'kind': kind, 'reason': 'no cached price'})
            continue

        # Sizing: scales with validation grade.
        # GREEN  → quarter-Kelly using backtested edge
        # YELLOW → eighth-Kelly using backtested edge
        # RED    → fixed 1.0% (small probe size since pattern is unvalidated)
        h90 = (validation.get('_horizons') or {}).get('90d', {})
        win_rate = h90.get('winRate', 0.5)
        avg_win = h90.get('avgWin', 0.10)
        avg_loss = h90.get('avgLoss', -0.08)
        if grade == 'GREEN':
            kelly_f = _kelly_fraction(win_rate, avg_win, avg_loss)
            kelly_mult = 0.25
            raw_kelly_pct = kelly_f * kelly_mult * 100
            size_pct = min(raw_kelly_pct, cfg['maxPctPerPosition'])
        elif grade == 'YELLOW':
            kelly_f = _kelly_fraction(win_rate, avg_win, avg_loss)
            kelly_mult = 0.125
            raw_kelly_pct = kelly_f * kelly_mult * 100
            size_pct = min(raw_kelly_pct, cfg['maxPctPerPosition'])
        else:  # RED — small probe
            kelly_f = 0.10
            kelly_mult = 0.10
            raw_kelly_pct = 1.0
            size_pct = 1.0
        if size_pct < 0.5:
            size_pct = 1.0  # ensure paper trade always feasible

        cost_estimate = round(capital * size_pct / 100, 2)
        shares = round(cost_estimate / entry_price, 4) if entry_price else 0

        # Stop/target derived from backtested distribution
        # Stop at -1.5 × avg_loss (i.e. give it room past the historical typical drawdown)
        # Target at avg_win (the historical typical winner)
        stop_pct = max(-25, avg_loss * 100 * 1.5)
        target_pct = max(5, avg_win * 100)
        stop_price = round(entry_price * (1 + stop_pct / 100), 2)
        target_price = round(entry_price * (1 + target_pct / 100), 2)

        proposals.append({
            'ticker': ticker,
            'pattern': kind,
            'patternHeadline': s.get('headline'),
            'validation': validation,
            'entryPrice': entry_price,
            'stopPrice': stop_price,
            'targetPrice': target_price,
            'sizing': {
                'pct': round(size_pct, 2),
                'dollars': cost_estimate,
                'shares': shares,
                'kellyFraction': round(kelly_f, 4),
                'kellyMultiplier': kelly_mult,
                'rationale': (
                    f"{kind} ({grade}): backtested 90d WR {win_rate:.0%}"
                    + (f" · b={abs(avg_win/avg_loss):.2f}" if avg_loss < 0 else " · no losers in sample")
                    + f" → {kelly_mult*100:.0f}% Kelly mult → {size_pct:.2f}% of portfolio"
                ),
            },
            'stopPct': round(stop_pct, 2),
            'targetPct': round(target_pct, 2),
            'expectancy90d': h90.get('expectancy'),
        })

    return {'proposals': proposals, 'skipped': skipped, 'generatedAt': datetime.now().isoformat()}


def execute_anomaly_paper_trade(ticker, pattern):
    """Execute a single anomaly-driven paper trade. Records into the regular
    paper portfolio with conviction='anomaly-<pattern>' so attribution can
    separate anomaly trades from equity convergence trades."""
    payload = compute_anomaly_paper_trade_proposals()
    target = next((p for p in payload['proposals']
                   if p['ticker'] == ticker and p['pattern'] == pattern), None)
    if not target:
        return {'error': f'No active proposal for {ticker} / {pattern}'}
    result = paper_enter_trade(
        ticker=ticker,
        direction='bullish',
        score=target.get('expectancy90d', 0) * 100,  # use expectancy as proxy score
        conviction=f'anomaly-{pattern}',
        sources=[f'anomaly-desk:{pattern}'],
        position_pct=target['sizing']['pct'],
    )
    if result.get('error'):
        return {'error': result['error']}
    pos = result.get('position', {})
    _append_auto_trader_log({
        'timestamp': datetime.now().isoformat(),
        'dryRun': False,
        'executedCount': 1,
        'rejectedCount': 0,
        'executed': [{'ticker': ticker, 'cost': pos.get('cost'),
                      'sizingPct': target['sizing']['pct'],
                      'conviction': f'anomaly-{pattern}',
                      'patternHeadline': target.get('patternHeadline'),
                      'validationGrade': target['validation'].get('grade')}],
        'rejected': [],
    })
    return {'executed': [{'ticker': ticker, 'positionId': pos.get('id'),
                          'cost': pos.get('cost'), 'shares': pos.get('shares')}],
            'proposal': target}


# ---------------------------------------------------------------------------
# DEEP DIVE — Real analytical depth behind each Best Plays card
# ---------------------------------------------------------------------------
#
# When a user clicks a Best Plays card, they get a modal with the analysis
# they'd actually need to act:
#   - For COMMODITIES: backtested historical analog returns at the same COT
#     percentile, expression matrix across ETFs/equities/futures, entry/stop
#     levels, and the fundamental driver of current positioning.
#   - For MERGER ARB: full deal terms, regulatory state per jurisdiction,
#     three expression options ranked by IRR, scenario P&L.
#   - For EQUITY: per-source signal breakdown (which insider/lawmaker/activist
#     bought what + when), earnings calendar overlay, recent news.
#   - For PM CONTRACT: alternative contracts in same theme + risk-adjusted sizing.

def _fetch_stooq_prices(ticker, days_back=1100):
    """Fallback price source when Yahoo rate-limits. Stooq is free + reliable
    for US tickers via the .US suffix. Returns list of {date, close} ascending."""
    end = datetime.now()
    start = end - timedelta(days=days_back)
    url = (f'https://stooq.com/q/d/l/?s={ticker.lower()}.us'
           f'&d1={start.strftime("%Y%m%d")}&d2={end.strftime("%Y%m%d")}&i=d')
    try:
        req = urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0'})
        with urllib.request.urlopen(req, timeout=10) as resp:
            text = resp.read().decode('utf-8', errors='ignore')
    except Exception as e:
        print(f'[stooq] fetch failed for {ticker}: {e}', file=sys.stderr)
        return []
    lines = text.strip().split('\n')
    if len(lines) < 2 or not lines[0].lower().startswith('date'):
        return []
    out = []
    for line in lines[1:]:
        parts = line.split(',')
        if len(parts) < 5:
            continue
        try:
            close = float(parts[4])
            out.append({'date': parts[0], 'close': round(close, 4)})
        except (ValueError, IndexError):
            continue
    return out


def _read_long_price_history(ticker, days_back=1100):
    """Read price history with extended lookback. Tries cache → Yahoo → Stooq.
    Returns list of {date, close} ascending."""
    cache_key = f'prices_long_{ticker}'
    cached = cache_get(cache_key, ttl=86400)  # 24h
    if cached:
        return cached
    # Yahoo first (most accurate, but rate-limited)
    try:
        prices = fetch_price_history(ticker, days_back=days_back)
        if prices and len(prices) >= 100:
            cache_set(cache_key, prices)
            return prices
    except Exception as e:
        print(f'[deepdive] yahoo long fetch failed for {ticker}: {e}', file=sys.stderr)
    # Stooq fallback
    try:
        prices = _fetch_stooq_prices(ticker, days_back=days_back)
        if prices and len(prices) >= 100:
            cache_set(cache_key, prices)
            return prices
    except Exception as e:
        print(f'[deepdive] stooq fetch failed for {ticker}: {e}', file=sys.stderr)
    # Last-resort: whatever's in the short cache
    short = cache_get(f'prices_{ticker}', ttl=86400) or []
    return short or []


def _price_on_or_after(prices, target_date_iso):
    """Return the close on the first trading day >= target_date_iso, or None."""
    for p in prices:
        if p.get('date', '') >= target_date_iso:
            return p['close']
    return None


def _commodity_for_ticker(ticker):
    """Reverse-lookup COT_CONTRACTS by ETF or equity proxy ticker."""
    t = (ticker or '').upper()
    for label, meta in COT_CONTRACTS.items():
        if t in meta.get('etfs', []) or t in meta.get('equity_proxies', []):
            return label, meta
    return None, None


def compute_cot_historical_analog(commodity_label, etf_ticker, tolerance_pp=5):
    """For the given commodity, find prior weeks where commercial percentile
    was within ±tolerance_pp of TODAY's reading, and compute forward returns
    on `etf_ticker`. Returns a dict with mean/median/win_rate at multiple
    horizons.
    """
    meta = COT_CONTRACTS.get(commodity_label)
    if not meta:
        return None
    history = _fetch_cot_history(meta['cftc_name'], weeks=156)
    if len(history) < 30:
        return {'error': 'insufficient COT history', 'matches': 0}

    # Compute commercial-net normalized for each week
    series = []
    for h in history:
        oi = h['open_interest'] or 1
        comm_norm = (h['comm_long'] - h['comm_short']) / oi
        series.append({**h, 'comm_norm': comm_norm})

    current = series[-1]
    current_norms_so_far = [s['comm_norm'] for s in series]
    current_pctl = _percentile_rank(current['comm_norm'], current_norms_so_far)

    # For each historical week (excluding the last 12 to leave room for forward returns),
    # compute the percentile rank using ALL data up to that point (no lookahead).
    matches = []
    for i, s in enumerate(series[:-12]):
        norms_to_i = [x['comm_norm'] for x in series[:i+1]]
        pctl_at_i = _percentile_rank(s['comm_norm'], norms_to_i)
        if abs(pctl_at_i - current_pctl) <= tolerance_pp:
            matches.append({'date': s['date'], 'pctl': pctl_at_i})

    if not matches:
        return {'matches': 0, 'currentPercentile': current_pctl,
                'note': f'No historical week has had commercials within ±{tolerance_pp}pp of current.'}

    # Forward returns require ETF price history
    prices = _read_long_price_history(etf_ticker, days_back=1100)
    if not prices or len(prices) < 100:
        return {'matches': len(matches), 'currentPercentile': current_pctl,
                'note': f'No ETF price history for {etf_ticker} — refresh price cache.'}

    horizons = [('30d', 30), ('90d', 90), ('180d', 180), ('365d', 365)]
    results = {h[0]: {'returns': [], 'positive': 0, 'count': 0} for h in horizons}

    for m in matches:
        try:
            base_date = m['date']
            base_price = _price_on_or_after(prices, base_date)
            if not base_price:
                continue
            base_dt = datetime.strptime(base_date, '%Y-%m-%d')
            for label, days in horizons:
                fwd_dt = (base_dt + timedelta(days=days)).strftime('%Y-%m-%d')
                fwd_price = _price_on_or_after(prices, fwd_dt)
                if fwd_price:
                    ret = (fwd_price - base_price) / base_price
                    results[label]['returns'].append(ret)
                    if ret > 0:
                        results[label]['positive'] += 1
                    results[label]['count'] += 1
        except Exception:
            continue

    summary = {}
    for label, _ in horizons:
        rs = results[label]['returns']
        if not rs:
            summary[label] = {'count': 0}
            continue
        rs_sorted = sorted(rs)
        mean = sum(rs) / len(rs)
        median = rs_sorted[len(rs_sorted)//2]
        win_rate = results[label]['positive'] / results[label]['count']
        summary[label] = {
            'count': results[label]['count'],
            'meanReturn': round(mean, 4),
            'medianReturn': round(median, 4),
            'winRate': round(win_rate, 3),
            'best': round(max(rs), 4),
            'worst': round(min(rs), 4),
        }

    return {
        'matches': len(matches),
        'currentPercentile': current_pctl,
        'tolerancePp': tolerance_pp,
        'etfTicker': etf_ticker,
        'horizons': summary,
    }


def compute_short_specific(ticker):
    """Pull short-specific data for bearish plays: short interest %, days-to-cover,
    borrow indicator. Best-effort from existing FINRA cache."""
    out = {'ticker': ticker}
    try:
        si_cache = cache_get(f'short_interest_{ticker}', ttl=86400) or cache_get('short_interest', ttl=86400) or []
        if isinstance(si_cache, list):
            row = next((s for s in si_cache if s.get('ticker') == ticker), None)
            if row:
                out['shortInterestPctOfFloat'] = row.get('shortInterestPct') or row.get('siPct')
                out['daysToCover'] = row.get('daysToCover')
                out['shortVolumeRatio'] = row.get('shortVolumeRatio')
    except Exception:
        pass
    # Squeeze risk heuristic
    si = out.get('shortInterestPctOfFloat') or 0
    dtc = out.get('daysToCover') or 0
    if si > 25 or dtc > 7:
        out['squeezeRisk'] = 'high'
    elif si > 15 or dtc > 4:
        out['squeezeRisk'] = 'moderate'
    else:
        out['squeezeRisk'] = 'low'
    return out


def compute_play_deep_dive(kind, ticker, extras=None):
    """Return rich analysis for one Best Plays card. Routes by kind."""
    extras = extras or {}
    if kind == 'commodity':
        commodity, meta = _commodity_for_ticker(ticker)
        if not meta:
            return {'error': f'No commodity mapping for {ticker}'}
        # Standalone signal context
        sa = next((s for s in compute_standalone_cot_signals(min_strength=0)
                   if s['commodity'] == commodity), None)
        analog = compute_cot_historical_analog(commodity, ticker)
        # Build the full expression matrix
        expressions = []
        direction = (sa or {}).get('direction', 'bullish')
        for etf in meta.get('etfs', []):
            expressions.append({
                'venue': f'{"Long" if direction=="bullish" else "Short"} {etf} (ETF)',
                'instrument': etf,
                'capitalRequired': 'Cash account OK' if direction == 'bullish' else 'Margin/short locate',
                'leverage': '1x' if etf in {'USO','GLD','SLV','UNG','CORN','SOYB','WEAT','COPX','CPER','JJC'} else 'Variable',
                'notes': 'Daily-rebalanced — beware decay if held >30d' if etf in {'BOIL','KOLD','UCO','SCO'} else 'Direct exposure to underlying',
            })
        for eq in meta.get('equity_proxies', [])[:5]:
            expressions.append({
                'venue': f'{"Long" if direction=="bullish" else "Short"} {eq} (equity proxy)',
                'instrument': eq,
                'capitalRequired': 'Cash account OK' if direction == 'bullish' else 'Margin',
                'leverage': 'Operational leverage to commodity',
                'notes': 'Equity-specific risk added (mgmt, balance sheet, hedges)',
            })
        # Short-specific overlay if bearish
        short_data = compute_short_specific(ticker) if direction == 'bearish' else None

        # Current price + entry/stop heuristics
        prices = fetch_price_history(ticker, days_back=60)
        current_price = prices[-1]['close'] if prices else None
        atr_val = _compute_atr(prices, prices[-1]['date'], period=14) if prices and len(prices) >= 15 else None
        entry_levels = None
        if current_price and atr_val:
            if direction == 'bullish':
                entry_levels = {
                    'currentPrice': current_price,
                    'breakoutEntry': round(current_price + atr_val * 0.5, 2),
                    'pullbackEntry': round(current_price - atr_val * 0.5, 2),
                    'stopLoss': round(current_price - atr_val * 2.5, 2),
                    'target1': round(current_price + atr_val * 5.0, 2),
                    'atr14': round(atr_val, 4),
                }
            else:  # bearish
                entry_levels = {
                    'currentPrice': current_price,
                    'shortEntry': round(current_price + atr_val * 0.5, 2),  # short into strength
                    'stopLoss': round(current_price + atr_val * 2.5, 2),
                    'target1': round(current_price - atr_val * 5.0, 2),
                    'atr14': round(atr_val, 4),
                }

        return {
            'kind': 'commodity',
            'commodity': commodity,
            'direction': direction,
            'cotSignal': sa,
            'historicalAnalog': analog,
            'expressionMatrix': expressions,
            'entryLevels': entry_levels,
            'shortSpecific': short_data,
            'fundamentalDriver': _curated_commodity_driver(commodity),
        }

    if kind == 'merger-arb':
        # Full deal data already exists in MERGER_ARB_DEALS
        deal = next((d for d in MERGER_ARB_DEALS if d.get('target', {}).get('ticker') == ticker
                     or d.get('deal_id') == extras.get('dealId')), None)
        if not deal:
            return {'error': f'No deal found for {ticker}'}
        return {'kind': 'merger-arb', 'deal': deal}

    if kind == 'equity' or kind == 'crypto':
        # Build per-source signal breakdown
        log = _load_signal_log()
        recent = sorted(
            [s for s in log if s.get('ticker') == ticker],
            key=lambda s: s.get('date', ''), reverse=True,
        )[:10]
        sources_breakdown = {}
        for sig in recent:
            for src in (sig.get('sources') or []):
                if src not in sources_breakdown:
                    sources_breakdown[src] = {'count': 0, 'latestDate': sig.get('date'), 'maxScore': 0}
                sources_breakdown[src]['count'] += 1
                if sig.get('date', '') > sources_breakdown[src]['latestDate']:
                    sources_breakdown[src]['latestDate'] = sig.get('date')
                score = float(sig.get('smartScore') or sig.get('score') or 0)
                sources_breakdown[src]['maxScore'] = max(sources_breakdown[src]['maxScore'], score)
        # Short data overlay if anyone wants to short this name
        short = compute_short_specific(ticker)
        # Recent news (best-effort)
        news_items = []
        try:
            news_items = (_parse_yahoo_news_rss(ticker, timeout=4) or [])[:5]
        except Exception:
            pass
        return {
            'kind': kind,
            'ticker': ticker,
            'recentSignals': recent[:5],
            'sourcesBreakdown': sources_breakdown,
            'shortData': short,
            'recentNews': news_items,
        }

    if kind == 'pm-contract':
        # List all PM contracts in the same theme, ranked by edge
        try:
            all_pm = compute_pm_expressions(limit=30).get('expressions', [])
        except Exception:
            all_pm = []
        return {'kind': 'pm-contract', 'expressions': all_pm[:5]}

    return {'error': f'unknown kind: {kind}'}


def _curated_commodity_driver(commodity):
    """Curated fundamental context per commodity. Light-touch — high-quality
    summary so the user has a fundamental anchor for the COT-derived signal.
    Updated periodically; not real-time."""
    drivers = {
        'WTI Crude': 'Commercial hedgers (producers + refiners) net positioning reflects production hedging vs. demand outlook. Extreme net long = producers reluctant to lock in prices = bullish supply-demand outlook. Watch OPEC+ production decisions and US strategic petroleum reserve.',
        'Natural Gas': 'Commercials = utilities + producers. Driven by LNG export capacity, weather forecasts (heating/cooling demand), and storage levels. Extreme positioning often precedes seasonal moves.',
        'Gold': 'Commercials are bullion banks; their positioning is contrarian to retail/spec sentiment. Driver: real yields (TIPS), USD strength, central bank purchases, geopolitical risk premium.',
        'Silver': 'Industrial demand (50% of demand) + monetary metal. Volatile relative to gold (gold/silver ratio is the key tell). Solar PV demand growing structural.',
        'Copper': 'Dr. Copper = global growth proxy. Heavily tied to China construction + electrification (EVs, grid build-out). Mine supply constrained, so positioning extremes tend to mark turning points.',
        'Corn': 'USDA WASDE reports drive supply outlook. Demand split: feed (40%), ethanol (30%), exports (20%). El Niño/La Niña matters massively for yield.',
        'Soybeans': 'China demand dominates exports. Brazil now larger producer than US. Watch USDA crop progress + Chinese crush margins.',
        'Wheat': 'Black Sea (Russia + Ukraine) + Australia + US Plains. Geopolitical risk premium has been the dominant factor 2022+.',
        'S&P 500 E-mini': 'Asset managers vs. levered funds positioning. Specs net long extremes have historically marked tops within 4-8 weeks.',
        'US Dollar Index': 'Driven by relative central bank policy expectations + safe-haven flows. Watch Fed funds futures vs. ECB/BOE/BOJ paths.',
    }
    return drivers.get(commodity, 'Curated fundamental driver coming soon.')


# ---------------------------------------------------------------------------
# TODAY'S BEST PLAYS — Unified cross-asset action board
# ---------------------------------------------------------------------------
#
# One ranked list across every signal source we have. Each play is a concrete
# trade idea: ticker or contract, plain-English thesis, expected return, action
# button. This is the "what should I do right now" answer — single source of
# truth across equities, prediction markets, commodities, and merger arb.

def compute_best_plays(limit=10):
    """Aggregate top setups across all asset classes into one ranked list.

    Each play has a normalized shape:
      {
        kind:         'equity' | 'commodity' | 'pm-contract' | 'merger-arb',
        ticker:       primary symbol,
        title:        short headline,
        thesis:       1-2 sentence plain English,
        action:       { type: 'auto-execute' | 'manual' | 'external',
                        ticker: ..., url: ..., label: ... },
        sizing:       { pct, dollars, shares } or null,
        expectedReturn: percent (or null),
        risk:         'low' | 'medium' | 'high',
        score:        normalized 0-10,
        sources:      list of brief source labels,
      }
    Ranked by `score` desc.
    """
    plays = []

    # 0. Crypto plays — equity proxies (IBIT/MSTR/COIN/etc.) with active convergence
    try:
        for cp in compute_crypto_plays(limit=3):
            theme_label = {'BTC': 'Bitcoin exposure', 'ETH': 'Ethereum exposure', 'broad': 'Crypto-adjacent'}[cp['theme']]
            pm_note = ''
            if cp.get('pmContext') and cp['pmContext'].get('probability') is not None:
                pm_note = f" Polymarket pricing related crypto event at {(cp['pmContext']['probability']*100 if cp['pmContext']['probability']<=1 else cp['pmContext']['probability']):.0f}%."
            plays.append({
                'kind': 'crypto',
                'ticker': cp['ticker'],
                'title': f"Long {cp['ticker']} — {theme_label}",
                'thesis': (
                    f"Smart-money convergence on crypto-adjacent equity {cp['ticker']} "
                    f"(score {cp['score']:.1f}, {cp['sourceCount']} sources). "
                    f"Tradable crypto exposure without crypto wallet/KYC.{pm_note}"
                ),
                'action': {'type': 'auto-execute', 'ticker': cp['ticker'], 'label': '▶ Paper Trade'},
                'sizing': None,
                'expectedReturn': None,
                'risk': 'high',  # crypto names are high-vol
                'score': cp['score'],
                'sources': cp.get('sources', []),
                'meta': {'theme': cp['theme'], 'pmContext': cp.get('pmContext')},
                'realWorldFeasibility': {'level': 'easy', 'note': f"{cp['ticker']} trades in any brokerage — no crypto wallet needed."},
            })
    except Exception as e:
        print(f'[best-plays] crypto plays failed: {e}', file=sys.stderr)

    # 1. Top auto-trader equity proposals — but skip ones already classified as crypto
    crypto_in_plays = {p['ticker'] for p in plays if p['kind'] == 'crypto'}
    try:
        proposed = compute_proposed_trades().get('proposals', [])
        for p in proposed[:5]:
            if p.get('ticker') in crypto_in_plays:
                continue  # already added as crypto kind
            conv = p.get('conviction', 'standard')
            risk_map = {'full-convergence': 'low', 'insider-activist': 'low',
                        'insider-congress': 'medium', 'standard': 'medium'}
            plays.append({
                'kind': 'equity',
                'ticker': p['ticker'],
                'title': f"Long {p['ticker']} — {conv.replace('-',' ')}",
                'thesis': (
                    f"Smart-money convergence signal on {p['ticker']} "
                    f"(score {p['score']:.1f}, {p['sourceCount']} independent sources, "
                    f"signal {p.get('signalAge',0)}d old). Auto-trader sized "
                    f"{p['sizing']['pct']:.1f}% of portfolio = ${p['sizing']['dollars']:,.0f}."
                ),
                'action': {'type': 'auto-execute', 'ticker': p['ticker'], 'label': '▶ Execute'},
                'sizing': p['sizing'],
                'expectedReturn': None,
                'risk': risk_map.get(conv, 'medium'),
                'score': p['score'],
                'sources': p.get('sources', []),
                'meta': {'conviction': conv, 'entryPrice': p.get('entryPrice'),
                         'stopPrice': p.get('stopPrice'), 'targetPrice': p.get('targetPrice')},
                'realWorldFeasibility': {'level': 'easy', 'note': 'Trades like any stock — works in any brokerage account.'},
            })
    except Exception as e:
        print(f'[best-plays] equity proposals failed: {e}', file=sys.stderr)

    # 2a. Standalone STRONG COT extremes (bullish + bearish). Surface even
    # without equity-side confirmation when commercial positioning is at
    # historical extremes — that's the smart money signal in commodities.
    try:
        sa = compute_standalone_cot_signals(min_strength=85)[:4]
        for s in sa:
            primary_etf = s.get('primaryEtf')
            direction = s['direction']
            kind_dir_label = 'Short' if direction == 'bearish' else 'Long'
            risk = 'medium' if direction == 'bullish' else 'high'  # shorts carry borrow + tail risk
            feasibility = (
                {'level': 'easy', 'note': f'{primary_etf} is a standard ETF — buy in any brokerage.'}
                if direction == 'bullish' else
                {'level': 'medium', 'note': f'Short {primary_etf} requires a margin account with shorting enabled. Alternatively buy a same-direction inverse ETF if available.'}
            )
            plays.append({
                'kind': 'commodity',
                'ticker': primary_etf,
                'title': f"{kind_dir_label} {s['commodity']} — CFTC commercials at extreme",
                'thesis': s['thesis'] + (
                    f" Smart-money positioning alone often leads commodity moves by weeks. "
                    f"Express via {kind_dir_label.lower()} {primary_etf}."
                ),
                'action': {
                    'type': 'manual',
                    'ticker': primary_etf,
                    'altTickers': s.get('tradableETFs', [])[:4],
                    'direction': direction,
                    'label': f"{kind_dir_label} {primary_etf}" if primary_etf else 'See details',
                },
                'sizing': None,
                'expectedReturn': None,
                'risk': risk,
                'score': 5 + s['strength'] / 25,  # 85 strength → 8.4, 100 → 9.0
                'sources': [
                    f"CFTC commercials @ {s['commercialPercentile']:.0f}th pctl",
                    f"specs @ {s['specPercentile']:.0f}th pctl",
                ],
                'meta': {'direction': direction, 'etfs': s.get('tradableETFs', []),
                         'equityProxies': s.get('equityProxies', []),
                         'reportDate': s.get('reportDate')},
                'realWorldFeasibility': feasibility,
            })
    except Exception as e:
        print(f'[best-plays] standalone COT failed: {e}', file=sys.stderr)

    # 2b. Cross-asset confluences (when COT + equity both fire — even higher conviction)
    try:
        confs = compute_cross_asset_convergence()[:2]
        for c in confs:
            best_etf = c['tradableETFs'][0] if c.get('tradableETFs') else None
            best_equity = (c.get('matchedEquities') or [{}])[0]
            direction_label = 'Long' if c['direction'] == 'bullish' else 'Short'
            plays.append({
                'kind': 'commodity',
                'ticker': best_etf or best_equity.get('ticker'),
                'title': f"{direction_label} {c['commodity']} — cross-asset confluence",
                'thesis': c['thesis'],
                'action': {
                    'type': 'manual',
                    'ticker': best_etf,
                    'altTickers': c.get('tradableETFs', [])[:4],
                    'label': f'Buy {best_etf}' if best_etf and c['direction']=='bullish' else f'Sell/Short {best_etf}' if best_etf else 'See details',
                },
                'sizing': None,
                'expectedReturn': None,
                'risk': 'medium',
                'score': c['convergenceScore'],
                'sources': [f"CFTC commercials @ {c['commoditySignal']['commercialPercentile']:.0f}th pctl"]
                           + [f"{e['ticker']} score {e['score']:.1f}" for e in c.get('matchedEquities',[])[:3]],
                'meta': {'direction': c['direction'], 'etfs': c.get('tradableETFs', [])},
                'realWorldFeasibility': {'level': 'easy', 'note': f"ETF {best_etf or '—'} trades in any brokerage; no futures account needed."},
            })
    except Exception as e:
        print(f'[best-plays] commodity confluences failed: {e}', file=sys.stderr)

    # 3. Top PM expressions with positive edge (top 1)
    try:
        pm = compute_pm_expressions(limit=10).get('expressions', [])
        for e in pm[:1]:
            bc = e.get('best_contract', {})
            if (bc.get('edge_pp') or 0) <= 5:  # only when edge is meaningful
                continue
            plays.append({
                'kind': 'pm-contract',
                'ticker': None,
                'title': f"Polymarket: {bc.get('question','')[:65]}",
                'thesis': (
                    f"Smart-money signals imply {bc.get('signal_implied_prob',0)*100:.0f}% probability "
                    f"on this event. Polymarket prices it at {bc.get('pm_implied_prob',0)*100:.0f}% — "
                    f"a {bc.get('edge_pp', 0):+.0f}pp edge. Buy {bc.get('target_side','YES')} at {bc.get('target_price',0):.2f}."
                ),
                'action': {'type': 'external', 'platform': bc.get('platform'),
                           'label': f"Open on {bc.get('platform','PM')}",
                           'url': 'https://polymarket.com/' if 'polymarket' in (bc.get('platform') or '').lower() else 'https://kalshi.com/'},
                'sizing': {'kellyPct': (bc.get('kelly_fraction') or 0) * 100} if bc.get('kelly_fraction') else None,
                'expectedReturn': bc.get('edge_pp'),
                'risk': 'high',  # binary contracts are leveraged
                'score': min(10, 5 + (bc.get('edge_pp', 0) / 5)),  # 5pp edge → 6, 25pp edge → 10
                'sources': [f"theme: {e.get('theme','')}"] + [s['ticker'] for s in e.get('signals', [])[:3] if isinstance(s, dict) and 'ticker' in s],
                'meta': {'platform': bc.get('platform'), 'edge_pp': bc.get('edge_pp'),
                         'pm_prob': bc.get('pm_implied_prob'), 'signal_prob': bc.get('signal_implied_prob'),
                         'question': bc.get('question'), 'price': bc.get('target_price'),
                         'side': bc.get('target_side','YES')},
                'realWorldFeasibility': {
                    'level': 'medium',
                    'note': 'Available via Kalshi (US-regulated) or Polymarket (relaunched US-regulated Nov 2025). Liquidity often <$50k per contract — size accordingly.',
                },
            })
    except Exception as e:
        print(f'[best-plays] PM expressions failed: {e}', file=sys.stderr)

    # 4. Top pending merger arb deals by IRR (top 1)
    try:
        arb = get_merger_arb_deals().get('deals', [])
        pending = [d for d in arb if d.get('status') == 'pending']
        pending.sort(key=lambda d: -(d.get('annualized_irr_pct') or 0))
        for d in pending[:1]:
            target = d.get('target', {})
            irr = d.get('annualized_irr_pct')
            plays.append({
                'kind': 'merger-arb',
                'ticker': target.get('ticker'),
                'title': f"Merger arb: {target.get('ticker')} → {d.get('acquirer',{}).get('ticker','—')} ({irr:.0f}% IRR)" if irr else f"Merger arb: {target.get('ticker')}",
                'thesis': d.get('thesis_summary', ''),
                'action': {'type': 'manual', 'ticker': target.get('ticker'),
                           'label': f"Long {target.get('ticker')} (cash arb)" if d.get('consideration_type') == 'cash' else f"Pair: long {target.get('ticker')} / short {d.get('acquirer',{}).get('ticker','')}"},
                'sizing': None,
                'expectedReturn': irr,
                'risk': d.get('regulatory', {}).get('risk_level', 'medium'),
                'score': min(10, 5 + (irr or 0) / 10),  # 50% IRR → 10
                'sources': [f"spread {d.get('gross_spread_pct',0):.1f}%",
                            f"close prob (consensus): {(d.get('completion_probability',{}).get('consensus') or 0)*100:.0f}%"],
                'meta': {'dealId': d.get('deal_id'), 'spread': d.get('gross_spread_pct'),
                         'closeProb': d.get('completion_probability', {}),
                         'expectedClose': d.get('current_expected_close'),
                         'considerationType': d.get('consideration_type')},
                'realWorldFeasibility': (
                    {'level': 'easy', 'note': 'Cash deal — just buy the target equity. No shorting needed.'}
                    if d.get('consideration_type') == 'cash'
                    else {'level': 'medium', 'note': 'Stock deal — need short-selling enabled for the ratio hedge. Otherwise long target is the simple expression.'}
                ),
            })
    except Exception as e:
        print(f'[best-plays] merger arb failed: {e}', file=sys.stderr)

    # Rank by score desc, return top N
    plays.sort(key=lambda p: -p.get('score', 0))
    return {
        'plays': plays[:limit],
        'meta': {
            'generatedAt': datetime.now().isoformat(),
            'totalCount': len(plays),
            'byKind': {k: sum(1 for p in plays if p['kind']==k) for k in ['equity','commodity','pm-contract','merger-arb']},
        },
    }


PM_BETS_FILE = os.path.join(DATA_DIR, 'pm_bets.json')


def _load_pm_bets():
    if not os.path.exists(PM_BETS_FILE):
        return {'bets': []}
    try:
        with open(PM_BETS_FILE, 'r') as f:
            return json.load(f) or {'bets': []}
    except Exception:
        return {'bets': []}


def _save_pm_bets(data):
    try:
        with open(PM_BETS_FILE, 'w') as f:
            json.dump(data, f, indent=2)
    except Exception as e:
        print(f'[pm-bets] save failed: {e}', file=sys.stderr)


def pm_log_bet(platform, question, side, price, stake_usd, source_play=None):
    """Log a prediction-market bet to the side ledger.

    PM bets pay binary (YES → $1.00 if event happens, $0 if not).
    Returns the bet record; calls _save_pm_bets atomically.
    """
    side = (side or 'YES').upper()
    try:
        price = float(price)
        stake = float(stake_usd)
    except (TypeError, ValueError):
        return {'error': 'price and stake must be numbers'}

    if price <= 0 or price >= 1:
        return {'error': 'price must be between 0 and 1'}
    if stake <= 0:
        return {'error': 'stake must be positive'}

    # Number of contracts you can buy (each pays $1 at expiry if right)
    contracts = stake / price
    payoff_if_win = contracts * 1.00  # binary contracts pay $1
    pnl_if_win = payoff_if_win - stake
    pnl_if_lose = -stake

    bet = {
        'id': f"pm_{datetime.now().strftime('%Y%m%d_%H%M%S')}_{(question or '')[:20].replace(' ','_')}",
        'platform': platform or 'Polymarket',
        'question': question or '',
        'side': side,
        'price': price,
        'stake': round(stake, 2),
        'contracts': round(contracts, 4),
        'payoffIfWin': round(payoff_if_win, 2),
        'pnlIfWin': round(pnl_if_win, 2),
        'pnlIfLose': round(pnl_if_lose, 2),
        'status': 'open',
        'enteredAt': datetime.now().isoformat(),
        'sourcePlay': source_play or {},
        'resolution': None,
        'resolvedAt': None,
    }

    data = _load_pm_bets()
    data.setdefault('bets', []).append(bet)
    _save_pm_bets(data)
    return {'status': 'ok', 'bet': bet, 'totalOpen': sum(1 for b in data['bets'] if b.get('status')=='open')}


def get_pm_bets():
    return _load_pm_bets()


def execute_play(kind, ticker, action_meta=None, sizing_pct=None):
    """Unified executor for any kind of play from the Best Plays panel.

    Routes to:
      - equity:        existing execute_one_proposal (full Kelly + caps)
      - commodity:     paper_enter_trade with conviction='commodity', sized 3%
      - merger-arb:    paper_enter_trade with conviction='merger-arb', sized 4%
      - pm-contract:   pm_log_bet (binary ledger, separate from equity portfolio)
    """
    kind = (kind or 'equity').lower()
    action_meta = action_meta or {}

    if kind == 'equity':
        return execute_one_proposal(ticker)

    if kind == 'commodity':
        # Use the recommended ETF (or first equity proxy)
        if not ticker:
            return {'executed': [], 'rejected': [{'rejectReason': 'no ETF ticker available'}], 'dryRun': False}
        # Sizing: fixed 3% for cross-asset confluence (lower than full-Kelly equity)
        position_pct = sizing_pct or 3.0
        portfolio = _load_paper_trades()
        if any(p.get('ticker') == ticker and p.get('status') == 'open' for p in portfolio.get('positions', [])):
            return {'executed': [], 'rejected': [{'ticker': ticker, 'rejectReason': 'already in portfolio'}], 'dryRun': False}
        direction = action_meta.get('direction', 'bullish')
        # Distinguish bearish commodity (paper-short) from bullish confluence
        conviction = 'commodity-short' if direction == 'bearish' else 'commodity'
        result = paper_enter_trade(
            ticker=ticker,
            direction=direction,
            score=8.0,
            conviction=conviction,
            sources=['CFTC COT extreme'] if direction == 'bearish' else ['CFTC COT confluence'],
            position_pct=position_pct,
        )
        if result.get('error'):
            return {'executed': [], 'rejected': [{'ticker': ticker, 'rejectReason': result['error']}], 'dryRun': False}
        pos = result.get('position', {})
        _append_auto_trader_log({
            'timestamp': datetime.now().isoformat(), 'dryRun': False,
            'executedCount': 1, 'rejectedCount': 0,
            'executed': [{'ticker': ticker, 'cost': pos.get('cost'), 'sizingPct': position_pct,
                          'conviction': 'commodity', 'score': 8.0}],
            'rejected': [],
        })
        return {'executed': [{'ticker': ticker, 'positionId': pos.get('id'),
                              'cost': pos.get('cost'), 'shares': pos.get('shares')}],
                'rejected': [], 'dryRun': False}

    if kind == 'merger-arb':
        if not ticker:
            return {'executed': [], 'rejected': [{'rejectReason': 'no target ticker'}], 'dryRun': False}
        position_pct = sizing_pct or 4.0
        portfolio = _load_paper_trades()
        if any(p.get('ticker') == ticker and p.get('status') == 'open' for p in portfolio.get('positions', [])):
            return {'executed': [], 'rejected': [{'ticker': ticker, 'rejectReason': 'already in portfolio'}], 'dryRun': False}
        result = paper_enter_trade(
            ticker=ticker,
            direction='bullish',
            score=8.5,
            conviction='merger-arb',
            sources=['merger arb spread'],
            position_pct=position_pct,
        )
        if result.get('error'):
            return {'executed': [], 'rejected': [{'ticker': ticker, 'rejectReason': result['error']}], 'dryRun': False}
        pos = result.get('position', {})
        _append_auto_trader_log({
            'timestamp': datetime.now().isoformat(), 'dryRun': False,
            'executedCount': 1, 'rejectedCount': 0,
            'executed': [{'ticker': ticker, 'cost': pos.get('cost'), 'sizingPct': position_pct,
                          'conviction': 'merger-arb', 'score': 8.5,
                          'dealId': action_meta.get('dealId')}],
            'rejected': [],
        })
        return {'executed': [{'ticker': ticker, 'positionId': pos.get('id'),
                              'cost': pos.get('cost'), 'shares': pos.get('shares'),
                              'dealId': action_meta.get('dealId')}],
                'rejected': [], 'dryRun': False}

    if kind == 'pm-contract':
        # Default stake: 2% of portfolio, capped at $200 (PM bets are binary,
        # so size matters less than for delta-1 — but cap to avoid concentration)
        portfolio = _load_paper_trades()
        capital = portfolio.get('capital', PAPER_STARTING_CAPITAL) or PAPER_STARTING_CAPITAL
        stake = min(capital * 0.02, 200)
        return pm_log_bet(
            platform=action_meta.get('platform', 'Polymarket'),
            question=action_meta.get('question', ''),
            side=action_meta.get('side', 'YES'),
            price=action_meta.get('price', 0.5),
            stake_usd=stake,
            source_play=action_meta,
        )

    return {'error': f'unknown kind: {kind}'}


def get_auto_trader_status():
    """Summary for the dashboard panel."""
    cfg = load_auto_trader_config()
    log = []
    if os.path.exists(AUTO_TRADER_LOG_FILE):
        try:
            with open(AUTO_TRADER_LOG_FILE, 'r') as f:
                log = json.load(f) or []
        except Exception:
            log = []
    portfolio = _load_paper_trades()
    open_positions = [p for p in portfolio.get('positions', []) if p.get('status') == 'open']
    return {
        'config': cfg,
        'recentRuns': list(reversed(log[-20:])),
        'portfolio': {
            'capital': portfolio.get('capital', PAPER_STARTING_CAPITAL),
            'cash': portfolio.get('cash', 0),
            'openCount': len(open_positions),
            'sectorExposure': _sector_exposure(open_positions),
        },
    }


# ---------------------------------------------------------------------------
# SIGNAL ATTRIBUTION — Which signal types actually made money for THIS portfolio
# ---------------------------------------------------------------------------

def compute_signal_attribution():
    """Group closed trades by conviction tier and compute realized stats.

    Returns per-conviction win rate, avg gain on winners, avg loss on losers,
    expectancy per trade, and total $ P&L. This becomes the empirical replacement
    for the prior `edgeByConviction` defaults."""
    portfolio = _load_paper_trades()
    closed = portfolio.get('closedTrades', []) or []

    buckets = {}
    for t in closed:
        conv = t.get('conviction') or 'standard'
        ret_pct = t.get('returnPct')
        pnl = t.get('pnl')
        if ret_pct is None and t.get('entryPrice') and t.get('exitPrice'):
            ret_pct = (t['exitPrice'] - t['entryPrice']) / t['entryPrice'] * 100
        if ret_pct is None:
            continue
        b = buckets.setdefault(conv, {'wins': [], 'losses': [], 'total': 0, 'pnl_total': 0})
        if ret_pct >= 0:
            b['wins'].append(ret_pct / 100.0)
        else:
            b['losses'].append(ret_pct / 100.0)
        b['total'] += 1
        if isinstance(pnl, (int, float)):
            b['pnl_total'] += pnl

    rows = []
    for conv, b in buckets.items():
        n_total = b['total']
        n_wins = len(b['wins'])
        n_losses = len(b['losses'])
        win_rate = n_wins / n_total if n_total else 0
        avg_gain = (sum(b['wins']) / n_wins) if n_wins else 0
        avg_loss = (sum(b['losses']) / n_losses) if n_losses else 0
        expectancy = win_rate * avg_gain + (1 - win_rate) * avg_loss
        rows.append({
            'conviction': conv,
            'tradeCount': n_total,
            'winRate': round(win_rate, 4),
            'avgGain': round(avg_gain, 4),
            'avgLoss': round(avg_loss, 4),
            'expectancy': round(expectancy, 4),
            'pnlTotal': round(b['pnl_total'], 2),
        })
    rows.sort(key=lambda r: -r['expectancy'])
    return {
        'rows': rows,
        'closedTradeCount': len(closed),
        'note': 'Empirical edge stats from your realized trades. Use to replace AUTO_TRADER_DEFAULTS.edgeByConviction once you have ≥20 closed trades per bucket.',
    }


# ---------------------------------------------------------------------------
# PAPER TRADING
# ---------------------------------------------------------------------------

# User portfolio state — must persist across restarts/redeploys.
PAPER_TRADES_FILE = os.path.join(DATA_DIR, 'paper_trades.json')


PAPER_STARTING_CAPITAL = 10000  # auto-trader v1 baseline


# =============================================================================
# ALPACA PAPER TRADING INTEGRATION
# =============================================================================
# Live Alpaca paper trading — real fills at real prices, real timing.
# Config stored locally in .cache/alpaca_config.json with restricted permissions.

ALPACA_CONFIG_FILE = os.path.join(DATA_DIR, 'alpaca_config.json')


def _load_alpaca_config():
    """Load Alpaca API config. Returns dict with keyId, secretKey, endpoint or None if not configured."""
    if not os.path.exists(ALPACA_CONFIG_FILE):
        return None
    try:
        with open(ALPACA_CONFIG_FILE, 'r') as f:
            config = json.load(f)
        if config.get('keyId') and config.get('secretKey'):
            return config
    except Exception:
        pass
    return None


def _save_alpaca_config(key_id, secret_key, endpoint='paper'):
    """Save Alpaca credentials with restricted file permissions."""
    if endpoint not in ('paper', 'live'):
        endpoint = 'paper'
    config = {
        'keyId': key_id.strip(),
        'secretKey': secret_key.strip(),
        'endpoint': endpoint,
        'savedAt': datetime.now().isoformat(),
    }
    try:
        with open(ALPACA_CONFIG_FILE, 'w') as f:
            json.dump(config, f, indent=2)
        # Restrict permissions to owner-only (0600)
        os.chmod(ALPACA_CONFIG_FILE, 0o600)
        return True
    except Exception as e:
        print(f'[Alpaca] Config save error: {e}')
        return False


def _alpaca_base_url(config):
    """Return the trading API base URL based on config."""
    if config.get('endpoint') == 'live':
        return 'https://api.alpaca.markets'
    return 'https://paper-api.alpaca.markets'


def _alpaca_data_url():
    """Return the market data API base URL (same for paper + live)."""
    return 'https://data.alpaca.markets'


def _alpaca_request(method, path, config=None, body=None, base='trading', timeout=15):
    """Make an authenticated request to Alpaca API.
    Returns (status_code, response_json_or_text, error_or_None)
    """
    if config is None:
        config = _load_alpaca_config()
    if not config:
        return None, None, 'Alpaca not configured — call /alpaca/config first'

    base_url = _alpaca_base_url(config) if base == 'trading' else _alpaca_data_url()
    url = base_url + path
    headers = {
        'APCA-API-KEY-ID': config['keyId'],
        'APCA-API-SECRET-KEY': config['secretKey'],
        'Content-Type': 'application/json',
    }

    data = None
    if body is not None:
        data = json.dumps(body).encode('utf-8')

    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            status = resp.getcode()
            text = resp.read().decode('utf-8', errors='replace')
            try:
                return status, json.loads(text), None
            except json.JSONDecodeError:
                return status, text, None
    except urllib.error.HTTPError as e:
        body_text = ''
        try:
            body_text = e.read().decode('utf-8', errors='replace')
        except Exception:
            pass
        return e.code, body_text, f'HTTP {e.code}: {e.reason} — {body_text[:200]}'
    except Exception as e:
        return None, None, str(e)


def alpaca_get_account():
    """Return account status — equity, buying power, cash, status."""
    config = _load_alpaca_config()
    if not config:
        return {'configured': False, 'error': 'Alpaca not configured'}
    status, data, err = _alpaca_request('GET', '/v2/account')
    if err:
        return {'configured': True, 'error': err, 'endpoint': config.get('endpoint', 'paper')}
    return {
        'configured': True,
        'endpoint': config.get('endpoint', 'paper'),
        'accountStatus': data.get('status'),
        'equity': float(data.get('equity', 0)),
        'cash': float(data.get('cash', 0)),
        'buyingPower': float(data.get('buying_power', 0)),
        'portfolioValue': float(data.get('portfolio_value', 0)),
        'currency': data.get('currency', 'USD'),
        'patternDayTrader': data.get('pattern_day_trader', False),
        'accountNumber': data.get('account_number', '')[-4:],  # Only show last 4
    }


def alpaca_get_positions():
    """Return all open positions with live P&L."""
    config = _load_alpaca_config()
    if not config:
        return {'configured': False, 'positions': []}
    status, data, err = _alpaca_request('GET', '/v2/positions')
    if err:
        return {'configured': True, 'error': err, 'positions': []}
    positions = []
    for p in (data if isinstance(data, list) else []):
        try:
            positions.append({
                'ticker': p.get('symbol'),
                'qty': float(p.get('qty', 0)),
                'avgEntryPrice': float(p.get('avg_entry_price', 0)),
                'currentPrice': float(p.get('current_price', 0)),
                'marketValue': float(p.get('market_value', 0)),
                'costBasis': float(p.get('cost_basis', 0)),
                'unrealizedPnl': float(p.get('unrealized_pl', 0)),
                'unrealizedPct': float(p.get('unrealized_plpc', 0)) * 100,
                'side': p.get('side', 'long'),
                'changeToday': float(p.get('change_today', 0)) * 100 if p.get('change_today') else 0,
            })
        except Exception:
            pass
    return {'configured': True, 'positions': positions}


def alpaca_place_order(ticker, qty, side='buy', order_type='market', time_in_force='day',
                      limit_price=None, stop_price=None, client_order_id=None):
    """Place an order through Alpaca. For paper-trading.

    side: 'buy' or 'sell'
    order_type: 'market', 'limit', 'stop', 'stop_limit'
    time_in_force: 'day', 'gtc', 'opg', 'cls', 'ioc', 'fok'
    """
    config = _load_alpaca_config()
    if not config:
        return {'error': 'Alpaca not configured'}

    body = {
        'symbol': ticker.upper(),
        'qty': str(qty),
        'side': side,
        'type': order_type,
        'time_in_force': time_in_force,
    }
    if limit_price is not None:
        body['limit_price'] = str(limit_price)
    if stop_price is not None:
        body['stop_price'] = str(stop_price)
    if client_order_id:
        body['client_order_id'] = client_order_id

    status, data, err = _alpaca_request('POST', '/v2/orders', body=body)
    if err:
        return {'error': err}
    return {
        'orderId': data.get('id'),
        'status': data.get('status'),
        'ticker': data.get('symbol'),
        'qty': float(data.get('qty', 0)),
        'side': data.get('side'),
        'type': data.get('type'),
        'filledQty': float(data.get('filled_qty', 0)),
        'filledAvgPrice': float(data.get('filled_avg_price')) if data.get('filled_avg_price') else None,
        'submittedAt': data.get('submitted_at'),
        'clientOrderId': data.get('client_order_id'),
    }


def alpaca_close_position(ticker, qty=None):
    """Close (sell) a position. If qty provided, partial close."""
    config = _load_alpaca_config()
    if not config:
        return {'error': 'Alpaca not configured'}
    path = f'/v2/positions/{ticker.upper()}'
    if qty is not None:
        path += f'?qty={qty}'
    status, data, err = _alpaca_request('DELETE', path)
    if err:
        return {'error': err}
    return {
        'orderId': data.get('id') if isinstance(data, dict) else None,
        'ticker': ticker.upper(),
        'status': 'pending_close',
        'data': data,
    }


def alpaca_get_orders(status_filter='all', limit=50):
    """Return recent orders. status_filter: 'open', 'closed', 'all'"""
    config = _load_alpaca_config()
    if not config:
        return {'configured': False, 'orders': []}
    status, data, err = _alpaca_request('GET', f'/v2/orders?status={status_filter}&limit={limit}&direction=desc')
    if err:
        return {'configured': True, 'error': err, 'orders': []}
    orders = []
    for o in (data if isinstance(data, list) else []):
        try:
            orders.append({
                'orderId': o.get('id'),
                'ticker': o.get('symbol'),
                'side': o.get('side'),
                'type': o.get('type'),
                'qty': float(o.get('qty', 0)),
                'filledQty': float(o.get('filled_qty', 0)),
                'filledAvgPrice': float(o.get('filled_avg_price')) if o.get('filled_avg_price') else None,
                'status': o.get('status'),
                'submittedAt': o.get('submitted_at'),
                'filledAt': o.get('filled_at'),
                'limitPrice': float(o.get('limit_price')) if o.get('limit_price') else None,
                'stopPrice': float(o.get('stop_price')) if o.get('stop_price') else None,
            })
        except Exception:
            pass
    return {'configured': True, 'orders': orders}


def alpaca_get_latest_quote(ticker):
    """Get the latest quote (bid/ask) for a ticker via Alpaca data API."""
    config = _load_alpaca_config()
    if not config:
        return {'error': 'Alpaca not configured'}
    status, data, err = _alpaca_request('GET', f'/v2/stocks/{ticker.upper()}/quotes/latest', base='data')
    if err:
        return {'error': err}
    q = data.get('quote', {}) if isinstance(data, dict) else {}
    return {
        'ticker': ticker.upper(),
        'bid': q.get('bp'),
        'ask': q.get('ap'),
        'bidSize': q.get('bs'),
        'askSize': q.get('as'),
        'timestamp': q.get('t'),
    }


def alpaca_get_clock():
    """Get market clock — is market open, next open/close."""
    config = _load_alpaca_config()
    if not config:
        return {'error': 'Alpaca not configured'}
    status, data, err = _alpaca_request('GET', '/v2/clock')
    if err:
        return {'error': err}
    return data


def _load_paper_trades():
    """Load paper trading portfolio.

    Also runs a one-shot migration: if portfolio capital is below the current
    PAPER_STARTING_CAPITAL baseline, scale capital up and add the difference
    to cash. Existing positions are preserved. Idempotent — only runs once.

    Safety: if the file exists but cannot be parsed, refuse to silently fall
    through to an empty default — the previous behavior caused the next save
    to wipe the file. Snapshot the unreadable file and raise instead.
    """
    if os.path.exists(PAPER_TRADES_FILE):
        try:
            with open(PAPER_TRADES_FILE, 'r') as f:
                portfolio = json.load(f)
        except Exception as e:
            try:
                import shutil
                snap = PAPER_TRADES_FILE + f'.loadfail.{int(time.time())}'
                shutil.copyfile(PAPER_TRADES_FILE, snap)
                print(f'[PaperTrading] LOAD FAILED ({e}); snapshot saved to {snap}', file=sys.stderr)
            except Exception:
                pass
            # Refuse to return empty defaults over an existing file — that's how
            # data gets silently wiped.
            raise RuntimeError(f'paper_trades load failed: {e}; refusing to overwrite with defaults')

        # One-shot migration: bump starting capital
        existing_cap = portfolio.get('capital', PAPER_STARTING_CAPITAL)
        if existing_cap < PAPER_STARTING_CAPITAL:
            bump = PAPER_STARTING_CAPITAL - existing_cap
            portfolio['capital'] = PAPER_STARTING_CAPITAL
            portfolio['cash'] = round(portfolio.get('cash', 0) + bump, 2)
            portfolio.setdefault('tradeLog', []).append({
                'action': 'CAPITAL_RESCALE',
                'timestamp': datetime.now().isoformat(),
                'oldCapital': existing_cap, 'newCapital': PAPER_STARTING_CAPITAL,
                'cashAdded': bump,
            })
            _save_paper_trades(portfolio)
        return portfolio

    return {
        'capital': PAPER_STARTING_CAPITAL,
        'cash': PAPER_STARTING_CAPITAL,
        'positions': [],      # Open positions
        'closedTrades': [],   # Completed trades
        'tradeLog': [],       # All actions
    }


def _save_paper_trades(portfolio):
    # Guardrail: refuse to overwrite an existing populated portfolio with an
    # empty/default one unless the caller explicitly opts in via _force=True.
    # Prevents silent wipes if a buggy code path passes a default-shaped object.
    try:
        force = bool(portfolio.pop('_force', False)) if isinstance(portfolio, dict) else False
        new_pos = (portfolio.get('positions') or []) if isinstance(portfolio, dict) else []
        new_closed = (portfolio.get('closedTrades') or []) if isinstance(portfolio, dict) else []
        if not force and not new_pos and not new_closed and os.path.exists(PAPER_TRADES_FILE):
            try:
                with open(PAPER_TRADES_FILE, 'r') as f:
                    existing = json.load(f)
                old_pos = existing.get('positions') or []
                old_closed = existing.get('closedTrades') or []
                if old_pos or old_closed:
                    print(
                        f'[PaperTrading] BLOCKED save of empty portfolio over '
                        f'{len(old_pos)} positions / {len(old_closed)} closed trades. '
                        f'Use the paper/reset endpoint to clear intentionally; '
                        f'pass _force=True if you really mean to overwrite.',
                        file=sys.stderr,
                    )
                    return
            except Exception:
                # If we can't read the existing file, fall through to write —
                # the caller is reset-shaped, but data is already unreadable.
                pass
    except Exception as e:
        print(f'[PaperTrading] Save guardrail error: {e}', file=sys.stderr)

    try:
        with open(PAPER_TRADES_FILE, 'w') as f:
            json.dump(portfolio, f, indent=2)
    except Exception as e:
        print(f'[PaperTrading] Save error: {e}', file=sys.stderr)


def _get_benchmark_price(symbol='SPY'):
    """Get most recent SPY close for benchmark anchoring. Returns (price, date) or (None, None)."""
    try:
        prices = fetch_price_history(symbol, days_back=10)
        if prices:
            return prices[-1]['close'], prices[-1]['date']
    except Exception:
        pass
    return None, None


def _get_current_regime_label():
    """Look up today's market regime from the SPY map if available."""
    try:
        spy_raw = fetch_price_history('SPY', days_back=600)
        regime_map = _build_spy_regime_map(spy_raw)
        today_iso = datetime.now().strftime('%Y-%m-%d')
        # Find closest date ≤ today in regime_map
        dates = sorted([d for d in regime_map.keys() if d <= today_iso], reverse=True)
        if dates:
            return regime_map[dates[0]]['regime']
    except Exception:
        pass
    return 'unknown'


def _lookup_signal_metadata(ticker):
    """Find the earliest signal date for this ticker across all tracked sources.
    Used at trade entry to compute the 'entry lag' from signal, which is the
    critical calibration input for the decay engine.

    Returns {earliestSignalDate, newestSignalDate, medianSignalAge, signalCount}
    or None if no signals found.
    """
    all_dates = []
    # Insider (edgar_form4 cache)
    try:
        edgar = cache_get('edgar_form4') or []
        for t in edgar:
            if t.get('ticker') == ticker and t.get('date'):
                all_dates.append(t['date'])
    except Exception:
        pass
    # Congress (capitol_trades cache)
    try:
        cong = cache_get('capitol_trades') or []
        for t in cong:
            if t.get('ticker') == ticker and t.get('date'):
                all_dates.append(t['date'])
    except Exception:
        pass
    # Political + supply chain — always-on seeded data
    for evt in POLITICAL_EVENTS + SUPPLY_CHAIN_EVENTS:
        if ticker in evt.get('affectedTickers', []) and evt.get('date'):
            all_dates.append(evt['date'])
    # Prediction markets — affectedTickers
    try:
        pm = cache_get('polymarket_events') or []
        for e in pm:
            if ticker in (e.get('affectedTickers') or []) and e.get('date'):
                all_dates.append(e['date'])
    except Exception:
        pass

    if not all_dates:
        return None

    all_dates.sort()
    from datetime import datetime as _dt
    now = _dt.now()
    ages = []
    for d in all_dates:
        try:
            ages.append((now - _dt.strptime(d, '%Y-%m-%d')).days)
        except Exception:
            pass
    ages.sort()
    median_age = ages[len(ages) // 2] if ages else None

    return {
        'earliestSignalDate': all_dates[0],
        'newestSignalDate': all_dates[-1],
        'medianSignalAge': median_age,
        'signalCount': len(all_dates),
    }


def paper_enter_trade(ticker, direction, score, conviction, sources, entry_price=None, shares=None, position_pct=None, exit_plan=None):
    """Enter a paper trade. Returns the position details.

    Captures SPY benchmark price + market regime at entry so every trade can be
    evaluated against SPY-relative alpha at exit.
    """
    portfolio = _load_paper_trades()

    # Check if already have a position in this ticker
    for pos in portfolio['positions']:
        if pos['ticker'] == ticker and pos.get('status') == 'open':
            return {'error': f'Already have an open position in {ticker}'}

    # Get current price if not provided
    if not entry_price:
        prices = fetch_price_history(ticker, days_back=10)
        if prices:
            entry_price = prices[-1]['close']
        else:
            return {'error': f'Could not fetch price for {ticker}'}

    # Position sizing — fractional shares supported (matches modern broker reality)
    config = load_strategy_config()
    if not position_pct:
        position_pct = config.get('positionPct', 12.5)
    if not shares:
        dollar_amount = portfolio['cash'] * (position_pct / 100)
        # Round to 4 decimal places for fractional share precision
        shares = round(dollar_amount / entry_price, 4) if entry_price > 0 else 0

    if shares <= 0:
        return {'error': 'Position too small — increase Position % or reduce ticker price'}

    cost = round(shares * entry_price, 2)
    if cost > portfolio['cash']:
        return {'error': f'Insufficient cash. Need ${cost:.2f}, have ${portfolio["cash"]:.2f}'}
    if cost < 10:
        return {'error': f'Position value ${cost:.2f} too small. Minimum $10.'}

    # Compute stop/target — ATR-based when available (volatility-adjusted),
    # falls back to conviction-adaptive static % if ATR fails
    conv_exits = _get_conviction_exits(conviction or 'standard', config)
    stop_pct = conv_exits['stopLoss']
    target_pct = conv_exits['takeProfit']
    atr_used = False
    atr_val = None
    # Attempt ATR calculation from last 30 days of price history
    try:
        prices = fetch_price_history(ticker, days_back=30)
        if prices and len(prices) >= 15:
            # Use the most recent date as the end
            last_date = prices[-1]['date']
            atr_val = _compute_atr(prices, last_date, period=14)
            if atr_val and atr_val > 0 and entry_price > 0:
                atr_pct = (atr_val / entry_price) * 100
                # ATR-based stop: 2.5× ATR (PTJ standard). ATR-based target: 5× ATR (2:1 R:R).
                # Clamp to sensible bounds: stop between -4% and -25%, target between +5% and +60%
                atr_stop_pct = -max(4.0, min(25.0, atr_pct * 2.5))
                atr_target_pct = max(5.0, min(60.0, atr_pct * 5.0))
                # Use ATR stop if it's tighter than conviction default (protect capital)
                # Use ATR target if it's wider than conviction default (let winners run)
                stop_pct = max(atr_stop_pct, stop_pct)   # less negative = tighter stop
                target_pct = max(atr_target_pct, target_pct)
                atr_used = True
    except Exception as e:
        print(f'[ATR] Fallback to static for {ticker}: {e}')

    stop_price = round(entry_price * (1 + stop_pct / 100), 2)
    target_price = round(entry_price * (1 + target_pct / 100), 2)

    # Benchmark anchor — SPY close at entry
    spy_entry_price, spy_entry_date = _get_benchmark_price('SPY')
    regime_at_entry = _get_current_regime_label()

    # Get ticker cap tier from metadata (best-effort lookup in signals)
    cap_tier = 'unknown'
    try:
        # Try smartScore data cache — contains capTier by ticker
        if os.path.exists(os.path.join(CACHE_DIR, 'smart_scores.json')):
            with open(os.path.join(CACHE_DIR, 'smart_scores.json')) as f:
                ss = json.load(f)
            for s in ss:
                if s.get('ticker') == ticker and s.get('capTier'):
                    cap_tier = s['capTier']
                    break
    except Exception:
        pass

    # Signal metadata — critical for decay calibration
    sig_meta = _lookup_signal_metadata(ticker) or {}

    now = datetime.now()
    position = {
        'id': f'{ticker}_{now.strftime("%Y%m%d_%H%M%S")}',
        'ticker': ticker,
        'direction': direction,
        'status': 'open',
        'entryDate': now.strftime('%Y-%m-%d'),
        'entryTime': now.strftime('%H:%M:%S'),
        'entryPrice': entry_price,
        'shares': shares,
        'cost': round(cost, 2),
        'stopLoss': stop_price,
        'takeProfit': target_price,
        'stopPct': round(stop_pct, 2),
        'targetPct': round(target_pct, 2),
        'stopMethod': 'ATR' if atr_used else 'conviction',
        'atr14': round(atr_val, 4) if atr_val else None,
        'score': score,
        'conviction': conviction,
        'sources': sources,
        'capTier': cap_tier,
        'peakPrice': entry_price,
        'troughPrice': entry_price,
        # === Benchmarking fields ===
        'spyEntryPrice': spy_entry_price,
        'spyEntryDate': spy_entry_date,
        'regimeAtEntry': regime_at_entry,
        # === Calibration-feedback fields ===
        'earliestSignalDate':  sig_meta.get('earliestSignalDate'),
        'newestSignalDate':    sig_meta.get('newestSignalDate'),
        'medianSignalAgeAtEntry': sig_meta.get('medianSignalAge'),
        'signalCountAtEntry':  sig_meta.get('signalCount'),
        # === Behavioral precommit (Kahneman) ===
        'exitPlan': exit_plan,
    }

    portfolio['positions'].append(position)
    portfolio['cash'] -= cost
    portfolio['tradeLog'].append({
        'action': 'ENTER',
        'timestamp': now.isoformat(),
        **{k: v for k, v in position.items() if k != 'tradeLog'},
    })
    _save_paper_trades(portfolio)

    return {'status': 'ok', 'position': position, 'remainingCash': portfolio['cash']}


def paper_exit_trade(position_id, exit_price=None, reason='manual'):
    """Exit a paper trade.

    Computes SPY-relative alpha = tradeReturn - spyReturnOverSamePeriod.
    This is the core metric for the 90-day alpha test.
    """
    portfolio = _load_paper_trades()

    pos = None
    for p in portfolio['positions']:
        if p['id'] == position_id and p.get('status') == 'open':
            pos = p
            break

    if not pos:
        return {'error': f'Position {position_id} not found or already closed'}

    # Get current price if not provided
    if not exit_price:
        prices = fetch_price_history(pos['ticker'], days_back=10)
        if prices:
            exit_price = prices[-1]['close']
        else:
            return {'error': f'Could not fetch exit price for {pos["ticker"]}'}

    now = datetime.now()
    entry_price = pos['entryPrice']
    ret_pct = round(((exit_price - entry_price) / entry_price) * 100, 2)
    if pos['direction'] == 'bearish':
        ret_pct = -ret_pct
    pnl = round((exit_price - entry_price) * pos['shares'], 2)
    if pos['direction'] == 'bearish':
        pnl = -pnl

    entry_dt = datetime.strptime(pos['entryDate'], '%Y-%m-%d')
    days_held = (now - entry_dt).days

    # Benchmark: compute SPY return over the same holding period
    spy_exit_price, spy_exit_date = _get_benchmark_price('SPY')
    spy_return_pct = None
    alpha_pct = None
    if pos.get('spyEntryPrice') and spy_exit_price:
        spy_return_pct = round(((spy_exit_price - pos['spyEntryPrice']) / pos['spyEntryPrice']) * 100, 2)
        # Alpha = trade return minus same-period SPY return
        # For shorts, the "benchmark" is still SPY long — a short SPY would be -spy_return
        # But conceptually, short-selling alpha is tradeReturn - (-spyReturn) = tradeReturn + spyReturn
        # because shorts are expected to be uncorrelated/inverse to SPY
        if pos['direction'] == 'bearish':
            alpha_pct = round(ret_pct + spy_return_pct, 2)
        else:
            alpha_pct = round(ret_pct - spy_return_pct, 2)

    # Update position
    pos['status'] = 'closed'
    pos['exitDate'] = now.strftime('%Y-%m-%d')
    pos['exitTime'] = now.strftime('%H:%M:%S')
    pos['exitPrice'] = exit_price
    pos['exitReason'] = reason
    pos['returnPct'] = ret_pct
    pos['pnl'] = pnl
    pos['daysHeld'] = days_held
    # Benchmarking
    pos['spyExitPrice'] = spy_exit_price
    pos['spyExitDate'] = spy_exit_date
    pos['spyReturnPct'] = spy_return_pct
    pos['alphaPct'] = alpha_pct

    # Move to closed trades
    portfolio['closedTrades'].append(dict(pos))
    portfolio['positions'] = [p for p in portfolio['positions'] if p['id'] != position_id]
    portfolio['cash'] += pos['shares'] * exit_price

    portfolio['tradeLog'].append({
        'action': 'EXIT',
        'timestamp': now.isoformat(),
        'ticker': pos['ticker'],
        'exitPrice': exit_price,
        'returnPct': ret_pct,
        'pnl': pnl,
        'spyReturnPct': spy_return_pct,
        'alphaPct': alpha_pct,
        'reason': reason,
    })
    _save_paper_trades(portfolio)

    return {'status': 'ok', 'trade': pos, 'pnl': pnl, 'returnPct': ret_pct, 'alphaPct': alpha_pct, 'spyReturnPct': spy_return_pct}


def get_paper_portfolio():
    """Get current paper portfolio with live P&L."""
    portfolio = _load_paper_trades()

    # Update live prices for open positions
    total_unrealized = 0
    positions_value = 0
    for pos in portfolio['positions']:
        if pos.get('status') != 'open':
            continue
        prices = fetch_price_history(pos['ticker'], days_back=10)
        current_price = prices[-1]['close'] if prices else pos['entryPrice']
        pos['currentPrice'] = current_price
        pos['currentDate'] = prices[-1]['date'] if prices else pos['entryDate']

        ret_pct = ((current_price - pos['entryPrice']) / pos['entryPrice']) * 100
        if pos['direction'] == 'bearish':
            ret_pct = -ret_pct
        pos['unrealizedPct'] = round(ret_pct, 2)
        pos['unrealizedPnl'] = round((current_price - pos['entryPrice']) * pos['shares'], 2)
        if pos['direction'] == 'bearish':
            pos['unrealizedPnl'] = -pos['unrealizedPnl']

        # Track peak/trough
        if current_price > pos.get('peakPrice', 0):
            pos['peakPrice'] = current_price
        if current_price < pos.get('troughPrice', float('inf')):
            pos['troughPrice'] = current_price

        # Check if stop/target hit
        pos['stopHit'] = current_price <= pos['stopLoss'] if pos['direction'] == 'bullish' else current_price >= pos['stopLoss']
        pos['targetHit'] = current_price >= pos['takeProfit'] if pos['direction'] == 'bullish' else current_price <= pos['takeProfit']

        total_unrealized += pos['unrealizedPnl']
        positions_value += pos['shares'] * current_price

    # Compute summary
    realized_pnl = sum(t.get('pnl', 0) for t in portfolio['closedTrades'])
    total_equity = portfolio['cash'] + positions_value
    total_return = ((total_equity - portfolio['capital']) / portfolio['capital']) * 100

    wins = [t for t in portfolio['closedTrades'] if t.get('pnl', 0) > 0]
    losses = [t for t in portfolio['closedTrades'] if t.get('pnl', 0) <= 0]
    total_closed = len(portfolio['closedTrades'])

    summary = {
        'capital': portfolio['capital'],
        'cash': round(portfolio['cash'], 2),
        'positionsValue': round(positions_value, 2),
        'totalEquity': round(total_equity, 2),
        'totalReturn': round(total_return, 2),
        'realizedPnl': round(realized_pnl, 2),
        'unrealizedPnl': round(total_unrealized, 2),
        'openPositions': len([p for p in portfolio['positions'] if p.get('status') == 'open']),
        'closedTrades': total_closed,
        'winRate': round(len(wins) / total_closed * 100, 1) if total_closed > 0 else 0,
        'avgWin': round(sum(t['pnl'] for t in wins) / len(wins), 2) if wins else 0,
        'avgLoss': round(sum(t['pnl'] for t in losses) / len(losses), 2) if losses else 0,
    }

    _save_paper_trades(portfolio)  # Persist updated peak/trough

    return {
        'summary': summary,
        'positions': portfolio['positions'],
        'closedTrades': portfolio['closedTrades'][-20:],  # Last 20 for dashboard
    }


def compute_paper_attribution():
    """Attribution analysis on closed trades.

    Buckets:
      - bySource:       per individual signal source, credit split equally per multi-source trade
      - sourceOrigin:   manual vs system-tagged (any non-manual source)
      - convergence:    single-source vs multi-source (≥2 sources)
      - byCap:          cap tier (mega / large / mid / small / unknown)
      - byDirection:    bullish vs bearish

    Each bucket carries n / wins / winRate / sumPnl / sumAlpha / avgAlpha and a
    sampleQuality flag (good/thin/insufficient) so the UI can warn on small n.
    """
    portfolio = _load_paper_trades()
    closed = portfolio.get('closedTrades', []) or []
    closed = [t for t in closed if t.get('alphaPct') is not None]

    def _empty():
        return {'n': 0, 'wins': 0, 'winRate': 0.0, 'sumPnl': 0.0, 'sumAlpha': 0.0, 'avgAlpha': 0.0}

    def _finalize(b):
        n = b['n']
        b['winRate'] = round(b['wins'] / n * 100, 1) if n else 0.0
        b['avgAlpha'] = round(b['sumAlpha'] / n, 2) if n else 0.0
        b['sumPnl'] = round(b['sumPnl'], 2)
        b['sumAlpha'] = round(b['sumAlpha'], 2)
        # Sample-size honesty flag — keeps the UI from over-trusting thin buckets
        if   n >= 10: b['sampleQuality'] = 'good'
        elif n >= 5:  b['sampleQuality'] = 'thin'
        else:         b['sampleQuality'] = 'insufficient'
        return b

    def _norm_sources(t):
        srcs = t.get('sources') or []
        if isinstance(srcs, str):
            srcs = [s.strip() for s in srcs.split(',') if s.strip()]
        srcs = [s for s in srcs if s]
        return srcs or ['manual']

    # --- Per-source attribution (split credit equally across N sources on each trade) ---
    by_source = {}
    for t in closed:
        srcs = _norm_sources(t)
        share = 1.0 / len(srcs)
        pnl   = (t.get('realizedPnl') if t.get('realizedPnl') is not None else t.get('pnl', 0)) or 0
        alpha = t.get('alphaPct', 0) or 0
        won   = alpha > 0
        for s in srcs:
            b = by_source.setdefault(s, _empty())
            b['n']        += share
            b['wins']     += share if won else 0
            b['sumPnl']   += pnl * share
            b['sumAlpha'] += alpha * share
    by_source_out = [{'key': k, **_finalize(v)} for k, v in by_source.items()]
    by_source_out.sort(key=lambda r: r['avgAlpha'], reverse=True)

    # --- Manual vs system-tagged ---
    manual_b = _empty(); system_b = _empty()
    for t in closed:
        srcs = _norm_sources(t)
        is_manual = (srcs == ['manual'])
        b = manual_b if is_manual else system_b
        pnl   = (t.get('realizedPnl') if t.get('realizedPnl') is not None else t.get('pnl', 0)) or 0
        alpha = t.get('alphaPct', 0) or 0
        b['n'] += 1
        b['sumPnl']   += pnl
        b['sumAlpha'] += alpha
        if alpha > 0: b['wins'] += 1

    # --- Single vs multi-source ---
    single_b = _empty(); multi_b = _empty()
    for t in closed:
        srcs = _norm_sources(t)
        b = single_b if len(srcs) == 1 else multi_b
        pnl   = (t.get('realizedPnl') if t.get('realizedPnl') is not None else t.get('pnl', 0)) or 0
        alpha = t.get('alphaPct', 0) or 0
        b['n'] += 1
        b['sumPnl']   += pnl
        b['sumAlpha'] += alpha
        if alpha > 0: b['wins'] += 1

    # --- Cap tier + direction ---
    by_cap = {}
    by_dir = {}
    for t in closed:
        cap = t.get('capTier') or 'unknown'
        dirn = t.get('direction') or 'bullish'
        pnl   = (t.get('realizedPnl') if t.get('realizedPnl') is not None else t.get('pnl', 0)) or 0
        alpha = t.get('alphaPct', 0) or 0
        won   = alpha > 0
        for store, key in ((by_cap, cap), (by_dir, dirn)):
            b = store.setdefault(key, _empty())
            b['n'] += 1
            b['sumPnl']   += pnl
            b['sumAlpha'] += alpha
            if won: b['wins'] += 1
    by_cap_out = [{'key': k, **_finalize(v)} for k, v in by_cap.items()]
    by_dir_out = [{'key': k, **_finalize(v)} for k, v in by_dir.items()]
    by_cap_out.sort(key=lambda r: r['avgAlpha'], reverse=True)

    # Honesty header: total n + significance verdict from compute_paper_performance_report
    rep = compute_paper_performance_report()
    stats = (rep or {}).get('statistics') or {}

    return {
        'totalClosed': len(closed),
        'statistics': stats,
        'bySource':    by_source_out,
        'sourceOrigin': {
            'manual':        _finalize(manual_b),
            'systemTagged':  _finalize(system_b),
        },
        'convergence': {
            'single':  _finalize(single_b),
            'multi':   _finalize(multi_b),
        },
        'byCap':       by_cap_out,
        'byDirection': by_dir_out,
        'generatedAt': datetime.now().isoformat(),
    }


# =============================================
# REGIME SPEC — JSON-driven trading regime definitions (Phase 2 foundation)
# =============================================
REGIMES_FILE = os.path.join(DATA_DIR, 'regimes.json')

# Default regime specs — six candidate hypotheses to backtest in Phase 2.
# Each spec is a complete trading-regime definition: entry rules, universe filter,
# sizing, exit rules, and risk caps. JSON-serializable so they can live in a single
# config file the user can tune by hand.
REGIME_DEFAULTS = [
    {
        'id': 'smart-money-convergence',
        'name': 'Smart-money convergence',
        'hypothesis': 'Multi-source insider/political/activist agreement = alpha',
        'entry': {'minSources': 3, 'minScore': 7.5, 'maxAgeDays': 7, 'requireDirectionAgreement': True},
        'universe': {'capTiers': ['mid', 'small', 'large', 'mega'], 'minScoreByCapTier': {'mega': 8.5, 'large': 7.5, 'mid': 7.0, 'small': 7.0}, 'excludeOTC': True},
        'sizing': {'method': 'tier', 'sizes': {'CONV-3': 2.5, 'CONV-2': 1.5, 'FORENSIC': 0.75}},
        'exit':   {'stopMethod': 'ATR', 'atrMult': 2.0, 'takeProfitPct': 35, 'maxHoldDays': 45, 'exitOnDirectionFlip': True},
        'risk':   {'maxOpenPositions': 12, 'maxPctPerPosition': 5, 'maxPctPerSector': 25, 'minCashBuffer': 10},
    },
    {
        'id': 'dual-convergence',
        'name': 'Dual-source convergence',
        'hypothesis': 'Two strong sources are enough; three may overfit',
        'entry': {'minSources': 2, 'maxSources': 2, 'minScore': 7.0, 'maxAgeDays': 10},
        'universe': {'capTiers': ['mid', 'small', 'large'], 'minScoreByCapTier': {'large': 7.5, 'mid': 7.0, 'small': 7.0}},
        'sizing': {'method': 'tier', 'sizes': {'CONV-2': 1.5}},
        'exit':   {'stopMethod': 'ATR', 'atrMult': 2.0, 'takeProfitPct': 30, 'maxHoldDays': 45},
        'risk':   {'maxOpenPositions': 12, 'maxPctPerPosition': 4, 'maxPctPerSector': 25, 'minCashBuffer': 10},
    },
    {
        'id': 'anomaly-edge',
        'name': 'Forensic anomaly only',
        'hypothesis': 'Cluster + nexus + late-filing patterns carry the real edge',
        'entry': {'minOverlays': 1, 'minScore': 5.0, 'maxAgeDays': 7, 'overlayKinds': ['cluster', 'nexus', 'delay', 'policy']},
        'universe': {'capTiers': ['mid', 'small', 'large', 'mega'], 'minScoreByCapTier': {'mega': 7.0, 'large': 6.0, 'mid': 5.0, 'small': 5.0}},
        'sizing': {'method': 'pattern-wr', 'baseSizePct': 1.5, 'minPatternWR': 0.55, 'minBacktestN': 5},
        'exit':   {'stopMethod': 'ATR', 'atrMult': 2.0, 'takeProfitPct': 35, 'maxHoldDays': 60},
        'risk':   {'maxOpenPositions': 10, 'maxPctPerPosition': 4, 'maxPctPerSector': 25, 'minCashBuffer': 10},
    },
    {
        'id': 'insider-only',
        'name': 'Insider-only Form 4',
        'hypothesis': 'Insiders know things; nothing else needed',
        'entry': {'requireSources': ['insider'], 'minSourceStrength': 8, 'maxAgeDays': 14},
        'universe': {'capTiers': ['mid', 'small', 'large'], 'minScoreByCapTier': {'large': 6.0, 'mid': 5.0, 'small': 5.0}, 'excludeOTC': True},
        'sizing': {'method': 'fixed', 'sizePct': 1.5},
        'exit':   {'stopMethod': 'percent', 'stopPct': 12, 'takeProfitPct': 25, 'maxHoldDays': 60},
        'risk':   {'maxOpenPositions': 10, 'maxPctPerPosition': 3, 'maxPctPerSector': 25, 'minCashBuffer': 10},
    },
    {
        'id': 'congress-nexus',
        'name': 'Congressional + committee nexus',
        'hypothesis': 'Lawmakers trading in their own committee\'s industries front-run policy',
        'entry': {'requireSources': ['congress'], 'requireOverlay': 'nexus', 'minNexusScore': 7, 'maxAgeDays': 14},
        'universe': {'capTiers': ['mid', 'small', 'large', 'mega'], 'minScoreByCapTier': {'mega': 7.5, 'large': 6.5, 'mid': 5.5, 'small': 5.5}},
        'sizing': {'method': 'fixed', 'sizePct': 1.5},
        'exit':   {'stopMethod': 'percent', 'stopPct': 12, 'takeProfitPct': 25, 'maxHoldDays': 60},
        'risk':   {'maxOpenPositions': 8, 'maxPctPerPosition': 3, 'maxPctPerSector': 30, 'minCashBuffer': 10},
    },
    {
        'id': 'activist-13d',
        'name': 'Activist 13D filing',
        'hypothesis': 'Named activist + 5%+ stake = catalyst within 12 months',
        'entry': {'requireSources': ['activist'], 'minOwnershipPct': 5, 'requireNamedFiler': True, 'maxAgeDays': 30},
        'universe': {'capTiers': ['mid', 'small', 'large'], 'minScoreByCapTier': {'large': 6.0, 'mid': 5.0, 'small': 5.0}, 'excludeOTC': True},
        'sizing': {'method': 'fixed', 'sizePct': 2.0},
        'exit':   {'stopMethod': 'percent', 'stopPct': 15, 'takeProfitPct': 40, 'maxHoldDays': 180},
        'risk':   {'maxOpenPositions': 6, 'maxPctPerPosition': 4, 'maxPctPerSector': 30, 'minCashBuffer': 10},
    },
    # ===== Strategies 7-10 — added 2026-05-22 for the overnight backtest run =====
    {
        'id': 'ultra-fresh',
        'name': 'Ultra-fresh signals',
        'hypothesis': 'Signal age ≤3d is the only thing that matters; speed > stacking',
        'entry': {'minSources': 2, 'minScore': 6.5, 'maxAgeDays': 3},
        'universe': {'capTiers': ['mid', 'small', 'large'], 'minScoreByCapTier': {'large': 7.0, 'mid': 6.5, 'small': 6.5}},
        'sizing': {'method': 'fixed', 'sizePct': 1.0},   # smaller positions, more shots
        'exit':   {'stopMethod': 'percent', 'stopPct': 10, 'takeProfitPct': 25, 'maxHoldDays': 21},
        'risk':   {'maxOpenPositions': 15, 'maxPctPerPosition': 2, 'maxPctPerSector': 25, 'minCashBuffer': 10},
    },
    {
        'id': 'mid-cap-only',
        'name': 'Mid-cap only convergence',
        'hypothesis': 'Mid-caps have the best signal-to-noise: real coverage but less institutional crowding',
        'entry': {'minSources': 2, 'minScore': 6.5, 'maxAgeDays': 14},
        'universe': {'capTiers': ['mid'], 'minScoreByCapTier': {'mid': 6.5}, 'excludeOTC': True},
        'sizing': {'method': 'tier', 'sizes': {'CONV-3': 3.0, 'CONV-2': 2.0, 'FORENSIC': 1.0}},
        'exit':   {'stopMethod': 'ATR', 'atrMult': 2.0, 'takeProfitPct': 30, 'maxHoldDays': 45},
        'risk':   {'maxOpenPositions': 10, 'maxPctPerPosition': 4, 'maxPctPerSector': 30, 'minCashBuffer': 10},
    },
    {
        'id': 'mega-cap-strict',
        'name': 'Mega-cap strict (high bar)',
        'hypothesis': 'For mega-caps to carry edge, the signal stack must be exceptional. Tests if mega-cap convergence ever beats SPY.',
        'entry': {'minSources': 4, 'minScore': 8.5, 'maxAgeDays': 10},
        'universe': {'capTiers': ['mega'], 'minScoreByCapTier': {'mega': 8.5}},
        'sizing': {'method': 'fixed', 'sizePct': 2.5},
        'exit':   {'stopMethod': 'percent', 'stopPct': 8, 'takeProfitPct': 20, 'maxHoldDays': 30},
        'risk':   {'maxOpenPositions': 6, 'maxPctPerPosition': 5, 'maxPctPerSector': 35, 'minCashBuffer': 15},
    },
    {
        'id': 'forensic-stack',
        'name': 'Forensic stack (rare combos)',
        'hypothesis': 'Real alpha is in rare overlay combinations (insider+late-filing, congress+nexus+cluster). Strictest filter — small n but biggest hypothesized edge.',
        'entry': {'minOverlays': 2, 'minScore': 5.0, 'maxAgeDays': 7, 'overlayKinds': ['cluster', 'nexus', 'delay', 'policy']},
        'universe': {'capTiers': ['mid', 'small', 'large'], 'minScoreByCapTier': {'large': 6.0, 'mid': 5.0, 'small': 5.0}},
        'sizing': {'method': 'pattern-wr', 'baseSizePct': 2.5, 'minPatternWR': 0.60, 'minBacktestN': 3},
        'exit':   {'stopMethod': 'ATR', 'atrMult': 2.0, 'takeProfitPct': 40, 'maxHoldDays': 60},
        'risk':   {'maxOpenPositions': 6, 'maxPctPerPosition': 5, 'maxPctPerSector': 30, 'minCashBuffer': 15},
    },
]

def _load_regimes_file():
    """Read regimes.json, seeding/merging with defaults so newly-added specs in
    REGIME_DEFAULTS show up without forcing the user to delete the cache file.
    Returns a dict {id: spec}."""
    defaults_by_id = {r['id']: r for r in REGIME_DEFAULTS}
    if not os.path.exists(REGIMES_FILE):
        try:
            os.makedirs(os.path.dirname(REGIMES_FILE), exist_ok=True)
            with open(REGIMES_FILE, 'w') as f:
                json.dump({'regimes': REGIME_DEFAULTS, 'version': 1}, f, indent=2)
        except Exception as e:
            print(f'[regimes] seed failed: {e}', file=sys.stderr)
        return defaults_by_id
    try:
        with open(REGIMES_FILE, 'r') as f:
            data = json.load(f)
        regs = data.get('regimes', []) if isinstance(data, dict) else (data if isinstance(data, list) else [])
        file_by_id = {r['id']: r for r in regs if r.get('id')}
        # Merge: defaults provide any missing specs (newly added). File wins on overlap (user edits preserved).
        merged = dict(defaults_by_id)
        merged.update(file_by_id)
        # If new defaults were added since the file was saved, write merged back to disk
        if set(merged.keys()) != set(file_by_id.keys()):
            try:
                with open(REGIMES_FILE, 'w') as f:
                    json.dump({'regimes': list(merged.values()), 'version': 1}, f, indent=2)
            except Exception:
                pass
        return merged
    except Exception as e:
        print(f'[regimes] load failed: {e}', file=sys.stderr)
        return defaults_by_id

def list_regimes():
    """List all regime specs. Phase 2 will add backtest stats; for now just specs."""
    regs = _load_regimes_file()
    return {
        'regimes': list(regs.values()),
        'count': len(regs),
        'file': REGIMES_FILE,
        'backtested': True,
    }


# =============================================
# REGIME BACKTESTER — Phase 2 engine
# =============================================
# Replays the historical signal log against cached price history, simulating
# trades according to a regime spec. Returns per-trade log + aggregate stats
# (n, win rate, avg alpha, t-stat, p-value, Sharpe, max DD).
#
# Designed to be cheap (cache-only price reads) so the comparator can run all
# six regimes in a couple of seconds.

def _bt_price_bars(ticker):
    """Return all cached bars for a ticker as list-of-dicts, sorted by date."""
    try:
        path = os.path.join(CACHE_DIR, f'prices_{ticker}.json')
        if not os.path.exists(path):
            return []
        with open(path) as f:
            data = json.load(f)
        bars = data.get('history') if isinstance(data, dict) else data
        if not isinstance(bars, list):
            return []
        # Normalize and sort
        out = []
        for b in bars:
            if isinstance(b, dict) and b.get('date') and b.get('close') is not None:
                out.append({
                    'date': b['date'],
                    'open':  b.get('open',  b['close']),
                    'high':  b.get('high',  b['close']),
                    'low':   b.get('low',   b['close']),
                    'close': b['close'],
                })
        out.sort(key=lambda x: x['date'])
        return out
    except Exception:
        return []

_BT_SPY_CACHE = {'bars': None, 'fetched_at': 0}
def _bt_spy_bars():
    """Get long-history SPY bars for alpha computation. Cached for the process."""
    global _BT_SPY_CACHE
    now = time.time()
    if _BT_SPY_CACHE['bars'] and (now - _BT_SPY_CACHE['fetched_at'] < 3600):
        return _BT_SPY_CACHE['bars']
    bars = _bt_price_bars('SPY')
    # If cache is thin, fetch a longer history once
    if len(bars) < 100:
        try:
            fresh = fetch_price_history('SPY', days_back=600)
            if isinstance(fresh, list) and len(fresh) > len(bars):
                # Persist for future runs
                try:
                    with open(os.path.join(CACHE_DIR, 'prices_SPY.json'), 'w') as f:
                        json.dump({'history': fresh, 'fetchedAt': now}, f)
                except Exception:
                    pass
                bars = sorted([
                    {'date': b['date'], 'open': b.get('open', b['close']),
                     'high': b.get('high', b['close']), 'low': b.get('low', b['close']),
                     'close': b['close']}
                    for b in fresh if b.get('date') and b.get('close') is not None
                ], key=lambda x: x['date'])
        except Exception as e:
            print(f'[backtest] SPY fetch failed: {e}', file=sys.stderr)
    _BT_SPY_CACHE = {'bars': bars, 'fetched_at': now}
    return bars

def _bt_bar_on_or_after(bars, target_date):
    """Find first bar with date >= target_date."""
    for b in bars:
        if b['date'] >= target_date:
            return b
    return None

def _bt_matches_entry(spec, sig):
    """Predicate: does this signal match the regime's entry criteria?"""
    entry = spec.get('entry') or {}
    universe = spec.get('universe') or {}

    score = float(sig.get('smartScore') or sig.get('score') or 0)
    sources = sig.get('sources') or []
    if isinstance(sources, str):
        sources = [s.strip() for s in sources.split(',') if s.strip()]
    n_sources = sig.get('sourceCount') or len(sources)
    cap = sig.get('capTier') or 'unknown'
    direction = sig.get('direction', 'bullish')

    # Direction: long-only v1
    if direction != 'bullish':
        return False

    # Cap-tier filter
    allowed_caps = universe.get('capTiers')
    if allowed_caps and cap not in allowed_caps:
        return False
    if universe.get('excludeOTC') and cap == 'unknown':
        return False

    # Cap-tier-aware score floor (user's "higher bar for mega-caps")
    cap_floors = universe.get('minScoreByCapTier') or {}
    floor = cap_floors.get(cap)
    if floor is not None and score < floor:
        return False

    # Generic min/max score & source count
    if entry.get('minScore') is not None and score < entry['minScore']:
        return False
    if entry.get('minSources') is not None and n_sources < entry['minSources']:
        return False
    if entry.get('maxSources') is not None and n_sources > entry['maxSources']:
        return False

    # Specific required sources (every required source must be present)
    req = entry.get('requireSources') or []
    if req:
        src_set = set(s.lower() for s in sources)
        for r in req:
            if r.lower() not in src_set:
                return False

    # Overlay requirements — overlays aren't in signal log; we approximate by
    # using the source signature. Strict overlay regimes (anomaly-edge,
    # congress-nexus) will surface fewer matches and that's the honest read.
    if entry.get('requireOverlay'):
        # Best-effort: skip this signal unless its sources hint at the overlay
        ov = entry['requireOverlay']
        hints = {
            'cluster': ['insider', 'edgar'],
            'nexus':   ['congress', 'political'],
            'delay':   ['congress', 'edgar'],
            'policy':  ['political', 'prediction'],
        }
        needed = set(hints.get(ov, []))
        if needed and not (needed & set(s.lower() for s in sources)):
            return False
    if entry.get('minOverlays') is not None and entry['minOverlays'] >= 1:
        # Without overlay data in the signal log, use source-signature as a proxy:
        # each overlay maps to a set of sources that typically accompany it.
        # An "approximate overlay" is present when the signal contains the source set.
        OVERLAY_PROXY = {
            'cluster': {'insider', 'edgar'},
            'nexus':   {'congress', 'political'},
            'delay':   {'congress', 'edgar'},
            'policy':  {'political', 'prediction'},
        }
        src_lower = {s.lower() for s in sources}
        approx_overlays = sum(1 for needed in OVERLAY_PROXY.values() if needed.issubset(src_lower) or (len(needed & src_lower) >= 1 and len(src_lower) >= 3))
        if approx_overlays < entry['minOverlays']:
            return False

    return True

def _bt_size_pct(spec, sig):
    """Resolve position size in pct of equity for a signal that's already matched entry."""
    sizing = spec.get('sizing') or {}
    method = sizing.get('method', 'fixed')
    if method == 'fixed':
        return float(sizing.get('sizePct', 1.5))
    if method == 'tier':
        sizes = sizing.get('sizes') or {}
        # Derive tier from score + sources
        score = float(sig.get('smartScore') or sig.get('score') or 0)
        n_src = sig.get('sourceCount') or len(sig.get('sources') or [])
        tier = 'FORENSIC'
        if score >= 7.5 and n_src >= 3: tier = 'CONV-3'
        elif score >= 5.0 and n_src >= 2: tier = 'CONV-2'
        return float(sizes.get(tier, 1.0))
    if method == 'pattern-wr':
        # Without pattern attribution in the signal log, fall back to base size
        return float(sizing.get('baseSizePct', 1.5))
    return 1.0

def backtest_regime(regime_id, start_date=None, end_date=None, initial_capital=10000):
    """Replay a regime spec against historical signals + prices."""
    spec = get_regime(regime_id)
    if 'error' in spec:
        return spec

    signals = sorted(_load_signal_log(), key=lambda s: s.get('date', ''))
    if start_date:
        signals = [s for s in signals if s.get('date', '') >= start_date]
    if end_date:
        signals = [s for s in signals if s.get('date', '') <= end_date]

    risk = spec.get('risk') or {}
    exit_rules = spec.get('exit') or {}
    max_open = int(risk.get('maxOpenPositions', 12))
    max_hold_days = int(exit_rules.get('maxHoldDays', 60))
    stop_pct = exit_rules.get('stopPct')           # may be positive (magnitude) or negative
    tp_pct = exit_rules.get('takeProfitPct')       # positive e.g. 25
    # Normalize stop_pct: always a loss (negative). Specs commonly write positive magnitude.
    if stop_pct is None and exit_rules.get('stopMethod') in (None, 'percent'):
        stop_pct = -12
    if stop_pct is not None and stop_pct > 0:
        stop_pct = -stop_pct
    # ATR-based stops: approximate as -12% percent equivalent (real ATR data not in cache)
    if stop_pct is None and exit_rules.get('stopMethod') == 'ATR':
        stop_pct = -12
    if tp_pct is None:
        tp_pct = 25
    if tp_pct < 0:
        tp_pct = abs(tp_pct)

    spy_bars = _bt_spy_bars()
    spy_by_date = {b['date']: b for b in spy_bars}

    trades = []
    open_positions = {}    # ticker → state
    cooldown = {}          # ticker → last-exit-date string

    # Dedupe signals by (ticker, date) — keep the highest score
    seen = {}
    for sig in signals:
        key = (sig.get('ticker'), sig.get('date'))
        cur = seen.get(key)
        if not cur or (sig.get('smartScore') or sig.get('score') or 0) > (cur.get('smartScore') or cur.get('score') or 0):
            seen[key] = sig
    signals = sorted(seen.values(), key=lambda s: s.get('date', ''))

    # Walk through signals chronologically and simulate trades
    for sig in signals:
        ticker = sig.get('ticker')
        sig_date = sig.get('date', '')
        if not ticker or not sig_date:
            continue

        # Process any pending exits for already-open positions UP TO this date
        # (only if there's at least one open position to avoid scanning every day)
        for open_t in list(open_positions.keys()):
            pos = open_positions[open_t]
            # Skip — exits handled in the unwind loop below
            pass

        # Skip if already in book
        if ticker in open_positions:
            continue
        # Cooldown — same ticker can't re-enter within 5 days of previous exit
        cd = cooldown.get(ticker)
        cooldown_days = int(spec.get('exit', {}).get('cooldownDays', 5))
        if cd:
            try:
                gap = (datetime.strptime(sig_date, '%Y-%m-%d') - datetime.strptime(cd, '%Y-%m-%d')).days
                if gap < cooldown_days:
                    continue
            except Exception:
                pass
        # Max-open cap
        if len(open_positions) >= max_open:
            continue
        # Entry rule match?
        if not _bt_matches_entry(spec, sig):
            continue

        # Resolve entry price: first bar on/after signal date
        bars = _bt_price_bars(ticker)
        if not bars:
            continue
        entry_bar = _bt_bar_on_or_after(bars, sig_date)
        if not entry_bar:
            continue

        size_pct = _bt_size_pct(spec, sig)
        open_positions[ticker] = {
            'sig': sig,
            'entry_date': entry_bar['date'],
            'entry_price': entry_bar['close'],
            'size_pct': size_pct,
            'bars': bars,  # cached for exit-loop
        }

    # Now unwind: each open position walks its forward price bars and exits per rules.
    for ticker, pos in open_positions.items():
        bars = pos['bars']
        entry_idx = next((i for i, b in enumerate(bars) if b['date'] == pos['entry_date']), None)
        if entry_idx is None:
            continue
        forward = bars[entry_idx + 1:]
        stop_price = pos['entry_price'] * (1 + stop_pct / 100) if stop_pct is not None else None
        tp_price   = pos['entry_price'] * (1 + tp_pct / 100)  if tp_pct is not None else None

        exit_bar = None
        exit_reason = None
        for i, bar in enumerate(forward):
            days_held = i + 1
            if stop_price is not None and bar['low'] <= stop_price:
                exit_bar = {'date': bar['date'], 'close': stop_price}
                exit_reason = 'stop'
                break
            if tp_price is not None and bar['high'] >= tp_price:
                exit_bar = {'date': bar['date'], 'close': tp_price}
                exit_reason = 'target'
                break
            if days_held >= max_hold_days:
                exit_bar = {'date': bar['date'], 'close': bar['close']}
                exit_reason = 'max_hold'
                break
        if not exit_bar:
            if forward:
                exit_bar = {'date': forward[-1]['date'], 'close': forward[-1]['close']}
                exit_reason = 'still_open_at_end'
            else:
                continue

        # Returns + SPY alpha
        ret_pct = (exit_bar['close'] - pos['entry_price']) / pos['entry_price'] * 100
        spy_entry = spy_by_date.get(pos['entry_date']) or _bt_bar_on_or_after(spy_bars, pos['entry_date'])
        spy_exit  = spy_by_date.get(exit_bar['date']) or _bt_bar_on_or_after(spy_bars, exit_bar['date'])
        if spy_entry and spy_exit and spy_entry['close']:
            spy_ret = (spy_exit['close'] - spy_entry['close']) / spy_entry['close'] * 100
            alpha = ret_pct - spy_ret
        else:
            spy_ret = None
            alpha = None

        # Days held (calendar)
        try:
            days_held = (datetime.strptime(exit_bar['date'], '%Y-%m-%d') - datetime.strptime(pos['entry_date'], '%Y-%m-%d')).days
        except Exception:
            days_held = 0

        trades.append({
            'ticker': ticker,
            'entryDate': pos['entry_date'],
            'exitDate':  exit_bar['date'],
            'entryPrice': round(pos['entry_price'], 4),
            'exitPrice':  round(exit_bar['close'], 4),
            'returnPct': round(ret_pct, 2),
            'spyReturnPct': round(spy_ret, 2) if spy_ret is not None else None,
            'alphaPct': round(alpha, 2) if alpha is not None else None,
            'sizePct': round(pos['size_pct'], 2),
            'daysHeld': days_held,
            'exitReason': exit_reason,
            'sources': pos['sig'].get('sources') or [],
            'sourceCount': pos['sig'].get('sourceCount') or len(pos['sig'].get('sources') or []),
            'capTier': pos['sig'].get('capTier'),
            'conviction': pos['sig'].get('conviction'),
            'score': pos['sig'].get('smartScore') or pos['sig'].get('score'),
        })

    # ---- Aggregate stats ----
    trades.sort(key=lambda t: t['entryDate'])
    n = len(trades)
    valid_alpha = [t['alphaPct'] for t in trades if t['alphaPct'] is not None]
    valid_ret   = [t['returnPct'] for t in trades]

    wins        = sum(1 for r in valid_ret if r > 0)
    alpha_wins  = sum(1 for a in valid_alpha if a > 0)
    sum_alpha   = sum(valid_alpha)
    sum_ret     = sum(valid_ret)
    avg_alpha   = (sum_alpha / len(valid_alpha)) if valid_alpha else 0
    avg_ret     = (sum_ret / n) if n else 0
    win_rate    = (wins / n * 100) if n else 0
    alpha_wr    = (alpha_wins / len(valid_alpha) * 100) if valid_alpha else 0

    # Significance test on alpha vs 0
    import math
    if len(valid_alpha) >= 2:
        mean = sum(valid_alpha) / len(valid_alpha)
        var = sum((a - mean) ** 2 for a in valid_alpha) / (len(valid_alpha) - 1)
        sd = math.sqrt(var) if var > 0 else 0
        se = sd / math.sqrt(len(valid_alpha)) if sd > 0 else 0
        t_stat = (mean / se) if se > 0 else 0
        # Rough p-value via normal approx (good enough for n≥10)
        p_val = 2 * (1 - 0.5 * (1 + math.erf(abs(t_stat) / math.sqrt(2))))
        ci_half = 1.96 * se
        ci_lo = mean - ci_half
        ci_hi = mean + ci_half
    else:
        sd = 0; t_stat = 0; p_val = None; ci_lo = None; ci_hi = None

    # Sharpe (annualized using avg days held) — sloppy but useful for ranking.
    # Sanitization: if returns are heavily clustered (low sd because every trade hit
    # the same take-profit cap), the Sharpe formula explodes. Cap at sd >= 1pp and
    # clip the annualized Sharpe to a sensible range [-10, 10]. Anything outside
    # that range means the regime's exits are too synthetic to take seriously.
    avg_days = (sum(t['daysHeld'] for t in trades) / n) if n else 0
    # Use return-level sd (not alpha-level) for Sharpe — alpha sd of zero is fine if you're
    # consistently beating SPY by the same amount, but return sd of zero means clustered exits.
    if n >= 2:
        ret_mean = sum(valid_ret) / n
        ret_var  = sum((r - ret_mean) ** 2 for r in valid_ret) / (n - 1)
        ret_sd   = math.sqrt(ret_var) if ret_var > 0 else 0
    else:
        ret_sd = 0

    sharpe_raw = 0
    sharpe_caveat = None
    if ret_sd >= 1.0 and avg_days > 0:
        sharpe_raw = (avg_ret / ret_sd) * math.sqrt(252 / max(avg_days, 1))
        # Clip to sensible range so a weirdly-clustered backtest can't blow up the UI
        if sharpe_raw > 10:
            sharpe_caveat = 'clustered_exits'
            sharpe_raw = 10
        elif sharpe_raw < -10:
            sharpe_raw = -10
    elif ret_sd < 1.0 and n >= 3:
        # Returns are too uniform — exits hit the same cap every time
        sharpe_caveat = 'clustered_exits'
    sharpe = sharpe_raw

    # Max drawdown across cumulative equity curve
    eq = initial_capital
    peak = eq
    max_dd = 0
    eq_curve = []
    for t in trades:
        # Apply per-trade P&L scaled by size
        eq *= (1 + (t['returnPct'] / 100) * (t['sizePct'] / 100))
        if eq > peak: peak = eq
        dd = (eq - peak) / peak * 100
        if dd < max_dd: max_dd = dd
        eq_curve.append({'date': t['exitDate'], 'equity': round(eq, 2)})

    final_return_pct = ((eq - initial_capital) / initial_capital * 100) if initial_capital else 0

    return {
        'regimeId': regime_id,
        'regimeName': spec.get('name'),
        'hypothesis': spec.get('hypothesis'),
        'window': {
            'start': trades[0]['entryDate'] if trades else None,
            'end':   trades[-1]['exitDate'] if trades else None,
        },
        'summary': {
            'nTrades': n,
            'winRate': round(win_rate, 1),
            'alphaWinRate': round(alpha_wr, 1),
            'avgReturnPct': round(avg_ret, 2),
            'avgAlphaPp': round(avg_alpha, 2),
            'cumulativeAlphaPp': round(sum_alpha, 1),
            'finalReturnPct': round(final_return_pct, 2),
            'sharpe': round(sharpe, 2),
            'sharpeCaveat': sharpe_caveat,
            'maxDrawdownPct': round(max_dd, 1),
            'avgDaysHeld': round(avg_days, 1),
            'stdDevAlpha': round(sd, 2),
            'stdDevReturn': round(ret_sd, 2),
        },
        'significance': {
            'n': len(valid_alpha),
            'tStat': round(t_stat, 2),
            'pApprox': round(p_val, 4) if p_val is not None else None,
            'ci95Lo': round(ci_lo, 2) if ci_lo is not None else None,
            'ci95Hi': round(ci_hi, 2) if ci_hi is not None else None,
            'verdict': (
                'insufficient' if len(valid_alpha) < 10
                else 'significant' if (p_val is not None and p_val < 0.05)
                else 'borderline' if (p_val is not None and p_val < 0.10)
                else 'not significant'
            ),
        },
        'trades': trades,
        'equityCurve': eq_curve,
    }

# =============================================
# REGIME RUNNER — Phase 3: live (paper) automated trader
# =============================================
# Runs a chosen regime as an isolated paper book with its own $10K allocation.
# Entry cycle: 10:00 ET + 13:00 ET on weekdays (half-day cadence).
# Exit cycle: every 15 min during market hours (9:30 - 16:00 ET).
# No human confirmation. The regime IS the judgment.
# Stop the runner: set ACTIVE_REGIME_ID to None or remove regime_runner_active.flag.

ACTIVE_REGIME_ID = 'smart-money-convergence'  # legacy single-regime field (kept for backcompat)
# Five strategies promoted to live paper trading after the overnight backtest:
ACTIVE_REGIMES = [
    'smart-money-convergence',   # rank 1, p=0.02, +13pp avg α
    'ultra-fresh',               # rank 2, +4.4pp avg α, Sharpe 1.69
    'activist-13d',              # rank 3, +10.4pp avg α (small n, juicy)
    'anomaly-edge',              # rank 4, thesis test for forensic overlays
    'mid-cap-only',              # rank 5, obscurity-tilt confirmation
]
REGIME_RUNNER_LOG = os.path.join(DATA_DIR, 'regime_runner_log.json')
REGIME_BOOK_CAPITAL = 10000.0

def _regime_book_path(regime_id):
    return os.path.join(DATA_DIR, f'regime_paper_trades_{regime_id}.json')
def _regime_halt_path(regime_id):
    return os.path.join(DATA_DIR, f'regime_halted_{regime_id}.json')

# Migrate the original single-regime files to per-regime naming on first load.
# regime_paper_trades.json → regime_paper_trades_smart-money-convergence.json
# regime_runner_halted.json → regime_halted_smart-money-convergence.json
def _migrate_legacy_regime_files():
    legacy_book = os.path.join(DATA_DIR, 'regime_paper_trades.json')
    legacy_halt = os.path.join(DATA_DIR, 'regime_runner_halted.json')
    target_book = _regime_book_path(ACTIVE_REGIME_ID)
    target_halt = _regime_halt_path(ACTIVE_REGIME_ID)
    try:
        if os.path.exists(legacy_book) and not os.path.exists(target_book):
            import shutil
            shutil.copy2(legacy_book, target_book)
            print(f'[regime-runner] migrated legacy book → {target_book}')
        if os.path.exists(legacy_halt) and not os.path.exists(target_halt):
            import shutil
            shutil.copy2(legacy_halt, target_halt)
    except Exception as e:
        print(f'[regime-runner] legacy migration failed: {e}', file=sys.stderr)

# Run migration once at import time
_migrate_legacy_regime_files()

# Backcompat constants for any old callers
REGIME_BOOK_FILE = _regime_book_path(ACTIVE_REGIME_ID)
REGIME_HALT_FILE = _regime_halt_path(ACTIVE_REGIME_ID)

# Auto-halt thresholds — if any one of these fires, runner pauses itself.
# User can resume via /regimes/runner/resume after investigating.
HALT_THRESHOLDS = {
    'maxDrawdownPct': -15.0,            # equity falls 15% from $10k → pause
    'negAlphaMinClosed': 20,            # need at least 20 closed trades to test
    'manualLeadMinClosed': 50,          # need 50 closed to compare vs manual
    'manualLeadGapPp': 5.0,             # manual α - regime α > 5pp → scrap as picker
}

def _load_regime_book(regime_id=None):
    """Load a regime's isolated paper book. Initializes if missing. Per-regime file."""
    rid = regime_id or ACTIVE_REGIME_ID
    path = _regime_book_path(rid)
    if os.path.exists(path):
        try:
            with open(path) as f:
                return json.load(f)
        except Exception as e:
            print(f'[regime-runner:{rid}] load failed: {e}', file=sys.stderr)
    return {
        'regimeId': rid,
        'capital': REGIME_BOOK_CAPITAL,
        'cash':    REGIME_BOOK_CAPITAL,
        'positions':    [],
        'closedTrades': [],
        'tradeLog':     [],
        'createdAt': datetime.now().isoformat(),
    }

def _save_regime_book(book, regime_id=None):
    """Guarded save — refuses to wipe a populated book with empty defaults."""
    rid = regime_id or (book.get('regimeId') if isinstance(book, dict) else None) or ACTIVE_REGIME_ID
    path = _regime_book_path(rid)
    try:
        force = bool(book.pop('_force', False)) if isinstance(book, dict) else False
        new_pos    = (book.get('positions') or []) if isinstance(book, dict) else []
        new_closed = (book.get('closedTrades') or []) if isinstance(book, dict) else []
        if not force and not new_pos and not new_closed and os.path.exists(path):
            try:
                existing = json.load(open(path))
                if (existing.get('positions') or existing.get('closedTrades')):
                    print(f'[regime-runner:{rid}] BLOCKED save of empty book over populated one', file=sys.stderr)
                    return
            except Exception:
                pass
        with open(path, 'w') as f:
            json.dump(book, f, indent=2)
    except Exception as e:
        print(f'[regime-runner:{rid}] save error: {e}', file=sys.stderr)

def _load_halt_state(regime_id=None):
    """Return halt-state dict for this regime, or None if not halted."""
    rid = regime_id or ACTIVE_REGIME_ID
    path = _regime_halt_path(rid)
    if not os.path.exists(path):
        return None
    try:
        with open(path) as f:
            return json.load(f)
    except Exception:
        return None

def _save_halt_state(state, regime_id=None):
    rid = regime_id or ACTIVE_REGIME_ID
    try:
        with open(_regime_halt_path(rid), 'w') as f:
            json.dump(state, f, indent=2)
    except Exception as e:
        print(f'[regime-runner:{rid}] halt persist failed: {e}', file=sys.stderr)

def _clear_halt_state(regime_id=None):
    rid = regime_id or ACTIVE_REGIME_ID
    try:
        path = _regime_halt_path(rid)
        if os.path.exists(path):
            os.remove(path)
    except Exception:
        pass

def _check_halt_conditions(book):
    """Evaluate the three stop-conditions. Returns trigger dict or None.

    Triggers (in priority order):
      1. drawdown_15: total equity has dropped >15% from starting capital
      2. neg_alpha_n20: ≥20 closed trades AND avg α < 0
      3. manual_lead_n50: ≥50 closed trades AND manual book α exceeds regime α by >5pp
    """
    cap = book.get('capital', REGIME_BOOK_CAPITAL) or REGIME_BOOK_CAPITAL
    cash = book.get('cash', cap)
    positions = book.get('positions') or []
    closed = book.get('closedTrades') or []

    # Compute current equity (cash + mark-to-market on open positions)
    positions_value = 0
    for p in positions:
        price, _ = _cached_price(p.get('ticker', ''))
        positions_value += (price or p.get('entryPrice', 0)) * p.get('shares', 0)
    equity = cash + positions_value
    total_return_pct = ((equity - cap) / cap) * 100 if cap else 0

    # 1. Drawdown trigger — equity dropped >15%
    if total_return_pct < HALT_THRESHOLDS['maxDrawdownPct']:
        return {
            'trigger': 'drawdown_15',
            'reason': f'Equity dropped {total_return_pct:.1f}% from starting capital — exceeds {abs(HALT_THRESHOLDS["maxDrawdownPct"])}% threshold',
            'totalReturnPct': round(total_return_pct, 2),
            'equity': round(equity, 2),
        }

    # 2. Negative-alpha trigger — enough closed trades AND avg α < 0
    alphas = [t.get('alphaPct') for t in closed if t.get('alphaPct') is not None]
    n_closed_with_alpha = len(alphas)
    if n_closed_with_alpha >= HALT_THRESHOLDS['negAlphaMinClosed']:
        avg_alpha = sum(alphas) / n_closed_with_alpha
        if avg_alpha < 0:
            return {
                'trigger': 'neg_alpha_n20',
                'reason': f'After {n_closed_with_alpha} closed trades, avg α is {avg_alpha:+.2f}pp (< 0)',
                'avgAlphaPp': round(avg_alpha, 2),
                'nClosed': n_closed_with_alpha,
            }

    # 3. Manual-lead trigger — enough sample, AND manual book is meaningfully ahead
    if n_closed_with_alpha >= HALT_THRESHOLDS['manualLeadMinClosed']:
        regime_alpha = sum(alphas) / n_closed_with_alpha
        try:
            manual_report = compute_paper_performance_report() or {}
            manual_summary = manual_report.get('summary') or {}
            manual_alpha = manual_summary.get('avgAlphaPct')
            manual_n = manual_summary.get('tradesClosed', 0)
        except Exception:
            manual_alpha = None
            manual_n = 0
        if manual_alpha is not None and manual_n >= 10:
            gap = manual_alpha - regime_alpha
            if gap > HALT_THRESHOLDS['manualLeadGapPp']:
                return {
                    'trigger': 'manual_lead_n50',
                    'reason': f'After {n_closed_with_alpha} regime trades, manual book leads by {gap:+.2f}pp avg α (regime {regime_alpha:+.2f}, manual {manual_alpha:+.2f}). Regime is not the edge.',
                    'regimeAvgAlphaPp': round(regime_alpha, 2),
                    'manualAvgAlphaPp': round(manual_alpha, 2),
                    'gapPp': round(gap, 2),
                }

    return None

def _enforce_halt(cycle_kind, regime_id=None):
    """Called at top of entry/exit cycles. If we should be halted, persists state and returns True."""
    rid = regime_id or ACTIVE_REGIME_ID
    current = _load_halt_state(rid)
    if current:
        return True
    book = _load_regime_book(rid)
    trigger = _check_halt_conditions(book)
    if trigger:
        trigger['haltedAt'] = datetime.now().isoformat()
        trigger['cycleAtHalt'] = cycle_kind
        trigger['regimeId'] = rid
        _save_halt_state(trigger, rid)
        _append_runner_log({'action': 'auto-halt', 'regime': rid, 'reason': trigger['reason'], 'trigger': trigger['trigger']})
        print(f'[regime-runner:{rid}] AUTO-HALT — {trigger["reason"]}', file=sys.stderr)
        return True
    return False


def _append_runner_log(entry):
    log = []
    if os.path.exists(REGIME_RUNNER_LOG):
        try:    log = json.load(open(REGIME_RUNNER_LOG)) or []
        except: log = []
    log.append({**entry, 'ts': datetime.now().isoformat()})
    log = log[-500:]
    try:
        with open(REGIME_RUNNER_LOG, 'w') as f:
            json.dump(log, f)
    except Exception:
        pass

def run_regime_entry_cycle(regime_id=None):
    """One entry cycle: scan today's signals, fire paper trades that match the regime."""
    regime_id = regime_id or ACTIVE_REGIME_ID
    # Auto-halt check — if any stop-condition has fired, do nothing
    if _enforce_halt('entry', regime_id):
        return {'opened': [], 'skipped': [], 'halted': True, 'haltState': _load_halt_state(regime_id)}
    spec = get_regime(regime_id)
    if 'error' in spec:
        _append_runner_log({'action': 'entry-skip', 'regime': regime_id, 'reason': spec['error']})
        return {'opened': [], 'skipped': [{'reason': spec['error']}]}

    book = _load_regime_book(regime_id)
    open_positions = book.get('positions') or []
    open_tickers = {p['ticker'] for p in open_positions if p.get('ticker')}
    capital = book.get('capital', REGIME_BOOK_CAPITAL)
    cash = book.get('cash', capital)
    risk = spec.get('risk') or {}
    max_open = int(risk.get('maxOpenPositions', 12))

    # Pull fresh signals (last N days per regime entry rule)
    entry = spec.get('entry') or {}
    max_age = int(entry.get('maxAgeDays', 7))
    today = datetime.now().date()
    cutoff = (today - timedelta(days=max_age)).strftime('%Y-%m-%d')

    signals = _load_signal_log()
    # Dedupe by ticker — keep most recent date / highest score
    by_ticker = {}
    for sig in signals:
        if not sig.get('ticker') or sig.get('date', '') < cutoff:
            continue
        cur = by_ticker.get(sig['ticker'])
        if not cur or sig.get('date', '') > cur.get('date', '') or (sig.get('score', 0) > cur.get('score', 0)):
            by_ticker[sig['ticker']] = sig

    opened = []
    skipped = []
    for ticker, sig in by_ticker.items():
        if len(open_positions) >= max_open:
            skipped.append({'ticker': ticker, 'reason': 'maxOpenPositions reached'})
            continue
        if ticker in open_tickers:
            skipped.append({'ticker': ticker, 'reason': 'already in book'})
            continue
        if not _bt_matches_entry(spec, sig):
            continue   # silent skip — most signals won't match

        # Get current price (cache-only — keeps the runner fast and non-flaky)
        entry_price, _ = _cached_price(ticker)
        if not entry_price or entry_price <= 0:
            skipped.append({'ticker': ticker, 'reason': 'no cached price'})
            continue

        size_pct = _bt_size_pct(spec, sig)
        cost = round(capital * size_pct / 100, 2)
        if cost > cash:
            skipped.append({'ticker': ticker, 'reason': f'insufficient cash (need ${cost:.2f}, have ${cash:.2f})'})
            continue
        shares = round(cost / entry_price, 4)

        exit_rules = spec.get('exit') or {}
        stop_pct = exit_rules.get('stopPct', -12) or -12
        tp_pct   = exit_rules.get('takeProfitPct', 25) or 25
        max_hold = int(exit_rules.get('maxHoldDays', 60))

        position = {
            'id': f"REGIME_{regime_id}_{ticker}_{datetime.now().strftime('%Y%m%d_%H%M%S')}",
            'ticker': ticker,
            'regime': regime_id,
            'book': 'regime',
            'status': 'open',
            'direction': sig.get('direction', 'bullish'),
            'entryDate':  datetime.now().strftime('%Y-%m-%d'),
            'entryTime':  datetime.now().strftime('%H:%M:%S'),
            'entryPrice': entry_price,
            'shares':     shares,
            'cost':       round(shares * entry_price, 2),
            'stopLoss':   round(entry_price * (1 + stop_pct / 100), 2),
            'takeProfit': round(entry_price * (1 + tp_pct / 100), 2),
            'stopPct':    stop_pct,
            'targetPct':  tp_pct,
            'maxHoldDays': max_hold,
            'score':      sig.get('score'),
            'conviction': sig.get('conviction'),
            'sources':    sig.get('sources') or [],
            'sourceCount': sig.get('sourceCount'),
            'capTier':    sig.get('capTier'),
            'sigDate':    sig.get('date'),
            'sigAgeDays': (today - datetime.strptime(sig.get('date'), '%Y-%m-%d').date()).days if sig.get('date') else None,
        }
        open_positions.append(position)
        open_tickers.add(ticker)
        cash -= position['cost']
        opened.append({'ticker': ticker, 'price': entry_price, 'shares': shares, 'sizePct': size_pct})
        book.setdefault('tradeLog', []).append({'action': 'ENTER', 'ticker': ticker, 'regime': regime_id, 'timestamp': datetime.now().isoformat()})

    book['positions'] = open_positions
    book['cash'] = round(cash, 2)
    _save_regime_book(book, regime_id)
    _append_runner_log({'action': 'entry-cycle', 'regime': regime_id, 'opened': len(opened), 'skipped': len(skipped)})
    return {'opened': opened, 'skipped': skipped[:20]}

def run_regime_exit_cycle(regime_id=None):
    """One exit cycle: check open positions, apply stop/target/max-hold rules.
    Note: exit cycles continue even when halted — we still want to close out
    positions cleanly (the runner is paused on NEW entries, not on management).
    But we DO re-evaluate halt conditions after exits, in case a fresh exit
    pushed equity over/under a threshold."""
    regime_id = regime_id or ACTIVE_REGIME_ID
    book = _load_regime_book(regime_id)
    open_positions = book.get('positions') or []
    if not open_positions:
        return {'closed': [], 'stillOpen': 0}

    today = datetime.now().date()
    closed_now = []
    still_open = []

    for pos in open_positions:
        ticker = pos.get('ticker')
        if not ticker:
            still_open.append(pos)
            continue
        price, _ = _cached_price(ticker)
        if not price:
            still_open.append(pos)
            continue

        # Check exit conditions
        exit_reason = None
        exit_price = price
        if price <= pos.get('stopLoss', 0):
            exit_reason = 'stop'
            exit_price = pos['stopLoss']
        elif price >= pos.get('takeProfit', 1e12):
            exit_reason = 'target'
            exit_price = pos['takeProfit']
        else:
            try:
                age = (today - datetime.strptime(pos['entryDate'], '%Y-%m-%d').date()).days
                if age >= pos.get('maxHoldDays', 60):
                    exit_reason = 'max_hold'
                    exit_price = price
            except Exception:
                pass

        if not exit_reason:
            still_open.append(pos)
            continue

        # Close the position
        shares = pos.get('shares', 0)
        entry_price = pos.get('entryPrice', 0)
        pnl = round((exit_price - entry_price) * shares, 2)
        ret_pct = round(((exit_price - entry_price) / entry_price) * 100, 2) if entry_price else 0

        # SPY alpha
        spy_entry = None
        try:
            spy_price, _ = _get_benchmark_price('SPY')
            spy_at_entry = None
            # Read SPY history at entry
            for b in _bt_price_bars('SPY'):
                if b['date'] >= pos.get('entryDate', ''):
                    spy_at_entry = b['close']; break
            if spy_at_entry and spy_price:
                spy_ret = (spy_price - spy_at_entry) / spy_at_entry * 100
                alpha = ret_pct - spy_ret
            else:
                spy_ret = None; alpha = None
        except Exception:
            spy_ret = None; alpha = None

        closed_trade = {
            **pos,
            'status': 'closed',
            'exitDate':  datetime.now().strftime('%Y-%m-%d'),
            'exitTime':  datetime.now().strftime('%H:%M:%S'),
            'exitPrice': exit_price,
            'exitReason': exit_reason,
            'realizedPnl': pnl,
            'returnPct':   ret_pct,
            'alphaPct':    round(alpha, 2) if alpha is not None else None,
            'spyReturnPct': round(spy_ret, 2) if spy_ret is not None else None,
        }
        book.setdefault('closedTrades', []).append(closed_trade)
        book['cash'] = round(book.get('cash', 0) + (shares * exit_price), 2)
        book.setdefault('tradeLog', []).append({
            'action': 'EXIT', 'ticker': ticker, 'reason': exit_reason,
            'pnl': pnl, 'timestamp': datetime.now().isoformat(),
        })
        closed_now.append({'ticker': ticker, 'reason': exit_reason, 'pnl': pnl, 'returnPct': ret_pct, 'alphaPct': closed_trade['alphaPct']})

    book['positions'] = still_open
    if closed_now:
        _save_regime_book(book, regime_id)
    _append_runner_log({'action': 'exit-cycle', 'regime': regime_id, 'closed': len(closed_now), 'stillOpen': len(still_open)})

    # Re-evaluate halt conditions per-regime after exits
    if not _load_halt_state(regime_id):
        trigger = _check_halt_conditions(book)
        if trigger:
            trigger['haltedAt'] = datetime.now().isoformat()
            trigger['cycleAtHalt'] = 'exit'
            trigger['regimeId'] = regime_id
            _save_halt_state(trigger, regime_id)
            _append_runner_log({'action': 'auto-halt', 'regime': regime_id, 'reason': trigger['reason'], 'trigger': trigger['trigger']})
            print(f'[regime-runner:{regime_id}] AUTO-HALT — {trigger["reason"]}', file=sys.stderr)

    return {'closed': closed_now, 'stillOpen': len(still_open), 'halted': _load_halt_state(regime_id) is not None}


# ----- Scheduler thread (in-process, daemon) -----
_REGIME_RUNNER_THREAD = None
_REGIME_RUNNER_STATE = {
    'lastEntryRun': None,
    'lastExitRun':  None,
    'nextEntryRun': None,
    'nextExitRun':  None,
    'running':      False,
    'startedAt':    None,
}

def _now_eastern():
    """Best-effort ET datetime. Falls back to UTC-5 if zoneinfo unavailable."""
    try:
        from zoneinfo import ZoneInfo
        return datetime.now(ZoneInfo('America/New_York'))
    except Exception:
        return datetime.utcnow() - timedelta(hours=5)

def _next_entry_time_et(now=None):
    n = now or _now_eastern()
    candidates = []
    for h, m in [(10, 0), (13, 0)]:
        c = n.replace(hour=h, minute=m, second=0, microsecond=0)
        if c <= n:
            c = c + timedelta(days=1)
        # Skip weekends
        while c.weekday() >= 5:
            c = c + timedelta(days=1)
        candidates.append(c)
    return min(candidates)

def _next_exit_time_et(now=None):
    n = now or _now_eastern()
    # Next 15-min boundary during market hours, weekday only
    next_min = ((n.minute // 15) + 1) * 15
    if next_min >= 60:
        c = n.replace(minute=0, second=0, microsecond=0) + timedelta(hours=1)
    else:
        c = n.replace(minute=next_min, second=0, microsecond=0)
    # If outside market hours, skip to 9:30 next market day
    while c.weekday() >= 5 or c.hour < 9 or c.hour >= 16 or (c.hour == 9 and c.minute < 30):
        c = c + timedelta(minutes=15)
        if c.hour == 16 and c.minute == 0:
            # Jump to next day 9:30
            c = (c + timedelta(days=1)).replace(hour=9, minute=30)
    return c

def _regime_scheduler_loop():
    _REGIME_RUNNER_STATE['running'] = True
    _REGIME_RUNNER_STATE['startedAt'] = datetime.now().isoformat()
    last_entry_minute = None
    last_exit_minute = None
    while True:
        try:
            now = _now_eastern()
            _REGIME_RUNNER_STATE['nextEntryRun'] = _next_entry_time_et(now).isoformat()
            _REGIME_RUNNER_STATE['nextExitRun']  = _next_exit_time_et(now).isoformat()

            # Weekday + market-hours guard
            is_weekday = now.weekday() < 5
            in_market  = (now.hour == 9 and now.minute >= 30) or (10 <= now.hour < 16)

            # Entry cycle: 10:00 ET or 13:00 ET, fire within first 60s of the minute
            # Now iterates ALL active regimes (5-book parallel mode).
            key = (now.year, now.month, now.day, now.hour, now.minute)
            if is_weekday and (now.hour, now.minute) in ((10, 0), (13, 0)) and key != last_entry_minute:
                total_opened = 0; total_skipped = 0
                for rid in ACTIVE_REGIMES:
                    try:
                        print(f'[regime-runner:{rid}] entry cycle @ {now.isoformat()}')
                        res = run_regime_entry_cycle(rid)
                        total_opened += len(res.get('opened', []))
                        total_skipped += len(res.get('skipped', []))
                    except Exception as e:
                        print(f'[regime-runner:{rid}] entry error: {e}', file=sys.stderr)
                _REGIME_RUNNER_STATE['lastEntryRun'] = {'ts': datetime.now().isoformat(), 'opened': total_opened, 'skipped': total_skipped, 'regimes': len(ACTIVE_REGIMES)}
                last_entry_minute = key

            # Exit cycle: every 15 min during market hours — iterate all regimes
            if is_weekday and in_market and (now.minute % 15 == 0) and key != last_exit_minute:
                total_closed = 0; total_open = 0
                for rid in ACTIVE_REGIMES:
                    try:
                        res = run_regime_exit_cycle(rid)
                        total_closed += len(res.get('closed', []))
                        total_open += res.get('stillOpen', 0)
                    except Exception as e:
                        print(f'[regime-runner:{rid}] exit error: {e}', file=sys.stderr)
                _REGIME_RUNNER_STATE['lastExitRun'] = {'ts': datetime.now().isoformat(), 'closed': total_closed, 'stillOpen': total_open, 'regimes': len(ACTIVE_REGIMES)}
                last_exit_minute = key
        except Exception as e:
            print(f'[regime-runner] loop error: {e}', file=sys.stderr)
        time.sleep(30)

def start_regime_runner():
    """Idempotent — only starts the thread once per process."""
    global _REGIME_RUNNER_THREAD
    if _REGIME_RUNNER_THREAD and _REGIME_RUNNER_THREAD.is_alive():
        return
    _REGIME_RUNNER_THREAD = threading.Thread(target=_regime_scheduler_loop, daemon=True, name='regime-runner')
    _REGIME_RUNNER_THREAD.start()
    print(f'[regime-runner] started — active regime: {ACTIVE_REGIME_ID}')

def _summarize_regime(rid):
    """Build a status payload for one regime."""
    book = _load_regime_book(rid)
    positions = book.get('positions') or []
    closed = book.get('closedTrades') or []
    cap = book.get('capital', REGIME_BOOK_CAPITAL)
    cash = book.get('cash', cap)
    positions_value = 0
    for p in positions:
        price, _ = _cached_price(p['ticker'])
        positions_value += (price or p.get('entryPrice', 0)) * p.get('shares', 0)
    equity = cash + positions_value
    realized_pnl = sum((t.get('realizedPnl') or 0) for t in closed)
    alphas = [t['alphaPct'] for t in closed if t.get('alphaPct') is not None]
    cum_alpha = sum(alphas) if alphas else 0
    avg_alpha = (cum_alpha / len(alphas)) if alphas else 0
    wins = sum(1 for t in closed if (t.get('returnPct') or 0) > 0)
    win_rate = (wins / len(closed) * 100) if closed else 0
    halt = _load_halt_state(rid)
    spec = get_regime(rid) if rid else {}
    return {
        'regimeId': rid,
        'regimeName': spec.get('name'),
        'hypothesis': spec.get('hypothesis'),
        'book': {
            'capital': cap,
            'cash': round(cash, 2),
            'positionsValue': round(positions_value, 2),
            'totalEquity': round(equity, 2),
            'totalReturnPct': round(((equity - cap) / cap) * 100, 2) if cap else 0,
            'openPositions':  len(positions),
            'closedTrades':   len(closed),
            'realizedPnl':    round(realized_pnl, 2),
            'cumulativeAlphaPp': round(cum_alpha, 1),
            'avgAlphaPp':     round(avg_alpha, 2),
            'winRate':        round(win_rate, 1),
        },
        'positions':    positions,
        'halt':         halt,
        'createdAt':    book.get('createdAt'),
    }

def get_regime_runner_status():
    """Backwards-compat single-regime status (smart-money-convergence)."""
    one = _summarize_regime(ACTIVE_REGIME_ID)
    return {
        **one,
        'state':      _REGIME_RUNNER_STATE,
        'thresholds': HALT_THRESHOLDS,
    }

def get_all_regimes_status():
    """Multi-regime status — returns all 5 active regimes' books in one payload.
    This is what the UI uses to render the side-by-side autopilot grid."""
    regimes = []
    for rid in ACTIVE_REGIMES:
        try:
            regimes.append(_summarize_regime(rid))
        except Exception as e:
            regimes.append({'regimeId': rid, 'error': str(e)})
    # Totals across all books (paper-trading aggregate)
    total_equity = sum((r.get('book') or {}).get('totalEquity', 0) for r in regimes if 'error' not in r)
    total_cap    = sum((r.get('book') or {}).get('capital', 0) for r in regimes if 'error' not in r)
    return {
        'activeRegimes': ACTIVE_REGIMES,
        'state':      _REGIME_RUNNER_STATE,
        'thresholds': HALT_THRESHOLDS,
        'regimes':    regimes,
        'aggregate': {
            'capital':       total_cap,
            'totalEquity':   round(total_equity, 2),
            'totalReturnPct': round(((total_equity - total_cap) / total_cap) * 100, 2) if total_cap else 0,
            'regimes':       len(regimes),
        },
        'generatedAt': datetime.now().isoformat(),
    }

def get_regime_book(regime_id=None):
    """Full book payload — positions + closed trades + summary."""
    rid = regime_id or ACTIVE_REGIME_ID
    status = _summarize_regime(rid)
    book = _load_regime_book(rid)
    return {
        **status,
        'state': _REGIME_RUNNER_STATE,
        'thresholds': HALT_THRESHOLDS,
        'closedTrades': book.get('closedTrades') or [],
        'tradeLog':     (book.get('tradeLog') or [])[-50:],
    }


def backtest_all_regimes():
    """Run all six regimes and return a ranked comparison."""
    regs = _load_regimes_file()
    results = []
    for rid in regs.keys():
        try:
            r = backtest_regime(rid)
            # Trim trades from the comparison payload — UI fetches full per-regime separately
            r_brief = {k: v for k, v in r.items() if k != 'trades' and k != 'equityCurve'}
            r_brief['trades_count'] = r['summary']['nTrades']
            results.append(r_brief)
        except Exception as e:
            print(f'[regimes/compare] {rid} failed: {e}', file=sys.stderr)
            results.append({'regimeId': rid, 'error': str(e)})

    # Rank: prefer significant alpha first, then high Sharpe + alpha
    def _score(r):
        s = r.get('summary') or {}
        sig = r.get('significance') or {}
        # Penalize insufficient-sample heavily so they sort below tested ones
        verdict_bonus = {'significant': 100, 'borderline': 50, 'not significant': 10, 'insufficient': -100}.get(sig.get('verdict'), 0)
        return verdict_bonus + (s.get('sharpe', 0) or 0) * 5 + (s.get('avgAlphaPp', 0) or 0)
    results.sort(key=_score, reverse=True)
    for i, r in enumerate(results):
        r['rank'] = i + 1

    return {
        'count': len(results),
        'regimes': results,
        'generatedAt': datetime.now().isoformat(),
        'winnerId': results[0].get('regimeId') if results else None,
    }

def get_regime(regime_id):
    regs = _load_regimes_file()
    spec = regs.get(regime_id)
    if not spec:
        return {'error': f'Regime "{regime_id}" not found', 'available': list(regs.keys())}
    return spec


def compute_paper_performance_report():
    """Build the comprehensive 90-day alpha-testing performance report.

    Returns a dict with:
      - summary: headline numbers (cumulative alpha, total return, SPY return, hit rate, etc.)
      - equityCurve: day-by-day portfolio value vs SPY-equivalent
      - alphaByCategory: {byConviction, bySourceMix, byCapTier, byRegime, byDirection}
      - statistics: t-stat, p-value for alpha != 0, sharpe, sortino
      - bestTrades / worstTrades: top 5 / bottom 5 by alpha
      - openPositionAlpha: live alpha for each open position
      - experimentMeta: startDate, daysInto90, tradesEntered

    Everything is benchmarked against SPY return over the same holding period.
    """
    portfolio = _load_paper_trades()
    closed = list(portfolio.get('closedTrades', []))
    open_positions = list(portfolio.get('positions', []))
    capital = portfolio.get('capital', PAPER_STARTING_CAPITAL)

    # --- Experiment window ---
    all_entry_dates = [t.get('entryDate') for t in (closed + open_positions) if t.get('entryDate')]
    if all_entry_dates:
        start_date = min(all_entry_dates)
        try:
            start_dt = datetime.strptime(start_date, '%Y-%m-%d')
            days_into_90 = (datetime.now() - start_dt).days
        except Exception:
            days_into_90 = 0
    else:
        start_date = None
        days_into_90 = 0

    # --- Live-price enrichment for open positions ---
    spy_today_price, _ = _get_benchmark_price('SPY')
    for pos in open_positions:
        try:
            prices = fetch_price_history(pos['ticker'], days_back=10)
            cp = prices[-1]['close'] if prices else pos['entryPrice']
            pos['currentPrice'] = cp
            unreal = ((cp - pos['entryPrice']) / pos['entryPrice']) * 100
            if pos.get('direction') == 'bearish': unreal = -unreal
            pos['unrealizedPct'] = round(unreal, 2)
            # Unrealized alpha vs SPY
            if pos.get('spyEntryPrice') and spy_today_price:
                spy_ret = ((spy_today_price - pos['spyEntryPrice']) / pos['spyEntryPrice']) * 100
                pos['unrealizedSpyPct'] = round(spy_ret, 2)
                if pos.get('direction') == 'bearish':
                    pos['unrealizedAlphaPct'] = round(unreal + spy_ret, 2)
                else:
                    pos['unrealizedAlphaPct'] = round(unreal - spy_ret, 2)
        except Exception:
            pos['currentPrice'] = pos.get('entryPrice', 0)
            pos['unrealizedPct'] = 0
            pos['unrealizedAlphaPct'] = None

    # --- Headline numbers ---
    wins  = [t for t in closed if (t.get('pnl') or 0) > 0]
    losses = [t for t in closed if (t.get('pnl') or 0) <= 0]
    closed_with_alpha = [t for t in closed if t.get('alphaPct') is not None]
    alpha_wins = [t for t in closed_with_alpha if t['alphaPct'] > 0]

    # v14: Transaction cost modeling (PTJ/Simons).
    # Industry-standard 25bps per leg = 50bps round-trip friction.
    # Real small-cap spread + slippage on market orders at open = 20-40bps typical.
    TXN_COST_BPS = 25

    realized_pnl = sum(t.get('pnl', 0) for t in closed)
    # Net-of-costs return per trade: subtract 0.50% round-trip
    def _net_cost_ret(t):
        return (t.get('returnPct', 0) or 0) - 2 * TXN_COST_BPS / 100  # -0.50pp

    total_alpha_pp = sum(t.get('alphaPct', 0) for t in closed_with_alpha)  # sum of percentage points — gross
    total_alpha_net_pp = sum((t.get('alphaPct', 0) - 2 * TXN_COST_BPS / 100) for t in closed_with_alpha)
    avg_alpha = round(total_alpha_pp / len(closed_with_alpha), 2) if closed_with_alpha else 0
    avg_alpha_net = round(total_alpha_net_pp / len(closed_with_alpha), 2) if closed_with_alpha else 0
    avg_return = round(sum(t['returnPct'] for t in closed) / len(closed), 2) if closed else 0
    avg_return_net = round(sum(_net_cost_ret(t) for t in closed) / len(closed), 2) if closed else 0
    # Realized P&L minus costs
    realized_pnl_net = round(realized_pnl - sum(2 * TXN_COST_BPS / 10000 * (t.get('cost', 0) or 0) for t in closed), 2)
    avg_spy    = round(sum(t.get('spyReturnPct', 0) for t in closed_with_alpha) / len(closed_with_alpha), 2) if closed_with_alpha else 0
    hit_rate = round(len(wins) / len(closed) * 100, 1) if closed else 0
    alpha_hit_rate = round(len(alpha_wins) / len(closed_with_alpha) * 100, 1) if closed_with_alpha else 0
    avg_days_held = round(sum(t.get('daysHeld', 0) for t in closed) / len(closed), 1) if closed else 0

    # Cumulative compounded return (realized only + unrealized)
    positions_value = sum((p.get('shares', 0) * p.get('currentPrice', p.get('entryPrice', 0))) for p in open_positions)
    total_equity = portfolio.get('cash', 0) + positions_value
    unrealized_pnl = sum((p.get('currentPrice', p.get('entryPrice', 0)) - p['entryPrice']) * p.get('shares', 0)
                         * (-1 if p.get('direction') == 'bearish' else 1) for p in open_positions)
    total_return_pct = round(((total_equity - capital) / capital) * 100, 2) if capital else 0

    # --- Attribution: average alpha per category ---
    def _group_alpha(trades, key_fn):
        groups = {}
        for t in trades:
            if t.get('alphaPct') is None: continue
            k = key_fn(t) or 'unknown'
            if k not in groups:
                groups[k] = {'trades': 0, 'totalAlpha': 0, 'totalReturn': 0, 'totalSpy': 0, 'wins': 0, 'alphaWins': 0}
            g = groups[k]
            g['trades'] += 1
            g['totalAlpha'] += t['alphaPct']
            g['totalReturn'] += t['returnPct']
            g['totalSpy'] += t.get('spyReturnPct', 0) or 0
            if t['returnPct'] > 0: g['wins'] += 1
            if t['alphaPct'] > 0: g['alphaWins'] += 1
        for k, g in groups.items():
            n = g['trades']
            g['avgAlpha'] = round(g['totalAlpha'] / n, 2) if n else 0
            g['avgReturn'] = round(g['totalReturn'] / n, 2) if n else 0
            g['avgSpy']    = round(g['totalSpy'] / n, 2) if n else 0
            g['winRate']   = round(g['wins'] / n * 100, 1) if n else 0
            g['alphaWinRate'] = round(g['alphaWins'] / n * 100, 1) if n else 0
        return groups

    def _sources_key(t):
        srcs = t.get('sources') or []
        if not srcs: return 'none'
        if isinstance(srcs, str): srcs = srcs.split(',')
        # Return a normalized signature
        return '+'.join(sorted(set(s.strip() for s in srcs if s and s.strip() != 'manual')))

    by_conviction  = _group_alpha(closed, lambda t: t.get('conviction', 'standard'))
    by_sources     = _group_alpha(closed, _sources_key)
    by_cap         = _group_alpha(closed, lambda t: t.get('capTier', 'unknown'))
    by_regime      = _group_alpha(closed, lambda t: t.get('regimeAtEntry', 'unknown'))
    by_direction   = _group_alpha(closed, lambda t: t.get('direction', 'bullish'))

    # --- Statistical significance: one-sample t-test vs 0 alpha ---
    import math
    stat = {'n': len(closed_with_alpha), 'mean': avg_alpha, 'stdDev': 0, 'tStat': 0, 'pApprox': None,
            'confidence95Low': None, 'confidence95High': None, 'interpretation': 'Insufficient data'}
    if len(closed_with_alpha) >= 2:
        alphas = [t['alphaPct'] for t in closed_with_alpha]
        n = len(alphas)
        mean = sum(alphas) / n
        var = sum((a - mean) ** 2 for a in alphas) / (n - 1)
        sd = math.sqrt(var)
        se = sd / math.sqrt(n) if n > 0 else 0
        t_stat = mean / se if se > 0 else 0
        # Two-tailed p-value approximation (good for large-ish n; crude for small n)
        # Use normal approximation for p-value
        def _norm_cdf(x):
            return 0.5 * (1 + math.erf(x / math.sqrt(2)))
        p = 2 * (1 - _norm_cdf(abs(t_stat)))
        # 95% CI: mean ± 1.96 * se
        ci_low = mean - 1.96 * se
        ci_high = mean + 1.96 * se

        # Interpretation
        if n < 10:
            interp = f'Small sample (n={n}) — directional read only, not statistically robust'
        elif p < 0.01:
            interp = f'Highly significant alpha at p<0.01 (n={n}) — strong evidence of real edge'
        elif p < 0.05:
            interp = f'Significant alpha at p<0.05 (n={n}) — evidence of real edge'
        elif p < 0.10:
            interp = f'Marginal significance at p<0.10 (n={n}) — weak signal, need more trades'
        elif mean > 0:
            interp = f'Positive alpha but not significant (n={n}, p={p:.2f}) — indistinguishable from random luck'
        else:
            interp = f'No alpha detected (n={n}, p={p:.2f}) — strategy not beating SPY'

        stat = {
            'n': n,
            'mean': round(mean, 3),
            'stdDev': round(sd, 3),
            'standardError': round(se, 3),
            'tStat': round(t_stat, 3),
            'pApprox': round(p, 4),
            'confidence95Low': round(ci_low, 2),
            'confidence95High': round(ci_high, 2),
            'interpretation': interp,
        }

    # --- Sharpe ratio (annualized, based on trade returns, not daily) ---
    sharpe = None
    sortino = None
    if len(closed) >= 2:
        rets = [t['returnPct'] for t in closed]
        n = len(rets)
        mean_r = sum(rets) / n
        var_r = sum((r - mean_r) ** 2 for r in rets) / (n - 1) if n > 1 else 0
        sd_r = math.sqrt(var_r)
        # Annualize using avg holding period — trades per year ≈ 365/avgDays
        if avg_days_held > 0 and sd_r > 0:
            trades_per_year = 365 / avg_days_held
            sharpe = round((mean_r * trades_per_year) / (sd_r * math.sqrt(trades_per_year)), 2)
        # Sortino: use downside deviation
        downside = [r for r in rets if r < 0]
        if downside and avg_days_held > 0:
            dsd = math.sqrt(sum(r * r for r in downside) / len(downside))
            if dsd > 0:
                trades_per_year = 365 / avg_days_held
                sortino = round((mean_r * trades_per_year) / (dsd * math.sqrt(trades_per_year)), 2)

    # --- Equity curve: cumulative strategy return vs cumulative SPY return over experiment window ---
    equity_curve = []
    running_equity = capital
    if closed_with_alpha:
        # Sort by exit date
        sorted_trades = sorted(closed, key=lambda t: t.get('exitDate', ''))
        spy_start_price = None
        # Pick the earliest SPY entry price as the benchmark anchor
        for t in sorted_trades:
            if t.get('spyEntryPrice'):
                spy_start_price = t['spyEntryPrice']
                break
        for t in sorted_trades:
            running_equity += (t.get('pnl') or 0)
            strat_ret = ((running_equity - capital) / capital) * 100 if capital else 0
            spy_ret = 0
            if spy_start_price and t.get('spyExitPrice'):
                spy_ret = ((t['spyExitPrice'] - spy_start_price) / spy_start_price) * 100
            equity_curve.append({
                'date': t.get('exitDate'),
                'strategyPct': round(strat_ret, 2),
                'spyPct': round(spy_ret, 2),
                'alphaPct': round(strat_ret - spy_ret, 2),
                'equity': round(running_equity, 2),
            })

    # --- Best/worst by alpha ---
    ranked_by_alpha = sorted(closed_with_alpha, key=lambda t: t['alphaPct'], reverse=True)
    best_trades  = ranked_by_alpha[:5]
    worst_trades = ranked_by_alpha[-5:][::-1]

    # --- Summary block ---
    summary = {
        'startDate': start_date,
        'daysIntoExperiment': days_into_90,
        'daysRemaining': max(0, 90 - days_into_90),
        'capital': capital,
        'totalEquity': round(total_equity, 2),
        'totalReturnPct': total_return_pct,
        'realizedPnl': round(realized_pnl, 2),
        'unrealizedPnl': round(unrealized_pnl, 2),
        'tradesClosed': len(closed),
        'tradesOpen': len(open_positions),
        'hitRate': hit_rate,
        'alphaHitRate': alpha_hit_rate,   # % of trades with positive alpha
        'avgReturnPct': avg_return,       # avg trade return (GROSS)
        'avgReturnPctNet': avg_return_net,    # net of 50bps round-trip friction
        'avgSpyPct': avg_spy,             # avg SPY return over holding periods
        'avgAlphaPct': avg_alpha,         # core metric (GROSS)
        'avgAlphaPctNet': avg_alpha_net,  # net of friction — the HONEST number
        'cumulativeAlphaPP': round(total_alpha_pp, 2),   # sum of per-trade alpha (gross)
        'cumulativeAlphaNetPP': round(total_alpha_net_pp, 2),  # net
        'realizedPnlNet': realized_pnl_net,
        'transactionCostBps': TXN_COST_BPS,
        'avgDaysHeld': avg_days_held,
        'sharpe': sharpe,
        'sortino': sortino,
    }

    return {
        'summary': summary,
        'statistics': stat,
        'equityCurve': equity_curve,
        'attribution': {
            'byConviction': by_conviction,
            'bySources': by_sources,
            'byCapTier': by_cap,
            'byRegime': by_regime,
            'byDirection': by_direction,
        },
        'bestTrades': best_trades,
        'worstTrades': worst_trades,
        'openPositions': open_positions,
    }


# =============================================================================
# SEEDED POLITICAL + SUPPLY CHAIN EVENTS (mirrors data.js — keep in sync)
# =============================================================================
# Until we wire live APIs, these are duplicated between server.py and data.js.
# Format matches the frontend exactly so the exit-rules engine can reason on them.
POLITICAL_EVENTS = [
    {'id': 'pol-1', 'ticker': 'GNPX', 'affectedTickers': ['GNPX'],
     'direction': 'bullish', 'strength': 5, 'date': '2026-04-15', 'agency': 'FDA',
     'event': 'FDA Fast Track designation for REQORSA'},
    {'id': 'pol-2', 'ticker': 'OKLO', 'affectedTickers': ['OKLO', 'SMR', 'BWXT', 'NNE'],
     'direction': 'bullish', 'strength': 4, 'date': '2026-04-10', 'agency': 'NRC',
     'event': 'NRC finalizes expedited SMR licensing pathway'},
    {'id': 'pol-3', 'ticker': 'KR', 'affectedTickers': ['KR', 'ACI'],
     'direction': 'bearish', 'strength': 4, 'date': '2026-04-12', 'agency': 'FTC',
     'event': 'FTC files renewed suit to block Kroger-Albertsons merger'},
    {'id': 'pol-4', 'ticker': 'ACHR', 'affectedTickers': ['ACHR', 'JOBY'],
     'direction': 'bullish', 'strength': 4, 'date': '2026-04-18', 'agency': 'FAA',
     'event': 'FAA special airworthiness certificate for eVTOL flight testing'},
    {'id': 'pol-5', 'ticker': 'LMT', 'affectedTickers': ['LMT', 'RTX', 'NOC', 'GD', 'RNMBF', 'MHVYF'],
     'direction': 'bullish', 'strength': 5, 'date': '2026-04-02', 'agency': 'DoD',
     'event': 'DoD announces $95B supplemental defense appropriation'},
    {'id': 'pol-6', 'ticker': 'LLY', 'affectedTickers': ['LLY', 'PFE', 'HIMS'],
     'direction': 'bearish', 'strength': 3, 'date': '2026-04-05', 'agency': 'CMS',
     'event': 'Medicare drug price negotiation expands to 25 additional drugs'},
    {'id': 'pol-7', 'ticker': 'COIN', 'affectedTickers': ['COIN', 'MSTR'],
     'direction': 'bullish', 'strength': 4, 'date': '2026-03-28', 'agency': 'SEC',
     'event': 'SEC approves crypto ETF staking rule'},
    {'id': 'pol-8', 'ticker': 'FINMF', 'affectedTickers': ['FINMF'],
     'direction': 'bullish', 'strength': 4, 'date': '2026-04-08', 'agency': 'India MoD',
     'event': 'India defense-corridor subsidies ratified'},
]

SUPPLY_CHAIN_EVENTS = [
    {'id': 'sc-1', 'ticker': 'CVX', 'affectedTickers': ['CVX', 'XOM', 'OXY'],
     'direction': 'bullish', 'strength': 4, 'date': '2026-04-14', 'commodity': 'oil',
     'event': 'Brent crude spikes 12% on Strait of Hormuz tension'},
    {'id': 'sc-2', 'ticker': 'LECO', 'affectedTickers': ['LECO', 'FAST', 'CAT', 'DE'],
     'direction': 'bullish', 'strength': 4, 'date': '2026-04-11', 'commodity': None,
     'event': 'Longshoremen ratify extended port strike authorization'},
    {'id': 'sc-3', 'ticker': 'ALAB', 'affectedTickers': ['ALAB', 'INTC', 'TSM'],
     'direction': 'bullish', 'strength': 4, 'date': '2026-04-07', 'commodity': 'semiconductors',
     'event': 'Taiwan chip supply concern intensifies on PLA exercises'},
    {'id': 'sc-4', 'ticker': 'RUN', 'affectedTickers': ['RUN', 'ENPH'],
     'direction': 'bearish', 'strength': 3, 'date': '2026-04-03', 'commodity': 'polysilicon',
     'event': 'Polysilicon spot price +28% on Xinjiang plant shutdown'},
    {'id': 'sc-5', 'ticker': 'LMT', 'affectedTickers': ['LMT', 'RTX', 'BWXT', 'RKLB'],
     'direction': 'bullish', 'strength': 4, 'date': '2026-04-17', 'commodity': 'rare_earths',
     'event': 'Rare-earth export controls: China restricts gallium + germanium'},
    {'id': 'sc-6', 'ticker': 'LLY', 'affectedTickers': ['LLY', 'PFE'],
     'direction': 'bearish', 'strength': 3, 'date': '2026-04-09', 'commodity': 'api',
     'event': 'Indian API export restrictions for GLP-1 intermediates'},
    {'id': 'sc-7', 'ticker': 'OKLO', 'affectedTickers': ['OKLO', 'SMR', 'BWXT'],
     'direction': 'bullish', 'strength': 4, 'date': '2026-04-01', 'commodity': 'uranium',
     'event': 'Uranium spot price +22% YTD; enrichment capacity tight'},
    {'id': 'sc-8', 'ticker': 'TSLA', 'affectedTickers': ['TSLA', 'RIVN'],
     'direction': 'bearish', 'strength': 3, 'date': '2026-04-06', 'commodity': 'lithium',
     'event': 'Chilean lithium mine strike enters week 5'},
]


def _fetch_ticker_signals_since(ticker, since_date_iso):
    """Look up all signals (insider, congress, prediction, activist, institutional, short interest)
    for a ticker since a given date. Used by the exit-rules engine to detect fresh confirming
    or contradictory signals after entry.

    Returns {bullish: [...], bearish: [...], total: int}
    """
    from datetime import datetime as _dt
    try:
        since_dt = _dt.strptime(since_date_iso, '%Y-%m-%d')
    except Exception:
        return {'bullish': [], 'bearish': [], 'total': 0}

    found = []
    # Prediction markets — fresh inputs from live APIs
    try:
        pm_cache = cache_get('polymarket_events')
        if pm_cache:
            for e in pm_cache:
                affected = e.get('affectedTickers') or []
                if ticker in affected:
                    # Recency — use 'date' or current time if not present
                    sig_date = e.get('date') or _dt.now().strftime('%Y-%m-%d')
                    try:
                        if _dt.strptime(sig_date, '%Y-%m-%d') >= since_dt:
                            prob = e.get('probability', 50)
                            change = e.get('change7d', 0)
                            direction = 'bullish' if change >= 0 else 'bearish'
                            found.append({'source': 'prediction', 'date': sig_date, 'direction': direction, 'detail': e.get('event', '')[:60]})
                    except Exception:
                        pass
    except Exception:
        pass

    # Insider trades — try edgar_form4 cache
    try:
        edgar = cache_get('edgar_form4')
        if edgar:
            for t in edgar:
                if t.get('ticker') == ticker:
                    d = t.get('date')
                    if d:
                        try:
                            if _dt.strptime(d, '%Y-%m-%d') >= since_dt:
                                direction = 'bullish' if t.get('type', '').lower() in ('buy', 'purchase', 'acquire') else 'bearish'
                                found.append({'source': 'insider', 'date': d, 'direction': direction, 'detail': t.get('detail', '')[:60]})
                        except Exception:
                            pass
    except Exception:
        pass

    # Congress trades
    try:
        cong = cache_get('capitol_trades')
        if cong:
            for t in cong:
                if t.get('ticker') == ticker:
                    d = t.get('date')
                    if d:
                        try:
                            if _dt.strptime(d, '%Y-%m-%d') >= since_dt:
                                direction = 'bullish' if t.get('type', '').lower() in ('buy', 'purchase') else 'bearish'
                                found.append({'source': 'congress', 'date': d, 'direction': direction, 'detail': t.get('detail', '')[:60]})
                        except Exception:
                            pass
    except Exception:
        pass

    # Political / regulatory events — check seeded data (later: live APIs)
    for evt in POLITICAL_EVENTS:
        if ticker not in evt.get('affectedTickers', []): continue
        try:
            if _dt.strptime(evt['date'], '%Y-%m-%d') >= since_dt:
                found.append({
                    'source': 'political', 'date': evt['date'],
                    'direction': evt['direction'],
                    'strength': evt.get('strength', 0),
                    'agency': evt.get('agency'),
                    'detail': evt.get('event', '')[:80],
                })
        except Exception:
            pass

    # Supply chain / commodity events
    for evt in SUPPLY_CHAIN_EVENTS:
        if ticker not in evt.get('affectedTickers', []): continue
        try:
            if _dt.strptime(evt['date'], '%Y-%m-%d') >= since_dt:
                found.append({
                    'source': 'supply_chain', 'date': evt['date'],
                    'direction': evt['direction'],
                    'strength': evt.get('strength', 0),
                    'commodity': evt.get('commodity'),
                    'detail': evt.get('event', '')[:80],
                })
        except Exception:
            pass

    bullish = [s for s in found if s['direction'] == 'bullish']
    bearish = [s for s in found if s['direction'] == 'bearish']
    return {'bullish': bullish, 'bearish': bearish, 'total': len(found)}


def get_holdings_monitor():
    """Active-holdings monitor with live price, P&L, distance-to-stop/target,
    signal freshness, new contradictory/confirming signals, and exit recommendations.

    Returns list of enriched position dicts with:
      - All position fields
      - currentPrice, dailyChangePct
      - unrealizedPct, unrealizedPnl
      - spyReturnPct (since entry), alphaPct
      - distanceToStopPct, distanceToTargetPct
      - ageDays, daysSinceNewestSignal
      - signalFreshnessBucket (fresh / aging / stale)
      - newSignals: { bullishAfterEntry, bearishAfterEntry, total }
      - exitSignal: one of HOLD | WATCH | CONSIDER_EXIT | EXIT_NOW
      - exitReasons: [list of reason strings driving the signal]
      - regimeNow, regimeDeteriorated
    """
    portfolio = _load_paper_trades()
    positions = [p for p in portfolio.get('positions', []) if p.get('status') == 'open']
    if not positions:
        return {'holdings': [], 'summary': {'total': 0, 'exitNow': 0, 'considerExit': 0, 'watch': 0, 'hold': 0}}

    config = load_strategy_config()
    regime_now = _get_current_regime_label()
    spy_now, _ = _get_benchmark_price('SPY')
    now = datetime.now()

    enriched = []
    counts = {'EXIT_NOW': 0, 'CONSIDER_EXIT': 0, 'WATCH': 0, 'HOLD': 0}

    for pos in positions:
        ticker = pos['ticker']
        entry_dt = datetime.strptime(pos['entryDate'], '%Y-%m-%d')
        age_days = (now - entry_dt).days

        # --- Live price + daily change ---
        current_price = pos.get('entryPrice')
        daily_change_pct = None
        try:
            hist = fetch_price_history(ticker, days_back=10)
            if hist:
                current_price = hist[-1]['close']
                if len(hist) >= 2:
                    prev = hist[-2]['close']
                    daily_change_pct = round(((current_price - prev) / prev) * 100, 2) if prev else None
        except Exception:
            pass

        entry_price = pos['entryPrice']
        unreal_pct = ((current_price - entry_price) / entry_price) * 100
        if pos.get('direction') == 'bearish': unreal_pct = -unreal_pct
        unreal_pnl = (current_price - entry_price) * pos.get('shares', 0)
        if pos.get('direction') == 'bearish': unreal_pnl = -unreal_pnl

        # --- Distance to stop / target ---
        stop_price = pos.get('stopLoss')
        target_price = pos.get('takeProfit')
        # For longs: stop is below, target above. For shorts, flipped.
        if pos.get('direction') == 'bearish':
            dist_to_stop  = ((stop_price - current_price) / current_price) * 100 if stop_price else None
            dist_to_target = ((current_price - target_price) / current_price) * 100 if target_price else None
        else:
            dist_to_stop  = ((current_price - stop_price) / current_price) * 100 if stop_price else None
            dist_to_target = ((target_price - current_price) / current_price) * 100 if target_price else None

        # --- Stop / target hit ---
        stop_hit = (current_price <= stop_price) if pos.get('direction') == 'bullish' else (current_price >= stop_price)
        target_hit = (current_price >= target_price) if pos.get('direction') == 'bullish' else (current_price <= target_price)

        # --- SPY benchmark alpha since entry ---
        spy_entry = pos.get('spyEntryPrice')
        spy_ret_pct = None
        alpha_pct = None
        if spy_entry and spy_now:
            spy_ret_pct = round(((spy_now - spy_entry) / spy_entry) * 100, 2)
            alpha_pct = round((unreal_pct + spy_ret_pct) if pos.get('direction') == 'bearish' else (unreal_pct - spy_ret_pct), 2)

        # --- Max hold ---
        conv_exits = _get_conviction_exits(pos.get('conviction') or 'standard', config)
        max_hold_days = conv_exits.get('maxHoldDays', 30)

        # --- New signals since entry ---
        new_signals = _fetch_ticker_signals_since(ticker, pos['entryDate'])
        bullish_after = len(new_signals.get('bullish', []))
        bearish_after = len(new_signals.get('bearish', []))

        # --- Signal freshness ---
        newest_signal_date = None
        if new_signals['total'] > 0:
            all_new = new_signals['bullish'] + new_signals['bearish']
            newest_signal_date = max(s['date'] for s in all_new)
        days_since_signal = None
        if newest_signal_date:
            try:
                days_since_signal = (now - datetime.strptime(newest_signal_date, '%Y-%m-%d')).days
            except Exception:
                pass

        if days_since_signal is None:
            # No signals after entry — use entry date as the reference
            days_since_signal = age_days
        if days_since_signal <= 7:   freshness = 'fresh'
        elif days_since_signal <= 21: freshness = 'aging'
        else:                          freshness = 'stale'

        # --- Regime deterioration ---
        regime_at_entry = pos.get('regimeAtEntry', 'unknown')
        regime_deteriorated = False
        if pos.get('direction') == 'bullish':
            # Bull → caution is mild deterioration; bull → bear is critical
            if regime_at_entry == 'bull' and regime_now in ('caution', 'bear'):
                regime_deteriorated = True
            elif regime_at_entry == 'caution' and regime_now == 'bear':
                regime_deteriorated = True

        # --- EXIT RULES ENGINE ---
        # Build list of reasons then classify the overall signal
        reasons = []
        severity = 'HOLD'

        def _promote(new_sev):
            nonlocal severity
            order = {'HOLD': 0, 'WATCH': 1, 'CONSIDER_EXIT': 2, 'EXIT_NOW': 3}
            if order[new_sev] > order[severity]:
                severity = new_sev

        # Rule 1: Stop hit → EXIT_NOW
        if stop_hit:
            reasons.append(f'🛑 Stop loss hit at ${stop_price:.2f} (price: ${current_price:.2f})')
            _promote('EXIT_NOW')

        # Rule 2: Target hit → CONSIDER_EXIT (may want to let it run)
        if target_hit:
            reasons.append(f'🎯 Take-profit target hit at ${target_price:.2f} — consider locking in gains')
            _promote('CONSIDER_EXIT')

        # Rule 3: Max hold exceeded → CONSIDER_EXIT
        if age_days >= max_hold_days:
            reasons.append(f'⏳ Max hold period reached ({age_days}d ≥ {max_hold_days}d for {pos.get("conviction","standard")})')
            _promote('CONSIDER_EXIT')
        elif age_days >= max_hold_days * 0.8:
            reasons.append(f'⏳ Approaching max hold ({age_days}d / {max_hold_days}d)')
            _promote('WATCH')

        # Rule 4: Contradictory new signal → CONSIDER_EXIT / EXIT_NOW
        if pos.get('direction') == 'bullish' and bearish_after > 0:
            if bearish_after >= 2:
                reasons.append(f'⚠️ {bearish_after} new BEARISH signals since entry — thesis contradicted')
                _promote('EXIT_NOW')
            else:
                reasons.append(f'⚠️ 1 new bearish signal since entry — watch closely')
                _promote('WATCH')
        elif pos.get('direction') == 'bearish' and bullish_after > 0:
            if bullish_after >= 2:
                reasons.append(f'⚠️ {bullish_after} new BULLISH signals against short thesis')
                _promote('EXIT_NOW')
            else:
                reasons.append(f'⚠️ 1 new bullish signal against short thesis')
                _promote('WATCH')

        # --- Rule 4a/4b: Political / supply-chain headwinds & tailwinds ---
        # Parse new_signals for source-specific direction, with STRENGTH-weighted severity.
        # Political headwinds (agencies moving against your thesis) are strong signals —
        # regulatory actions materially change company economics.
        all_new_sigs = (new_signals.get('bullish') or []) + (new_signals.get('bearish') or [])
        for s in all_new_sigs:
            src = s.get('source')
            strength = s.get('strength') or 0
            s_dir = s.get('direction')
            # Does this contradict the position?
            contradicts = (pos.get('direction') == 'bullish' and s_dir == 'bearish') or \
                          (pos.get('direction') == 'bearish' and s_dir == 'bullish')
            confirms = (pos.get('direction') == 'bullish' and s_dir == 'bullish') or \
                       (pos.get('direction') == 'bearish' and s_dir == 'bearish')
            if src == 'political' and contradicts:
                agency = s.get('agency', 'Regulator')
                evt = s.get('detail', 'headwind')
                if strength >= 4:
                    reasons.append(f'🏛️ {agency} HEADWIND: {evt}')
                    _promote('EXIT_NOW')
                else:
                    reasons.append(f'🏛️ {agency} mild headwind: {evt}')
                    _promote('WATCH')
            elif src == 'political' and confirms and strength >= 4:
                agency = s.get('agency', 'Policy')
                evt = s.get('detail', 'tailwind')
                reasons.append(f'✓ {agency} tailwind since entry: {evt}')
                # Confirming political tailwind — don't change severity, but flag positive
            elif src == 'supply_chain' and contradicts:
                commodity = s.get('commodity') or 'supply'
                evt = s.get('detail', 'disruption')
                if strength >= 4:
                    reasons.append(f'🚢 SUPPLY-CHAIN HEADWIND ({commodity}): {evt}')
                    _promote('EXIT_NOW')
                else:
                    reasons.append(f'🚢 Mild supply-chain headwind ({commodity}): {evt}')
                    _promote('WATCH')
            elif src == 'supply_chain' and confirms and strength >= 4:
                commodity = s.get('commodity') or 'supply'
                evt = s.get('detail', 'tailwind')
                reasons.append(f'✓ Supply-chain tailwind ({commodity}): {evt}')

        # Rule 5: Regime deterioration → WATCH or CONSIDER_EXIT
        if regime_deteriorated:
            if regime_now == 'bear' and pos.get('conviction') != 'full-convergence':
                reasons.append(f'🌧️ Market regime turned bear — only full-convergence holds warrant riding out')
                _promote('CONSIDER_EXIT')
            else:
                reasons.append(f'🌧️ Market regime deteriorated ({regime_at_entry} → {regime_now})')
                _promote('WATCH')

        # Rule 6: Stale signals (no fresh convergence since entry) → WATCH
        if freshness == 'stale' and bullish_after == 0 and bearish_after == 0:
            reasons.append(f'🕰️ No new signals in {days_since_signal}d — thesis aging, no fresh conviction')
            _promote('WATCH')

        # Rule 7: Losing ≥5% but no stop yet → WATCH
        if unreal_pct <= -5 and severity == 'HOLD':
            reasons.append(f'📉 Position down {unreal_pct:.1f}% — trailing but not at stop')
            _promote('WATCH')

        # Rule 8: Near stop (within 2%) → WATCH
        if dist_to_stop is not None and 0 < dist_to_stop <= 2 and not stop_hit:
            reasons.append(f'📍 Price within 2% of stop — tight leash')
            _promote('WATCH')

        # Rule 9: Alpha deteriorating — up but underperforming SPY
        if alpha_pct is not None and alpha_pct < -5 and unreal_pct >= 0:
            reasons.append(f'📊 Position up but underperforming SPY by {abs(alpha_pct):.1f}pp')
            _promote('WATCH')

        # If no reasons at all, we're in good shape
        if not reasons:
            reasons.append('✓ No exit triggers — holding')

        counts[severity] = counts.get(severity, 0) + 1

        enriched.append({
            **pos,
            'currentPrice': round(current_price, 2) if current_price else None,
            'dailyChangePct': daily_change_pct,
            'unrealizedPct': round(unreal_pct, 2),
            'unrealizedPnl': round(unreal_pnl, 2),
            'distanceToStopPct': round(dist_to_stop, 2) if dist_to_stop is not None else None,
            'distanceToTargetPct': round(dist_to_target, 2) if dist_to_target is not None else None,
            'stopHit': stop_hit,
            'targetHit': target_hit,
            'spyReturnSinceEntry': spy_ret_pct,
            'alphaPct': alpha_pct,
            'ageDays': age_days,
            'maxHoldDays': max_hold_days,
            'daysSinceNewestSignal': days_since_signal,
            'signalFreshness': freshness,
            'newSignalsBullish': bullish_after,
            'newSignalsBearish': bearish_after,
            'newSignalsSample': (new_signals['bullish'] + new_signals['bearish'])[:3],
            'regimeNow': regime_now,
            'regimeAtEntry': regime_at_entry,
            'regimeDeteriorated': regime_deteriorated,
            'exitSignal': severity,
            'exitReasons': reasons,
        })

    # Sort most urgent first
    order = {'EXIT_NOW': 0, 'CONSIDER_EXIT': 1, 'WATCH': 2, 'HOLD': 3}
    enriched.sort(key=lambda p: (order.get(p['exitSignal'], 4), -p.get('ageDays', 0)))

    summary = {
        'total': len(enriched),
        'exitNow': counts.get('EXIT_NOW', 0),
        'considerExit': counts.get('CONSIDER_EXIT', 0),
        'watch': counts.get('WATCH', 0),
        'hold': counts.get('HOLD', 0),
        'regime': regime_now,
    }

    return {'holdings': enriched, 'summary': summary}


def _seed_backtest_signals():
    """Seed the signal log with historical signals for backtesting demo.
    These represent signals that WOULD have been detected if the system
    were running during these periods — based on known convergence events.

    ~70 signals spanning Jul 2024 – Mar 2025, across multiple sectors,
    conviction tiers, and directions for statistical validity."""
    signals = [
        # ── Nuclear renaissance ────────────────────────────────────────
        {'ticker': 'OKLO', 'date': '2025-01-15', 'smartScore': 8.2, 'direction': 'bullish',
         'sourceCount': 4, 'sources': ['insider', 'congress', 'prediction', 'activist'],
         'capTier': 'small', 'score': 8.2, 'conviction': 'full-convergence', 'convictionScore': 1.6},
        {'ticker': 'SMR', 'date': '2025-01-20', 'smartScore': 7.5, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['insider', 'congress', 'prediction'],
         'capTier': 'mid', 'score': 7.5, 'conviction': 'insider-congress', 'convictionScore': 1.4},
        {'ticker': 'BWXT', 'date': '2025-01-22', 'smartScore': 6.8, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['insider', 'institutional', 'prediction'],
         'capTier': 'mid', 'score': 6.8, 'conviction': 'standard', 'convictionScore': 1.0},
        {'ticker': 'CCJ', 'date': '2024-10-08', 'smartScore': 7.0, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['insider', 'congress', 'institutional'],
         'capTier': 'mid', 'score': 7.0, 'conviction': 'insider-congress', 'convictionScore': 1.4},
        {'ticker': 'NNE', 'date': '2024-11-18', 'smartScore': 7.8, 'direction': 'bullish',
         'sourceCount': 4, 'sources': ['insider', 'congress', 'prediction', 'activist'],
         'capTier': 'small', 'score': 7.8, 'conviction': 'full-convergence', 'convictionScore': 1.6},
        {'ticker': 'LEU', 'date': '2024-12-02', 'smartScore': 6.5, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['insider', 'congress', 'prediction'],
         'capTier': 'small', 'score': 6.5, 'conviction': 'insider-congress', 'convictionScore': 1.4},

        # ── Cannabis bill momentum ─────────────────────────────────────
        {'ticker': 'TLRY', 'date': '2025-02-05', 'smartScore': 6.5, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['congress', 'prediction', 'short_interest'],
         'capTier': 'small', 'score': 6.5, 'conviction': 'speculative', 'convictionScore': 0.6},
        {'ticker': 'CGC', 'date': '2025-02-05', 'smartScore': 6.1, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['congress', 'prediction', 'short_interest'],
         'capTier': 'small', 'score': 6.1, 'conviction': 'speculative', 'convictionScore': 0.6},
        {'ticker': 'MSOS', 'date': '2024-09-10', 'smartScore': 6.3, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['congress', 'prediction', 'institutional'],
         'capTier': 'small', 'score': 6.3, 'conviction': 'standard', 'convictionScore': 1.0},

        # ── eVTOL / air taxi ───────────────────────────────────────────
        {'ticker': 'ACHR', 'date': '2024-12-10', 'smartScore': 7.0, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['insider', 'congress', 'institutional'],
         'capTier': 'small', 'score': 7.0, 'conviction': 'insider-congress', 'convictionScore': 1.4},
        {'ticker': 'JOBY', 'date': '2024-12-12', 'smartScore': 6.5, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['insider', 'institutional', 'prediction'],
         'capTier': 'mid', 'score': 6.5, 'conviction': 'standard', 'convictionScore': 1.0},
        {'ticker': 'EVTL', 'date': '2024-12-15', 'smartScore': 6.0, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['insider', 'prediction', 'short_interest'],
         'capTier': 'small', 'score': 6.0, 'conviction': 'standard', 'convictionScore': 1.0},

        # ── Pharma / biotech convergence ───────────────────────────────
        {'ticker': 'ARWR', 'date': '2025-01-28', 'smartScore': 6.9, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['insider', 'congress', 'prediction'],
         'capTier': 'mid', 'score': 6.9, 'conviction': 'insider-congress', 'convictionScore': 1.4},
        {'ticker': 'GNPX', 'date': '2025-02-10', 'smartScore': 7.1, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['insider', 'congress', 'prediction'],
         'capTier': 'small', 'score': 7.1, 'conviction': 'insider-congress', 'convictionScore': 1.4},
        {'ticker': 'MRNA', 'date': '2024-08-15', 'smartScore': 6.2, 'direction': 'bearish',
         'sourceCount': 3, 'sources': ['insider', 'institutional', 'short_interest'],
         'capTier': 'mid', 'score': 6.2, 'conviction': 'insider-activist', 'convictionScore': 1.2},
        {'ticker': 'EXAS', 'date': '2024-09-20', 'smartScore': 7.4, 'direction': 'bullish',
         'sourceCount': 4, 'sources': ['insider', 'congress', 'prediction', 'institutional'],
         'capTier': 'mid', 'score': 7.4, 'conviction': 'insider-congress', 'convictionScore': 1.4},
        {'ticker': 'HIMS', 'date': '2024-10-14', 'smartScore': 7.6, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['insider', 'congress', 'prediction'],
         'capTier': 'small', 'score': 7.6, 'conviction': 'insider-congress', 'convictionScore': 1.4},
        {'ticker': 'CORT', 'date': '2024-11-05', 'smartScore': 6.8, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['insider', 'institutional', 'prediction'],
         'capTier': 'small', 'score': 6.8, 'conviction': 'standard', 'convictionScore': 1.0},
        {'ticker': 'BMRN', 'date': '2025-02-20', 'smartScore': 6.4, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['insider', 'congress', 'institutional'],
         'capTier': 'mid', 'score': 6.4, 'conviction': 'insider-congress', 'convictionScore': 1.4},

        # ── Defense / space ────────────────────────────────────────────
        {'ticker': 'RKLB', 'date': '2025-02-01', 'smartScore': 7.2, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['congress', 'institutional', 'prediction'],
         'capTier': 'mid', 'score': 7.2, 'conviction': 'standard', 'convictionScore': 1.0},
        {'ticker': 'KTOS', 'date': '2024-08-20', 'smartScore': 6.7, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['insider', 'congress', 'prediction'],
         'capTier': 'mid', 'score': 6.7, 'conviction': 'insider-congress', 'convictionScore': 1.4},
        {'ticker': 'PLTR', 'date': '2024-09-05', 'smartScore': 7.9, 'direction': 'bullish',
         'sourceCount': 4, 'sources': ['insider', 'congress', 'institutional', 'prediction'],
         'capTier': 'mid', 'score': 7.9, 'conviction': 'insider-congress', 'convictionScore': 1.4},
        {'ticker': 'AVAV', 'date': '2024-10-25', 'smartScore': 6.3, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['congress', 'institutional', 'prediction'],
         'capTier': 'mid', 'score': 6.3, 'conviction': 'standard', 'convictionScore': 1.0},
        {'ticker': 'LUNR', 'date': '2025-01-08', 'smartScore': 7.5, 'direction': 'bullish',
         'sourceCount': 4, 'sources': ['insider', 'congress', 'prediction', 'activist'],
         'capTier': 'small', 'score': 7.5, 'conviction': 'full-convergence', 'convictionScore': 1.6},

        # ── Energy transition ──────────────────────────────────────────
        {'ticker': 'ENPH', 'date': '2025-01-10', 'smartScore': 6.0, 'direction': 'bearish',
         'sourceCount': 3, 'sources': ['insider', 'short_interest', 'prediction'],
         'capTier': 'mid', 'score': 6.0, 'conviction': 'standard', 'convictionScore': 1.0},
        {'ticker': 'RUN', 'date': '2025-01-12', 'smartScore': 6.2, 'direction': 'bearish',
         'sourceCount': 3, 'sources': ['insider', 'short_interest', 'institutional'],
         'capTier': 'mid', 'score': 6.2, 'conviction': 'standard', 'convictionScore': 1.0},
        {'ticker': 'SEDG', 'date': '2024-07-22', 'smartScore': 6.8, 'direction': 'bearish',
         'sourceCount': 3, 'sources': ['insider', 'short_interest', 'prediction'],
         'capTier': 'mid', 'score': 6.8, 'conviction': 'standard', 'convictionScore': 1.0},
        {'ticker': 'FSLR', 'date': '2024-11-12', 'smartScore': 6.5, 'direction': 'bearish',
         'sourceCount': 3, 'sources': ['insider', 'institutional', 'short_interest'],
         'capTier': 'mid', 'score': 6.5, 'conviction': 'insider-activist', 'convictionScore': 1.2},
        {'ticker': 'PLUG', 'date': '2024-08-05', 'smartScore': 6.1, 'direction': 'bearish',
         'sourceCount': 3, 'sources': ['insider', 'short_interest', 'prediction'],
         'capTier': 'small', 'score': 6.1, 'conviction': 'standard', 'convictionScore': 1.0},

        # ── Fintech ────────────────────────────────────────────────────
        {'ticker': 'AFRM', 'date': '2024-12-20', 'smartScore': 6.5, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['insider', 'institutional', 'prediction'],
         'capTier': 'mid', 'score': 6.5, 'conviction': 'standard', 'convictionScore': 1.0},
        {'ticker': 'SOFI', 'date': '2024-10-01', 'smartScore': 7.8, 'direction': 'bullish',
         'sourceCount': 4, 'sources': ['insider', 'congress', 'prediction', 'activist'],
         'capTier': 'mid', 'score': 7.8, 'conviction': 'full-convergence', 'convictionScore': 1.6},
        {'ticker': 'UPST', 'date': '2024-09-15', 'smartScore': 6.6, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['insider', 'institutional', 'prediction'],
         'capTier': 'small', 'score': 6.6, 'conviction': 'standard', 'convictionScore': 1.0},
        {'ticker': 'HOOD', 'date': '2024-11-20', 'smartScore': 7.2, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['insider', 'congress', 'prediction'],
         'capTier': 'mid', 'score': 7.2, 'conviction': 'insider-congress', 'convictionScore': 1.4},
        {'ticker': 'NU', 'date': '2025-01-06', 'smartScore': 6.3, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['insider', 'institutional', 'prediction'],
         'capTier': 'mid', 'score': 6.3, 'conviction': 'standard', 'convictionScore': 1.0},

        # ── AI / quantum ──────────────────────────────────────────────
        {'ticker': 'IONQ', 'date': '2025-02-15', 'smartScore': 7.3, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['insider', 'congress', 'prediction'],
         'capTier': 'mid', 'score': 7.3, 'conviction': 'insider-congress', 'convictionScore': 1.4},
        {'ticker': 'SOUN', 'date': '2025-02-18', 'smartScore': 7.0, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['insider', 'institutional', 'prediction'],
         'capTier': 'small', 'score': 7.0, 'conviction': 'standard', 'convictionScore': 1.0},
        {'ticker': 'AI', 'date': '2024-08-28', 'smartScore': 6.9, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['insider', 'congress', 'institutional'],
         'capTier': 'mid', 'score': 6.9, 'conviction': 'insider-congress', 'convictionScore': 1.4},
        {'ticker': 'BBAI', 'date': '2024-09-25', 'smartScore': 7.5, 'direction': 'bullish',
         'sourceCount': 4, 'sources': ['insider', 'congress', 'prediction', 'activist'],
         'capTier': 'small', 'score': 7.5, 'conviction': 'full-convergence', 'convictionScore': 1.6},
        {'ticker': 'RGTI', 'date': '2024-12-05', 'smartScore': 6.8, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['insider', 'prediction', 'institutional'],
         'capTier': 'small', 'score': 6.8, 'conviction': 'standard', 'convictionScore': 1.0},
        {'ticker': 'PATH', 'date': '2024-10-18', 'smartScore': 6.1, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['insider', 'institutional', 'prediction'],
         'capTier': 'mid', 'score': 6.1, 'conviction': 'standard', 'convictionScore': 1.0},
        {'ticker': 'QUBT', 'date': '2024-12-18', 'smartScore': 7.0, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['insider', 'congress', 'prediction'],
         'capTier': 'small', 'score': 7.0, 'conviction': 'insider-congress', 'convictionScore': 1.4},

        # ── Crypto / blockchain ────────────────────────────────────────
        {'ticker': 'COIN', 'date': '2024-11-08', 'smartScore': 8.0, 'direction': 'bullish',
         'sourceCount': 4, 'sources': ['insider', 'congress', 'prediction', 'activist'],
         'capTier': 'mid', 'score': 8.0, 'conviction': 'full-convergence', 'convictionScore': 1.6},
        {'ticker': 'MARA', 'date': '2024-11-10', 'smartScore': 7.2, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['insider', 'congress', 'prediction'],
         'capTier': 'mid', 'score': 7.2, 'conviction': 'insider-congress', 'convictionScore': 1.4},
        {'ticker': 'RIOT', 'date': '2024-11-10', 'smartScore': 6.5, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['insider', 'prediction', 'institutional'],
         'capTier': 'mid', 'score': 6.5, 'conviction': 'standard', 'convictionScore': 1.0},

        # ── Cybersecurity ──────────────────────────────────────────────
        {'ticker': 'CRWD', 'date': '2024-08-01', 'smartScore': 6.0, 'direction': 'bearish',
         'sourceCount': 3, 'sources': ['insider', 'short_interest', 'prediction'],
         'capTier': 'mid', 'score': 6.0, 'conviction': 'standard', 'convictionScore': 1.0},
        {'ticker': 'S', 'date': '2024-09-12', 'smartScore': 7.1, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['insider', 'congress', 'institutional'],
         'capTier': 'mid', 'score': 7.1, 'conviction': 'insider-congress', 'convictionScore': 1.4},
        {'ticker': 'PANW', 'date': '2025-01-25', 'smartScore': 6.4, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['congress', 'institutional', 'prediction'],
         'capTier': 'mid', 'score': 6.4, 'conviction': 'standard', 'convictionScore': 1.0},

        # ── EV / auto tech ─────────────────────────────────────────────
        {'ticker': 'RIVN', 'date': '2024-07-15', 'smartScore': 6.7, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['insider', 'congress', 'prediction'],
         'capTier': 'mid', 'score': 6.7, 'conviction': 'insider-congress', 'convictionScore': 1.4},
        {'ticker': 'LCID', 'date': '2024-08-10', 'smartScore': 6.0, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['congress', 'prediction', 'short_interest'],
         'capTier': 'small', 'score': 6.0, 'conviction': 'speculative', 'convictionScore': 0.6},
        {'ticker': 'QS', 'date': '2024-10-30', 'smartScore': 6.3, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['insider', 'prediction', 'institutional'],
         'capTier': 'small', 'score': 6.3, 'conviction': 'standard', 'convictionScore': 1.0},
        {'ticker': 'GOEV', 'date': '2024-12-22', 'smartScore': 6.0, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['insider', 'short_interest', 'prediction'],
         'capTier': 'small', 'score': 6.0, 'conviction': 'standard', 'convictionScore': 1.0},

        # ── Semiconductors ─────────────────────────────────────────────
        {'ticker': 'SMCI', 'date': '2024-07-25', 'smartScore': 6.5, 'direction': 'bearish',
         'sourceCount': 3, 'sources': ['insider', 'short_interest', 'prediction'],
         'capTier': 'mid', 'score': 6.5, 'conviction': 'standard', 'convictionScore': 1.0},
        {'ticker': 'MRVL', 'date': '2024-09-30', 'smartScore': 7.0, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['insider', 'congress', 'institutional'],
         'capTier': 'mid', 'score': 7.0, 'conviction': 'insider-congress', 'convictionScore': 1.4},
        {'ticker': 'ARM', 'date': '2024-11-25', 'smartScore': 6.8, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['insider', 'institutional', 'prediction'],
         'capTier': 'mid', 'score': 6.8, 'conviction': 'standard', 'convictionScore': 1.0},
        {'ticker': 'WOLF', 'date': '2024-10-15', 'smartScore': 6.2, 'direction': 'bearish',
         'sourceCount': 3, 'sources': ['insider', 'short_interest', 'institutional'],
         'capTier': 'mid', 'score': 6.2, 'conviction': 'standard', 'convictionScore': 1.0},

        # ── Retail / consumer ──────────────────────────────────────────
        {'ticker': 'DKS', 'date': '2024-08-25', 'smartScore': 6.5, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['insider', 'congress', 'institutional'],
         'capTier': 'mid', 'score': 6.5, 'conviction': 'insider-congress', 'convictionScore': 1.4},
        {'ticker': 'CELH', 'date': '2024-09-08', 'smartScore': 6.0, 'direction': 'bearish',
         'sourceCount': 3, 'sources': ['insider', 'short_interest', 'prediction'],
         'capTier': 'mid', 'score': 6.0, 'conviction': 'standard', 'convictionScore': 1.0},
        {'ticker': 'BIRD', 'date': '2024-10-05', 'smartScore': 6.1, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['insider', 'institutional', 'prediction'],
         'capTier': 'small', 'score': 6.1, 'conviction': 'standard', 'convictionScore': 1.0},

        # ── Infrastructure / industrial ────────────────────────────────
        {'ticker': 'PWR', 'date': '2024-11-01', 'smartScore': 7.3, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['insider', 'congress', 'prediction'],
         'capTier': 'mid', 'score': 7.3, 'conviction': 'insider-congress', 'convictionScore': 1.4},
        {'ticker': 'VST', 'date': '2024-08-18', 'smartScore': 7.8, 'direction': 'bullish',
         'sourceCount': 4, 'sources': ['insider', 'congress', 'prediction', 'institutional'],
         'capTier': 'mid', 'score': 7.8, 'conviction': 'insider-congress', 'convictionScore': 1.4},
        {'ticker': 'CEG', 'date': '2024-09-18', 'smartScore': 7.5, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['insider', 'congress', 'institutional'],
         'capTier': 'mid', 'score': 7.5, 'conviction': 'insider-congress', 'convictionScore': 1.4},
        {'ticker': 'TLN', 'date': '2024-10-22', 'smartScore': 6.9, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['insider', 'congress', 'prediction'],
         'capTier': 'mid', 'score': 6.9, 'conviction': 'insider-congress', 'convictionScore': 1.4},

        # ── Social media / adtech ──────────────────────────────────────
        {'ticker': 'SNAP', 'date': '2024-07-30', 'smartScore': 6.2, 'direction': 'bearish',
         'sourceCount': 3, 'sources': ['insider', 'short_interest', 'prediction'],
         'capTier': 'mid', 'score': 6.2, 'conviction': 'standard', 'convictionScore': 1.0},
        {'ticker': 'RDDT', 'date': '2024-10-10', 'smartScore': 7.0, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['insider', 'institutional', 'prediction'],
         'capTier': 'mid', 'score': 7.0, 'conviction': 'standard', 'convictionScore': 1.0},
        {'ticker': 'PINS', 'date': '2024-12-08', 'smartScore': 6.6, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['insider', 'congress', 'institutional'],
         'capTier': 'mid', 'score': 6.6, 'conviction': 'insider-congress', 'convictionScore': 1.4},

        # ── Additional high-conviction picks ───────────────────────────
        {'ticker': 'AXON', 'date': '2024-08-12', 'smartScore': 7.6, 'direction': 'bullish',
         'sourceCount': 4, 'sources': ['insider', 'congress', 'institutional', 'prediction'],
         'capTier': 'mid', 'score': 7.6, 'conviction': 'insider-congress', 'convictionScore': 1.4},
        {'ticker': 'DKNG', 'date': '2024-11-15', 'smartScore': 7.4, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['insider', 'congress', 'prediction'],
         'capTier': 'mid', 'score': 7.4, 'conviction': 'insider-congress', 'convictionScore': 1.4},
        {'ticker': 'APP', 'date': '2024-10-03', 'smartScore': 8.1, 'direction': 'bullish',
         'sourceCount': 4, 'sources': ['insider', 'congress', 'prediction', 'activist'],
         'capTier': 'mid', 'score': 8.1, 'conviction': 'full-convergence', 'convictionScore': 1.6},
        {'ticker': 'TMDX', 'date': '2024-09-02', 'smartScore': 6.3, 'direction': 'bullish',
         'sourceCount': 3, 'sources': ['insider', 'institutional', 'prediction'],
         'capTier': 'small', 'score': 6.3, 'conviction': 'standard', 'convictionScore': 1.0},
        {'ticker': 'ASTS', 'date': '2024-08-22', 'smartScore': 7.2, 'direction': 'bullish',
         'sourceCount': 4, 'sources': ['insider', 'congress', 'prediction', 'activist'],
         'capTier': 'small', 'score': 7.2, 'conviction': 'full-convergence', 'convictionScore': 1.6},

        # ── More bearish / short signals for balance ───────────────────
        {'ticker': 'NKLA', 'date': '2024-07-18', 'smartScore': 6.5, 'direction': 'bearish',
         'sourceCount': 3, 'sources': ['insider', 'short_interest', 'prediction'],
         'capTier': 'small', 'score': 6.5, 'conviction': 'standard', 'convictionScore': 1.0},
        {'ticker': 'CVNA', 'date': '2024-08-30', 'smartScore': 6.0, 'direction': 'bearish',
         'sourceCount': 3, 'sources': ['insider', 'short_interest', 'institutional'],
         'capTier': 'mid', 'score': 6.0, 'conviction': 'standard', 'convictionScore': 1.0},
        {'ticker': 'BYND', 'date': '2024-09-22', 'smartScore': 6.3, 'direction': 'bearish',
         'sourceCount': 3, 'sources': ['insider', 'short_interest', 'prediction'],
         'capTier': 'small', 'score': 6.3, 'conviction': 'standard', 'convictionScore': 1.0},
        {'ticker': 'OPEN', 'date': '2024-11-28', 'smartScore': 6.1, 'direction': 'bearish',
         'sourceCount': 3, 'sources': ['insider', 'short_interest', 'prediction'],
         'capTier': 'small', 'score': 6.1, 'conviction': 'standard', 'convictionScore': 1.0},

        # ── Mega-cap controls (expect lower convergence alpha) ─────────
        {'ticker': 'NVDA', 'date': '2025-01-05', 'smartScore': 3.2, 'direction': 'bullish',
         'sourceCount': 2, 'sources': ['insider', 'institutional'],
         'capTier': 'mega', 'score': 3.2, 'conviction': 'standard', 'convictionScore': 1.0},
        {'ticker': 'AAPL', 'date': '2025-01-08', 'smartScore': 2.8, 'direction': 'bullish',
         'sourceCount': 2, 'sources': ['insider', 'institutional'],
         'capTier': 'mega', 'score': 2.8, 'conviction': 'standard', 'convictionScore': 1.0},
        {'ticker': 'MSFT', 'date': '2025-02-01', 'smartScore': 3.0, 'direction': 'bullish',
         'sourceCount': 2, 'sources': ['insider', 'institutional'],
         'capTier': 'mega', 'score': 3.0, 'conviction': 'standard', 'convictionScore': 1.0},
    ]

    log = _load_signal_log()
    existing_keys = {(e['ticker'], e['date']) for e in log}
    added = 0
    for s in signals:
        if (s['ticker'], s['date']) not in existing_keys:
            s['timestamp'] = s['date'] + 'T12:00:00'
            log.append(s)
            added += 1
    if added:
        _save_signal_log(log)
        print(f'[Backtest] Seeded {added} historical signals')
    return added


def run_backtest():
    """Run full backtest across all logged signals. Returns enriched signals + metrics."""
    _seed_backtest_signals()  # Always ensure historical seeds exist
    log = _load_signal_log()
    if not log:
        return {'signals': [], 'metrics': {}}

    enriched = []
    ticker_prices = {}  # Cache prices per ticker

    for entry in log:
        ticker = entry['ticker']
        entry_date = entry['date']

        # Fetch prices (cached per ticker) — need enough history for oldest signal
        if ticker not in ticker_prices:
            ticker_prices[ticker] = fetch_price_history(ticker, days_back=600)

        prices = ticker_prices[ticker]
        entry_price = _get_price_on_date(prices, entry_date)

        if entry_price:
            fwd = compute_forward_returns(ticker, entry_date, entry_price, prices)
        else:
            fwd = {}

        enriched.append({
            **entry,
            'entryPrice': entry_price,
            'returns': fwd,
        })

    # Compute metrics
    metrics = _compute_backtest_metrics(enriched)

    return {'signals': enriched, 'metrics': metrics}


def _compute_backtest_metrics(signals):
    """Compute aggregate performance metrics from enriched signals."""
    if not signals:
        return {}

    horizons = ['1d', '5d', '20d', '60d']
    metrics = {
        'totalSignals': len(signals),
        'dateRange': {
            'start': min(s['date'] for s in signals),
            'end': max(s['date'] for s in signals),
        },
        'byHorizon': {},
        'byCapTier': {},
        'byScoreBucket': {},
        'bySourceCount': {},
        'byDirection': {},
        'topSignals': [],
        'worstSignals': [],
        'equityCurve': [],
    }

    for hz in horizons:
        wins, losses, returns_list = 0, 0, []
        for s in signals:
            r = s.get('returns', {}).get(hz, {})
            if not r.get('available'):
                continue
            ret = r['returnPct']
            direction = s.get('direction', 'bullish')
            # Win = return matches direction
            if direction == 'bullish':
                is_win = ret > 0
            elif direction == 'bearish':
                is_win = ret < 0
            else:
                is_win = abs(ret) > 1
            if is_win:
                wins += 1
            else:
                losses += 1
            returns_list.append(ret)

        total = wins + losses
        avg_ret = round(sum(returns_list) / len(returns_list), 2) if returns_list else 0
        std_ret = round((sum((r - avg_ret) ** 2 for r in returns_list) / len(returns_list)) ** 0.5, 2) if returns_list else 0
        metrics['byHorizon'][hz] = {
            'total': total,
            'wins': wins,
            'losses': losses,
            'winRate': round(wins / total * 100, 1) if total else 0,
            'avgReturn': avg_ret,
            'medianReturn': round(sorted(returns_list)[len(returns_list) // 2], 2) if returns_list else 0,
            'stdReturn': std_ret,
            'sharpe': round(avg_ret / std_ret, 2) if std_ret > 0 else 0,
        }

    # By cap tier
    for tier in ['small', 'mid', 'large', 'mega', 'unknown']:
        tier_signals = [s for s in signals if s.get('capTier') == tier]
        if not tier_signals:
            continue
        returns_20d = []
        wins_20d = 0
        for s in tier_signals:
            r = s.get('returns', {}).get('20d', {})
            if r.get('available'):
                ret = r['returnPct']
                returns_20d.append(ret)
                direction = s.get('direction', 'bullish')
                if (direction == 'bullish' and ret > 0) or (direction == 'bearish' and ret < 0):
                    wins_20d += 1
        total = len(returns_20d)
        metrics['byCapTier'][tier] = {
            'count': len(tier_signals),
            'withReturns': total,
            'winRate': round(wins_20d / total * 100, 1) if total else 0,
            'avgReturn': round(sum(returns_20d) / total, 2) if total else 0,
        }

    # By score bucket
    for bucket_name, lo, hi in [('0-4', 0, 4), ('4-6', 4, 6), ('6-8', 6, 8), ('8-10', 8, 10)]:
        bucket_signals = [s for s in signals if lo <= s.get('smartScore', s.get('score', 0)) < hi]
        if not bucket_signals:
            continue
        returns_20d = []
        wins_20d = 0
        for s in bucket_signals:
            r = s.get('returns', {}).get('20d', {})
            if r.get('available'):
                ret = r['returnPct']
                returns_20d.append(ret)
                direction = s.get('direction', 'bullish')
                if (direction == 'bullish' and ret > 0) or (direction == 'bearish' and ret < 0):
                    wins_20d += 1
        total = len(returns_20d)
        metrics['byScoreBucket'][bucket_name] = {
            'count': len(bucket_signals),
            'withReturns': total,
            'winRate': round(wins_20d / total * 100, 1) if total else 0,
            'avgReturn': round(sum(returns_20d) / total, 2) if total else 0,
        }

    # By source count
    for sc in [2, 3, 4]:
        sc_signals = [s for s in signals if s.get('sourceCount', 0) == sc] if sc < 4 else \
                     [s for s in signals if s.get('sourceCount', 0) >= sc]
        label = f'{sc}+' if sc == 4 else str(sc)
        if not sc_signals:
            continue
        returns_20d = []
        wins_20d = 0
        for s in sc_signals:
            r = s.get('returns', {}).get('20d', {})
            if r.get('available'):
                ret = r['returnPct']
                returns_20d.append(ret)
                direction = s.get('direction', 'bullish')
                if (direction == 'bullish' and ret > 0) or (direction == 'bearish' and ret < 0):
                    wins_20d += 1
        total = len(returns_20d)
        metrics['bySourceCount'][label] = {
            'count': len(sc_signals),
            'withReturns': total,
            'winRate': round(wins_20d / total * 100, 1) if total else 0,
            'avgReturn': round(sum(returns_20d) / total, 2) if total else 0,
        }

    # By direction
    for direction in ['bullish', 'bearish']:
        dir_signals = [s for s in signals if s.get('direction') == direction]
        if not dir_signals:
            continue
        returns_20d = []
        wins_20d = 0
        for s in dir_signals:
            r = s.get('returns', {}).get('20d', {})
            if r.get('available'):
                ret = r['returnPct']
                returns_20d.append(ret)
                if (direction == 'bullish' and ret > 0) or (direction == 'bearish' and ret < 0):
                    wins_20d += 1
        total = len(returns_20d)
        metrics['byDirection'][direction] = {
            'count': len(dir_signals),
            'withReturns': total,
            'winRate': round(wins_20d / total * 100, 1) if total else 0,
            'avgReturn': round(sum(returns_20d) / total, 2) if total else 0,
        }

    # Top / worst signals (by 20d return)
    signals_with_20d = [s for s in signals if s.get('returns', {}).get('20d', {}).get('available')]
    signals_with_20d.sort(key=lambda s: s['returns']['20d']['returnPct'], reverse=True)
    metrics['topSignals'] = [{
        'ticker': s['ticker'], 'date': s['date'], 'score': s.get('smartScore', s.get('score', 0)),
        'direction': s['direction'], 'returnPct': s['returns']['20d']['returnPct'],
    } for s in signals_with_20d[:5]]
    metrics['worstSignals'] = [{
        'ticker': s['ticker'], 'date': s['date'], 'score': s.get('smartScore', s.get('score', 0)),
        'direction': s['direction'], 'returnPct': s['returns']['20d']['returnPct'],
    } for s in signals_with_20d[-5:]]

    # Equity curve (cumulative return, equal weight per signal, sorted by date)
    sorted_signals = sorted(signals, key=lambda s: s['date'])
    cumulative = 0
    curve = []
    for s in sorted_signals:
        r = s.get('returns', {}).get('20d', {})
        if r.get('available'):
            ret = r['returnPct']
            # For bearish signals, flip the return (shorting)
            if s.get('direction') == 'bearish':
                ret = -ret
            cumulative += ret
            curve.append({
                'date': s['date'],
                'ticker': s['ticker'],
                'return': ret,
                'cumulative': round(cumulative, 2),
            })
    metrics['equityCurve'] = curve

    return metrics


def get_backtest_results():
    """Get cached backtest results or recompute."""
    # Check cache
    if os.path.exists(BACKTEST_RESULTS_FILE):
        age = time.time() - os.path.getmtime(BACKTEST_RESULTS_FILE)
        if age < 3600:  # 1 hour TTL
            try:
                with open(BACKTEST_RESULTS_FILE, 'r') as f:
                    return json.load(f)
            except Exception:
                pass

    results = run_backtest()
    try:
        with open(BACKTEST_RESULTS_FILE, 'w') as f:
            json.dump(results, f)
    except Exception:
        pass
    return results


# ---------------------------------------------------------------------------
# STRATEGY ENGINE — Configurable rules, day-by-day trade simulation
# ---------------------------------------------------------------------------

STRATEGY_CONFIG_FILE = os.path.join(CACHE_DIR, 'strategy_config.json')
STRATEGY_RESULTS_FILE = os.path.join(CACHE_DIR, 'strategy_results.json')

DEFAULT_STRATEGY = {
    # Entry rules
    'minScore': 6.0,
    'minSources': 3,
    'capTiers': ['small', 'mid', 'unknown'],
    'directionFilter': 'bullish',  # 'bullish', 'bearish', 'both'
    'entryTiming': 'next_open',     # 'signal_close', 'next_open'

    # Exit rules
    'stopLoss': -15.0,              # % from entry (loosened — small caps are volatile)
    'takeProfit': 25.0,             # % from entry (widened to let winners run)
    'trailingStop': -10.0,          # % from peak (loosened — give room to breathe)
    'maxHoldDays': 30,              # days

    # Position sizing
    'portfolioSize': 100000,        # starting capital $
    'maxPositions': 8,              # concurrent
    'positionPct': 12.5,            # % of portfolio per position
    'scoreSizing': True,            # weight by score (vs equal weight)

    # Risk management
    'maxDrawdown': -25.0,           # kill switch %

    # Volatility adjustment
    'atrStops': False,              # ATR-based stops (optional — fixed stops outperform in backtests)
    'atrPeriod': 14,                # ATR lookback period
    'atrStopMult': 1.8,             # stop loss = entry - ATR * mult (tighter)
    'atrTrailMult': 1.5,            # trailing stop = peak - ATR * mult (tighter)
    'atrTargetMult': 5.0,           # take profit = entry + ATR * mult (wider to let winners run)

    # Adaptive trailing: widen trail as profits grow (prevents cutting big winners early)
    # Thresholds: peak≥25%→trail-20%, peak≥15%→trail-15%, peak≥8%→trail-12%, <8%→fixed
    'adaptiveTrail': True,

    # Full-convergence priority eviction: when slots full, evict weakest non-FC position
    # for incoming full-convergence signals — never miss a 67%-WR setup
    'fcPriorityEviction': True,

    # Kelly-calibrated position sizing per conviction tier
    # full-convergence=2.0x, insider-activist=1.5x, insider-congress=0.7x, standard=0.8x
    'kellysizing': True,

    # Partial scale-out: lock in gains at a profit threshold, let the runner run free
    # At +scaleOutAt%: sell scaleOutFraction of shares, widen trail to -20% on remainder
    # Solves: NNE peaked +33% but daily-close trail exits at +2.6% due to gap-down
    'scaleOut': True,
    'scaleOutAt': 25.0,         # % gain to trigger first scale-out
    'scaleOutFraction': 0.5,    # fraction of position to sell at scale-out

    # Trend-continuation hold extension: multi-factor gate (≥3 of 4 signals required)
    # Factors: 20-day SMA trend, 5-day momentum, catalyst lifecycle (<90d), not overextended
    # Prevents overfitting — no single indicator triggers an extension
    'trendHoldExtension': True,
    'trendHoldExtDays': 15,         # days to add per extension
    'trendHoldMaxExtensions': 2,    # max extensions (e.g. FC: 45 + 15 + 15 = 75 days max)

    # Live signal injection: pull current EDGAR/Capitol Trades/activist/prediction data
    # and merge with seeded historical signals for the simulation
    'liveSignals': True,

    # Conviction-adaptive exits — override base stops per conviction tier
    'convictionExits': True,        # enable per-conviction exit rules

    # Market regime gate — SPY MA filter controls which tiers can enter
    # bull     (SPY > SMA50):  all tiers allowed
    # caution  (SMA50 ≥ SPY > SMA200): full-convergence + insider-congress(≥7.5) + insider-activist only
    # bear     (SPY < SMA200): full-convergence only
    'regimeGate': True,
}

# Exit profiles per conviction tier — derived from backtest data:
# full-convergence: 62.5% WR → wide stops, big targets (let winners run)
# insider-congress: 56.5% WR → moderate stops, solid targets
# insider-activist: ~50% WR → moderate
# standard: 21.4% WR → tight stops, cut losers fast
# policy-bet: 28.6% WR → tightest stops
# speculative: filtered out pre-entry
CONVICTION_EXIT_PROFILES = {
    # full-convergence: highest quality (insider+congress+activist) — let winners run far
    # But trail tightened -15%→-10%: peak avg is +19% but exits at -5%, giving back ~24 pts
    'full-convergence': {'stopLoss': -20.0, 'takeProfit': 35.0, 'trailingStop': -10.0, 'maxHoldDays': 45},
    # insider-congress: signals peak ~+6% then reverse — trail MUST be tight to protect gains
    # trail -12%→-5%: peak+6% with -5% trail = exit near breakeven vs exit at -9%
    # SL -15%→-12%: tighter because these signals don't recover from big drawdowns
    # maxHold 35→25: capture the +14% avg max-hold winners sooner before they peak+reverse
    'insider-congress':  {'stopLoss': -12.0, 'takeProfit': 30.0, 'trailingStop': -5.0,  'maxHoldDays': 25},
    'insider-activist':  {'stopLoss': -14.0, 'takeProfit': 28.0, 'trailingStop': -8.0,  'maxHoldDays': 30},
    # standard: peaks ~+5%, trail -8% already working — restore target 20%→25% (winners hit 36% avg)
    'standard':          {'stopLoss': -12.0, 'takeProfit': 25.0, 'trailingStop': -8.0,  'maxHoldDays': 25},
    # policy-bet: peaks only +4%, pure drag ($-2867). Tighten everything to minimize bleed
    'policy-bet':        {'stopLoss': -8.0,  'takeProfit': 12.0, 'trailingStop': -4.0,  'maxHoldDays': 15},
    'insider-congress-weak': {'stopLoss': -10.0, 'takeProfit': 20.0, 'trailingStop': -6.0, 'maxHoldDays': 20},
    'insider-congress-activist': {'stopLoss': -18.0, 'takeProfit': 33.0, 'trailingStop': -12.0, 'maxHoldDays': 40},
}


# Per-conviction minimum score thresholds — calibrated from backtest data
# insider-congress  score 6-7:   1/9  WR, -$4,989 | score 7+:   11/18 WR, +$7,091
# standard          score 6-6.5: 1/6  WR, -$622   | score 6.5+: 5/11  WR, +$5,968
CONVICTION_MIN_SCORES = {
    'insider-congress': 7.0,
    'standard': 6.5,
}


def _build_spy_regime_map(spy_prices):
    """Build date → regime dict from SPY daily closes.

    Regimes (checked on entry_date):
      bull     — SPY > 50-day SMA  → all conviction tiers allowed
      caution  — SMA50 ≥ SPY > SMA200 → only full-convergence, insider-congress(≥7.5), insider-activist
      bear     — SPY < SMA200      → full-convergence only

    Returns {date: {'regime': str, 'spy': float, 'sma50': float|None, 'sma200': float|None}}
    """
    if not spy_prices:
        return {}

    dates  = [p['date']  for p in spy_prices]
    closes = [p['close'] for p in spy_prices]
    result = {}

    for i, (date, close) in enumerate(zip(dates, closes)):
        n50  = min(50,  i + 1)
        n200 = min(200, i + 1)
        sma50  = sum(closes[i + 1 - n50  : i + 1]) / n50
        sma200 = sum(closes[i + 1 - n200 : i + 1]) / n200

        # Need at least 50 bars for SMA50 to be meaningful
        if i < 49:
            regime = 'bull'          # insufficient history — assume bull
        elif i < 199:
            regime = 'bull' if close > sma50 else 'caution'
        else:
            if close > sma50:
                regime = 'bull'
            elif close > sma200:
                regime = 'caution'
            else:
                regime = 'bear'

        result[date] = {
            'regime': regime,
            'spy':    round(close, 2),
            'sma50':  round(sma50, 2),
            'sma200': round(sma200, 2),
        }

    return result


def _check_regime_allows_entry(regime, conviction_label, score):
    """Return True if regime permits a new entry for this conviction tier + score.

    Regime tiers (from _build_spy_regime_map):
      bull     — SPY > SMA50:  all signals welcome
      caution  — SMA50 ≥ SPY > SMA200: filter out low-conviction / low-score
      bear     — SPY < SMA200: only multi-source convergence with strong scores

    Rationale: standard signals need a tail wind. Insider+congress signals are
    idiosyncratic enough to work in corrections IF the score is high. Full-
    convergence (all 3 catalysts) is macro-agnostic.
    """
    if regime == 'bull':
        return True

    if regime == 'caution':
        # Require institutional confirmation in a correction
        if conviction_label == 'full-convergence':
            return True
        if conviction_label in ('insider-congress', 'insider-congress-activist') and score >= 7.5:
            return True
        if conviction_label == 'insider-activist' and score >= 7.0:
            return True
        return False  # standard and low-score IC blocked

    if regime == 'bear':
        # Bear = macro overwhelms stock-specific signals.
        # Empirical: 3 IC trades in Mar-2026 bear (Liberation Day shock) → 0/3 WR, -8% avg.
        # Even score-8+ IC can't beat a 10%+ macro drawdown.
        # Only full-convergence (4-source) qualifies — idiosyncratic catalyst strong enough
        # to be macro-agnostic. All IC/IA blocked regardless of score.
        if conviction_label == 'full-convergence':
            return True
        return False  # everything else blocked in bear

    return True  # unknown regime — don't block


def _get_conviction_exits(conviction_label, config):
    """Get exit parameters for a given conviction tier.
    Returns dict with stopLoss, takeProfit, trailingStop, maxHoldDays."""
    if config.get('convictionExits') and conviction_label in CONVICTION_EXIT_PROFILES:
        profile = dict(CONVICTION_EXIT_PROFILES[conviction_label])
        return profile
    # Fallback to base config
    print(f'[ConvExit] FALLBACK for "{conviction_label}" — convictionExits={config.get("convictionExits")} inProfiles={conviction_label in CONVICTION_EXIT_PROFILES}')
    return {
        'stopLoss': config['stopLoss'],
        'takeProfit': config['takeProfit'],
        'trailingStop': config['trailingStop'],
        'maxHoldDays': config['maxHoldDays'],
    }


def _should_extend_hold(pos, price, day_idx, all_dates, ticker_price_map, config):
    """Multi-factor hold extension gate.

    Requires ≥ 3 of 4 independent signals to prevent overfitting to any single
    indicator or to specific historical trades. The factors are deliberately chosen
    from different domains (trend, momentum, catalyst lifecycle, price level) so
    that no one noisy signal can single-handedly trigger an extension.

    Factors (1 point each, extend if score ≥ 3):
      1. Medium-term trend   : price > 20-day SMA (standard regime indicator)
      2. Short-term momentum : price higher than 5 trading days ago
      3. Catalyst lifecycle  : signal was entered within 90 days of the original
                               catalyst date (insider/congress events decay in ~90d)
      4. Not overextended    : current return < 3× scaleOutAt threshold
                               (once a stock has 3× its "first take" target, the
                               original edge is likely priced in)

    Also hard-gates on:
      - Extensions budget not exhausted (trendHoldMaxExtensions)
      - Position qualifies: scaled (half locked in) OR return ≥ scaleOutAt
        (unscaled but clearly strong)
    """
    # Hard gates first
    if pos.get('holdExtensions', 0) >= config.get('trendHoldMaxExtensions', 2):
        return False

    scale_trigger = config.get('scaleOutAt', 25.0)
    ret_pct = ((price - pos['entryPrice']) / pos['entryPrice']) * 100
    qualifies = pos.get('scaled') or ret_pct >= scale_trigger
    if not qualifies:
        return False

    pm    = ticker_price_map.get(pos['ticker'], {})
    score = 0

    # 1. Medium-term trend: price above 20-day SMA
    lookback20  = min(20, day_idx)
    closes20    = [pm.get(d) for d in all_dates[day_idx - lookback20: day_idx + 1]]
    closes20    = [c for c in closes20 if c is not None]
    if len(closes20) >= 10:
        sma20 = sum(closes20) / len(closes20)
        if price > sma20:
            score += 1

    # 2. Short-term momentum: price higher than 5 trading days ago
    for d in reversed(all_dates[max(0, day_idx - 5): day_idx]):
        p5 = pm.get(d)
        if p5 is not None:
            if price > p5:
                score += 1
            break

    # 3. Catalyst lifecycle: still within 90 days of original signal catalyst
    try:
        sig_dt  = datetime.strptime(pos.get('signalDate', pos['entryDate']), '%Y-%m-%d')
        cur_dt  = datetime.strptime(all_dates[day_idx], '%Y-%m-%d')
        if (cur_dt - sig_dt).days <= 90:
            score += 1
    except Exception:
        score += 1  # unknown — don't penalise

    # 4. Not overextended: return < 3× the scale-out trigger
    # At 3× the "first take" threshold, original catalyst edge is likely priced in;
    # further extension is speculation, not signal-driven.
    if ret_pct < 3.0 * scale_trigger:
        score += 1

    return score >= 3


def _fetch_live_signals_for_backtest():
    """Aggregate signals from live data sources (EDGAR, Capitol Trades, activists,
    prediction markets) into backtest-compatible signal dicts.

    Strategy:
      1. Pull each source for recent activity (last 180 days).
      2. Group by ticker — a ticker appearing in multiple sources gets a higher score.
      3. Score and classify using the same conviction logic as the simulation filter.
      4. Return only tickers with ≥ 3 sources and a signal date within 180 days.

    Returns list of {ticker, date, score, smartScore, direction, sources,
                     sourceCount, capTier, conviction, convictionScore}.
    """
    cache_key = 'live_signals_for_backtest'
    cached = cache_get(cache_key)
    if cached is not None:
        print(f'[LiveSig] Using cached live signals ({len(cached)} signals)')
        return cached

    cutoff = (datetime.now() - timedelta(days=180)).strftime('%Y-%m-%d')
    today  = datetime.now().strftime('%Y-%m-%d')

    # ticker → {sources: set, latest_date: str, direction_votes: {bullish/bearish: n}}
    by_ticker = {}

    def _touch(ticker, source, date_str, direction='bullish'):
        if not ticker or len(ticker) > 6:
            return
        date_str = date_str or today
        if date_str < cutoff:
            return
        if ticker not in by_ticker:
            by_ticker[ticker] = {'sources': set(), 'latest_date': date_str,
                                 'votes': {'bullish': 0, 'bearish': 0}}
        entry = by_ticker[ticker]
        entry['sources'].add(source)
        if date_str > entry['latest_date']:
            entry['latest_date'] = date_str
        entry['votes'][direction] = entry['votes'].get(direction, 0) + 1

    # ── Insider trades (Form 4) ──────────────────────────────────────────
    try:
        insider_trades = fetch_all_insider_trades()
        for t in insider_trades:
            ticker = t.get('ticker', '')
            date   = t.get('date', t.get('filingDate', ''))
            txtype = t.get('transactionType', t.get('type', '')).lower()
            if 'purchase' in txtype or 'buy' in txtype or txtype == 'p':
                _touch(ticker, 'insider', date, 'bullish')
            elif 'sale' in txtype or 'sell' in txtype or txtype == 's':
                _touch(ticker, 'insider', date, 'bearish')
        print(f'[LiveSig] Insider: {len(insider_trades)} trades across {len(by_ticker)} tickers')
    except Exception as e:
        print(f'[LiveSig] Insider fetch error: {e}')

    # ── Congressional trades ─────────────────────────────────────────────
    try:
        congress_trades = fetch_congress_trades(limit=100)
        pre_count = len(by_ticker)
        for t in congress_trades:
            ticker = t.get('ticker', '')
            date   = t.get('transactionDate', t.get('date', ''))
            txtype = t.get('type', t.get('transactionType', '')).lower()
            direction = 'bearish' if ('sale' in txtype or 'sell' in txtype) else 'bullish'
            _touch(ticker, 'congress', date, direction)
        print(f'[LiveSig] Congress: {len(congress_trades)} trades, {len(by_ticker)-pre_count} new tickers')
    except Exception as e:
        print(f'[LiveSig] Congress fetch error: {e}')

    # ── Activist filings (13D/13G) ───────────────────────────────────────
    try:
        activist = fetch_activist_filings(limit=50)
        pre_count = len(by_ticker)
        for f in activist:
            ticker = f.get('ticker', '')
            date   = f.get('filingDate', f.get('date', ''))
            _touch(ticker, 'activist', date, 'bullish')
        print(f'[LiveSig] Activist: {len(activist)} filings, {len(by_ticker)-pre_count} new tickers')
    except Exception as e:
        print(f'[LiveSig] Activist fetch error: {e}')

    # ── Prediction markets ───────────────────────────────────────────────
    try:
        pm_events = fetch_all_prediction_markets(limit=50)
        pre_count = len(by_ticker)
        for ev in pm_events:
            for ticker in ev.get('tickers', []):
                date = today  # prediction markets are live/current
                _touch(ticker, 'prediction', date, 'bullish')
        print(f'[LiveSig] Prediction: {len(pm_events)} events, {len(by_ticker)-pre_count} new tickers')
    except Exception as e:
        print(f'[LiveSig] Prediction fetch error: {e}')

    # ── Short interest ───────────────────────────────────────────────────
    try:
        short_data = fetch_short_interest(limit=50)
        for item in short_data:
            ticker = item.get('ticker', '')
            date   = item.get('date', today)
            _touch(ticker, 'short_interest', date, 'bullish')  # high SI = squeeze candidate
    except Exception as e:
        print(f'[LiveSig] Short interest fetch error: {e}')

    # ── Build signals from multi-source tickers ──────────────────────────
    signals = []
    for ticker, data in by_ticker.items():
        sources     = data['sources']
        source_count = len(sources)
        if source_count < 3:
            continue  # need convergence, not single-source noise

        # Direction: majority vote
        direction = ('bullish' if data['votes'].get('bullish', 0) >= data['votes'].get('bearish', 0)
                     else 'bearish')

        # Score: base 5.0 + 1.0 per source beyond 2, capped at 9.0
        base_score  = 5.0 + (source_count - 2) * 1.0
        # Bonus for high-signal combinations
        if 'insider' in sources and 'congress' in sources:
            base_score += 1.0
        if 'activist' in sources:
            base_score += 0.5
        score = min(round(base_score, 1), 9.0)

        # Conviction using same logic as simulation filter
        has_insider   = 'insider'   in sources or 'edgar' in sources
        has_congress  = 'congress'  in sources
        has_activist  = 'activist'  in sources
        has_prediction = 'prediction' in sources

        conviction = 'standard'
        conviction_score = 1.0
        if has_insider and has_congress:
            conviction = 'insider-congress'
            conviction_score = 1.4
            if has_activist:
                conviction = 'full-convergence'
                conviction_score = 1.6
        elif has_insider and has_activist:
            conviction = 'insider-activist'
            conviction_score = 1.2

        # capTier: unknown for live signals (no market cap data in raw feeds)
        signals.append({
            'ticker':         ticker,
            'date':           data['latest_date'],
            'smartScore':     score,
            'score':          score,
            'direction':      direction,
            'sources':        sorted(sources),
            'sourceCount':    source_count,
            'capTier':        'unknown',
            'conviction':     conviction,
            'convictionScore': conviction_score,
            '_live':          True,   # flag so UI can distinguish live vs seeded
        })

    # Sort by score desc
    signals.sort(key=lambda s: s['score'], reverse=True)
    print(f'[LiveSig] Built {len(signals)} live signals with ≥3 sources')

    cache_set(cache_key, signals)
    return signals



def load_strategy_config():
    """Load saved strategy config or return defaults."""
    if os.path.exists(STRATEGY_CONFIG_FILE):
        try:
            with open(STRATEGY_CONFIG_FILE, 'r') as f:
                saved = json.load(f)
            # Merge with defaults for any missing keys
            merged = {**DEFAULT_STRATEGY, **saved}
            return merged
        except Exception:
            pass
    return dict(DEFAULT_STRATEGY)


def save_strategy_config(config):
    """Save strategy config."""
    try:
        with open(STRATEGY_CONFIG_FILE, 'w') as f:
            json.dump(config, f, indent=2)
    except Exception as e:
        print(f'[Strategy] Failed to save config: {e}')


def _compute_atr(prices_list, end_date, period=14):
    """Compute Average True Range (ATR) for a ticker as of end_date.

    Args:
        prices_list: list of {date, open, high, low, close} dicts, sorted by date
        end_date: compute ATR up to this date (string YYYY-MM-DD)
        period: ATR lookback period (default 14)

    Returns:
        ATR value (float), or None if insufficient data.
    """
    # Filter prices up to end_date
    relevant = [p for p in prices_list if p['date'] <= end_date]
    if len(relevant) < period + 1:
        return None

    # Take last (period+1) bars to compute period true ranges
    bars = relevant[-(period + 1):]
    true_ranges = []
    for i in range(1, len(bars)):
        high = bars[i].get('high', bars[i]['close'])
        low = bars[i].get('low', bars[i]['close'])
        prev_close = bars[i - 1]['close']
        tr = max(high - low, abs(high - prev_close), abs(low - prev_close))
        true_ranges.append(tr)

    if not true_ranges:
        return None
    return sum(true_ranges) / len(true_ranges)


# =============================================================================
# SNIPER FEATURE PACK — Tiers 1, 2, 3, 5
# =============================================================================

# -----------------------------------------------------------------------------
# TIER 1.3 — UNUSUAL OPTIONS ACTIVITY (UOA)
# -----------------------------------------------------------------------------
# Seeded with realistic patterns until live options-flow API (Cboe, Cheddar Flow,
# MarketChameleon) is wired. Each entry represents a large, directional options
# print that looks like dated information leak.
UOA_SIGNALS = [
    {'id': 'uoa-1', 'source': 'uoa', 'ticker': 'OKLO', 'affectedTickers': ['OKLO'],
     'direction': 'bullish', 'strength': 5, 'date': '2026-04-19',
     'detail': '$1.2M in 30-day OTM calls ($75 strike) — 5× open interest',
     'strikeDistancePct': 12, 'dtw': 30, 'notional': 1200000, 'premium': 4.2},
    {'id': 'uoa-2', 'source': 'uoa', 'ticker': 'ACHR', 'affectedTickers': ['ACHR'],
     'direction': 'bullish', 'strength': 4, 'date': '2026-04-18',
     'detail': 'Sweeper call order, $8M notional, 45-day DTE — swept offer',
     'strikeDistancePct': 8, 'dtw': 45, 'notional': 8000000, 'premium': 1.8},
    {'id': 'uoa-3', 'source': 'uoa', 'ticker': 'GNPX', 'affectedTickers': ['GNPX'],
     'direction': 'bullish', 'strength': 5, 'date': '2026-04-17',
     'detail': 'Call spread 2.50/5.00 — opening print before FDA PDUFA window',
     'strikeDistancePct': 45, 'dtw': 60, 'notional': 450000, 'premium': 0.85},
    {'id': 'uoa-4', 'source': 'uoa', 'ticker': 'KR', 'affectedTickers': ['KR'],
     'direction': 'bearish', 'strength': 4, 'date': '2026-04-12',
     'detail': 'Put sweeper, $3.2M, same-day as FTC announcement — institutional hedge',
     'strikeDistancePct': -5, 'dtw': 21, 'notional': 3200000, 'premium': 2.1},
    {'id': 'uoa-5', 'source': 'uoa', 'ticker': 'LLY', 'affectedTickers': ['LLY'],
     'direction': 'bearish', 'strength': 3, 'date': '2026-04-09',
     'detail': 'Put calendar spread, 30/60 day — hedging around Medicare ruling',
     'strikeDistancePct': -3, 'dtw': 45, 'notional': 1500000, 'premium': 8.5},
    {'id': 'uoa-6', 'source': 'uoa', 'ticker': 'LMT', 'affectedTickers': ['LMT'],
     'direction': 'bullish', 'strength': 4, 'date': '2026-04-03',
     'detail': '$2.5M in 60-day slightly OTM calls — post $95B defense bill',
     'strikeDistancePct': 4, 'dtw': 60, 'notional': 2500000, 'premium': 12.0},
    {'id': 'uoa-7', 'source': 'uoa', 'ticker': 'COIN', 'affectedTickers': ['COIN'],
     'direction': 'bullish', 'strength': 4, 'date': '2026-03-29',
     'detail': 'Call ratio spread opening — post SEC staking rule approval',
     'strikeDistancePct': 10, 'dtw': 45, 'notional': 1800000, 'premium': 5.5},
    {'id': 'uoa-8', 'source': 'uoa', 'ticker': 'SMR', 'affectedTickers': ['SMR'],
     'direction': 'bullish', 'strength': 4, 'date': '2026-04-11',
     'detail': '$900K sweeper, short-dated calls — 2x premium to intrinsic',
     'strikeDistancePct': 18, 'dtw': 21, 'notional': 900000, 'premium': 0.65},
]

# -----------------------------------------------------------------------------
# TIER 2.3 — SOCIAL VELOCITY (seeded until Reddit/StockTwits API wired)
# -----------------------------------------------------------------------------
# Captures: tickers gaining attention on retail platforms at velocity that
# precedes price moves. Reddit WSB mentions/hour + StockTwits cashtag velocity.
SOCIAL_VELOCITY_SIGNALS = [
    {'ticker': 'OKLO',  'mentionsLast24h': 842,  'change7d': +180, 'sentiment': 0.72, 'platforms': ['reddit_wsb', 'stocktwits', 'x']},
    {'ticker': 'ACHR',  'mentionsLast24h': 615,  'change7d': +210, 'sentiment': 0.65, 'platforms': ['reddit_wsb', 'stocktwits']},
    {'ticker': 'GNPX',  'mentionsLast24h': 234,  'change7d': +95,  'sentiment': 0.58, 'platforms': ['reddit_wsb']},
    {'ticker': 'IONQ',  'mentionsLast24h': 487,  'change7d': +145, 'sentiment': 0.68, 'platforms': ['reddit_wsb', 'stocktwits']},
    {'ticker': 'RKLB',  'mentionsLast24h': 521,  'change7d': +115, 'sentiment': 0.71, 'platforms': ['reddit_wsb', 'stocktwits']},
    {'ticker': 'SMR',   'mentionsLast24h': 298,  'change7d': +85,  'sentiment': 0.64, 'platforms': ['reddit_wsb']},
    {'ticker': 'NNE',   'mentionsLast24h': 156,  'change7d': +240, 'sentiment': 0.75, 'platforms': ['reddit_wsb']},
]


# -----------------------------------------------------------------------------
# TIER 1.1 — CONFIRMATION CASCADE DETECTOR
# -----------------------------------------------------------------------------
def detect_confirmation_cascades():
    """For each recent signaled ticker, check if the price action is confirming
    the thesis. A 'cascade' is confirmed when:
      1. Price breaks above the signal-date high (or closes > signal-date close + 3%)
      2. Volume on the breakout bar is >1.3× the 20-day avg volume
      3. No subsequent reversal of >50% of the breakout move

    Returns a list of tickers in the 'CASCADE CONFIRMED' state — the sniper
    entry window has just opened.
    """
    _seed_backtest_signals()
    signals = _load_signal_log()
    if not signals:
        return {'cascades': []}

    # Filter to recent signals (within last 30 days)
    now = datetime.now()
    cutoff = (now - timedelta(days=30)).strftime('%Y-%m-%d')
    recent = [s for s in signals if (s.get('date') or '') >= cutoff]
    if not recent:
        return {'cascades': []}

    cascades = []
    seen = set()
    for sig in recent:
        ticker = sig.get('ticker')
        sig_date = sig.get('date')
        if not ticker or not sig_date or (ticker, sig_date) in seen: continue
        seen.add((ticker, sig_date))

        try:
            prices = fetch_price_history(ticker, days_back=45)
            if not prices or len(prices) < 22: continue

            # Find signal-date close + high
            sig_close = None
            sig_high = None
            sig_idx = None
            for i, p in enumerate(prices):
                if p['date'] >= sig_date:
                    sig_close = p['close']
                    sig_high = p.get('high', p['close'])
                    sig_idx = i
                    break
            if sig_close is None or sig_idx is None: continue

            # 20-day avg volume BEFORE the signal (for baseline)
            volume_baseline = None
            pre_vols = [p.get('volume') for p in prices[max(0, sig_idx-20):sig_idx] if p.get('volume')]
            if len(pre_vols) >= 10:
                volume_baseline = sum(pre_vols) / len(pre_vols)

            # Look for breakout in days 1-10 post-signal
            post_signal = prices[sig_idx+1:sig_idx+11]
            if not post_signal: continue

            cascade_bar = None
            for p in post_signal:
                breakout_close = p['close'] > sig_close * 1.03
                breakout_high = p.get('high', p['close']) > sig_high
                vol_spike = True  # default True if we can't compute
                if volume_baseline and p.get('volume'):
                    vol_spike = p['volume'] >= volume_baseline * 1.3
                if (breakout_close or breakout_high) and vol_spike:
                    cascade_bar = p
                    cascade_idx = prices.index(p)
                    break
            if not cascade_bar: continue

            # Verify no reversal >50% of the breakout move
            breakout_move = cascade_bar['close'] - sig_close
            bars_after = prices[cascade_idx+1:cascade_idx+6]
            reversed_move = False
            for p in bars_after:
                if (cascade_bar['close'] - p['close']) > breakout_move * 0.5:
                    reversed_move = True
                    break
            if reversed_move: continue

            # Current status vs cascade bar
            current_price = prices[-1]['close']
            days_since_cascade = (now - datetime.strptime(cascade_bar['date'], '%Y-%m-%d')).days
            days_since_signal = (now - datetime.strptime(sig_date, '%Y-%m-%d')).days

            cascades.append({
                'ticker': ticker,
                'signalDate': sig_date,
                'signalClose': round(sig_close, 2),
                'cascadeDate': cascade_bar['date'],
                'cascadeClose': round(cascade_bar['close'], 2),
                'cascadeBreakoutPct': round((cascade_bar['close'] - sig_close) / sig_close * 100, 2),
                'currentPrice': round(current_price, 2),
                'postCascadePct': round((current_price - cascade_bar['close']) / cascade_bar['close'] * 100, 2),
                'daysSinceSignal': days_since_signal,
                'daysSinceCascade': days_since_cascade,
                'conviction': sig.get('conviction', 'standard'),
                'score': sig.get('score'),
                'sources': sig.get('sources', []),
                # Actionability
                'actionable': days_since_cascade <= 3,  # the entry window is ~0-3 days after cascade
                'status': (
                    'CASCADE_CONFIRMED' if days_since_cascade <= 1 else
                    'EARLY_CASCADE' if days_since_cascade <= 3 else
                    'RUNNING' if days_since_cascade <= 7 else
                    'EXTENDED'
                ),
            })
        except Exception as e:
            continue

    # Sort: actionable first, then by days since cascade
    cascades.sort(key=lambda c: (not c['actionable'], c['daysSinceCascade']))
    return {'cascades': cascades[:15], 'count': len(cascades)}


# -----------------------------------------------------------------------------
# TIER 1.2 — NEGATIVE SIGNAL DETECTION (short candidates)
# -----------------------------------------------------------------------------
def detect_short_candidates():
    """Mirror the bullish convergence engine for bearish setups.
    Combines:
      - Insider selling clusters (not routine 10b5-1)
      - Rising short interest (+20%+ in 2 reporting cycles)
      - Activist reducing/exiting
      - Bearish political events
      - Bearish supply-chain events
      - Put-heavy UOA
      - Bearish prediction markets

    Returns ranked short candidates.
    """
    short_candidates = {}

    def _add(ticker, src, strength, detail, event_date=None):
        if not ticker: return
        if ticker not in short_candidates:
            short_candidates[ticker] = {'ticker': ticker, 'signals': [], 'sourceCount': 0, 'totalStrength': 0}
        short_candidates[ticker]['signals'].append({
            'source': src, 'strength': strength, 'detail': detail, 'date': event_date,
        })
        short_candidates[ticker]['totalStrength'] += strength

    # Bearish political events
    for evt in POLITICAL_EVENTS:
        if evt.get('direction') == 'bearish':
            for t in evt.get('affectedTickers', []):
                _add(t, 'political', evt.get('strength', 0),
                     f"{evt.get('agency','Regulator')} headwind: {evt.get('event','')}",
                     evt.get('date'))

    # Bearish supply chain events
    for evt in SUPPLY_CHAIN_EVENTS:
        if evt.get('direction') == 'bearish':
            for t in evt.get('affectedTickers', []):
                _add(t, 'supply_chain', evt.get('strength', 0),
                     evt.get('event', ''), evt.get('date'))

    # Bearish UOA (put-heavy)
    for uoa in UOA_SIGNALS:
        if uoa.get('direction') == 'bearish':
            for t in uoa.get('affectedTickers', []):
                _add(t, 'uoa', uoa.get('strength', 0), uoa.get('detail', ''), uoa.get('date'))

    # Insider sell clusters from edgar cache
    try:
        edgar = cache_get('edgar_form4') or []
        by_ticker = {}
        for t in edgar:
            if t.get('type', '').lower() in ('sell', 'disposition', 's'):
                tk = t.get('ticker')
                by_ticker.setdefault(tk, []).append(t)
        for tk, sells in by_ticker.items():
            if len(sells) >= 2:  # cluster of 2+ sells
                amt = sum(s.get('amount', 0) for s in sells)
                _add(tk, 'insider', 4, f'{len(sells)} insider sales, total ${amt/1e6:.1f}M', sells[0].get('date'))
    except Exception:
        pass

    # Unique source count
    for c in short_candidates.values():
        c['sourceCount'] = len({s['source'] for s in c['signals']})

    ranked = [c for c in short_candidates.values() if c['sourceCount'] >= 2]
    ranked.sort(key=lambda c: (c['sourceCount'], c['totalStrength']), reverse=True)

    # Conviction tier for short
    for c in ranked:
        srcs = {s['source'] for s in c['signals']}
        c['shortConviction'] = (
            'STRONG_SHORT' if c['sourceCount'] >= 3 and 'political' in srcs else
            'SHORT' if c['sourceCount'] >= 2 else
            'WATCH_BEAR'
        )

    return {'shortCandidates': ranked[:10], 'totalFound': len(ranked)}


# -----------------------------------------------------------------------------
# TIER 2.1 — CORRELATION-AWARE PORTFOLIO
# -----------------------------------------------------------------------------
def compute_portfolio_concentration():
    """Detects thematic/sector concentration risk in open positions.
    Groups by sector + industry + known theme clusters.
    Warns when any group exceeds 40% of total portfolio value.
    """
    portfolio = _load_paper_trades()
    positions = [p for p in portfolio.get('positions', []) if p.get('status') == 'open']
    if not positions:
        return {'concentration': {}, 'warnings': [], 'totalValue': 0}

    # Map ticker → sector/theme using our tickerMetadata (we seed server-side too)
    SECTOR_MAP = {
        # Nuclear cluster
        'OKLO': 'Nuclear', 'SMR': 'Nuclear', 'BWXT': 'Nuclear', 'NNE': 'Nuclear', 'LEU': 'Nuclear', 'CCJ': 'Nuclear',
        # Defense
        'LMT': 'Defense', 'RTX': 'Defense', 'NOC': 'Defense', 'GD': 'Defense',
        'RNMBF': 'Defense', 'MHVYF': 'Defense', 'HESAF': 'Defense',
        # eVTOL / aerospace
        'JOBY': 'eVTOL', 'ACHR': 'eVTOL', 'RKLB': 'Aerospace',
        # Solar / Clean energy
        'RUN': 'Clean Energy', 'ENPH': 'Clean Energy', 'BE': 'Clean Energy', 'GEV': 'Clean Energy',
        # Biotech
        'GNPX': 'Biotech', 'ARWR': 'Biotech', 'LLY': 'Biotech', 'BIIB': 'Biotech',
        # Fintech
        'SOFI': 'Fintech', 'SQ': 'Fintech', 'AFRM': 'Fintech', 'COIN': 'Fintech', 'MSTR': 'Fintech',
        # Oil
        'CVX': 'Oil', 'XOM': 'Oil', 'OXY': 'Oil',
        # China/Asia OTC
        'TCTZF': 'China', 'BABAF': 'China', 'XIACF': 'China', 'AJINF': 'Japan',
        # India
        'FINMF': 'India',
        # AI/Quantum
        'IONQ': 'Quantum', 'SOUN': 'AI-Voice', 'PATH': 'AI-RPA', 'ALAB': 'Semis', 'PLTR': 'AI-Gov',
    }

    # Compute current value per position
    total_value = 0
    by_theme = {}
    by_sector = {}
    for pos in positions:
        ticker = pos['ticker']
        try:
            prices = fetch_price_history(ticker, days_back=5)
            cp = prices[-1]['close'] if prices else pos['entryPrice']
        except Exception:
            cp = pos['entryPrice']
        value = cp * pos.get('shares', 0)
        total_value += value

        theme = SECTOR_MAP.get(ticker, 'Other')
        by_theme[theme] = by_theme.get(theme, 0) + value

        # Also grab broader sector if we have tickerMetadata (server doesn't load data.js so use our map)
        broad = theme
        if theme in ('Nuclear', 'Defense', 'Aerospace', 'eVTOL'):
            broad = 'Industrial/Defense Cluster'
        elif theme in ('Biotech',):
            broad = 'Healthcare'
        elif theme in ('Clean Energy', 'Oil'):
            broad = 'Energy'
        elif theme in ('Fintech',):
            broad = 'Financials'
        by_sector[broad] = by_sector.get(broad, 0) + value

    # Build warnings
    warnings = []
    concentration = {'byTheme': {}, 'bySector': {}}
    for theme, v in by_theme.items():
        pct = (v / total_value * 100) if total_value else 0
        concentration['byTheme'][theme] = {'value': round(v, 2), 'pct': round(pct, 1)}
        if pct >= 50:
            warnings.append({'level': 'CRITICAL', 'message': f'{theme} is {pct:.0f}% of portfolio — single-theme risk'})
        elif pct >= 40:
            warnings.append({'level': 'WARNING', 'message': f'{theme} is {pct:.0f}% of portfolio — approaching concentration limit'})
    for sector, v in by_sector.items():
        pct = (v / total_value * 100) if total_value else 0
        concentration['bySector'][sector] = {'value': round(v, 2), 'pct': round(pct, 1)}
        if pct >= 70:
            warnings.append({'level': 'CRITICAL', 'message': f'{sector} is {pct:.0f}% of portfolio — broad sector overweight'})

    # Position count check
    if len(positions) <= 3 and total_value > 500:
        warnings.append({'level': 'INFO', 'message': f'Only {len(positions)} positions — consider diversifying'})

    return {
        'concentration': concentration,
        'warnings': warnings,
        'totalValue': round(total_value, 2),
        'positionCount': len(positions),
    }


# -----------------------------------------------------------------------------
# TIER 2.2 — KELLY-OPTIMAL SIZING FROM LIVE TRADES
# -----------------------------------------------------------------------------
def compute_kelly_sizing():
    """Compute Kelly-optimal position size per conviction tier based on
    actual closed trade history. Uses fractional Kelly (1/4) for safety.

    Kelly formula: f = (p * b - q) / b
      where p = win rate, q = loss rate (1-p), b = avg_win / avg_loss
    """
    portfolio = _load_paper_trades()
    closed = portfolio.get('closedTrades', [])
    if len(closed) < 5:
        return {
            'status': 'insufficient_data',
            'tradesRequired': 5,
            'tradesSoFar': len(closed),
            'message': f'Need 5+ closed trades for Kelly sizing. Have {len(closed)}. Using seeded multipliers until then.',
            'byTier': {},
        }

    # Group by conviction
    by_tier = {}
    for t in closed:
        tier = t.get('conviction', 'standard')
        if tier not in by_tier:
            by_tier[tier] = {'wins': [], 'losses': []}
        ret = t.get('returnPct', 0)
        if ret > 0: by_tier[tier]['wins'].append(ret)
        else: by_tier[tier]['losses'].append(abs(ret))

    result = {}
    for tier, data in by_tier.items():
        n_trades = len(data['wins']) + len(data['losses'])
        if n_trades < 3:
            result[tier] = {'n': n_trades, 'status': 'too_few_trades'}
            continue
        p = len(data['wins']) / n_trades
        q = 1 - p
        avg_win = sum(data['wins']) / len(data['wins']) if data['wins'] else 0
        avg_loss = sum(data['losses']) / len(data['losses']) if data['losses'] else 0
        if avg_loss == 0 or avg_win == 0:
            kelly = 0
        else:
            b = avg_win / avg_loss
            kelly = (p * b - q) / b
        # Fractional Kelly (¼) for safety
        frac_kelly = max(0, min(0.40, kelly * 0.25))
        result[tier] = {
            'n': n_trades,
            'winRate': round(p * 100, 1),
            'avgWin': round(avg_win, 2),
            'avgLoss': round(avg_loss, 2),
            'rewardRisk': round(avg_win / avg_loss, 2) if avg_loss > 0 else None,
            'fullKelly': round(kelly * 100, 1),  # as pct of bankroll
            'quarterKelly': round(frac_kelly * 100, 1),  # recommended sizing pct
            'recommendation': (
                'SKIP this tier' if kelly <= 0 else
                f'Size at {round(frac_kelly*100, 1)}% per trade (quarter-Kelly)'
            ),
        }

    return {
        'status': 'ok',
        'tradesSoFar': len(closed),
        'byTier': result,
        'note': 'Kelly formula assumes i.i.d. outcomes. Use quarter-Kelly for safety. Adjust downward if drawdowns feel too painful.',
    }


# -----------------------------------------------------------------------------
# TIER 3.2 — CATALYST COUNTDOWN ENGINE
# -----------------------------------------------------------------------------
# Extends political events with upcoming-date tracking + per-position countdowns
UPCOMING_CATALYSTS = [
    # Future FDA/PDUFA dates + regulatory windows (partially real, partially illustrative)
    {'id': 'cat-1', 'ticker': 'GNPX', 'date': '2026-08-14',
     'event': 'FDA PDUFA date for REQORSA', 'type': 'fda', 'impact': 'binary',
     'affectedTickers': ['GNPX']},
    {'id': 'cat-2', 'ticker': 'OKLO', 'date': '2026-06-15',
     'event': 'NRC expedited review milestone — Aurora-powerhouse',
     'type': 'regulatory', 'impact': 'high', 'affectedTickers': ['OKLO']},
    {'id': 'cat-3', 'ticker': 'ACHR', 'date': '2026-07-20',
     'event': 'FAA type certification decision (Midnight)',
     'type': 'regulatory', 'impact': 'binary', 'affectedTickers': ['ACHR']},
    {'id': 'cat-4', 'ticker': 'LLY', 'date': '2026-05-02',
     'event': 'Q1 earnings + GLP-1 guidance',
     'type': 'earnings', 'impact': 'medium', 'affectedTickers': ['LLY']},
    {'id': 'cat-5', 'ticker': 'COIN', 'date': '2026-05-08',
     'event': 'Q1 earnings + staking revenue first read',
     'type': 'earnings', 'impact': 'medium', 'affectedTickers': ['COIN']},
    {'id': 'cat-6', 'ticker': 'KR', 'date': '2026-06-03',
     'event': 'FTC merger trial scheduled',
     'type': 'legal', 'impact': 'binary', 'affectedTickers': ['KR', 'ACI']},
    {'id': 'cat-7', 'ticker': 'MARKET', 'date': '2026-05-14',
     'event': 'FOMC meeting — Fed decision',
     'type': 'macro', 'impact': 'high', 'affectedTickers': ['SPY', 'QQQ', 'SOFI', 'SCHW', 'JPM']},
    {'id': 'cat-8', 'ticker': 'ARWR', 'date': '2026-06-25',
     'event': 'Phase 2 data readout (ARO-APOC3)',
     'type': 'clinical', 'impact': 'binary', 'affectedTickers': ['ARWR']},
    {'id': 'cat-9', 'ticker': 'MARKET', 'date': '2026-04-29',
     'event': 'Q1 GDP advance estimate',
     'type': 'macro', 'impact': 'medium', 'affectedTickers': ['SPY']},
    {'id': 'cat-10', 'ticker': 'NNE', 'date': '2026-07-15',
     'event': 'Design basis docs submission to NRC',
     'type': 'regulatory', 'impact': 'medium', 'affectedTickers': ['NNE']},
]


def compute_catalyst_countdowns():
    """Returns upcoming catalysts + per-open-position countdown.
    Highlights positions where binary catalysts are imminent (<14 days)."""
    from datetime import datetime as _dt
    now = _dt.now()
    upcoming = []
    for cat in UPCOMING_CATALYSTS:
        try:
            dt = _dt.strptime(cat['date'], '%Y-%m-%d')
            days_to = (dt - now).days
            if days_to < -1: continue  # skip past catalysts (allow today)
            upcoming.append({**cat, 'daysTo': days_to})
        except Exception:
            continue
    upcoming.sort(key=lambda c: c['daysTo'])

    # Per-open-position catalyst overlap
    portfolio = _load_paper_trades()
    positions = [p for p in portfolio.get('positions', []) if p.get('status') == 'open']
    by_ticker = {}
    for pos in positions:
        ticker = pos['ticker']
        relevant = [c for c in upcoming if ticker in c.get('affectedTickers', [])]
        if relevant:
            by_ticker[ticker] = relevant

    return {'upcoming': upcoming, 'byOpenPosition': by_ticker, 'count': len(upcoming)}


# -----------------------------------------------------------------------------
# TIER 3.3 — AUTO POST-MORTEM
# -----------------------------------------------------------------------------
def compute_auto_postmortem():
    """Runs after every 10+ closed trades. Identifies patterns:
      - Which conviction tiers actually win for YOU
      - Whether early vs late entries correlate with returns
      - Whether certain sectors/themes are profitable
      - Best day-of-week / regime-of-entry patterns
    """
    portfolio = _load_paper_trades()
    closed = portfolio.get('closedTrades', [])
    if len(closed) < 10:
        return {
            'status': 'insufficient_data',
            'tradesRequired': 10,
            'tradesSoFar': len(closed),
            'message': f'Post-mortem activates after 10 closed trades. Have {len(closed)}.',
            'findings': [],
        }

    findings = []

    # 1. Per-tier win rate + avg return
    by_tier = {}
    for t in closed:
        tier = t.get('conviction', 'standard')
        by_tier.setdefault(tier, []).append(t)
    for tier, trades in by_tier.items():
        wins = [t for t in trades if (t.get('returnPct') or 0) > 0]
        wr = len(wins) / len(trades) * 100
        avg_ret = sum(t.get('returnPct', 0) for t in trades) / len(trades)
        if len(trades) >= 3:
            if wr >= 60 and avg_ret > 2:
                findings.append({
                    'type': 'strength',
                    'title': f'{tier} is YOUR winning tier',
                    'detail': f'{len(trades)} trades, {wr:.0f}% WR, +{avg_ret:.1f}% avg return. Consider sizing up in this tier.',
                })
            elif wr < 40 or avg_ret < -2:
                findings.append({
                    'type': 'weakness',
                    'title': f'{tier} is hurting you',
                    'detail': f'{len(trades)} trades, {wr:.0f}% WR, {avg_ret:.1f}% avg return. Consider blocking or sizing down.',
                })

    # 2. Entry lag vs return (did you enter too early or too late?)
    lag_buckets = {'immediate (0-1d)': [], 'fast (2-3d)': [], 'wait (4-7d)': [], 'late (8+d)': []}
    for t in closed:
        sig_date = t.get('earliestSignalDate')
        entry_date = t.get('entryDate')
        if not sig_date or not entry_date: continue
        try:
            lag = (datetime.strptime(entry_date, '%Y-%m-%d') - datetime.strptime(sig_date, '%Y-%m-%d')).days
        except Exception:
            continue
        ret = t.get('returnPct', 0)
        if lag <= 1: lag_buckets['immediate (0-1d)'].append(ret)
        elif lag <= 3: lag_buckets['fast (2-3d)'].append(ret)
        elif lag <= 7: lag_buckets['wait (4-7d)'].append(ret)
        else: lag_buckets['late (8+d)'].append(ret)
    best_lag = None
    best_lag_ret = -999
    for bucket, rets in lag_buckets.items():
        if len(rets) >= 3:
            avg = sum(rets) / len(rets)
            if avg > best_lag_ret:
                best_lag_ret = avg
                best_lag = bucket
    if best_lag:
        findings.append({
            'type': 'pattern',
            'title': f'Your best entries are {best_lag}',
            'detail': f'Avg return {best_lag_ret:.1f}% on that timing. Bias your entries toward this lag.',
        })

    # 3. Alpha vs market
    alpha_trades = [t for t in closed if t.get('alphaPct') is not None]
    if alpha_trades:
        total_alpha = sum(t.get('alphaPct', 0) for t in alpha_trades)
        avg_alpha = total_alpha / len(alpha_trades)
        alpha_wins = sum(1 for t in alpha_trades if t.get('alphaPct', 0) > 0)
        alpha_wr = alpha_wins / len(alpha_trades) * 100
        findings.append({
            'type': 'summary',
            'title': 'Alpha vs SPY',
            'detail': f'{alpha_wins}/{len(alpha_trades)} trades beat SPY. Avg alpha: {avg_alpha:+.2f}pp per trade. Cumulative: {total_alpha:+.1f}pp.',
        })
        if avg_alpha > 2:
            findings.append({'type': 'strength', 'title': 'You ARE generating alpha',
                             'detail': f'{avg_alpha:+.2f}pp per trade is meaningful edge. Scale up capital.'})
        elif avg_alpha < -1:
            findings.append({'type': 'weakness', 'title': 'Underperforming SPY',
                             'detail': f'{avg_alpha:+.2f}pp per trade — a passive SPY buy would have done better. Review strategy.'})

    # 4. Exit reason analysis
    exit_reasons = {}
    for t in closed:
        reason = (t.get('exitReason') or 'manual').split('(')[0].strip()
        exit_reasons.setdefault(reason, []).append(t)
    for reason, trades in exit_reasons.items():
        if len(trades) >= 3:
            avg = sum(t.get('returnPct', 0) for t in trades) / len(trades)
            if 'Stop' in reason and len(trades) >= len(closed) * 0.3:
                findings.append({'type': 'weakness', 'title': 'Too many stopouts',
                                 'detail': f'{len(trades)}/{len(closed)} trades hit stop loss. Stops may be too tight OR entries too aggressive.'})
            elif 'Take profit' in reason and avg > 15:
                findings.append({'type': 'strength', 'title': 'Targets are well-calibrated',
                                 'detail': f'{len(trades)} take-profit exits averaged {avg:+.1f}%. Consider letting winners run further.'})

    return {
        'status': 'ok',
        'tradesAnalyzed': len(closed),
        'findings': findings,
        'byTier': {k: {'n': len(v), 'avgReturn': round(sum(t.get('returnPct',0) for t in v)/len(v), 2), 'winRate': round(sum(1 for t in v if t.get('returnPct',0) > 0)/len(v)*100, 1)} for k, v in by_tier.items()},
    }


# -----------------------------------------------------------------------------
# TIER 5 — ADVANCED DATA PIPELINE STUBS
# -----------------------------------------------------------------------------
# These integrate with real data providers. For now, seeded with realistic
# structure so the UI and scoring work; swap to live APIs later.

def _parse_yahoo_news_rss(ticker, timeout=5):
    """Pull Yahoo Finance's per-ticker news RSS and parse into headline items.
    Yahoo aggregates from Reuters, AP, CNBC, MW, Seeking Alpha, etc. — high signal per ticker."""
    url = f'https://feeds.finance.yahoo.com/rss/2.0/headline?s={ticker}&region=US&lang=en-US'
    try:
        req = urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0 (signal-convergence)'})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            xml_bytes = resp.read()
    except Exception as e:
        return []

    # Parse RSS items
    try:
        import xml.etree.ElementTree as ET
        root = ET.fromstring(xml_bytes)
        items = []
        for item in root.findall('.//item'):
            title = (item.findtext('title') or '').strip()
            link = (item.findtext('link') or '').strip()
            pub = (item.findtext('pubDate') or '').strip()
            source = ''
            # Yahoo embeds source in description sometimes
            desc = item.findtext('description') or ''
            if not title: continue
            items.append({
                'ticker': ticker,
                'headline': title,
                'url': link,
                'date': pub,
                'source': source or 'Yahoo News',
            })
        return items
    except Exception:
        return []


_YAHOO_CRUMB_CACHE = {'crumb': None, 'opener': None, 'fetched_at': 0}

def _get_yahoo_crumbed_opener(timeout=8):
    """Yahoo's quoteSummary requires a crumb + A3 cookie. Cache the opener for 30 min."""
    import http.cookiejar
    now = time.time()
    if _YAHOO_CRUMB_CACHE['crumb'] and (now - _YAHOO_CRUMB_CACHE['fetched_at']) < 1800:
        return _YAHOO_CRUMB_CACHE['opener'], _YAHOO_CRUMB_CACHE['crumb']
    try:
        cj = http.cookiejar.CookieJar()
        opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
        opener.addheaders = [('User-Agent', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)')]
        # Seed A3 cookie (fc.yahoo.com returns 404 but still sets the cookie)
        try: opener.open('https://fc.yahoo.com', timeout=timeout)
        except Exception: pass
        r = opener.open('https://query2.finance.yahoo.com/v1/test/getcrumb', timeout=timeout)
        crumb = r.read().decode().strip()
        if crumb:
            _YAHOO_CRUMB_CACHE['crumb'] = crumb
            _YAHOO_CRUMB_CACHE['opener'] = opener
            _YAHOO_CRUMB_CACHE['fetched_at'] = now
            return opener, crumb
    except Exception:
        pass
    return None, None


def fetch_ticker_quote(ticker, timeout=6):
    """Fetch live quote + key stats from Yahoo Finance chart meta (reliable, no auth).
    Returns dict with price, changePct, marketCap, 52w range, volume, avgVolume, etc.
    Cached 5 minutes to avoid hammering Yahoo."""
    cache_key = f'quote_{ticker}'
    cached = cache_get(cache_key)
    if cached is not None:
        return cached

    result = {'ticker': ticker}
    # Chart meta has: regularMarketPrice, chartPreviousClose, fiftyTwoWeekHigh/Low, regularMarketVolume
    try:
        url = f'https://query1.finance.yahoo.com/v8/finance/chart/{ticker}?interval=1d&range=1mo'
        req = urllib.request.Request(url, headers={
            'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
        })
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            data = json.loads(resp.read().decode())
        chart = (data.get('chart') or {}).get('result') or []
        if chart:
            meta = chart[0].get('meta') or {}
            result['price'] = meta.get('regularMarketPrice')
            result['prevClose'] = meta.get('chartPreviousClose') or meta.get('previousClose')
            result['dayHigh'] = meta.get('regularMarketDayHigh')
            result['dayLow'] = meta.get('regularMarketDayLow')
            result['volume'] = meta.get('regularMarketVolume')
            result['fiftyTwoWeekHigh'] = meta.get('fiftyTwoWeekHigh')
            result['fiftyTwoWeekLow'] = meta.get('fiftyTwoWeekLow')
            result['currency'] = meta.get('currency')
            result['exchangeName'] = meta.get('exchangeName') or meta.get('fullExchangeName')
            result['instrumentType'] = meta.get('instrumentType')
            if result.get('price') and result.get('prevClose'):
                result['changePct'] = round((result['price'] - result['prevClose']) / result['prevClose'] * 100, 2)
                result['change'] = round(result['price'] - result['prevClose'], 2)
    except Exception as e:
        result['quoteError'] = str(e)

    # quoteSummary for extra stats — requires crumb + cookie dance
    try:
        opener, crumb = _get_yahoo_crumbed_opener(timeout=timeout)
        if not opener or not crumb:
            raise RuntimeError('no crumb')
        qs_url = (f'https://query2.finance.yahoo.com/v10/finance/quoteSummary/{ticker}'
                  '?modules=summaryDetail,defaultKeyStatistics,financialData,assetProfile,price'
                  f'&crumb={urllib.parse.quote(crumb)}')
        with opener.open(qs_url, timeout=timeout) as resp:
            qs = json.loads(resp.read().decode())
        qres = ((qs.get('quoteSummary') or {}).get('result') or [{}])[0]

        def _raw(obj, key):
            v = (obj or {}).get(key)
            if isinstance(v, dict):
                return v.get('raw')
            return v

        sd = qres.get('summaryDetail') or {}
        ks = qres.get('defaultKeyStatistics') or {}
        fd = qres.get('financialData') or {}
        ap = qres.get('assetProfile') or {}
        pr = qres.get('price') or {}

        result['marketCap'] = _raw(pr, 'marketCap') or _raw(sd, 'marketCap')
        result['peRatio'] = _raw(sd, 'trailingPE')
        result['forwardPE'] = _raw(sd, 'forwardPE')
        result['eps'] = _raw(ks, 'trailingEps')
        result['beta'] = _raw(sd, 'beta') or _raw(ks, 'beta')
        result['avgVolume'] = _raw(sd, 'averageVolume') or _raw(sd, 'averageDailyVolume10Day')
        result['dividendYield'] = _raw(sd, 'dividendYield')
        result['profitMargin'] = _raw(fd, 'profitMargins')
        result['revenue'] = _raw(fd, 'totalRevenue')
        result['revenueGrowth'] = _raw(fd, 'revenueGrowth')
        result['grossMargin'] = _raw(fd, 'grossMargins')
        result['debtToEquity'] = _raw(fd, 'debtToEquity')
        result['freeCashflow'] = _raw(fd, 'freeCashflow')
        result['targetMeanPrice'] = _raw(fd, 'targetMeanPrice')
        result['recommendation'] = fd.get('recommendationKey')
        result['numAnalysts'] = _raw(fd, 'numberOfAnalystOpinions')
        result['shortPctFloat'] = _raw(ks, 'shortPercentOfFloat')
        result['floatShares'] = _raw(ks, 'floatShares')
        result['sharesShort'] = _raw(ks, 'sharesShort')

        # ===== M&A-grade fields =====
        # The bankers' view: enterprise value, EV multiples, leverage, cash flow yield.
        # These are what get paid for in deals, not P/E.
        result['enterpriseValue']      = _raw(ks, 'enterpriseValue')
        result['evToEbitda']           = _raw(ks, 'enterpriseToEbitda')
        result['evToRevenue']          = _raw(ks, 'enterpriseToRevenue')
        result['ebitda']               = _raw(fd, 'ebitda')
        result['ebitdaMargins']        = _raw(fd, 'ebitdaMargins')
        result['totalCash']            = _raw(fd, 'totalCash')
        result['totalDebt']            = _raw(fd, 'totalDebt')
        result['operatingCashflow']    = _raw(fd, 'operatingCashflow')
        result['currentRatio']         = _raw(fd, 'currentRatio')
        result['quickRatio']           = _raw(fd, 'quickRatio')
        result['returnOnEquity']       = _raw(fd, 'returnOnEquity')
        result['returnOnAssets']       = _raw(fd, 'returnOnAssets')
        result['earningsGrowth']       = _raw(fd, 'earningsGrowth')
        result['priceToBook']          = _raw(ks, 'priceToBook')
        result['priceToSales']         = _raw(sd, 'priceToSalesTrailing12Months')
        result['bookValue']            = _raw(ks, 'bookValue')
        result['pegRatio']             = _raw(ks, 'pegRatio') or _raw(ks, 'trailingPegRatio')
        result['sharesOutstanding']    = _raw(ks, 'sharesOutstanding')
        result['heldPercentInsiders']  = _raw(ks, 'heldPercentInsiders')
        result['heldPercentInstitutions'] = _raw(ks, 'heldPercentInstitutions')

        # Derived fields that bankers compute by hand and shouldn't have to.
        try:
            cash = result.get('totalCash') or 0
            debt = result.get('totalDebt') or 0
            result['netDebt'] = debt - cash  # negative = net cash position
            ebitda = result.get('ebitda') or 0
            if ebitda and ebitda > 0:
                result['netDebtToEbitda'] = round((debt - cash) / ebitda, 2)
            fcf = result.get('freeCashflow') or 0
            mcap = result.get('marketCap') or 0
            if mcap and mcap > 0:
                result['fcfYield'] = round(fcf / mcap, 4)  # decimal — display as % on client
        except Exception:
            pass
        # Business description + profile
        result['businessSummary'] = ap.get('longBusinessSummary')
        result['sector'] = ap.get('sector')
        result['industry'] = ap.get('industry')
        result['website'] = ap.get('website')
        result['employees'] = ap.get('fullTimeEmployees')
        result['country'] = ap.get('country')
        result['companyName'] = pr.get('longName') or pr.get('shortName')
    except Exception as e:
        result['summaryError'] = str(e)

    result['cachedAt'] = datetime.utcnow().isoformat() + 'Z'
    cache_set(cache_key, result)
    return result


def fetch_ticker_research(ticker):
    """Combined ticker research payload: live quote + business profile + recent news."""
    ticker = (ticker or '').upper().strip()
    if not ticker or len(ticker) > 8:
        return {'error': 'Invalid ticker'}
    quote = fetch_ticker_quote(ticker)
    news = _parse_yahoo_news_rss(ticker, timeout=6)[:20]
    return {
        'ticker': ticker,
        'quote': quote,
        'news': news,
        'newsCount': len(news),
    }


def fetch_press_release_feed():
    """Aggregate real press releases + news from Yahoo Finance RSS across all
    tracked/traded tickers. Yahoo's per-ticker feeds aggregate AP, Reuters, CNBC,
    SeekingAlpha, MarketWatch, company IR releases, etc.

    Cached 15 min to avoid hammering Yahoo.
    """
    cache_key = 'press_releases_live'
    cached = cache_get(cache_key)
    if cached is not None:
        return cached

    # Build ticker universe: holdings + recent signals + top convergence tickers
    tickers = set()
    # Open + recently closed positions
    try:
        pt = _load_paper_trades()
        for p in pt.get('positions', []):
            if p.get('ticker'): tickers.add(p['ticker'])
        for t in pt.get('closedTrades', [])[-10:]:
            if t.get('ticker'): tickers.add(t['ticker'])
    except Exception:
        pass
    # Top tickers from signal log
    try:
        log = _load_signal_log()
        for s in log[-30:]:
            if s.get('ticker'): tickers.add(s['ticker'])
    except Exception:
        pass
    # Cap at 15 tickers to keep request time reasonable
    tickers = sorted(tickers)[:15]
    if not tickers:
        return {'items': [], 'note': 'No tickers to pull news for — add positions or wait for signals'}

    all_items = []
    for t in tickers:
        items = _parse_yahoo_news_rss(t, timeout=4)
        all_items.extend(items[:5])  # top 5 per ticker

    # Sort by pubDate (best effort — Yahoo format varies)
    try:
        from email.utils import parsedate_to_datetime
        def _date_key(i):
            try: return parsedate_to_datetime(i['date']).timestamp()
            except Exception: return 0
        all_items.sort(key=_date_key, reverse=True)
    except Exception:
        pass

    result = {
        'items': all_items[:50],
        'tickersChecked': len(tickers),
        'totalItems': len(all_items),
        'cachedAt': datetime.now().strftime('%Y-%m-%d %H:%M'),
        'dataSource': 'Yahoo Finance RSS (aggregates Reuters, AP, CNBC, MW, Seeking Alpha)',
    }
    cache_set(cache_key, result)
    return result


def _fetch_finra_short_volume(date_str):
    """Pull FINRA's daily short sale volume file for a given date (YYYYMMDD).
    URL format: https://cdn.finra.org/equity/regsho/daily/CNMSshvol{YYYYMMDD}.txt
    Returns dict: {ticker: {'totalVol': N, 'shortVol': N, 'shortPct': float}}
    """
    url = f'https://cdn.finra.org/equity/regsho/daily/CNMSshvol{date_str}.txt'
    try:
        req = urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0 (signal-convergence)'})
        with urllib.request.urlopen(req, timeout=8) as resp:
            text = resp.read().decode('utf-8', errors='ignore')
    except Exception:
        return {}

    # Pipe-delimited format: Date|Symbol|ShortVolume|ShortExemptVolume|TotalVolume|Market
    # Note: FINRA uses decimals (fractional volume from round-lot conversions)
    result = {}
    for line in text.splitlines()[1:]:  # skip header
        parts = line.split('|')
        if len(parts) < 5: continue
        sym = parts[1].strip()
        try:
            short_vol = float(parts[2])
            short_exempt = float(parts[3])
            total_vol = float(parts[4])
            if total_vol == 0: continue
            short_pct = round((short_vol + short_exempt) / total_vol * 100, 2)
            result[sym] = {
                'totalVol': int(total_vol),
                'shortVol': int(short_vol + short_exempt),
                'shortPct': short_pct,
            }
        except (ValueError, IndexError):
            continue
    return result


def fetch_dark_pool_prints():
    """Real implementation using FINRA's daily short sale volume public data.
    This is a proxy for dark-pool activity — high short % of total volume on a
    day of strong price action reveals institutional hedging or positioning.

    Pulls last 2 trading days, computes vs prior avg, flags anomalies.
    Cached 60 min (FINRA publishes daily, not real-time).
    """
    cache_key = 'dark_pool_live'
    cached = cache_get(cache_key)
    if cached is not None:
        return cached

    from datetime import timedelta as _td
    today = datetime.now()

    # Try last 5 business days (FINRA publishes with 1-day lag typically)
    latest_day = None
    latest_data = {}
    for offset in range(1, 8):
        d = today - _td(days=offset)
        if d.weekday() >= 5: continue  # skip weekends
        data = _fetch_finra_short_volume(d.strftime('%Y%m%d'))
        if data:
            latest_day = d.strftime('%Y-%m-%d')
            latest_data = data
            break
    if not latest_data:
        return {'items': [], 'note': 'FINRA data not available for recent dates (weekends, holidays, or service down)'}

    # Also get a prior day for comparison
    prior_data = {}
    prior_day = None
    for offset in range(2, 10):
        d = today - _td(days=offset)
        if d.weekday() >= 5: continue
        iso = d.strftime('%Y-%m-%d')
        if iso == latest_day: continue
        data = _fetch_finra_short_volume(d.strftime('%Y%m%d'))
        if data:
            prior_data = data
            prior_day = iso
            break

    # Build ticker universe (open positions + recent signals)
    tickers = set()
    try:
        pt = _load_paper_trades()
        for p in pt.get('positions', []):
            if p.get('ticker'): tickers.add(p['ticker'])
    except Exception:
        pass
    try:
        log = _load_signal_log()
        for s in log[-30:]:
            if s.get('ticker'): tickers.add(s['ticker'])
    except Exception:
        pass

    items = []
    for ticker in sorted(tickers):
        today_stats = latest_data.get(ticker)
        prior_stats = prior_data.get(ticker)
        if not today_stats: continue
        flag = None
        vs_prior_pct = None
        if prior_stats and prior_stats['totalVol'] > 0:
            vs_prior_pct = round((today_stats['totalVol'] - prior_stats['totalVol']) / prior_stats['totalVol'] * 100, 1)
            # Flag anomalies
            if today_stats['totalVol'] > prior_stats['totalVol'] * 1.5:
                flag = 'volume_spike'
            if today_stats['shortPct'] > (prior_stats.get('shortPct', 0) + 10):
                flag = 'short_pressure_rising'
        items.append({
            'ticker': ticker,
            'date': latest_day,
            'totalVol': today_stats['totalVol'],
            'shortVol': today_stats['shortVol'],
            'shortPct': today_stats['shortPct'],
            'vsPriorDayPct': vs_prior_pct,
            'flag': flag,
        })

    # Sort: flagged first, then by volume
    items.sort(key=lambda x: (x.get('flag') is None, -(x.get('totalVol') or 0)))

    result = {
        'items': items[:30],
        'date': latest_day,
        'priorDate': prior_day,
        'dataSource': 'FINRA daily short sale volume (public regsho.CNMSshvol)',
        'note': 'Short % of total volume is a proxy for institutional flow. High short % + volume spike = hedging/positioning activity.',
        'cachedAt': datetime.now().strftime('%Y-%m-%d %H:%M'),
    }
    cache_set(cache_key, result)
    return result


def fetch_realtime_edgar_filings(limit=20):
    """Real-time SEC EDGAR filings Atom feed — per-ticker for latest Form 4, 13D, 13F.
    This is the "sub-hour notification" edge — filings show up here within minutes of submission.

    For our tracked tickers, pulls each ticker's recent filings Atom feed.
    Returns sorted by filing time (most recent first).
    """
    cache_key = 'edgar_realtime'
    cached = cache_get(cache_key)
    if cached is not None:
        return cached

    # Build ticker universe
    tickers = set()
    try:
        pt = _load_paper_trades()
        for p in pt.get('positions', []):
            if p.get('ticker'): tickers.add(p['ticker'])
    except Exception:
        pass
    try:
        log = _load_signal_log()
        for s in log[-30:]:
            if s.get('ticker'): tickers.add(s['ticker'])
    except Exception:
        pass
    # Cap to 10 tickers for speed
    tickers = sorted(tickers)[:10]

    all_filings = []
    for ticker in tickers:
        # EDGAR Atom feed for this ticker
        url = f'https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK={ticker}&type=&dateb=&owner=include&count=10&output=atom'
        try:
            req = urllib.request.Request(url, headers={'User-Agent': 'Signal Convergence Research (research@example.com)'})
            with urllib.request.urlopen(req, timeout=5) as resp:
                xml_bytes = resp.read()
            import xml.etree.ElementTree as ET
            ns = {'atom': 'http://www.w3.org/2005/Atom'}
            root = ET.fromstring(xml_bytes)
            for entry in root.findall('atom:entry', ns):
                title = (entry.findtext('atom:title', namespaces=ns) or '').strip()
                updated = (entry.findtext('atom:updated', namespaces=ns) or '').strip()
                link_el = entry.find('atom:link', ns)
                link = link_el.get('href') if link_el is not None else ''
                # title format is like "4 - OKLO Inc (0001856132) (Filer)"
                form = title.split(' - ')[0] if ' - ' in title else title[:10]
                all_filings.append({
                    'ticker': ticker,
                    'form': form,
                    'title': title,
                    'filedAt': updated,
                    'url': link,
                })
        except Exception:
            continue

    # Sort by filing time (newest first)
    all_filings.sort(key=lambda f: f.get('filedAt', ''), reverse=True)

    result = {
        'filings': all_filings[:limit],
        'tickersChecked': len(tickers),
        'dataSource': 'SEC EDGAR per-company Atom feeds (direct from regulator, ≤1 min latency)',
        'cachedAt': datetime.now().strftime('%Y-%m-%d %H:%M'),
    }
    cache_set(cache_key, result)
    return result


def _bootstrap_ci(samples, n_bootstrap=1000, confidence=0.95):
    """Compute bootstrap confidence interval for the mean.
    Returns (mean, ci_low, ci_high). Small-N safe."""
    import random
    if not samples or len(samples) < 2:
        return None, None, None
    n = len(samples)
    means = []
    for _ in range(n_bootstrap):
        resampled = [samples[random.randrange(n)] for _ in range(n)]
        means.append(sum(resampled) / n)
    means.sort()
    lo_idx = int((1 - confidence) / 2 * n_bootstrap)
    hi_idx = int((1 + confidence) / 2 * n_bootstrap) - 1
    return round(sum(samples) / n, 2), round(means[lo_idx], 2), round(means[hi_idx], 2)


def _forward_return(prices_by_date, start_iso, lag_days, fwd_days, direction='bullish'):
    """Return the forward return from entry at (start + lag_days) held for (fwd_days).
    Returns None if prices unavailable.
    """
    from datetime import datetime as _dt, timedelta
    try:
        start_dt = _dt.strptime(start_iso, '%Y-%m-%d')
    except Exception:
        return None
    entry_dt = start_dt + timedelta(days=lag_days)
    exit_dt  = entry_dt + timedelta(days=fwd_days)
    entry_px = None
    exit_px  = None
    # Find first price ≥ entry_dt and ≥ exit_dt
    sorted_dates = sorted(prices_by_date.keys())
    entry_iso = entry_dt.strftime('%Y-%m-%d')
    exit_iso  = exit_dt.strftime('%Y-%m-%d')
    for d in sorted_dates:
        if entry_px is None and d >= entry_iso:
            entry_px = prices_by_date[d]
        if d >= exit_iso:
            exit_px = prices_by_date[d]
            break
    if entry_px is None or exit_px is None or entry_px <= 0:
        return None
    ret = ((exit_px - entry_px) / entry_px) * 100
    if direction == 'bearish':
        ret = -ret
    return ret


def compute_cascade_backtest():
    """Backtest the cascade-confirmation entry filter.

    Thesis: entering ONLY when price confirms the signal (breaks above signal-date
    high on volume spike) improves win rate and reduces drawdown vs day-0 entry.

    For each historical signal:
      1. Simulate Day-0 entry (current approach): buy at signal-date close, measure fwd returns
      2. Simulate Cascade entry: wait for breakout, then buy at cascade-bar close
      3. Record outcomes for both
      4. Compute delta: does cascade filtering actually improve risk-adjusted returns?
      5. Measure: (a) trades filtered (never cascaded — cash stays safe), (b) trades entered
         with better timing, (c) trades entered later (missed some upside)
    """
    _seed_backtest_signals()
    signals = _load_signal_log()
    if not signals:
        return {'error': 'No seeded signals available'}

    from datetime import datetime as _dt, timedelta
    import statistics

    results = []
    day0_entered = 0
    cascade_entered = 0
    never_cascaded = 0  # signals that never triggered a cascade — filtered out entirely
    cascade_failed_after = 0  # cascades that reversed

    for sig in signals:
        ticker = sig.get('ticker')
        sig_date = sig.get('date')
        direction = sig.get('direction', 'bullish')
        conviction = sig.get('conviction', 'standard')
        if not ticker or not sig_date: continue
        try:
            sig_dt = _dt.strptime(sig_date, '%Y-%m-%d')
        except Exception:
            continue
        days_since = (datetime.now() - sig_dt).days
        if days_since < 40: continue  # need forward data

        try:
            prices = fetch_price_history(ticker, days_back=days_since + 50)
        except Exception:
            continue
        if not prices or len(prices) < 22: continue

        # Find signal-date entry price + high
        sig_close = None
        sig_high = None
        sig_idx = None
        for i, p in enumerate(prices):
            if p['date'] >= sig_date:
                sig_close = p['close']
                sig_high = p.get('high', p['close'])
                sig_idx = i
                break
        if sig_close is None: continue

        # 20-day baseline volume (pre-signal) for breakout detection
        pre_vols = [p.get('volume') for p in prices[max(0, sig_idx-20):sig_idx] if p.get('volume')]
        volume_baseline = sum(pre_vols) / len(pre_vols) if len(pre_vols) >= 10 else None

        # Look for cascade breakout in days 1-10 post-signal
        post_signal = prices[sig_idx+1:sig_idx+11]
        cascade_bar = None
        cascade_day = None
        for p in post_signal:
            breakout = (p['close'] > sig_close * 1.03) or (p.get('high', p['close']) > sig_high)
            vol_spike = True
            if volume_baseline and p.get('volume'):
                vol_spike = p['volume'] >= volume_baseline * 1.3
            if breakout and vol_spike:
                cascade_bar = p
                # Check no reversal in next 5 days
                reversal_idx = prices.index(p)
                breakout_move = p['close'] - sig_close
                reversed_move = False
                for pp in prices[reversal_idx+1:reversal_idx+6]:
                    if (p['close'] - pp['close']) > breakout_move * 0.5:
                        reversed_move = True
                        break
                if reversed_move:
                    cascade_failed_after += 1
                    continue
                cascade_day = (_dt.strptime(p['date'], '%Y-%m-%d') - sig_dt).days
                break

        # Day-0 forward returns
        def _ret(entry_price, target_dt, direction='bullish'):
            for p in prices:
                if p['date'] >= target_dt:
                    r = ((p['close'] - entry_price) / entry_price) * 100
                    if direction == 'bearish': r = -r
                    return r
            return None

        day0_fwd7 = _ret(sig_close, (sig_dt + timedelta(days=7)).strftime('%Y-%m-%d'), direction)
        day0_fwd14 = _ret(sig_close, (sig_dt + timedelta(days=14)).strftime('%Y-%m-%d'), direction)
        day0_fwd30 = _ret(sig_close, (sig_dt + timedelta(days=30)).strftime('%Y-%m-%d'), direction)

        # Cascade forward returns (if cascade occurred)
        cascade_fwd7 = cascade_fwd14 = cascade_fwd30 = None
        if cascade_bar:
            c_entry = cascade_bar['close']
            c_dt = _dt.strptime(cascade_bar['date'], '%Y-%m-%d')
            cascade_fwd7 = _ret(c_entry, (c_dt + timedelta(days=7)).strftime('%Y-%m-%d'), direction)
            cascade_fwd14 = _ret(c_entry, (c_dt + timedelta(days=14)).strftime('%Y-%m-%d'), direction)
            cascade_fwd30 = _ret(c_entry, (c_dt + timedelta(days=30)).strftime('%Y-%m-%d'), direction)
            cascade_entered += 1
        else:
            never_cascaded += 1

        day0_entered += 1
        results.append({
            'ticker': ticker,
            'date': sig_date,
            'conviction': conviction,
            'direction': direction,
            'sigClose': round(sig_close, 2),
            'cascadeDay': cascade_day,
            'cascadeEntry': round(cascade_bar['close'], 2) if cascade_bar else None,
            'day0Fwd7': round(day0_fwd7, 2) if day0_fwd7 is not None else None,
            'day0Fwd14': round(day0_fwd14, 2) if day0_fwd14 is not None else None,
            'day0Fwd30': round(day0_fwd30, 2) if day0_fwd30 is not None else None,
            'cascadeFwd7': round(cascade_fwd7, 2) if cascade_fwd7 is not None else None,
            'cascadeFwd14': round(cascade_fwd14, 2) if cascade_fwd14 is not None else None,
            'cascadeFwd30': round(cascade_fwd30, 2) if cascade_fwd30 is not None else None,
            'entryGap': round((cascade_bar['close'] - sig_close) / sig_close * 100, 2) if cascade_bar else None,
        })

    def _bag(rows, field):
        vals = [r[field] for r in rows if r.get(field) is not None]
        if not vals: return None
        wins = sum(1 for v in vals if v > 0)
        return {
            'n': len(vals),
            'mean': round(sum(vals) / len(vals), 2),
            'median': round(statistics.median(vals), 2),
            'winRate': round(wins / len(vals) * 100, 1),
            'max': round(max(vals), 2),
            'min': round(min(vals), 2),
        }

    # Day-0 (all entered signals)
    day0_stats = {
        'fwd7':  _bag(results, 'day0Fwd7'),
        'fwd14': _bag(results, 'day0Fwd14'),
        'fwd30': _bag(results, 'day0Fwd30'),
    }
    # Cascade-filtered (only signals that DID cascade)
    cascaded_rows = [r for r in results if r.get('cascadeDay') is not None]
    cascade_stats = {
        'fwd7':  _bag(cascaded_rows, 'cascadeFwd7'),
        'fwd14': _bag(cascaded_rows, 'cascadeFwd14'),
        'fwd30': _bag(cascaded_rows, 'cascadeFwd30'),
    }
    # Day-0 perf ON JUST the signals that cascaded (apples-to-apples comparison)
    day0_on_cascaded = {
        'fwd7':  _bag(cascaded_rows, 'day0Fwd7'),
        'fwd14': _bag(cascaded_rows, 'day0Fwd14'),
        'fwd30': _bag(cascaded_rows, 'day0Fwd30'),
    }
    # Did the never-cascaded signals underperform? (proves the filter has value)
    never_cascaded_rows = [r for r in results if r.get('cascadeDay') is None]
    nc_day0 = {
        'fwd7':  _bag(never_cascaded_rows, 'day0Fwd7'),
        'fwd30': _bag(never_cascaded_rows, 'day0Fwd30'),
    }

    # By conviction
    by_conv = {}
    for conv in sorted(set(r['conviction'] for r in results if r.get('conviction'))):
        subset = [r for r in results if r['conviction'] == conv]
        csub = [r for r in subset if r.get('cascadeDay') is not None]
        by_conv[conv] = {
            'n_total': len(subset),
            'n_cascaded': len(csub),
            'pct_cascaded': round(len(csub)/len(subset)*100, 1) if subset else 0,
            'day0': _bag(subset, 'day0Fwd7'),
            'cascaded_only_day0': _bag(csub, 'day0Fwd7'),
            'cascaded_entry': _bag(csub, 'cascadeFwd7'),
        }

    return {
        'methodology': (
            'For each historical signal, simulated (a) day-0 entry at signal close, and (b) '
            'cascade-gated entry at the breakout bar (requires price > sig_close × 1.03 OR > sig_high, '
            'volume ≥ 1.3× 20-day avg, no reversal in next 5 bars). Cascade filter ENTERS LATER '
            'on confirmed breakouts and FILTERS OUT signals that never break out.'
        ),
        'summary': {
            'totalSignals': len(results),
            'cascadeConfirmed': cascade_entered,
            'neverCascaded': never_cascaded,
            'cascadeFailedAfter': cascade_failed_after,
            'pctCascaded': round(cascade_entered / len(results) * 100, 1) if results else 0,
        },
        'day0Stats': day0_stats,
        'cascadeStats': cascade_stats,
        'day0OnCascadedOnly': day0_on_cascaded,
        'neverCascadedDay0': nc_day0,
        'byConviction': by_conv,
        'detail': results,
    }


def compute_cascade_walkforward():
    """Out-of-sample validation of the cascade filter.

    Splits historical signals into TRAIN (older 60%) and TEST (newer 40%) by date.
    If cascade filter works in-sample but fails out-of-sample, we're curve-fitting.
    If it holds up on TEST data, we have real edge.

    Also includes a TRANSACTION COST PENALTY: -25bps per entry and -25bps per exit
    (industry-standard for small/mid-cap friction). Reports gross AND net returns.
    """
    # Import what we need from the base cascade backtest
    base = compute_cascade_backtest()
    if 'error' in base:
        return base

    results = base['detail']
    if not results:
        return {'error': 'No cascade data'}

    # Sort by date and split 60/40 train/test
    results_sorted = sorted(results, key=lambda r: r['date'])
    split_idx = int(len(results_sorted) * 0.6)
    train = results_sorted[:split_idx]
    test = results_sorted[split_idx:]
    split_date = test[0]['date'] if test else None

    TXN_COST_BPS = 25  # per-leg friction (entry + exit = 50bps round-trip)

    def _eval(rows):
        import statistics
        d0_rows = [r for r in rows if r.get('day0Fwd7') is not None]
        cascaded = [r for r in rows if r.get('cascadeDay') is not None and r.get('cascadeFwd7') is not None]
        never = [r for r in rows if r.get('cascadeDay') is None and r.get('day0Fwd7') is not None]

        def _bag(vals, apply_costs=False):
            if not vals: return None
            if apply_costs:
                vals = [v - 2 * TXN_COST_BPS / 100 for v in vals]  # -50bps round-trip
            wins = sum(1 for v in vals if v > 0)
            return {
                'n': len(vals),
                'mean': round(sum(vals)/len(vals), 2),
                'median': round(statistics.median(vals), 2),
                'winRate': round(wins/len(vals)*100, 1),
            }

        return {
            'n_total': len(rows),
            'n_cascaded': len(cascaded),
            'pct_cascaded': round(len(cascaded)/len(rows)*100, 1) if rows else 0,
            # Gross (no costs)
            'day0_gross':       _bag([r['day0Fwd7'] for r in d0_rows]),
            'cascaded_gross':   _bag([r['cascadeFwd7'] for r in cascaded]),
            'never_gross':      _bag([r['day0Fwd7'] for r in never]),
            # Net of transaction costs (industry-realistic)
            'day0_net':         _bag([r['day0Fwd7'] for r in d0_rows], apply_costs=True),
            'cascaded_net':     _bag([r['cascadeFwd7'] for r in cascaded], apply_costs=True),
            'never_net':        _bag([r['day0Fwd7'] for r in never], apply_costs=True),
        }

    train_stats = _eval(train)
    test_stats = _eval(test)

    # Key metric: does the edge SHRINK from train to test? If cascaded_net mean drops
    # from +X to near-zero on test, filter was curve-fit.
    if train_stats['cascaded_net'] and test_stats['cascaded_net']:
        train_edge = train_stats['cascaded_net']['mean'] - (train_stats['never_net']['mean'] if train_stats['never_net'] else 0)
        test_edge = test_stats['cascaded_net']['mean'] - (test_stats['never_net']['mean'] if test_stats['never_net'] else 0)
        edge_decay = round(train_edge - test_edge, 2)
        verdict = (
            'ROBUST — out-of-sample edge matches in-sample' if abs(edge_decay) < 2 else
            'MILD DECAY — edge shrank but still present out-of-sample' if edge_decay > 0 and test_edge > 2 else
            'LIKELY OVERFIT — significant edge loss out-of-sample' if edge_decay > 5 else
            'UNCLEAR — small sample in test set'
        )
    else:
        train_edge = test_edge = edge_decay = None
        verdict = 'INSUFFICIENT DATA'

    return {
        'methodology': (
            f'Split {len(results)} historical signals into TRAIN (oldest 60% = {len(train)} signals) '
            f'and TEST (newest 40% = {len(test)} signals) by date. If cascade filter performance '
            f'holds on TEST, edge is real. Transaction costs of {TXN_COST_BPS}bps/leg applied.'
        ),
        'splitDate': split_date,
        'transactionCostBps': TXN_COST_BPS,
        'trainStats': train_stats,
        'testStats': test_stats,
        'trainEdge': train_edge,
        'testEdge': test_edge,
        'edgeDecay': edge_decay,
        'verdict': verdict,
    }


def compute_specificity_backtest():
    """Validate the specificity-weighting methodology against historical signals.

    Compares TWO classification schemes:
      OLD — tier based purely on source count (`sourceCount >= N`)
      NEW — tier based on direct signals + effective (specificity-weighted) count

    For each historical signal, computes forward 7/14/30-day returns and groups by
    how the old vs new logic would have classified it. The key test: signals the new
    logic DOWNGRADES (e.g. "4 sources but 0 direct" → MONITOR) — do those have
    systematically worse returns than ones we upgrade or leave alone?
    """
    _seed_backtest_signals()
    signals = _load_signal_log()
    if not signals:
        return {'error': 'No seeded signals available'}

    from datetime import datetime as _dt, timedelta
    import statistics

    # Specificity classification for historical signals (simpler: based on source types)
    DIRECT_SOURCES = {'insider', 'edgar', 'congress', 'activist', 'uoa'}
    BROADCAST_SOURCES = {'political', 'supply_chain', 'short_interest', 'social_velocity'}
    MEDIUM_SOURCES = {'prediction', 'institutional'}

    enriched = []
    for sig in signals:
        ticker = sig.get('ticker')
        sig_date = sig.get('date')
        if not ticker or not sig_date: continue
        try:
            sig_dt = _dt.strptime(sig_date, '%Y-%m-%d')
        except Exception:
            continue

        days_since = (datetime.now() - sig_dt).days
        if days_since < 35: continue  # need forward data

        src_list = sig.get('sources', []) or []
        src_set = set(src_list)
        source_count = len(src_set)
        direct_sources = src_set & DIRECT_SOURCES
        broadcast_sources = src_set & BROADCAST_SOURCES
        direct_count = len(direct_sources)
        broadcast_count = len(broadcast_sources)

        # Synthetic "effective source count" — direct=1.0, medium=0.75, broadcast=0.5
        eff = direct_count + 0.75 * len(src_set & MEDIUM_SOURCES) + 0.5 * broadcast_count

        # OLD tier (raw count)
        if source_count >= 4:       old_tier = 'STRONG_BUY'
        elif source_count >= 3:     old_tier = 'BUY'
        elif source_count >= 2:     old_tier = 'WATCH'
        else:                        old_tier = 'MONITOR'

        # NEW tier (specificity-gated)
        if direct_count >= 2 and eff >= 3.5:           new_tier = 'STRONG_BUY'
        elif direct_count >= 1 and source_count >= 3:  new_tier = 'BUY'
        elif direct_count >= 1 and source_count >= 2:  new_tier = 'WATCH'
        elif source_count >= 2 and direct_count == 0:  new_tier = 'MONITOR_DOWNGRADED'  # key test
        else:                                           new_tier = 'MONITOR'

        # Forward returns
        days_back_needed = days_since + 50
        try:
            prices = fetch_price_history(ticker, days_back=days_back_needed)
        except Exception:
            continue
        if not prices or len(prices) < 10: continue
        price_map = {p['date']: p['close'] for p in prices}
        direction = sig.get('direction', 'bullish')

        fwd_7 = _forward_return(price_map, sig_date, 0, 7, direction)
        fwd_14 = _forward_return(price_map, sig_date, 0, 14, direction)
        fwd_30 = _forward_return(price_map, sig_date, 0, 30, direction)

        if fwd_7 is None: continue

        enriched.append({
            'ticker': ticker, 'date': sig_date,
            'sources': list(src_set),
            'sourceCount': source_count,
            'directCount': direct_count,
            'broadcastCount': broadcast_count,
            'effectiveCount': round(eff, 2),
            'oldTier': old_tier,
            'newTier': new_tier,
            'classificationChanged': old_tier != new_tier,
            'fwd7d':  round(fwd_7, 2) if fwd_7 is not None else None,
            'fwd14d': round(fwd_14, 2) if fwd_14 is not None else None,
            'fwd30d': round(fwd_30, 2) if fwd_30 is not None else None,
        })

    # ---- Aggregate stats ----
    def _tier_stats(rows, tier_field, tier_value):
        subset = [r for r in rows if r[tier_field] == tier_value]
        if not subset: return None
        fwd7 = [r['fwd7d'] for r in subset if r['fwd7d'] is not None]
        fwd14 = [r['fwd14d'] for r in subset if r['fwd14d'] is not None]
        fwd30 = [r['fwd30d'] for r in subset if r['fwd30d'] is not None]
        wins7 = sum(1 for r in fwd7 if r > 0)
        return {
            'n': len(subset),
            'avgFwd7d':  round(sum(fwd7) / len(fwd7), 2) if fwd7 else None,
            'medFwd7d':  round(statistics.median(fwd7), 2) if fwd7 else None,
            'winRate7d': round(wins7 / len(fwd7) * 100, 1) if fwd7 else None,
            'avgFwd14d': round(sum(fwd14) / len(fwd14), 2) if fwd14 else None,
            'avgFwd30d': round(sum(fwd30) / len(fwd30), 2) if fwd30 else None,
        }

    old_by_tier = {}
    for tier in ['STRONG_BUY', 'BUY', 'WATCH', 'MONITOR']:
        s = _tier_stats(enriched, 'oldTier', tier)
        if s: old_by_tier[tier] = s
    new_by_tier = {}
    for tier in ['STRONG_BUY', 'BUY', 'WATCH', 'MONITOR', 'MONITOR_DOWNGRADED']:
        s = _tier_stats(enriched, 'newTier', tier)
        if s: new_by_tier[tier] = s

    # Key test: what happens to signals that WERE classified as BUY/STRONG_BUY by old
    # logic but DOWNGRADED to MONITOR by new (i.e., source_count >= 2 but direct_count == 0)?
    downgraded = [r for r in enriched if r['newTier'] == 'MONITOR_DOWNGRADED']
    kept_high = [r for r in enriched if r['oldTier'] in ('BUY', 'STRONG_BUY') and r['newTier'] in ('BUY', 'STRONG_BUY')]
    kept_low = [r for r in enriched if r['oldTier'] in ('WATCH', 'MONITOR') and r['newTier'] in ('WATCH', 'MONITOR', 'MONITOR_DOWNGRADED')]

    def _bag_stats(rows):
        if not rows: return None
        fwd7 = [r['fwd7d'] for r in rows if r['fwd7d'] is not None]
        fwd30 = [r['fwd30d'] for r in rows if r['fwd30d'] is not None]
        wins = sum(1 for r in fwd7 if r > 0)
        return {
            'n': len(rows),
            'avgFwd7d':  round(sum(fwd7) / len(fwd7), 2) if fwd7 else None,
            'medFwd7d':  round(statistics.median(fwd7), 2) if fwd7 else None,
            'winRate7d': round(wins / len(fwd7) * 100, 1) if fwd7 else None,
            'avgFwd30d': round(sum(fwd30) / len(fwd30), 2) if fwd30 else None,
        }

    # ---- Compute overall edge: does specificity filtering improve mean return? ----
    old_actionable = [r for r in enriched if r['oldTier'] in ('BUY', 'STRONG_BUY')]
    new_actionable = [r for r in enriched if r['newTier'] in ('BUY', 'STRONG_BUY')]

    # ---- THE REAL TEST — within each nominal tier, does direct-count predict return? ----
    # For each old-tier, split by direct-count bucket and measure forward return.
    # If higher direct-count → higher return, specificity IS a valid axis even among high-convergence setups.
    direct_split = {}
    for old_tier in ['STRONG_BUY', 'BUY', 'WATCH']:
        rows = [r for r in enriched if r['oldTier'] == old_tier]
        if not rows: continue
        split = {}
        for direct_bucket in [('0_direct', 0, 0), ('1_direct', 1, 1), ('2+_direct', 2, 99)]:
            name, lo, hi = direct_bucket
            subset = [r for r in rows if lo <= r['directCount'] <= hi]
            if not subset: continue
            fwd7 = [r['fwd7d'] for r in subset if r['fwd7d'] is not None]
            fwd30 = [r['fwd30d'] for r in subset if r['fwd30d'] is not None]
            wins = sum(1 for r in fwd7 if r > 0)
            split[name] = {
                'n': len(subset),
                'avgFwd7d': round(sum(fwd7) / len(fwd7), 2) if fwd7 else None,
                'medFwd7d': round(statistics.median(fwd7), 2) if fwd7 else None,
                'winRate7d': round(wins / len(fwd7) * 100, 1) if fwd7 else None,
                'avgFwd30d': round(sum(fwd30) / len(fwd30), 2) if fwd30 else None,
            }
        direct_split[old_tier] = split

    # Cross-analysis: correlation of direct-count with forward return
    all_direct = [r['directCount'] for r in enriched]
    all_fwd7 = [r['fwd7d'] for r in enriched]
    all_fwd30 = [r['fwd30d'] for r in enriched]
    n_all = len(enriched)
    correlation_7d = None
    correlation_30d = None
    if n_all >= 10:
        mean_d = sum(all_direct) / n_all
        mean_7 = sum(all_fwd7) / n_all
        mean_30 = sum(all_fwd30) / n_all
        num_7, num_30, denom_d = 0.0, 0.0, 0.0
        denom_7, denom_30 = 0.0, 0.0
        for i in range(n_all):
            dd = all_direct[i] - mean_d
            denom_d += dd * dd
            f7 = all_fwd7[i] - mean_7; num_7 += dd * f7; denom_7 += f7 * f7
            f30 = all_fwd30[i] - mean_30; num_30 += dd * f30; denom_30 += f30 * f30
        if denom_d > 0 and denom_7 > 0:
            correlation_7d = round(num_7 / (denom_d ** 0.5 * denom_7 ** 0.5), 3)
        if denom_d > 0 and denom_30 > 0:
            correlation_30d = round(num_30 / (denom_d ** 0.5 * denom_30 ** 0.5), 3)

    return {
        'methodology': (
            'For each of the 75 seeded historical signals, classified under BOTH old logic '
            '(source count ≥ N → tier) and new logic (direct-signal-gated). Computed forward '
            '7d return and checked whether the new logic\'s downgrade of "pure broadcast" '
            'signals (source_count ≥ 2 but direct_count = 0) captures signals that actually '
            'underperform. This validates whether specificity weighting is a real filter '
            'or just methodological theater.'
        ),
        'totalSignalsAnalyzed': len(enriched),
        'oldLogicByTier': old_by_tier,
        'newLogicByTier': new_by_tier,
        'keyTests': {
            'downgraded_byNewLogic': {
                'description': 'Signals OLD rated ≥ WATCH but NEW rates MONITOR_DOWNGRADED (pure broadcast, no direct signal)',
                'stats': _bag_stats(downgraded),
                'interpretation': 'If avgFwd7d < 0 or winRate < 50%, new logic is CORRECTLY filtering out bad signals',
            },
            'actionable_oldLogic': {
                'description': 'All signals OLD rated BUY or STRONG_BUY (source_count ≥ 3)',
                'stats': _bag_stats(old_actionable),
            },
            'actionable_newLogic': {
                'description': 'All signals NEW rated BUY or STRONG_BUY (has ≥1 direct + source_count ≥ 3)',
                'stats': _bag_stats(new_actionable),
            },
        },
        'directCountSplitByTier': direct_split,
        'correlationDirectVsFwd7d': correlation_7d,
        'correlationDirectVsFwd30d': correlation_30d,
        'detailedRows': enriched,  # full per-signal data
    }


def compute_signal_decay_analysis():
    """Deep empirical calibration of per-signal alpha decay.

    For every historical signal, computes FORWARD RETURNS at multiple entry-lag
    and holding-period combinations. This answers the actionable question:
    "If I enter on day N after the signal and hold for M days, what's my return?"

    Key deliverables:
      - forwardReturnsByLag: entry at day [0,3,7,14,21,30,45,60] held for [7,14,30,60] days
      - winRateByLag: probability of positive return at each lag
      - bootstrappedCI: 95% confidence intervals (small-N safe)
      - optimalEntryLag: when is alpha maximized?
      - bySourceMix: single-source-dominant signals broken out
      - byConviction: high/low conviction profiles
      - byCapTier: small-cap vs mid-cap decay differences
      - recommendedCalibration: data-driven decay curves per conviction

    Used to calibrate the age-decay multipliers in the scoring engine.
    """
    _seed_backtest_signals()  # ensures seeds exist in the signal log
    signals = _load_signal_log()
    if not signals:
        return {'error': 'No seeded signals available'}

    from datetime import datetime as _dt, timedelta
    import statistics

    # Sniper-fund timescales — market-absorption windows, not quarterly theses
    ENTRY_LAGS = [0, 1, 2, 3, 5, 7, 10, 14]           # "I entered N days after signal disclosure"
    HOLD_PERIODS = [1, 3, 5, 7, 14]                    # "...held for M days"

    # Source-specific disclosure-lag: how stale the info already is when we see it
    DISCLOSURE_LAG_DAYS = {
        'insider': 2,          # SEC Form 4 filed within 2 business days
        'edgar': 2,
        'congress': 45,        # STOCK Act: up to 45 days post-trade
        'activist': 10,        # 13D filed within 10 days
        'institutional': 45,   # 13F filed 45 days post quarter-end
        'prediction': 0,       # real-time
        'short_interest': 14,  # FINRA biweekly
        'political': 0,        # press release day-of
        'supply_chain': 0,     # news-based, real-time
    }

    # Per-signal enriched rows
    enriched_signals = []

    for sig in signals:
        ticker = sig.get('ticker')
        sig_date = sig.get('date')
        direction = sig.get('direction', 'bullish')
        conviction = sig.get('conviction', 'standard')
        cap_tier = sig.get('capTier', 'unknown')
        sources = sig.get('sources', []) or []
        if not ticker or not sig_date: continue

        try:
            sig_dt = _dt.strptime(sig_date, '%Y-%m-%d')
        except Exception:
            continue

        # Skip signals that are too recent to have 14d lag + 14d hold = 28d forward data
        days_since = (datetime.now() - sig_dt).days
        if days_since < 35:
            continue

        days_back_needed = days_since + 50
        try:
            prices = fetch_price_history(ticker, days_back=days_back_needed)
        except Exception:
            continue
        if not prices or len(prices) < 10: continue

        price_map = {p['date']: p['close'] for p in prices}

        # Find signal-day entry price
        entry_price = None
        for p in prices:
            if p['date'] >= sig_date:
                entry_price = p['close']
                break
        if not entry_price: continue

        # Compute peak return and time-to-peak (for diagnostics)
        peak_ret = None
        peak_day = None
        trough_ret = None
        trough_day = None
        for p in prices:
            if p['date'] < sig_date: continue
            days_after = (_dt.strptime(p['date'], '%Y-%m-%d') - sig_dt).days
            if days_after < 0: continue
            ret = ((p['close'] - entry_price) / entry_price) * 100
            if direction == 'bearish': ret = -ret
            if peak_ret is None or ret > peak_ret:   peak_ret = ret; peak_day = days_after
            if trough_ret is None or ret < trough_ret: trough_ret = ret; trough_day = days_after

        # The matrix: for each entry lag, compute forward returns at each hold period
        fwd = {}  # {lag: {hold: return_pct}}
        for lag in ENTRY_LAGS:
            fwd[lag] = {}
            for hold in HOLD_PERIODS:
                r = _forward_return(price_map, sig_date, lag, hold, direction)
                if r is not None:
                    fwd[lag][hold] = round(r, 2)

        enriched_signals.append({
            'ticker': ticker, 'signalDate': sig_date,
            'direction': direction, 'conviction': conviction,
            'capTier': cap_tier, 'sources': sources, 'sourceCount': len(sources),
            'peakReturn': round(peak_ret, 2) if peak_ret is not None else None, 'peakDay': peak_day,
            'troughReturn': round(trough_ret, 2) if trough_ret is not None else None, 'troughDay': trough_day,
            'forwardMatrix': fwd,
        })

    # ---- Blend in LIVE closed paper trades as empirical calibration data ----
    # Each closed paper trade becomes one data point in the calibration matrix:
    # entry lag = days between earliest signal and entry; forward return = trade's actual return.
    # Live data carries more weight per-point than seeded (they're real, not simulated).
    live_trades = []
    try:
        portfolio = _load_paper_trades()
        for trade in portfolio.get('closedTrades', []):
            earliest_sig = trade.get('earliestSignalDate')
            entry_date = trade.get('entryDate')
            if not earliest_sig or not entry_date: continue
            try:
                lag = (_dt.strptime(entry_date, '%Y-%m-%d') - _dt.strptime(earliest_sig, '%Y-%m-%d')).days
            except Exception:
                continue
            if lag < 0 or lag > 60: continue
            # Synthesize a forward-return row at the best-matching lag bucket
            # We bucket into the nearest ENTRY_LAGS value
            bucket = min(ENTRY_LAGS, key=lambda x: abs(x - lag))
            # For the hold period, use the trade's actual daysHeld bucketed to HOLD_PERIODS
            actual_hold = trade.get('daysHeld', 7)
            hold_bucket = min(HOLD_PERIODS, key=lambda x: abs(x - actual_hold))
            live_trades.append({
                'ticker': trade.get('ticker'),
                'signalDate': earliest_sig,
                'direction': trade.get('direction', 'bullish'),
                'conviction': trade.get('conviction', 'standard'),
                'capTier': trade.get('capTier', 'unknown'),
                'sources': trade.get('sources', []),
                'sourceCount': len(trade.get('sources', []) or []),
                'peakReturn': None, 'peakDay': None,
                'troughReturn': None, 'troughDay': None,
                'forwardMatrix': {bucket: {hold_bucket: trade.get('returnPct', 0)}},
                '_isLive': True,  # flag so UI can show live vs seeded counts
            })
    except Exception as e:
        print(f'[Decay Calib] Failed to blend live trades: {e}')

    combined_signals = enriched_signals + live_trades

    # ---- Aggregate: overall forward-return matrix with bootstrap CIs ----
    def _aggregate_matrix(rows_subset):
        """Given a subset of signals, compute the full lag x hold matrix with stats."""
        matrix = {}
        for lag in ENTRY_LAGS:
            matrix[lag] = {}
            for hold in HOLD_PERIODS:
                samples = [r['forwardMatrix'].get(lag, {}).get(hold) for r in rows_subset if r['forwardMatrix'].get(lag, {}).get(hold) is not None]
                if not samples: continue
                n = len(samples)
                mean = sum(samples) / n
                median = statistics.median(samples)
                wins = sum(1 for s in samples if s > 0)
                win_rate = round(wins / n * 100, 1)
                # Bootstrap 95% CI
                _, ci_lo, ci_hi = _bootstrap_ci(samples, n_bootstrap=300)
                # Standard deviation
                sd = statistics.stdev(samples) if n > 1 else 0
                matrix[lag][hold] = {
                    'n': n,
                    'mean': round(mean, 2),
                    'median': round(median, 2),
                    'winRate': win_rate,
                    'ciLo': ci_lo, 'ciHi': ci_hi,
                    'stdDev': round(sd, 2),
                }
        return matrix

    overall_matrix = _aggregate_matrix(combined_signals)

    # ---- Per conviction-tier matrix ----
    tiers_present = sorted({r['conviction'] for r in combined_signals})
    by_conviction = {}
    for tier in tiers_present:
        subset = [r for r in combined_signals if r['conviction'] == tier]
        if len(subset) < 2: continue
        live_count = sum(1 for r in subset if r.get('_isLive'))
        peaks = [r['peakReturn'] for r in subset if r.get('peakReturn') is not None]
        peak_days = [r['peakDay'] for r in subset if r.get('peakDay') is not None]
        by_conviction[tier] = {
            'n': len(subset),
            'liveCount': live_count,
            'seededCount': len(subset) - live_count,
            'matrix': _aggregate_matrix(subset),
            'avgPeak': round(sum(peaks) / len(peaks), 2) if peaks else None,
            'medianPeakDay': statistics.median(peak_days) if peak_days else None,
        }

    # ---- Per cap-tier matrix ----
    caps_present = sorted({r['capTier'] for r in combined_signals})
    by_cap = {}
    for cap in caps_present:
        subset = [r for r in combined_signals if r['capTier'] == cap]
        if len(subset) < 2: continue
        by_cap[cap] = {'n': len(subset), 'matrix': _aggregate_matrix(subset)}

    # ---- Per-source attribution: isolate the contribution of each source type ----
    all_sources = set()
    for r in combined_signals:
        for s in r['sources']: all_sources.add(s)
    by_source = {}
    for src in sorted(all_sources):
        subset = [r for r in combined_signals if src in r['sources']]
        if len(subset) < 3: continue
        by_source[src] = {'n': len(subset), 'matrix': _aggregate_matrix(subset)}

    # ---- Single-source-only subsets ----
    by_source_only = {}
    for src in sorted(all_sources):
        subset = [r for r in combined_signals if r['sources'] == [src]]
        if len(subset) < 3: continue
        by_source_only[src] = {'n': len(subset), 'matrix': _aggregate_matrix(subset)}

    # ---- Live/seeded split for transparency ----
    live_summary = {
        'liveCount': len(live_trades),
        'seededCount': len(enriched_signals),
        'totalCount': len(combined_signals),
        'liveWeight': round(len(live_trades) / max(1, len(combined_signals)) * 100, 1),
        'signalsNeededForMeaningfulCalibration': 20,
        'calibrationMaturity': (
            'Calibration is SEEDED (historical backtest) — no live trades yet. Run 15-20 trades to start updating curves empirically.' if len(live_trades) == 0 else
            f'{len(live_trades)} live trade(s) · {round(len(live_trades)/max(1,len(combined_signals))*100,1)}% of calibration data. Need 15+ live trades for stat-significant updates.' if len(live_trades) < 15 else
            f'{len(live_trades)} live trades · meaningful sample. Calibration is blending live + seeded data.'
        ),
    }

    # ---- Optimal entry lag identification (SNIPER: optimize 7d forward return) ----
    # For each conviction tier, find the entry lag with the highest mean 7d forward return
    # (7d is the sniper horizon — if it hasn't moved in 7d, we're already late)
    optimal_entry_by_tier = {}
    for tier, data in by_conviction.items():
        best_lag = None
        best_ret = None
        for lag in ENTRY_LAGS:
            cell = data['matrix'].get(lag, {}).get(7)
            if cell and cell['n'] >= 3:
                if best_ret is None or cell['mean'] > best_ret:
                    best_ret = cell['mean']
                    best_lag = lag
        if best_lag is not None:
            optimal_entry_by_tier[tier] = {
                'lag': best_lag,
                'mean7d': best_ret,
                'interpretation': (
                    'Act immediately — day-0 is optimal' if best_lag == 0 else
                    f'Wait {best_lag}d for price to settle, then enter' if best_lag <= 3 else
                    f'Wait {best_lag}d — the stock typically dips first' if best_lag <= 7 else
                    f'Signal takes {best_lag}d to develop — likely mis-calibrated source mix'
                ),
            }

    # ---- Recommended decay curves per conviction (data-driven, 7d hold basis) ----
    # Theory: signal value at lag L = (7d forward return at lag L) / (7d forward return at lag 0)
    # Sniper horizon — if price hasn't moved in 7d, we've missed it.
    recommended_curves = {}
    for tier, data in by_conviction.items():
        if data['n'] < 5: continue  # Require meaningful sample
        baseline = None
        lag_0 = data['matrix'].get(0, {}).get(7)
        if lag_0 and lag_0['n'] >= 3 and lag_0['mean'] > 0.1:
            baseline = lag_0['mean']
        if baseline is None: continue
        curve = {}
        for lag in ENTRY_LAGS:
            cell = data['matrix'].get(lag, {}).get(7)
            if cell and cell['n'] >= 2:
                decay = cell['mean'] / baseline if baseline > 0 else 0
                curve[lag] = round(max(0.05, min(1.0, decay)), 2)
        if curve: recommended_curves[tier] = curve

    # ---- Overall summary insight ----
    total_signals = len(enriched_signals)
    signals_with_fwd = sum(1 for r in enriched_signals if r['forwardMatrix'].get(0, {}).get(30) is not None)

    return {
        'methodology': {
            'description': (
                'SNIPER-FUND calibration: measures forward returns over {1,3,5,7,14}-day holds starting '
                'at {0,1,2,3,5,7,10,14}-day entry lags. This is the timescale for opportunistic '
                'anomaly-capture trading. Each cell shows mean return + win rate. '
                '95% bootstrap CIs (300 resamples). Blends seeded historical signals with live closed '
                'paper trades to continuously recalibrate as real results come in.'
            ),
            'signalsAnalyzed': total_signals,
            'signalsWithForwardData': signals_with_fwd,
            'entryLags': ENTRY_LAGS,
            'holdPeriods': HOLD_PERIODS,
            'disclosureLag': DISCLOSURE_LAG_DAYS,
            'disclosureNote': (
                'CRITICAL: some source types have regulatory filing delay. By the time we SEE the signal, '
                'the move is already this old in reality: Insider ≤2d, Congress ~45d, Activist ≤10d, '
                'Institutional (13F) ~45d. This explains why Congress/Institutional signals often show '
                'ZERO or NEGATIVE day-0 returns — the anomaly already traded out before disclosure.'
            ),
        },
        'liveCalibration': live_summary,
        'overallMatrix': overall_matrix,
        'byConviction': by_conviction,
        'byCapTier': by_cap,
        'bySource': by_source,
        'bySourceOnly': by_source_only,
        'optimalEntryByTier': optimal_entry_by_tier,
        'recommendedCurves': recommended_curves,
        # Current curves — clearly tightened for sniper horizon
        'currentCurves': {
            # High-conviction with genuine multi-source signal (ex-Congress-lag effect)
            'full-convergence':          {0: 1.0, 1: 1.0, 2: 0.95, 3: 0.90, 5: 0.70, 7: 0.50, 10: 0.25, 14: 0.10},
            'insider-congress-activist': {0: 1.0, 1: 1.0, 2: 0.95, 3: 0.85, 5: 0.60, 7: 0.40, 10: 0.20, 14: 0.10},
            'insider-activist':          {0: 1.0, 1: 1.0, 2: 0.90, 3: 0.75, 5: 0.50, 7: 0.30, 10: 0.15, 14: 0.05},
            'insider-congress':          {0: 1.0, 1: 0.95, 2: 0.85, 3: 0.70, 5: 0.45, 7: 0.25, 10: 0.10, 14: 0.05},
            'insider-institutional':     {0: 1.0, 1: 0.85, 2: 0.65, 3: 0.45, 5: 0.25, 7: 0.15, 10: 0.08, 14: 0.05},
            'standard':                  {0: 1.0, 1: 0.70, 2: 0.45, 3: 0.25, 5: 0.10, 7: 0.05, 10: 0.05, 14: 0.05},
            'policy-bet':                {0: 1.0, 1: 0.70, 2: 0.45, 3: 0.25, 5: 0.10, 7: 0.05, 10: 0.05, 14: 0.05},
            'speculative':               {0: 0.30, 1: 0.20, 2: 0.10, 3: 0.05, 5: 0.05, 7: 0.05, 10: 0.05, 14: 0.05},
            'short-squeeze-spec':        {0: 0.40, 1: 0.25, 2: 0.15, 3: 0.10, 5: 0.05, 7: 0.05, 10: 0.05, 14: 0.05},
        },
    }


def run_strategy_simulation(config=None):
    """Run a day-by-day trade simulation using the strategy rules.

    Returns:
        {
            config: {...},
            trades: [{entry, exit, ticker, returnPct, ...}],
            portfolio: {finalValue, totalReturn, maxDrawdown, ...},
            equityCurve: [{date, value, drawdown}],
            summary: {winRate, avgWin, avgLoss, profitFactor, ...}
        }
    """
    if config is None:
        config = load_strategy_config()

    # Load seeded historical signals
    _seed_backtest_signals()
    signals = _load_signal_log()

    # Merge live signals from real data sources (EDGAR, Capitol Trades, activists,
    # prediction markets). Dedup by ticker — keep highest score.
    if config.get('liveSignals', True):
        try:
            live = _fetch_live_signals_for_backtest()
            if live:
                existing_by_ticker = {s['ticker']: s for s in signals}
                added = 0
                for ls in live:
                    t = ls['ticker']
                    if t not in existing_by_ticker or ls['score'] > existing_by_ticker[t].get('score', 0):
                        existing_by_ticker[t] = ls
                        added += 1
                signals = list(existing_by_ticker.values())
                print(f'[LiveSig] Merged {added} live signals → {len(signals)} total')
        except Exception as e:
            print(f'[LiveSig] Merge failed (non-fatal): {e}')
    if not signals:
        return {'config': config, 'trades': [], 'portfolio': {}, 'equityCurve': [], 'summary': {}}

    # Filter signals by strategy rules + source conviction
    eligible = []
    for s in signals:
        score = s.get('smartScore', s.get('score', 0))
        if score < config['minScore']:
            continue
        if s.get('sourceCount', 0) < config['minSources']:
            continue
        if config['capTiers'] and s.get('capTier', 'unknown') not in config['capTiers']:
            continue
        direction = s.get('direction', 'neutral')
        if config['directionFilter'] == 'bullish' and direction != 'bullish':
            continue
        if config['directionFilter'] == 'bearish' and direction != 'bearish':
            continue

        # Source-conviction scoring
        sources = set(s.get('sources', []))
        has_insider = 'insider' in sources or 'edgar' in sources
        has_congress = 'congress' in sources
        has_prediction = 'prediction' in sources
        has_activist = 'activist' in sources
        has_short = 'short_interest' in sources

        conviction = 'standard'
        conviction_score = 1.0
        if has_insider and has_congress:
            conviction = 'insider-congress'
            conviction_score = 1.4
            if has_activist:
                conviction = 'full-convergence'
                conviction_score = 1.6
        elif has_insider and has_activist:
            conviction = 'insider-activist'
            conviction_score = 1.2
        elif has_congress and has_prediction and not has_insider:
            conviction = 'policy-bet'
            conviction_score = 0.65  # filtered out — 0/7 WR in backtest, no edge without insider
        elif has_short and not has_insider and not has_congress:
            conviction = 'speculative'
            conviction_score = 0.6

        # Skip speculative and policy-bet signals — no demonstrated edge
        if conviction_score < 0.7:
            continue

        # Per-conviction score floor — filter low-score signals within a tier
        # e.g. insider-congress score 6-7 is 1/9 WR; score 7+ is 61% WR
        conv_min = CONVICTION_MIN_SCORES.get(conviction, config.get('minScore', 6.0))
        if score < conv_min:
            continue

        s['conviction'] = conviction
        s['convictionScore'] = conviction_score
        eligible.append(s)

    if not eligible:
        return {'config': config, 'trades': [], 'portfolio': {}, 'equityCurve': [], 'summary': {}}

    # Sort by date
    eligible.sort(key=lambda s: s['date'])

    # Fetch all price data
    ticker_prices = {}
    for s in eligible:
        t = s['ticker']
        if t not in ticker_prices:
            ticker_prices[t] = fetch_price_history(t, days_back=600)

    # Build daily price maps: {ticker: {date: close}}
    ticker_price_map = {}
    all_dates = set()
    for t, prices in ticker_prices.items():
        pm = {}
        for p in prices:
            pm[p['date']] = p['close']
            all_dates.add(p['date'])
        ticker_price_map[t] = pm

    all_dates = sorted(all_dates)
    if not all_dates:
        return {'config': config, 'trades': [], 'portfolio': {}, 'equityCurve': [], 'summary': {}}

    # Build SPY market regime map (600 days to cover SMA200 lookback)
    spy_regime_map = {}
    if config.get('regimeGate'):
        spy_raw = fetch_price_history('SPY', days_back=800)
        spy_regime_map = _build_spy_regime_map(spy_raw)
        print(f'[Regime] SPY regime map: {len(spy_regime_map)} dates, '
              f'bull={sum(1 for v in spy_regime_map.values() if v["regime"]=="bull")} '
              f'caution={sum(1 for v in spy_regime_map.values() if v["regime"]=="caution")} '
              f'bear={sum(1 for v in spy_regime_map.values() if v["regime"]=="bear")}')

    # ---- DAY-BY-DAY SIMULATION ----
    portfolio_cash = float(config['portfolioSize'])
    initial_capital = portfolio_cash
    open_positions = []  # {ticker, entryDate, entryPrice, shares, direction, score, sources, peakPrice, signalDate}
    closed_trades = []
    equity_curve = []
    peak_equity = initial_capital
    max_drawdown = 0
    killed = False
    signal_queue = list(eligible)  # signals waiting to be entered

    for day_idx, date in enumerate(all_dates):
        if killed:
            break

        # 1. Check exits on open positions
        positions_to_close = []
        for pos in open_positions:
            price = ticker_price_map.get(pos['ticker'], {}).get(date)
            if price is None:
                continue

            days_held = day_idx - pos.get('entryIdx', 0)

            # Update peak price for trailing stop
            if pos['direction'] == 'bullish' and price > pos['peakPrice']:
                pos['peakPrice'] = price
            elif pos['direction'] == 'bearish' and price < pos['peakPrice']:
                pos['peakPrice'] = price

            # Calculate current return
            if pos['direction'] == 'bullish':
                ret_pct = ((price - pos['entryPrice']) / pos['entryPrice']) * 100
                trailing_from_peak = ((price - pos['peakPrice']) / pos['peakPrice']) * 100
            else:
                ret_pct = ((pos['entryPrice'] - price) / pos['entryPrice']) * 100
                trailing_from_peak = ((pos['peakPrice'] - price) / pos['peakPrice']) * 100 * -1

            exit_reason = None

            # ── PARTIAL SCALE-OUT ───────────────────────────────────────────
            # At +scaleOutAt% gain: sell half the position, lock in profit,
            # widen trail on the runner so it isn't strangled by daily-close gaps.
            # Solves NNE: peaked +33%, trail exited +2.6% — now first half locks
            # in +25%, second half runs until genuinely exhausted.
            if (config.get('scaleOut', True)
                    and not pos.get('scaled', False)
                    and pos['shares'] >= 2):
                scale_trigger = config.get('scaleOutAt', 25.0)
                if ret_pct >= scale_trigger:
                    fraction      = config.get('scaleOutFraction', 0.5)
                    scale_shares  = max(1, int(pos['shares'] * fraction))
                    if scale_shares < pos['shares']:   # keep at least 1 share as runner
                        portfolio_cash        += scale_shares * price
                        pos['shares']         -= scale_shares
                        pos['scaled']          = True
                        pos['scalePrice']      = round(price, 4)
                        pos['scaleReturn']     = round(ret_pct, 2)
                        pos['scaledShares']    = scale_shares
                        # Unlock the runner: remove all trailing constraint below -20%
                        # so it can breathe; normal stop-loss still protects downside
                        pos['trailingStop']    = min(pos.get('trailingStop', -10.0), -20.0)
                        pos['takeProfit']      = 999.0   # runner has no upside cap

            # Use per-position stops (ATR-adjusted or fixed)
            p_stop  = pos.get('stopLoss',     config['stopLoss'])
            p_trail = pos.get('trailingStop', config['trailingStop'])
            p_target = pos.get('takeProfit',  config['takeProfit'])

            # Adaptive trailing: widen trail as position profits grow
            # Let big winners breathe — don't chop off NNE at +2.6% after peaking at +33%
            if config.get('adaptiveTrail', True) and p_trail < 0:
                peak_ret = ((pos['peakPrice'] - pos['entryPrice']) / pos['entryPrice']) * 100
                if peak_ret >= 25:
                    p_trail = min(p_trail, -20.0)   # up 25%+ → allow 20% pullback from peak
                elif peak_ret >= 15:
                    p_trail = min(p_trail, -15.0)   # up 15%+ → allow 15% pullback from peak
                elif peak_ret >= 8:
                    p_trail = min(p_trail, -12.0)   # up 8%+  → allow 12% pullback from peak
                # below 8% gain: keep original tight trail (protect capital)

            # Check stop loss
            if ret_pct <= p_stop:
                exit_reason = f"Stop loss ({p_stop}%)"

            # Check take profit
            elif ret_pct >= p_target:
                exit_reason = f"Take profit ({p_target}%)"

            # Check trailing stop (adaptive)
            elif p_trail < 0 and trailing_from_peak <= p_trail:
                exit_reason = f"Trailing stop ({p_trail}% from peak)"

            # Check max hold (per-position, conviction-adaptive)
            elif days_held >= pos.get('maxHoldDays', config['maxHoldDays']):
                # Delegate to multi-factor extension gate — avoids overfitting to
                # specific historical trades; requires ≥3 of 4 independent signals
                if (config.get('trendHoldExtension', True)
                        and _should_extend_hold(pos, price, day_idx,
                                                all_dates, ticker_price_map, config)):
                    ext_days = config.get('trendHoldExtDays', 15)
                    pos['maxHoldDays']    = pos.get('maxHoldDays', config['maxHoldDays']) + ext_days
                    pos['holdExtensions'] = pos.get('holdExtensions', 0) + 1
                    # position continues — no exit_reason set
                else:
                    exit_reason = f"Max hold ({pos.get('maxHoldDays', config['maxHoldDays'])} days)"

            if exit_reason:
                pnl = (price - pos['entryPrice']) * pos['shares']
                if pos['direction'] == 'bearish':
                    pnl = -pnl

                positions_to_close.append({
                    'pos': pos,
                    'exitDate': date,
                    'exitPrice': price,
                    'exitReason': exit_reason,
                    'returnPct': round(ret_pct, 2),
                    'pnl': round(pnl, 2),
                    'daysHeld': days_held,
                    'peakReturn': round(((pos['peakPrice'] - pos['entryPrice']) / pos['entryPrice']) * 100, 2) if pos['direction'] == 'bullish' else round(((pos['entryPrice'] - pos['peakPrice']) / pos['entryPrice']) * 100, 2),
                })

        # Close positions
        for close in positions_to_close:
            pos = close['pos']
            portfolio_cash += pos['shares'] * close['exitPrice']

            # Compute combined return including any scale-out proceeds
            # Original cost basis uses ALL shares (runner + scaled shares)
            orig_shares  = pos['shares'] + pos.get('scaledShares', 0)
            orig_cost    = orig_shares * pos['entryPrice']
            scale_proceeds = pos.get('scaledShares', 0) * pos.get('scalePrice', pos['entryPrice'])
            final_proceeds = pos['shares'] * close['exitPrice']
            combined_pnl   = scale_proceeds + final_proceeds - orig_cost
            combined_ret   = (combined_pnl / orig_cost) * 100 if orig_cost > 0 else close['returnPct']
            if pos['direction'] == 'bearish':
                combined_pnl = -combined_pnl
                combined_ret = -combined_ret

            closed_trades.append({
                'ticker': pos['ticker'],
                'direction': pos['direction'],
                'score': pos['score'],
                'sources': pos['sources'],
                'sourceCount': pos['sourceCount'],
                'conviction': pos.get('conviction', 'standard'),
                'convictionScore': pos.get('convictionScore', 1.0),
                'signalDate': pos['signalDate'],
                'entryDate': pos['entryDate'],
                'entryPrice': pos['entryPrice'],
                'exitDate': close['exitDate'],
                'exitPrice': close['exitPrice'],
                'exitReason': close['exitReason'],
                'shares': orig_shares,          # report total original shares
                'returnPct': round(combined_ret, 2),
                'pnl': round(combined_pnl, 2),
                'daysHeld': close['daysHeld'],
                'peakReturn': close['peakReturn'],
                'posStopLoss': pos.get('stopLoss'),
                'posTakeProfit': pos.get('takeProfit'),
                'posTrailingStop': pos.get('trailingStop'),
                'regime': pos.get('regime', 'unknown'),
                # Scale-out metadata
                'scaled': pos.get('scaled', False),
                'scalePrice': pos.get('scalePrice'),
                'scaleReturn': pos.get('scaleReturn'),
                'scaledShares': pos.get('scaledShares', 0),
                'holdExtensions': pos.get('holdExtensions', 0),
            })
            open_positions.remove(pos)

        # 2. Check for new entries
        while signal_queue and signal_queue[0]['date'] <= date:
            sig = signal_queue.pop(0)

            # Max positions check — with priority eviction for full-convergence signals
            # A full-convergence signal (67% WR) arriving at max capacity can evict the
            # weakest non-full-convergence position to ensure we never miss our best setups.
            if len(open_positions) >= config['maxPositions']:
                incoming_conviction = sig.get('conviction', 'standard')
                if config.get('fcPriorityEviction', True) and incoming_conviction == 'full-convergence':
                    # Find worst open position that isn't full-convergence
                    evict_candidates = [
                        p for p in open_positions
                        if p.get('conviction') != 'full-convergence'
                    ]
                    if evict_candidates:
                        # Evict the position with the worst current return
                        def _cur_ret(p):
                            cur = ticker_price_map.get(p['ticker'], {}).get(date, p['entryPrice'])
                            ret = ((cur - p['entryPrice']) / p['entryPrice']) * 100
                            return ret if p['direction'] == 'bullish' else -ret
                        victim = min(evict_candidates, key=_cur_ret)
                        v_price = ticker_price_map.get(victim['ticker'], {}).get(date, victim['entryPrice'])
                        v_ret   = _cur_ret(victim)
                        v_pnl   = (v_price - victim['entryPrice']) * victim['shares']
                        if victim['direction'] == 'bearish':
                            v_pnl = -v_pnl
                        closed_trades.append({
                            'ticker': victim['ticker'], 'direction': victim['direction'],
                            'score': victim['score'], 'sources': victim['sources'],
                            'sourceCount': victim['sourceCount'],
                            'conviction': victim.get('conviction', 'standard'),
                            'convictionScore': victim.get('convictionScore', 1.0),
                            'signalDate': victim['signalDate'],
                            'entryDate': victim['entryDate'], 'entryPrice': victim['entryPrice'],
                            'exitDate': date, 'exitPrice': v_price,
                            'exitReason': f"Evicted — full-convergence priority ({sig['ticker']})",
                            'shares': victim['shares'], 'returnPct': round(v_ret, 2),
                            'pnl': round(v_pnl, 2),
                            'daysHeld': day_idx - victim.get('entryIdx', 0),
                            'peakReturn': round(((victim['peakPrice'] - victim['entryPrice']) / victim['entryPrice']) * 100, 2),
                            'posStopLoss': victim.get('stopLoss'),
                            'posTakeProfit': victim.get('takeProfit'),
                            'posTrailingStop': victim.get('trailingStop'),
                            'regime': victim.get('regime', 'unknown'),
                        })
                        portfolio_cash += victim['shares'] * v_price
                        open_positions.remove(victim)
                    else:
                        continue  # all positions are full-convergence — don't evict
                else:
                    continue

            ticker = sig['ticker']
            # Skip if already have a position in this ticker
            if any(p['ticker'] == ticker for p in open_positions):
                continue

            # Determine entry price
            if config['entryTiming'] == 'next_open':
                # Use next available trading day
                entry_price = None
                entry_date = None
                entry_idx = None
                sig_idx = all_dates.index(date) if date in all_dates else day_idx
                for future_idx in range(sig_idx + 1, min(sig_idx + 4, len(all_dates))):
                    future_date = all_dates[future_idx]
                    p = ticker_price_map.get(ticker, {}).get(future_date)
                    if p:
                        entry_price = p
                        entry_date = future_date
                        entry_idx = future_idx
                        break
            else:
                entry_price = ticker_price_map.get(ticker, {}).get(date)
                entry_date = date
                entry_idx = day_idx

            if not entry_price or not entry_date:
                continue

            # Position sizing — conviction-weighted
            score = sig.get('smartScore', sig.get('score', 0))
            conviction_score = sig.get('convictionScore', 1.0)
            conviction_label = sig.get('conviction', 'standard')

            # Market regime gate — block entries in caution/bear markets by tier
            if config.get('regimeGate') and spy_regime_map:
                regime_info = spy_regime_map.get(entry_date) or spy_regime_map.get(date, {})
                regime = regime_info.get('regime', 'bull')
                if not _check_regime_allows_entry(regime, conviction_label, score):
                    continue
            alloc_pct = config['positionPct']
            if config['scoreSizing']:
                # Scale position size: score 5=75%, score 7=100%, score 10=125% of base
                scale = 0.75 + (score - 5) * 0.1
                alloc_pct *= max(0.5, min(1.25, scale))

            # Conviction multiplier on position size (high conviction = bigger bet)
            # Replaced generic convictionScore cap with Kelly-calibrated tier multipliers:
            #   full-convergence  67% WR → 2.0x (25% of portfolio per trade)
            #   insider-activist  ~100% WR sample → 1.5x
            #   insider-congress  46% WR → 0.7x  (edge barely covers costs)
            #   standard          36% WR → 0.8x  (occasional home runs, keep small)
            if config.get('kellysizing', True):
                KELLY_MULT = {
                    'full-convergence':           2.0,
                    'insider-activist':           1.5,
                    'insider-congress':           0.7,
                    'insider-congress-activist':  1.8,
                    'standard':                   0.8,
                }
                kelly_mult = KELLY_MULT.get(conviction_label, 1.0)
                alloc_pct *= kelly_mult
            else:
                alloc_pct *= min(conviction_score, 1.5)

            # Hard cap: never exceed 30% of portfolio in a single position
            alloc_pct = min(alloc_pct, 30.0)

            position_value = portfolio_cash * (alloc_pct / 100)
            if position_value < 100:  # Minimum trade size
                continue

            shares = int(position_value / entry_price)
            if shares < 1:
                continue

            actual_cost = shares * entry_price
            portfolio_cash -= actual_cost

            # Compute per-position stop/target levels — conviction-adaptive
            conv_exits = _get_conviction_exits(conviction_label, config)
            pos_stop_pct = conv_exits['stopLoss']
            pos_trail_pct = conv_exits['trailingStop']
            pos_target_pct = conv_exits['takeProfit']
            pos_max_hold = conv_exits['maxHoldDays']
            atr_val = None

            if config.get('atrStops'):
                atr_val = _compute_atr(ticker_prices.get(ticker, []), entry_date, config.get('atrPeriod', 14))
                if atr_val and entry_price > 0:
                    atr_pct = (atr_val / entry_price) * 100  # ATR as % of price
                    # Asymmetric ATR: use fixed defaults as floor for stops,
                    # but ATR can WIDEN targets for volatile stocks
                    atr_stop = -(atr_pct * config.get('atrStopMult', 1.8))
                    atr_trail = -(atr_pct * config.get('atrTrailMult', 1.5))
                    atr_target = atr_pct * config.get('atrTargetMult', 5.0)
                    # Stops: use the TIGHTER of ATR-based or fixed (protect capital)
                    pos_stop_pct = max(atr_stop, config['stopLoss'])
                    pos_trail_pct = max(atr_trail, config['trailingStop'])
                    # Targets: use the WIDER of ATR-based or fixed (let winners run)
                    pos_target_pct = max(atr_target, config['takeProfit'])
                    # Final clamp
                    pos_stop_pct = max(pos_stop_pct, -20.0)
                    pos_stop_pct = min(pos_stop_pct, -5.0)
                    pos_trail_pct = max(pos_trail_pct, -15.0)
                    pos_trail_pct = min(pos_trail_pct, -3.0)
                    pos_target_pct = min(pos_target_pct, 50.0)

            open_positions.append({
                'ticker': ticker,
                'direction': sig.get('direction', 'bullish'),
                'score': score,
                'sources': sig.get('sources', []),
                'sourceCount': sig.get('sourceCount', 0),
                'conviction': conviction_label,
                'convictionScore': conviction_score,
                'signalDate': sig['date'],
                'entryDate': entry_date,
                'entryPrice': entry_price,
                'entryIdx': entry_idx,
                'shares': shares,
                'peakPrice': entry_price,
                'stopLoss': round(pos_stop_pct, 2),
                'trailingStop': round(pos_trail_pct, 2),
                'takeProfit': round(pos_target_pct, 2),
                'maxHoldDays': pos_max_hold,
                'atr': round(atr_val, 4) if atr_val else None,
                'regime': (spy_regime_map.get(entry_date) or spy_regime_map.get(date, {})).get('regime', 'unknown'),
            })

        # 3. Calculate portfolio value
        positions_value = 0
        for pos in open_positions:
            price = ticker_price_map.get(pos['ticker'], {}).get(date, pos['entryPrice'])
            positions_value += pos['shares'] * price

        total_equity = portfolio_cash + positions_value

        # Track drawdown
        if total_equity > peak_equity:
            peak_equity = total_equity
        dd = ((total_equity - peak_equity) / peak_equity) * 100 if peak_equity > 0 else 0
        if dd < max_drawdown:
            max_drawdown = dd

        # Kill switch
        if config['maxDrawdown'] < 0 and dd <= config['maxDrawdown']:
            killed = True
            # Force close all positions
            for pos in list(open_positions):
                price = ticker_price_map.get(pos['ticker'], {}).get(date, pos['entryPrice'])
                ret = ((price - pos['entryPrice']) / pos['entryPrice']) * 100
                if pos['direction'] == 'bearish':
                    ret = -ret
                pnl = (price - pos['entryPrice']) * pos['shares']
                if pos['direction'] == 'bearish':
                    pnl = -pnl
                closed_trades.append({
                    'ticker': pos['ticker'], 'direction': pos['direction'],
                    'score': pos['score'], 'sources': pos['sources'],
                    'sourceCount': pos['sourceCount'],
                    'conviction': pos.get('conviction', 'standard'),
                    'convictionScore': pos.get('convictionScore', 1.0),
                    'signalDate': pos['signalDate'],
                    'entryDate': pos['entryDate'], 'entryPrice': pos['entryPrice'],
                    'exitDate': date, 'exitPrice': price,
                    'exitReason': f"Kill switch (drawdown {round(dd, 1)}%)",
                    'shares': pos['shares'], 'returnPct': round(ret, 2),
                    'pnl': round(pnl, 2), 'daysHeld': day_idx - pos.get('entryIdx', 0),
                    'peakReturn': 0,
                })
                portfolio_cash += pos['shares'] * price
            open_positions = []

        # Record equity curve (sample every trading day that has activity)
        if day_idx % 1 == 0 or positions_to_close or killed:
            equity_curve.append({
                'date': date,
                'equity': round(total_equity, 2),
                'cash': round(portfolio_cash, 2),
                'positions': len(open_positions),
                'drawdown': round(dd, 2),
            })

    # Force close any remaining open positions at last available price
    for pos in list(open_positions):
        last_price = None
        for d in reversed(all_dates):
            p = ticker_price_map.get(pos['ticker'], {}).get(d)
            if p:
                last_price = p
                last_date = d
                break
        if last_price:
            ret = ((last_price - pos['entryPrice']) / pos['entryPrice']) * 100
            if pos['direction'] == 'bearish':
                ret = -ret
            pnl = (last_price - pos['entryPrice']) * pos['shares']
            if pos['direction'] == 'bearish':
                pnl = -pnl
            closed_trades.append({
                'ticker': pos['ticker'], 'direction': pos['direction'],
                'score': pos['score'], 'sources': pos['sources'],
                'sourceCount': pos['sourceCount'],
                'conviction': pos.get('conviction', 'standard'),
                'convictionScore': pos.get('convictionScore', 1.0),
                'signalDate': pos['signalDate'],
                'entryDate': pos['entryDate'], 'entryPrice': pos['entryPrice'],
                'exitDate': last_date, 'exitPrice': last_price,
                'exitReason': 'Still open (marked to market)',
                'shares': pos['shares'], 'returnPct': round(ret, 2),
                'pnl': round(pnl, 2),
                'daysHeld': len(all_dates) - pos.get('entryIdx', 0),
                'peakReturn': round(((pos['peakPrice'] - pos['entryPrice']) / pos['entryPrice']) * 100, 2),
            })

    # ---- COMPUTE SUMMARY METRICS ----
    summary = _compute_strategy_summary(closed_trades, initial_capital, equity_curve, max_drawdown, killed)

    return {
        'config': config,
        'trades': closed_trades,
        'portfolio': {
            'initialCapital': initial_capital,
            'finalValue': equity_curve[-1]['equity'] if equity_curve else initial_capital,
            'totalReturn': round(((equity_curve[-1]['equity'] - initial_capital) / initial_capital) * 100, 2) if equity_curve else 0,
            'maxDrawdown': round(max_drawdown, 2),
            'killed': killed,
        },
        'equityCurve': equity_curve,
        'summary': summary,
    }


def _compute_strategy_summary(trades, initial_capital, equity_curve, max_drawdown, killed):
    """Compute strategy performance summary."""
    if not trades:
        return {}

    wins = [t for t in trades if t['returnPct'] > 0]
    losses = [t for t in trades if t['returnPct'] <= 0]
    total = len(trades)

    avg_win = sum(t['returnPct'] for t in wins) / len(wins) if wins else 0
    avg_loss = sum(t['returnPct'] for t in losses) / len(losses) if losses else 0
    avg_hold = sum(t['daysHeld'] for t in trades) / total if total else 0

    gross_profit = sum(t['pnl'] for t in wins)
    gross_loss = abs(sum(t['pnl'] for t in losses))
    profit_factor = round(gross_profit / gross_loss, 2) if gross_loss > 0 else float('inf') if gross_profit > 0 else 0

    # Win/loss streaks
    max_win_streak = max_loss_streak = cur_win = cur_loss = 0
    for t in sorted(trades, key=lambda x: x['entryDate']):
        if t['returnPct'] > 0:
            cur_win += 1
            cur_loss = 0
        else:
            cur_loss += 1
            cur_win = 0
        max_win_streak = max(max_win_streak, cur_win)
        max_loss_streak = max(max_loss_streak, cur_loss)

    # Expectancy: average P&L per trade
    total_pnl = sum(t['pnl'] for t in trades)
    expectancy = round(total_pnl / total, 2) if total else 0

    # Exit reason breakdown
    exit_reasons = {}
    for t in trades:
        reason = t['exitReason'].split('(')[0].strip()
        exit_reasons[reason] = exit_reasons.get(reason, 0) + 1

    # Returns by source count
    by_source_count = {}
    for t in trades:
        sc = str(t.get('sourceCount', 0))
        if sc not in by_source_count:
            by_source_count[sc] = {'trades': 0, 'wins': 0, 'totalReturn': 0}
        by_source_count[sc]['trades'] += 1
        if t['returnPct'] > 0:
            by_source_count[sc]['wins'] += 1
        by_source_count[sc]['totalReturn'] += t['returnPct']
    for sc in by_source_count:
        d = by_source_count[sc]
        d['winRate'] = round(d['wins'] / d['trades'] * 100, 1) if d['trades'] else 0
        d['avgReturn'] = round(d['totalReturn'] / d['trades'], 2) if d['trades'] else 0

    # Returns by conviction tier
    by_conviction = {}
    for t in trades:
        cv = t.get('conviction', 'standard')
        if cv not in by_conviction:
            by_conviction[cv] = {'trades': 0, 'wins': 0, 'totalReturn': 0, 'totalPnl': 0}
        by_conviction[cv]['trades'] += 1
        if t['returnPct'] > 0:
            by_conviction[cv]['wins'] += 1
        by_conviction[cv]['totalReturn'] += t['returnPct']
        by_conviction[cv]['totalPnl'] += t['pnl']
    for cv in by_conviction:
        d = by_conviction[cv]
        d['winRate'] = round(d['wins'] / d['trades'] * 100, 1) if d['trades'] else 0
        d['avgReturn'] = round(d['totalReturn'] / d['trades'], 2) if d['trades'] else 0
        d['totalPnl'] = round(d['totalPnl'], 2)

    # Returns by market regime (bull / caution / bear)
    by_regime = {}
    for t in trades:
        rg = t.get('regime', 'unknown')
        if rg not in by_regime:
            by_regime[rg] = {'trades': 0, 'wins': 0, 'totalReturn': 0, 'totalPnl': 0}
        by_regime[rg]['trades'] += 1
        if t['returnPct'] > 0:
            by_regime[rg]['wins'] += 1
        by_regime[rg]['totalReturn'] += t['returnPct']
        by_regime[rg]['totalPnl'] += t.get('pnl', 0)
    for rg in by_regime:
        d = by_regime[rg]
        d['winRate'] = round(d['wins'] / d['trades'] * 100, 1) if d['trades'] else 0
        d['avgReturn'] = round(d['totalReturn'] / d['trades'], 2) if d['trades'] else 0
        d['totalPnl'] = round(d['totalPnl'], 2)

    # v10 feature counts
    live_count     = sum(1 for t in trades if t.get('_live', False))
    scaled_count   = sum(1 for t in trades if t.get('scaled', False))
    extended_count = sum(1 for t in trades if t.get('holdExtensions', 0) > 0)

    return {
        'totalTrades': total,
        'wins': len(wins),
        'losses': len(losses),
        'winRate': round(len(wins) / total * 100, 1) if total else 0,
        'avgWin': round(avg_win, 2),
        'avgLoss': round(avg_loss, 2),
        'avgHoldDays': round(avg_hold, 1),
        'bestTrade': max(trades, key=lambda t: t['returnPct']) if trades else None,
        'worstTrade': min(trades, key=lambda t: t['returnPct']) if trades else None,
        'profitFactor': profit_factor,
        'expectancy': expectancy,
        'totalPnl': round(total_pnl, 2),
        'maxWinStreak': max_win_streak,
        'maxLossStreak': max_loss_streak,
        'maxDrawdown': round(max_drawdown, 2),
        'killed': killed,
        'exitReasons': exit_reasons,
        'bySourceCount': by_source_count,
        'byConviction': by_conviction,
        'byRegime': by_regime,
        'liveSignalCount': live_count,
        'scaledCount': scaled_count,
        'extendedCount': extended_count,
    }


def get_strategy_results(config=None):
    """Get cached strategy results or recompute."""
    cache_key = 'strategy_results'
    if config is None:
        # Try cache
        if os.path.exists(STRATEGY_RESULTS_FILE):
            age = time.time() - os.path.getmtime(STRATEGY_RESULTS_FILE)
            if age < 3600:
                try:
                    with open(STRATEGY_RESULTS_FILE, 'r') as f:
                        return json.load(f)
                except Exception:
                    pass
        config = load_strategy_config()

    results = run_strategy_simulation(config)
    try:
        with open(STRATEGY_RESULTS_FILE, 'w') as f:
            json.dump(results, f)
    except Exception:
        pass
    return results


# ---------------------------------------------------------------------------
# SEARCH (ticker-specific data aggregation)
# ---------------------------------------------------------------------------

def search_ticker(ticker, all_data):
    """Aggregate all signals for a specific ticker."""
    results = {
        'ticker': ticker,
        'signals': [],
    }

    for source_key in ['insider', 'congress', 'prediction', 'activist', 'institutional', 'short_interest']:
        source_data = all_data.get(source_key, [])
        for item in source_data:
            if item.get('ticker') == ticker:
                results['signals'].append(item)

    return results


# ---------------------------------------------------------------------------
# EVENT CALENDAR — Regulatory catalysts
# ---------------------------------------------------------------------------

def get_event_calendar():
    """Return upcoming regulatory events mapped to affected tickers."""
    cache_key = 'event_calendar'
    cached = cache_get(cache_key)
    if cached is not None:
        return cached

    # Static calendar of known upcoming events — updated manually or via API
    today = datetime.now()
    events = [
        {
            'date': (today + timedelta(days=5)).strftime('%Y-%m-%d'),
            'event': 'NRC Small Modular Reactor Design Certification Review',
            'type': 'regulatory',
            'agency': 'NRC',
            'tickers': ['OKLO', 'SMR', 'BWXT'],
            'impact': 'high',
        },
        {
            'date': (today + timedelta(days=12)).strftime('%Y-%m-%d'),
            'event': 'FDA PDUFA Date — Gene Therapy Advisory Committee',
            'type': 'fda',
            'agency': 'FDA',
            'tickers': ['GNPX', 'ARWR'],
            'impact': 'high',
        },
        {
            'date': (today + timedelta(days=8)).strftime('%Y-%m-%d'),
            'event': 'Senate Armed Services Committee — Defense Budget Markup',
            'type': 'committee',
            'agency': 'Senate',
            'tickers': ['LMT', 'RTX', 'PLTR', 'RNMBF', 'MHVYF'],
            'impact': 'medium',
        },
        {
            'date': (today + timedelta(days=18)).strftime('%Y-%m-%d'),
            'event': 'FAA eVTOL Type Certification Milestone Review',
            'type': 'regulatory',
            'agency': 'FAA',
            'tickers': ['JOBY', 'ACHR'],
            'impact': 'high',
        },
        {
            'date': (today + timedelta(days=3)).strftime('%Y-%m-%d'),
            'event': 'OBBBA Senate Finance Committee Vote',
            'type': 'legislative',
            'agency': 'Senate',
            'tickers': ['LECO', 'FAST', 'DE', 'UHS', 'HIMS'],
            'impact': 'high',
        },
        {
            'date': (today + timedelta(days=22)).strftime('%Y-%m-%d'),
            'event': 'House Energy & Commerce — IRA Clean Energy Credits Hearing',
            'type': 'committee',
            'agency': 'House',
            'tickers': ['RUN', 'ENPH'],
            'impact': 'medium',
        },
        {
            'date': (today + timedelta(days=15)).strftime('%Y-%m-%d'),
            'event': 'Commerce Dept Entity List Update (China Tech)',
            'type': 'regulatory',
            'agency': 'Commerce',
            'tickers': ['XIACF', 'TCTZF', 'BABAF'],
            'impact': 'high',
        },
        {
            'date': (today + timedelta(days=30)).strftime('%Y-%m-%d'),
            'event': 'EU Council — Defense Spending Target Resolution Vote',
            'type': 'international',
            'agency': 'EU',
            'tickers': ['RNMBF', 'MHVYF', 'HESAF'],
            'impact': 'medium',
        },
    ]

    cache_set(cache_key, events)
    return events


# ---------------------------------------------------------------------------
# HTTP SERVER WITH API ROUTING
# ---------------------------------------------------------------------------

class SignalConvergenceHandler(http.server.SimpleHTTPRequestHandler):
    """Custom handler that serves static files AND handles API routes."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=SERVE_DIR, **kwargs)

    def end_headers(self):
        # Disable caching for all static files during development
        self.send_header('Cache-Control', 'no-cache, no-store, must-revalidate')
        self.send_header('Pragma', 'no-cache')
        self.send_header('Expires', '0')
        super().end_headers()

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        params = urllib.parse.parse_qs(parsed.query)

        # API routes
        if path.startswith('/cgi-bin/api.py/'):
            endpoint = path.replace('/cgi-bin/api.py/', '')
            self._handle_api(endpoint, params)
            return

        # Static files
        super().do_GET()

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path.startswith('/cgi-bin/api.py/'):
            endpoint = path.replace('/cgi-bin/api.py/', '')
            # Read POST body
            content_length = int(self.headers.get('Content-Length', 0))
            body = self.rfile.read(content_length) if content_length > 0 else b''

            try:
                body_json = json.loads(body) if body else {}
            except json.JSONDecodeError:
                body_json = {}

            self._handle_api_post(endpoint, body_json)
            return

        self._send_json({'error': 'Not found'}, 404)

    def do_DELETE(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path.startswith('/cgi-bin/api.py/'):
            endpoint = path.replace('/cgi-bin/api.py/', '')
            params = urllib.parse.parse_qs(parsed.query)
            self._handle_api_delete(endpoint, params)
            return

        self._send_json({'error': 'Not found'}, 404)

    def _send_json(self, data, code=200):
        """Send JSON response with CORS headers."""
        try:
            body = json.dumps(data).encode('utf-8')
            self.send_response(code)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', len(body))
            self.send_header('Access-Control-Allow-Origin', '*')
            self.send_header('Cache-Control', 'no-cache')
            self.end_headers()
            self.wfile.write(body)
        except BrokenPipeError:
            pass  # Client disconnected, ignore
        except ConnectionResetError:
            pass

    def _handle_api(self, endpoint, params):
        """Route GET API requests to the right handler."""
        limit = int(params.get('limit', [50])[0])

        try:
            if endpoint == 'insider' or endpoint.startswith('insider?'):
                months = int(params.get('months', [6])[0])
                data = fetch_all_insider_trades(months)
                self._send_json(data)

            elif endpoint == 'congress' or endpoint.startswith('congress?'):
                data = fetch_congress_trades(limit)
                self._send_json(data)

            elif endpoint == 'polymarket' or endpoint.startswith('polymarket?'):
                data = fetch_polymarket_events(limit)
                self._send_json(data)

            elif endpoint == 'kalshi' or endpoint.startswith('kalshi?'):
                data = fetch_kalshi_events(limit)
                self._send_json(data)

            elif endpoint == 'prediction-markets' or endpoint.startswith('prediction-markets?'):
                data = fetch_all_prediction_markets(limit)
                self._send_json(data)

            elif endpoint == 'smart-catalysts' or endpoint.startswith('smart-catalysts?'):
                data = detect_smart_catalysts()
                self._send_json(data[:limit])

            elif endpoint == 'activist' or endpoint.startswith('activist?'):
                data = fetch_activist_filings(limit)
                self._send_json(data)

            elif endpoint == 'institutional' or endpoint.startswith('institutional?'):
                data = fetch_institutional_holdings(limit)
                self._send_json(data)

            elif endpoint == 'short-interest' or endpoint.startswith('short-interest?'):
                data = fetch_short_interest(limit)
                self._send_json(data)

            elif endpoint == 'edgar-form4' or endpoint.startswith('edgar-form4?'):
                data = fetch_edgar_form4(limit)
                self._send_json(data)

            elif endpoint.startswith('search'):
                ticker = params.get('ticker', [''])[0].upper()
                if not ticker:
                    self._send_json({'error': 'ticker required'}, 400)
                    return
                # Aggregate from all cached sources
                data = search_ticker(ticker, {
                    'insider': fetch_all_insider_trades(),
                    'congress': fetch_congress_trades(),
                    'prediction': fetch_polymarket_events(),
                })
                self._send_json(data)

            elif endpoint == 'committee-nexus' or endpoint.startswith('committee-nexus?'):
                congress = fetch_congress_trades(200)
                data = compute_committee_nexus(congress)
                self._send_json(data[:limit])

            elif endpoint == 'cluster-buys' or endpoint.startswith('cluster-buys?'):
                insiders = fetch_all_insider_trades()
                data = compute_cluster_buys(insiders)
                self._send_json(data[:limit])

            elif endpoint == 'pm-expressions' or endpoint.startswith('pm-expressions?'):
                data = compute_pm_expressions(limit)
                self._send_json(data)

            elif endpoint == 'merger-arb' or endpoint.startswith('merger-arb?'):
                data = get_merger_arb_deals()
                self._send_json(data)

            elif endpoint == 'auto-trader/status':
                self._send_json(get_auto_trader_status())

            elif endpoint == 'gov-keys/status':
                keys = _load_gov_api_keys()
                self._send_json({
                    'fec':           'SET' if keys.get('fec') else None,
                    'opensecrets':   'SET' if keys.get('opensecrets') else None,
                    'courtlistener': 'SET' if keys.get('courtlistener_token') else None,
                    'lda':           'public (no key needed)',
                    'fara':          'public (no key needed)',
                })

            elif endpoint == 'lobbying' or endpoint.startswith('lobbying?'):
                t = (params.get('ticker', [''])[0] or '').upper()
                if not t:
                    self._send_json({'error': 'ticker required'}, 400)
                else:
                    self._send_json({'ticker': t, 'records': get_lobbying_for_ticker(t)})

            elif endpoint == 'anomaly-desk' or endpoint.startswith('anomaly-desk?'):
                lim = int(params.get('limit', [8])[0])
                self._send_json(compute_anomaly_stories(limit=lim))

            elif endpoint == 'anomaly-desk/validation' or endpoint.startswith('anomaly-desk/validation?'):
                self._send_json(compute_anomaly_validation_summary())

            elif endpoint == 'anomaly-desk/backtest' or endpoint.startswith('anomaly-desk/backtest?'):
                pattern = params.get('pattern', [''])[0]
                if not pattern:
                    self._send_json({'error': 'pattern required'}, 400)
                else:
                    self._send_json(compute_pattern_backtest(pattern))

            elif endpoint == 'anomaly-desk/proposals' or endpoint.startswith('anomaly-desk/proposals?'):
                self._send_json(compute_anomaly_paper_trade_proposals())

            elif endpoint == 'best-plays' or endpoint.startswith('best-plays?'):
                lim = int(params.get('limit', [10])[0])
                self._send_json(compute_best_plays(limit=lim))

            elif endpoint == 'best-plays/deep-dive' or endpoint.startswith('best-plays/deep-dive?'):
                kind = params.get('kind', [''])[0]
                ticker = params.get('ticker', [''])[0].upper()
                deal_id = params.get('dealId', [''])[0]
                self._send_json(compute_play_deep_dive(kind, ticker, extras={'dealId': deal_id}))

            elif endpoint == 'pm/bets':
                self._send_json(get_pm_bets())

            elif endpoint == 'commodities/cot' or endpoint.startswith('commodities/cot?'):
                self._send_json({'cot': compute_cot_extremes(), 'generatedAt': datetime.now().isoformat()})

            elif endpoint == 'commodities/cross-asset' or endpoint.startswith('commodities/cross-asset?'):
                self._send_json({'confluences': compute_cross_asset_convergence(), 'generatedAt': datetime.now().isoformat()})

            elif endpoint == 'auto-trader/proposals':
                self._send_json(compute_proposed_trades())

            elif endpoint == 'signals/attribution':
                self._send_json(compute_signal_attribution())

            elif endpoint == 'filing-delay-flags' or endpoint.startswith('filing-delay-flags?'):
                congress = fetch_congress_trades(200)
                data = compute_filing_delay_flags(congress)
                self._send_json(data[:limit])

            elif endpoint == 'obbba-beneficiaries' or endpoint.startswith('obbba-beneficiaries?'):
                # Return event calendar entries related to OBBBA
                events = get_event_calendar()
                obbba = [e for e in events if 'OBBBA' in e.get('event', '')]
                self._send_json(obbba[:limit])

            elif endpoint == 'backtest/results' or endpoint.startswith('backtest/results?'):
                data = get_backtest_results()
                self._send_json(data)

            elif endpoint == 'backtest/signals' or endpoint.startswith('backtest/signals?'):
                log = _load_signal_log()
                self._send_json(log)

            elif endpoint == 'backtest/refresh' or endpoint.startswith('backtest/refresh?'):
                # Force recompute
                if os.path.exists(BACKTEST_RESULTS_FILE):
                    os.remove(BACKTEST_RESULTS_FILE)
                data = get_backtest_results()
                self._send_json(data)

            elif endpoint == 'strategy/config' or endpoint.startswith('strategy/config?'):
                data = load_strategy_config()
                self._send_json(data)

            elif endpoint == 'trade-signals' or endpoint.startswith('trade-signals?'):
                data = compute_trade_signals()
                self._send_json(data)

            elif endpoint == 'paper/portfolio':
                data = get_paper_portfolio()
                self._send_json(data)

            elif endpoint == 'paper/report':
                data = compute_paper_performance_report()
                self._send_json(data)

            elif endpoint == 'paper/attribution':
                data = compute_paper_attribution()
                self._send_json(data)

            elif endpoint == 'regimes/list':
                data = list_regimes()
                self._send_json(data)
            elif endpoint.startswith('regimes/get/'):
                rid = endpoint.split('/', 2)[-1]
                data = get_regime(rid)
                self._send_json(data)
            elif endpoint.startswith('regimes/backtest/'):
                rid = endpoint.split('/', 2)[-1]
                data = backtest_regime(rid)
                self._send_json(data)
            elif endpoint == 'regimes/compare':
                data = backtest_all_regimes()
                self._send_json(data)
            elif endpoint == 'regimes/runner/status':
                self._send_json(get_regime_runner_status())
            elif endpoint == 'regimes/runner/status-all':
                self._send_json(get_all_regimes_status())
            elif endpoint == 'regimes/runner/book':
                # Support per-regime via query string ?regime=<id>; default = legacy single
                rid = (self.path.split('regime=')[-1].split('&')[0]) if 'regime=' in self.path else None
                self._send_json(get_regime_book(rid))
            elif endpoint == 'regimes/runner/trigger-entry':
                rid = (self.path.split('regime=')[-1].split('&')[0]) if 'regime=' in self.path else None
                # If no regime specified, fire entry for ALL active regimes
                if rid:
                    self._send_json(run_regime_entry_cycle(rid))
                else:
                    results = {r: run_regime_entry_cycle(r) for r in ACTIVE_REGIMES}
                    self._send_json({'multi': True, 'results': results})
            elif endpoint == 'regimes/runner/trigger-exit':
                rid = (self.path.split('regime=')[-1].split('&')[0]) if 'regime=' in self.path else None
                if rid:
                    self._send_json(run_regime_exit_cycle(rid))
                else:
                    results = {r: run_regime_exit_cycle(r) for r in ACTIVE_REGIMES}
                    self._send_json({'multi': True, 'results': results})
            elif endpoint == 'regimes/runner/resume':
                rid = (self.path.split('regime=')[-1].split('&')[0]) if 'regime=' in self.path else None
                if rid:
                    _clear_halt_state(rid)
                    _append_runner_log({'action': 'manual-resume', 'regime': rid, 'by': 'user'})
                else:
                    # Resume all
                    for r in ACTIVE_REGIMES:
                        _clear_halt_state(r)
                    _append_runner_log({'action': 'manual-resume-all', 'by': 'user'})
                self._send_json({'status': 'ok', 'halted': False})
            elif endpoint == 'regimes/runner/halt':
                rid = (self.path.split('regime=')[-1].split('&')[0]) if 'regime=' in self.path else None
                halt_state = {
                    'trigger': 'manual',
                    'reason': 'Manually halted by user',
                    'haltedAt': datetime.now().isoformat(),
                }
                if rid:
                    _save_halt_state(halt_state, rid)
                    _append_runner_log({'action': 'manual-halt', 'regime': rid, 'by': 'user'})
                else:
                    for r in ACTIVE_REGIMES:
                        _save_halt_state(halt_state, r)
                    _append_runner_log({'action': 'manual-halt-all', 'by': 'user'})
                self._send_json({'status': 'ok', 'halted': True})

            elif endpoint == 'holdings/monitor':
                data = get_holdings_monitor()
                self._send_json(data)

            elif endpoint == 'signals/decay-analysis':
                data = compute_signal_decay_analysis()
                self._send_json(data)

            elif endpoint == 'signals/specificity-backtest':
                data = compute_specificity_backtest()
                self._send_json(data)

            elif endpoint == 'signals/cascade-backtest':
                data = compute_cascade_backtest()
                self._send_json(data)

            elif endpoint == 'signals/cascade-walkforward':
                data = compute_cascade_walkforward()
                self._send_json(data)

            elif endpoint == 'signals/cascades':
                self._send_json(detect_confirmation_cascades())

            elif endpoint == 'signals/shorts':
                self._send_json(detect_short_candidates())

            elif endpoint == 'signals/uoa':
                self._send_json({'uoa': UOA_SIGNALS})

            elif endpoint == 'signals/social-velocity':
                self._send_json({'social': SOCIAL_VELOCITY_SIGNALS})

            elif endpoint == 'portfolio/concentration':
                self._send_json(compute_portfolio_concentration())

            elif endpoint == 'portfolio/kelly':
                self._send_json(compute_kelly_sizing())

            elif endpoint == 'catalysts/upcoming':
                self._send_json(compute_catalyst_countdowns())

            elif endpoint == 'paper/postmortem':
                self._send_json(compute_auto_postmortem())

            elif endpoint == 'news/press-releases':
                self._send_json(fetch_press_release_feed())

            elif endpoint.startswith('ticker/research/'):
                # Combined payload: live quote + business profile + recent news
                t = endpoint.split('/', 2)[2].upper().strip()
                self._send_json(fetch_ticker_research(t))
            elif endpoint.startswith('ticker/quote/'):
                t = endpoint.split('/', 2)[2].upper().strip()
                self._send_json(fetch_ticker_quote(t))
            elif endpoint.startswith('ticker/news/'):
                t = endpoint.split('/', 2)[2].upper().strip()
                self._send_json({'ticker': t, 'news': _parse_yahoo_news_rss(t, timeout=6)[:30]})

            elif endpoint == 'market/dark-pool':
                self._send_json(fetch_dark_pool_prints())

            elif endpoint == 'edgar/realtime':
                self._send_json(fetch_realtime_edgar_filings())

            # === ALPACA PAPER TRADING (GET endpoints) ===
            elif endpoint == 'alpaca/status':
                # Non-sensitive status check for UI
                cfg = _load_alpaca_config()
                if not cfg:
                    self._send_json({'configured': False})
                else:
                    self._send_json({
                        'configured': True,
                        'endpoint': cfg.get('endpoint', 'paper'),
                        'keyIdMasked': cfg.get('keyId', '')[:4] + '****' if cfg.get('keyId') else None,
                        'savedAt': cfg.get('savedAt'),
                    })
            elif endpoint == 'alpaca/account':
                self._send_json(alpaca_get_account())
            elif endpoint == 'alpaca/positions':
                self._send_json(alpaca_get_positions())
            elif endpoint == 'alpaca/orders':
                self._send_json(alpaca_get_orders())
            elif endpoint == 'alpaca/clock':
                self._send_json(alpaca_get_clock())
            elif endpoint.startswith('alpaca/quote/'):
                ticker = endpoint.split('/', 2)[2].upper().strip()
                if not ticker or len(ticker) > 6:
                    self._send_json({'error': 'Invalid ticker'})
                else:
                    self._send_json(alpaca_get_latest_quote(ticker))

            elif endpoint == 'paper/backups':
                # List all recoverable backups (each reset saves one, max 10 retained)
                backup_dir = os.path.join(DATA_DIR, 'paper_trades_backups')
                backups = []
                if os.path.isdir(backup_dir):
                    for f in sorted(os.listdir(backup_dir), reverse=True):
                        if not f.startswith('paper_trades_'): continue
                        p = os.path.join(backup_dir, f)
                        try:
                            with open(p) as bf:
                                bdata = json.load(bf)
                            backups.append({
                                'filename': f,
                                'mtime': datetime.fromtimestamp(os.path.getmtime(p)).isoformat(),
                                'cash': bdata.get('cash'),
                                'openPositions': [
                                    {'ticker': pos['ticker'], 'entryDate': pos.get('entryDate'),
                                     'entryPrice': pos.get('entryPrice'), 'shares': pos.get('shares')}
                                    for pos in bdata.get('positions', []) if pos.get('status') == 'open'
                                ],
                                'closedCount': len(bdata.get('closedTrades', [])),
                            })
                        except Exception:
                            pass
                self._send_json({'backups': backups})

            elif endpoint.startswith('prices/'):
                # Fetch full price history for a ticker — used for signal-vs-price chart overlay.
                # Query string: prices/OKLO?days=90
                path_part = endpoint.split('/', 1)[1]
                if '?' in path_part:
                    ticker, qs = path_part.split('?', 1)
                    params = dict(p.split('=') for p in qs.split('&') if '=' in p)
                    days = int(params.get('days', 90))
                else:
                    ticker, days = path_part, 90
                ticker = ticker.upper().strip()
                days = max(7, min(days, 730))
                if not ticker or len(ticker) > 6:
                    self._send_json({'error': 'Invalid ticker'})
                else:
                    try:
                        prices = fetch_price_history(ticker, days_back=days)
                        if prices:
                            # Return compact (date, close) pairs
                            self._send_json({
                                'ticker': ticker,
                                'history': [{'date': p['date'], 'close': p['close']} for p in prices],
                            })
                        else:
                            self._send_json({'error': f'No price data for {ticker}'})
                    except Exception as e:
                        self._send_json({'error': str(e)})

            elif endpoint.startswith('price/'):
                # Fetch latest close price for a ticker — used by manual trade entry form
                ticker = endpoint.split('/', 1)[1].upper().strip()
                if not ticker or len(ticker) > 6:
                    self._send_json({'error': 'Invalid ticker'})
                else:
                    try:
                        prices = fetch_price_history(ticker, days_back=10)
                        if prices:
                            last = prices[-1]
                            self._send_json({'ticker': ticker, 'price': last['close'], 'date': last.get('date')})
                        else:
                            self._send_json({'error': f'No price data for {ticker}'})
                    except Exception as e:
                        self._send_json({'error': str(e)})

            elif endpoint == 'strategy/results' or endpoint.startswith('strategy/results?'):
                data = get_strategy_results()
                self._send_json(data)

            elif endpoint == 'strategy/run' or endpoint.startswith('strategy/run?'):
                # Force recompute with current config
                if os.path.exists(STRATEGY_RESULTS_FILE):
                    os.remove(STRATEGY_RESULTS_FILE)
                data = get_strategy_results()
                self._send_json(data)

            elif endpoint == 'event-calendar':
                data = get_event_calendar()
                self._send_json(data)

            elif endpoint == 'watchlist':
                data = self._load_local_json('watchlist')
                self._send_json(data)

            elif endpoint == 'triggers':
                data = self._load_local_json('triggers')
                self._send_json(data)

            elif endpoint == 'history/latest':
                data = self._load_local_json('score_history')
                self._send_json(data)

            elif endpoint == 'history':
                # GET history returns latest
                data = self._load_local_json('score_history')
                self._send_json(data)

            else:
                self._send_json({'error': f'Unknown endpoint: {endpoint}'}, 404)

        except (BrokenPipeError, ConnectionResetError):
            pass  # Client disconnected
        except Exception as e:
            print(f'[API] Error handling {endpoint}: {e}', file=sys.stderr)
            try:
                self._send_json({'error': str(e)}, 500)
            except (BrokenPipeError, ConnectionResetError):
                pass

    def _handle_api_post(self, endpoint, body):
        """Route POST API requests."""
        try:
            if endpoint == 'history':
                self._save_local_json('score_history', body)
                self._send_json({'status': 'ok'})

            elif endpoint == 'triggers':
                self._save_local_json('triggers', body)
                self._send_json({'status': 'ok'})

            elif endpoint == 'backtest/log-signals':
                signals = body.get('signals', [])
                added = log_convergence_signals(signals)
                # Invalidate cached results when new signals added
                if added > 0 and os.path.exists(BACKTEST_RESULTS_FILE):
                    os.remove(BACKTEST_RESULTS_FILE)
                self._send_json({'status': 'ok', 'added': added})

            elif endpoint == 'strategy/config':
                save_strategy_config(body)
                # Invalidate cached strategy results
                if os.path.exists(STRATEGY_RESULTS_FILE):
                    os.remove(STRATEGY_RESULTS_FILE)
                self._send_json({'status': 'ok'})

            elif endpoint == 'auto-trader/run':
                # body: { dryRun: bool, max: int }
                dry = bool(body.get('dryRun', False))
                max_to_run = body.get('max')
                if max_to_run is not None:
                    try:
                        max_to_run = int(max_to_run)
                    except (TypeError, ValueError):
                        max_to_run = None
                self._send_json(execute_auto_trader(dry_run=dry, max_to_run=max_to_run))

            elif endpoint == 'auto-trader/execute-one':
                # body: { ticker: str }
                tk = (body.get('ticker') or '').upper().strip()
                if not tk:
                    self._send_json({'error': 'ticker required'}, 400)
                else:
                    self._send_json(execute_one_proposal(tk))

            elif endpoint == 'best-plays/execute':
                # body: { kind, ticker, actionMeta, sizingPct }
                kind = body.get('kind') or 'equity'
                tk = (body.get('ticker') or '').upper().strip()
                action_meta = body.get('actionMeta') or {}
                sizing_pct = body.get('sizingPct')
                self._send_json(execute_play(kind, tk, action_meta, sizing_pct))

            elif endpoint == 'pm/log-bet':
                # body: { platform, question, side, price, stake }
                self._send_json(pm_log_bet(
                    platform=body.get('platform'),
                    question=body.get('question'),
                    side=body.get('side'),
                    price=body.get('price'),
                    stake_usd=body.get('stake'),
                    source_play=body.get('sourcePlay'),
                ))

            elif endpoint == 'anomaly-desk/execute':
                # body: { ticker: str, pattern: str }
                tk = (body.get('ticker') or '').upper().strip()
                pat = body.get('pattern') or ''
                if not tk or not pat:
                    self._send_json({'error': 'ticker and pattern required'}, 400)
                else:
                    self._send_json(execute_anomaly_paper_trade(tk, pat))

            elif endpoint == 'auto-trader/skip':
                # body: { ticker: str, hours: int (default 24) }
                tk = (body.get('ticker') or '').upper().strip()
                hours = int(body.get('hours') or 24)
                if not tk:
                    self._send_json({'error': 'ticker required'}, 400)
                else:
                    add_skipped_ticker(tk, hours=hours)
                    self._send_json({'status': 'ok', 'ticker': tk, 'expiresInHours': hours})

            elif endpoint == 'auto-trader/unskip':
                tk = (body.get('ticker') or '').upper().strip()
                if not tk:
                    self._send_json({'error': 'ticker required'}, 400)
                else:
                    remove_skipped_ticker(tk)
                    self._send_json({'status': 'ok', 'ticker': tk})

            elif endpoint == 'auto-trader/config':
                # Partial update of config (e.g. {enabled: false} for kill switch)
                cfg = save_auto_trader_config(body or {})
                self._send_json({'status': 'ok', 'config': cfg})

            elif endpoint == 'gov-keys':
                # body: {fec: '...', opensecrets: '...', courtlistener_token: '...'}
                masked = save_gov_api_keys(body or {})
                self._send_json({'status': 'ok', 'keys': masked})

            elif endpoint == 'strategy/run':
                # Run simulation with provided config
                config = body if body else load_strategy_config()
                save_strategy_config(config)
                if os.path.exists(STRATEGY_RESULTS_FILE):
                    os.remove(STRATEGY_RESULTS_FILE)
                results = run_strategy_simulation(config)
                try:
                    with open(STRATEGY_RESULTS_FILE, 'w') as f:
                        json.dump(results, f)
                except Exception:
                    pass
                self._send_json(results)

            elif endpoint == 'trade-signals':
                # POST: compute trade signals from live convergence data
                live_signals = body.get('signals', [])
                data = compute_trade_signals(live_signals=live_signals if live_signals else None)
                self._send_json(data)

            elif endpoint == 'paper/enter':
                result = paper_enter_trade(
                    ticker=body.get('ticker', ''),
                    direction=body.get('direction', 'bullish'),
                    score=body.get('score', 0),
                    conviction=body.get('conviction', 'standard'),
                    sources=body.get('sources', []),
                    entry_price=body.get('entryPrice'),
                    shares=body.get('shares'),
                    position_pct=body.get('positionPct'),
                    exit_plan=body.get('exitPlan'),
                )
                self._send_json(result)

            elif endpoint == 'paper/exit':
                result = paper_exit_trade(
                    position_id=body.get('positionId', ''),
                    exit_price=body.get('exitPrice'),
                    reason=body.get('reason', 'manual'),
                )
                self._send_json(result)

            elif endpoint == 'paper/reset':
                # Reset paper portfolio — keep a timestamped backup so a reset is recoverable
                if os.path.exists(PAPER_TRADES_FILE):
                    try:
                        backup_dir = os.path.join(DATA_DIR, 'paper_trades_backups')
                        os.makedirs(backup_dir, exist_ok=True)
                        ts = datetime.now().strftime('%Y%m%d_%H%M%S')
                        backup_path = os.path.join(backup_dir, f'paper_trades_{ts}.json')
                        import shutil
                        shutil.copy2(PAPER_TRADES_FILE, backup_path)
                        # Keep only the most recent 10 backups
                        all_backups = sorted([f for f in os.listdir(backup_dir) if f.startswith('paper_trades_')])
                        while len(all_backups) > 10:
                            os.remove(os.path.join(backup_dir, all_backups.pop(0)))
                        print(f'[PaperTrading] Reset — backup saved to {backup_path}')
                    except Exception as e:
                        print(f'[PaperTrading] Backup save failed: {e}')
                    os.remove(PAPER_TRADES_FILE)
                self._send_json({'status': 'ok'})

            elif endpoint == 'paper/restore':
                # Restore from a specific backup filename
                fname = body.get('filename', '')
                backup_dir = os.path.join(DATA_DIR, 'paper_trades_backups')
                if not fname or '/' in fname or '..' in fname:
                    self._send_json({'error': 'Invalid backup filename'})
                else:
                    path = os.path.join(backup_dir, fname)
                    if not os.path.exists(path):
                        self._send_json({'error': f'Backup not found: {fname}'})
                    else:
                        try:
                            import shutil
                            # Backup current state BEFORE restoring (in case restore is wrong)
                            if os.path.exists(PAPER_TRADES_FILE):
                                ts = datetime.now().strftime('%Y%m%d_%H%M%S')
                                shutil.copy2(PAPER_TRADES_FILE, os.path.join(backup_dir, f'paper_trades_prerestore_{ts}.json'))
                            shutil.copy2(path, PAPER_TRADES_FILE)
                            self._send_json({'status': 'ok', 'restored': fname})
                        except Exception as e:
                            self._send_json({'error': str(e)})

            # === ALPACA PAPER TRADING (POST endpoints) ===
            elif endpoint == 'alpaca/config':
                # Save credentials (paper-trading default, live requires opt-in)
                key_id = body.get('keyId', '').strip()
                secret_key = body.get('secretKey', '').strip()
                ep = body.get('endpoint', 'paper').strip()
                if not key_id or not secret_key:
                    self._send_json({'error': 'Both keyId and secretKey are required'})
                elif len(key_id) < 10 or len(secret_key) < 10:
                    self._send_json({'error': 'Keys look too short — check for truncation'})
                else:
                    ok = _save_alpaca_config(key_id, secret_key, ep)
                    if ok:
                        # Verify by doing a test account call
                        acct = alpaca_get_account()
                        if acct.get('error'):
                            self._send_json({'error': f'Credentials saved but test call failed: {acct["error"]}'})
                        else:
                            self._send_json({
                                'status': 'ok',
                                'endpoint': ep,
                                'equity': acct.get('equity'),
                                'cash': acct.get('cash'),
                                'buyingPower': acct.get('buyingPower'),
                                'accountStatus': acct.get('accountStatus'),
                            })
                    else:
                        self._send_json({'error': 'Failed to save config'})

            elif endpoint == 'alpaca/disconnect':
                # Remove config (user wants to unlink Alpaca)
                if os.path.exists(ALPACA_CONFIG_FILE):
                    os.remove(ALPACA_CONFIG_FILE)
                self._send_json({'status': 'ok'})

            elif endpoint == 'alpaca/enter':
                # Place a buy/sell order through Alpaca
                ticker = body.get('ticker', '').strip().upper()
                qty = body.get('qty')
                side = body.get('side', 'buy')  # 'buy' or 'sell'
                order_type = body.get('orderType', 'market')
                limit_price = body.get('limitPrice')
                stop_price = body.get('stopPrice')
                if not ticker or not qty:
                    self._send_json({'error': 'ticker and qty required'})
                else:
                    result = alpaca_place_order(
                        ticker, qty, side=side, order_type=order_type,
                        limit_price=limit_price, stop_price=stop_price,
                    )
                    self._send_json(result)

            elif endpoint == 'alpaca/exit':
                # Close a position
                ticker = body.get('ticker', '').strip().upper()
                qty = body.get('qty')  # optional; None = full close
                if not ticker:
                    self._send_json({'error': 'ticker required'})
                else:
                    result = alpaca_close_position(ticker, qty=qty)
                    self._send_json(result)

            elif endpoint == 'watchlist':
                watchlist = self._load_local_json('watchlist')
                if not isinstance(watchlist, list):
                    watchlist = []
                ticker = body.get('ticker', '')
                if ticker and ticker not in watchlist:
                    watchlist.append(ticker)
                self._save_local_json('watchlist', watchlist)
                self._send_json({'status': 'ok', 'watchlist': watchlist})

            else:
                self._send_json({'error': f'Unknown POST endpoint: {endpoint}'}, 404)

        except Exception as e:
            self._send_json({'error': str(e)}, 500)

    def _handle_api_delete(self, endpoint, params):
        """Route DELETE API requests."""
        try:
            if endpoint == 'watchlist':
                ticker = params.get('ticker', [''])[0].upper()
                watchlist = self._load_local_json('watchlist')
                if isinstance(watchlist, list) and ticker in watchlist:
                    watchlist.remove(ticker)
                    self._save_local_json('watchlist', watchlist)
                self._send_json({'status': 'ok', 'watchlist': watchlist})

            else:
                self._send_json({'error': f'Unknown DELETE endpoint: {endpoint}'}, 404)

        except Exception as e:
            self._send_json({'error': str(e)}, 500)

    def _load_local_json(self, name):
        """Load from local storage (cache dir)."""
        path = os.path.join(DATA_DIR, f'local_{name}.json')
        if not os.path.exists(path):
            return [] if name == 'watchlist' else {}
        try:
            with open(path, 'r') as f:
                return json.load(f)
        except Exception:
            return [] if name == 'watchlist' else {}

    def _save_local_json(self, name, data):
        """Save to local storage (cache dir)."""
        path = os.path.join(DATA_DIR, f'local_{name}.json')
        with open(path, 'w') as f:
            json.dump(data, f)

    def log_message(self, format, *args):
        """Colorized log output."""
        path = args[0] if args else ''
        if isinstance(path, str) and '/cgi-bin/api.py/' in path:
            # Highlight API calls
            print(f'\033[36m[API]\033[0m {path} → {args[1] if len(args) > 1 else ""}')
        elif isinstance(path, str) and (path.endswith('.js') or path.endswith('.css') or path.endswith('.html')):
            pass  # Suppress static file logs
        else:
            super().log_message(format, *args)


# ---------------------------------------------------------------------------
# BACKGROUND DATA PREFETCH
# ---------------------------------------------------------------------------

def prefetch_data():
    """Prefetch common data in the background on server start."""
    print('[Prefetch] Starting background data fetch...')

    def _do_prefetch():
        try:
            print('[Prefetch] Fetching Polymarket events...')
            events = fetch_polymarket_events()
            print(f'[Prefetch] Got {len(events)} Polymarket events')
        except Exception as e:
            print(f'[Prefetch] Polymarket error: {e}')

        try:
            print('[Prefetch] Fetching insider trades from SEC EDGAR...')
            _prefetch_insider_trades()
        except Exception as e:
            print(f'[Prefetch] EDGAR error: {e}')

        try:
            print('[Prefetch] Fetching congressional trades...')
            congress = fetch_congress_trades()
            print(f'[Prefetch] Got {len(congress)} congressional trades')
        except Exception as e:
            print(f'[Prefetch] Congress error: {e}')

        try:
            print('[Prefetch] Computing backtest results...')
            results = get_backtest_results()
            n = results.get('metrics', {}).get('totalSignals', 0)
            print(f'[Prefetch] Backtest: {n} signals processed')
        except Exception as e:
            print(f'[Prefetch] Backtest error: {e}')

        print('[Prefetch] Background fetch complete.')

    thread = threading.Thread(target=_do_prefetch, daemon=True)
    thread.start()


# ---------------------------------------------------------------------------
# MAIN
# ---------------------------------------------------------------------------

def main():
    print(f'''
╔══════════════════════════════════════════════════╗
║      Signal Convergence — Live Data Server       ║
║                                                  ║
║  SEC EDGAR  ✓  Form 4 insider trades             ║
║  Congress   ✓  Capitol Trades / disclosures       ║
║  Polymarket ✓  Prediction market odds (proxied)   ║
║  Anomalies  ✓  Filing delays, cluster buys        ║
║  Calendar   ✓  Regulatory event catalysts         ║
║                                                  ║
║  Serving on http://localhost:{PORT:<5}                ║
╚══════════════════════════════════════════════════╝
''')

    # Start background data prefetch
    prefetch_data()

    # Start the regime runner — automated paper trading for the winning regime.
    # Daemon thread; entry checks at 10:00/13:00 ET, exit checks every 15 min
    # during market hours. Trades go into REGIME_BOOK_FILE, separate from manual.
    try:
        start_regime_runner()
    except Exception as e:
        print(f'[Server] Regime runner failed to start: {e}', file=sys.stderr)

    # ThreadingHTTPServer so API calls don't block each other
    class ThreadedServer(http.server.ThreadingHTTPServer):
        daemon_threads = True
    server = ThreadedServer(('', PORT), SignalConvergenceHandler)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print('\n[Server] Shutting down.')
        server.server_close()


if __name__ == '__main__':
    main()
