# Signal Convergence — Alpha Edge

Multi-source smart-money signal dashboard with cross-asset expression mapping
(Polymarket / Kalshi) and a curated merger-arb book.

## Local development

```bash
python3 server.py --port 8765
# open http://localhost:8765
```

No third-party Python dependencies — runs on the standard library.

## Deploy (Render free tier)

1. Push this repo to GitHub.
2. Go to https://dashboard.render.com → **New +** → **Web Service**.
3. Connect the GitHub repo. Render auto-detects `render.yaml`.
4. Click **Create Web Service**. First deploy takes ~2 minutes.
5. Public URL: `https://<your-service-name>.onrender.com`.

The free plan idles after 15 min of inactivity (~30s cold start on next hit).

## Notes

- Server reads `$PORT` from the environment (Render injects this); falls back
  to `--port 8765` for local runs.
- `.cache/` is gitignored — it'll be rebuilt fresh on each deploy.
- The Alpaca paper-trading endpoints work only when keys are configured in
  the runtime environment. Without keys, those panels show "not configured".
