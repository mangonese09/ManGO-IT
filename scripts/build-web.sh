#!/usr/bin/env bash
# ManGO:IT web build - used by scripts/deploy-web.sh (PC deploy) and by
# .github/workflows/deploy.yml (deploy on push). Leaves dist/ holding exactly what
# the web root gets: minified js/ and css/ plus the shell files. Icons and vendor/
# are not shipped from here (they are already on the server and rarely change).
# The API server (server/) is never built or uploaded: the owner uploads it.
#   bash scripts/build-web.sh
set -euo pipefail
cd "$(dirname "$0")/.."

rm -rf dist
node scripts/minify.mjs dist js/*.js css/styles.css
TMPM=$(mktemp -d)
for f in dist/js/*.js; do cp "$f" "$TMPM/check.mjs"; node --check "$TMPM/check.mjs" || { echo "PARSE FAILED $f" >&2; exit 1; }; done
rm -rf "$TMPM"
cp gsi-return.html manifest.json robots.txt index.html service-worker.js version.json dist/
echo "== built dist ($(find dist -type f | wc -l) files)"
