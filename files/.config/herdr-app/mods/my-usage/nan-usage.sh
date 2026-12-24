#!/bin/bash
# Prints NaN's (nan.builders) usage report as JSON, from the day given (YYYY-MM-DD) on.
# Uses the key Pi keeps, passed on stdin so it never shows in the process list.
pi="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
key=$(jq -r '.nan.key // empty' "$pi/auth.json" 2>/dev/null)
[[ -n $key ]] || key=$(jq -r '.providers.nan.apiKey // empty' "$pi/models.json" 2>/dev/null)
[[ $key =~ ^[A-Za-z0-9._-]+$ ]] || { echo '{"error":"no key"}'; exit 0; }
start=${1:-$(date -u +%Y-%m-01)}
printf 'header = "Authorization: Bearer %s"\n' "$key" |
  curl -sS -m 15 -K - "https://api.nan.builders/v1/usage?start_date=$start&limit=500" 2>/dev/null
