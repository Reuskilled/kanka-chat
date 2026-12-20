#!/usr/bin/env bash
# Tarayıcı için mediasoup-client paketi: public/vendor/msc.js (window.MSC = { Device, version })
# Kullanım: bash scripts/msc-paketle.sh [sürüm]   (varsayılan 3.29.0)
set -euo pipefail
S="${1:-3.29.0}"; D="$(mktemp -d)"; HERE="$(cd "$(dirname "$0")/.." && pwd)"
cd "$D" && npm init -y >/dev/null && npm install --no-audit --no-fund "mediasoup-client@$S" esbuild >/dev/null
echo "import { Device, version } from 'mediasoup-client'; window.MSC = { Device, version };" > giris.js
npx esbuild giris.js --bundle --minify --format=iife --target=chrome100,safari15,firefox100 --outfile=msc.js --legal-comments=none
{ echo "/*! Kanka Chat yayın istemcisi: mediasoup-client $S (ISC, https://mediasoup.org) ve bağımlılıkları: awaitqueue, fake-mediastreamtrack, h264-profile-level-id (ISC); debug, ms, events, sdp-transform, supports-color (MIT). Üretim: scripts/msc-paketle.sh */"; cat msc.js; } > "$HERE/public/vendor/msc.js"
rm -rf "$D"; echo "public/vendor/msc.js hazır ($(wc -c < "$HERE/public/vendor/msc.js") bayt)"
