#!/bin/bash
# Prints Antigravity's (Gemini) limits as JSON. `agy` opens a browser when it is
# signed out, so xdg-open is shadowed for this one call.
command -v agy >/dev/null || exit 1
shadow=$(mktemp -d) || exit 1
trap 'rm -r -- "$shadow"' EXIT
ln -s /usr/bin/true "$shadow/xdg-open"
PATH="$shadow:$PATH" timeout 25 agy -p /usage --output-format json --log-file /dev/null </dev/null 2>/dev/null
