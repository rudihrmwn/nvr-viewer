#!/usr/bin/env bash
# Deploy ke LXC Proxmox dari host Proxmox: ./scripts/deploy.sh [CTID] [FOLDER_SUMBER]
# Alur: cadangkan versi lama di container -> kirim file -> restart -> cek sehat -> rollback otomatis bila gagal.
set -euo pipefail
CT="${1:-104}"; SRC="${2:-$(cd "$(dirname "$0")/.." && pwd)}"; APP=/opt/cctv; PORT="${PORT:-8080}"
FILES="server.js monitor.js nvrhttp.js network.js alerts.js snmpclient.js rtspprobe.js camwatch.js playback.js nvrlog.js"
for f in $FILES; do [ -f "$SRC/$f" ] || { echo "File $f tidak ada di $SRC"; exit 1; }; done
[ -d "$SRC/public" ] || { echo "Folder public tidak ada"; exit 1; }
STAMP=$(date +%Y%m%d-%H%M%S); BK=/opt/cctv-backup/$STAMP
echo "==> Cadangkan versi lama ke CT $CT:$BK"
pct exec "$CT" -- bash -c "mkdir -p $BK && cp -a $APP/*.js $APP/public $BK/ && ls -1dt /opt/cctv-backup/* | tail -n +6 | xargs -r rm -rf"
echo "==> Kirim file"
for f in $FILES; do pct push "$CT" "$SRC/$f" "$APP/$f"; done
pct exec "$CT" -- rm -rf "$APP/public"
tar -C "$SRC" -cf - public | pct exec "$CT" -- tar -C "$APP" -xf -
pct exec "$CT" -- chown -R cctv:cctv "$APP" 2>/dev/null || true
echo "==> Restart"
pct exec "$CT" -- systemctl restart cctv
ok=0
for i in $(seq 1 20); do
  sleep 1
  code=$(pct exec "$CT" -- bash -c "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$PORT/login || true")
  [ "$code" = "200" ] && { ok=1; break; }
done
if [ "$ok" = 1 ]; then echo "==> Sukses (/login = 200). Cadangan: CT $CT:$BK"; exit 0; fi
echo "!! Gagal sehat. Rollback ke $BK"
pct exec "$CT" -- bash -c "rm -rf $APP/public && cp -a $BK/*.js $APP/ && cp -a $BK/public $APP/ && chown -R cctv:cctv $APP && systemctl restart cctv"
exit 1
