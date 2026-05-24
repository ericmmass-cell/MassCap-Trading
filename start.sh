#!/bin/bash
# Start the Signal Convergence dashboard locally on http://localhost:8765
cd "$(dirname "$0")"
lsof -ti :8765 | xargs -r kill 2>/dev/null
exec python3 server.py --port 8765
