#!/bin/bash
# Setup for BillSettle Uniswap — run once on the box.
# Generates the HMAC secret (mode 600) used between the Agent Loop and the
# Signing Service. Does NOT create the agent key (the owner generates it
# once with `node` and stores it in .secrets/agent-key, mode 600) and does
# NOT touch the Uniswap API key (the owner places it by hand in
# .secrets/uniswap-api-key, mode 600).
set -euo pipefail
DIR="/opt/billsettle-uniswap"
SECRET_FILE="$DIR/.secrets/hmac-secret"
mkdir -p "$DIR/.secrets"
chmod 700 "$DIR/.secrets"
if [ -f "$SECRET_FILE" ]; then
  echo "HMAC secret already exists at $SECRET_FILE — leaving it alone."
else
  head -c 48 /dev/urandom | base64 | tr -d '\n' > "$SECRET_FILE"
  echo >> "$SECRET_FILE"
  chmod 600 "$SECRET_FILE"
  echo "Generated HMAC secret at $SECRET_FILE (mode 600)."
fi
echo "Checklist:"
echo "  agent key:      $DIR/.secrets/agent-key (mode 600) — $([ -f "$DIR/.secrets/agent-key" ] && echo present || echo MISSING)"
echo "  Uniswap API key: $DIR/.secrets/uniswap-api-key (mode 600) — $([ -f "$DIR/.secrets/uniswap-api-key" ] && echo present || echo MISSING — owner places by hand)"
echo "  HMAC secret:    $SECRET_FILE (mode 600) — present"
