#!/bin/bash
# Subscription usage for herdr's tab bar, from the records Omarchy keeps fresh.
# Prints e.g. "Claude 5h 5% (0h33m) 7d 2% · Codex 7d 0%"; "~" marks stale data.
dir="${XDG_STATE_HOME:-$HOME/.local/state}/omarchy/agents/usage"

jq -rs '
  def short: if test("5-hour") then "5h" elif test("7-day") then "7d" else . end;
  def left:
    (try (sub("\\.[0-9]+"; "") | sub("\\+00:00$"; "Z") | fromdateiso8601) catch null) as $t
    | if $t == null or $t <= now then ""
      else (($t - now) / 60 | floor) as $m | " (\($m / 60 | floor)h\($m % 60)m)" end;
  [ .[] | select((.limits | length) > 0)
    | .name + (if .limitsStale then "~" else "" end) + " "
      + ([ .limits[] | select(.label | test("5-hour|7-day"))
           | (.label | short) as $l
           | "\($l) \(.percent * 100 | round)%"
             + (if $l == "5h" then (.resetsAt // "" | left) else "" end)
         ] | join(" "))
  ] | join(" · ")
' "$dir"/{claude,codex}.json 2>/dev/null
