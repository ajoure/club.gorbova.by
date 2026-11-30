#!/usr/bin/env bash
# Deploy only the isolated gorbova copy. No linked project or prune fallback.
set -euo pipefail
exec python3 "$(dirname "$0")/deploy_copy_functions.py" "$@"
