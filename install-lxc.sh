#!/usr/bin/env bash
# Pasang CCTV Monitor (Node.js) di Debian/Ubuntu (mis. Proxmox LXC).
# Jalankan sebagai root dari folder hasil ekstrak:  bash install-lxc.sh
# Menjalankan ulang = memperbarui program; folder data/ (akun, pengaturan) tidak disentuh.
set -euo pipefail

[ "$(id -u)" = 0 ] || { echo "Jalankan sebagai root."; exit 1; }
HERE="$(cd "$(dirname "$0")" && pwd)"
APP="${APP:-/opt/cctv}"
for f in server.js monitor.js nvrhttp.js network.js alerts.js snmpclient.js rtspprobe.js camwatch.js playback.js nvrlog.js; do [ -f "$HERE/$f" ] || { echo "$f tidak ada di $HERE"; exit 1; }; done; [ -d "$HERE/public" ] || { echo "folder public tidak ada di $HERE"; exit 1; }

case "$(uname -m)" in
  x86_64)  ARCH=amd64 ;;
  aarch64) ARCH=arm64 ;;
  armv7l)  ARCH=arm ;;
  *) echo "Arsitektur $(uname -m) tidak didukung."; exit 1 ;;
esac

need_node() { ! command -v node >/dev/null 2>&1 || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 18 ]; }
PKGS=""
command -v curl  >/dev/null 2>&1 || PKGS="$PKGS curl"
command -v unzip >/dev/null 2>&1 || PKGS="$PKGS unzip"
[ -e /etc/ssl/certs/ca-certificates.crt ] || PKGS="$PKGS ca-certificates"
need_node && PKGS="$PKGS nodejs"
if [ -n "$PKGS" ]; then
  echo ">> Memasang paket:$PKGS"
  apt-get update -qq
  apt-get install -y -qq $PKGS
fi
if need_node; then
  echo "Node.js versi 18 atau lebih baru diperlukan (terpasang: $(node -v 2>/dev/null || echo tidak ada))."
  echo "Pasang Node.js LTS dari https://nodejs.org atau NodeSource, lalu jalankan skrip ini lagi."
  exit 1
fi
NODE_BIN="$(command -v node)"

echo ">> Menyalin program ke $APP"
id cctv >/dev/null 2>&1 || useradd --system --home-dir "$APP" --shell /usr/sbin/nologin cctv
mkdir -p "$APP/data"
if ! [ "$HERE" -ef "$APP" ]; then
  for f in server.js monitor.js nvrhttp.js network.js alerts.js snmpclient.js rtspprobe.js camwatch.js playback.js nvrlog.js; do cp -f "$HERE/$f" "$APP/$f"; done
  rm -rf "$APP/public" && cp -r "$HERE/public" "$APP/public"
fi

echo ">> Mengunduh go2rtc ($ARCH)"
curl -fL --retry 3 -o "$APP/go2rtc.new" "https://github.com/AlexxIT/go2rtc/releases/latest/download/go2rtc_linux_${ARCH}"
chmod 755 "$APP/go2rtc.new" && mv -f "$APP/go2rtc.new" "$APP/go2rtc"

chown -R cctv:cctv "$APP"
chmod 700 "$APP/data"

# akun admin pertama (dibuat dari terminal karena LXC tidak punya browser)
make_admin() { printf '%s\n%s\n' "$1" "$2" | (cd "$APP" && runuser -u cctv -- "$NODE_BIN" server.js --create-admin); }
if [ ! -s "$APP/data/users.json" ]; then
  if [ -n "${CCTV_ADMIN_FILE:-}" ] && [ -f "$CCTV_ADMIN_FILE" ]; then
    # dipakai create-lxc.sh: baris 1 = username, baris 2 = password; berkas dihapus setelah dibaca
    AU="$(sed -n 1p "$CCTV_ADMIN_FILE")"; AP="$(sed -n 2p "$CCTV_ADMIN_FILE")"
    rm -f "$CCTV_ADMIN_FILE"
    make_admin "$AU" "$AP"
    unset AP
  elif [ -t 0 ]; then
    echo ">> Buat akun admin"
    read -r -p "Username admin [admin]: " AU; AU="${AU:-admin}"
    while :; do
      read -r -s -p "Password (min. 8 karakter): " AP; echo
      read -r -s -p "Ulangi password: " AP2; echo
      [ "$AP" = "$AP2" ] && [ "${#AP}" -ge 8 ] && break
      echo "Password tidak sama atau kurang dari 8 karakter, ulangi."
    done
    make_admin "$AU" "$AP"
    unset AP AP2
  else
    echo "Tanpa terminal interaktif: buat admin nanti dengan:"
    echo "  printf 'admin\\nPASSWORD_ANDA\\n' | (cd $APP && runuser -u cctv -- $NODE_BIN server.js --create-admin)"
  fi
fi

if [ -d /run/systemd/system ]; then
  cat > /etc/systemd/system/cctv.service <<UNIT
[Unit]
Description=CCTV Monitor (server login + go2rtc)
After=network-online.target
Wants=network-online.target

[Service]
User=cctv
Group=cctv
WorkingDirectory=$APP
ExecStart=$NODE_BIN $APP/server.js
Restart=always
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  systemctl enable cctv >/dev/null 2>&1
  systemctl restart cctv
  IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
  echo
  echo "Selesai. Buka http://${IP:-IP-SERVER}:8080/  (log: journalctl -u cctv -f)"
else
  echo "systemd tidak terdeteksi: layanan tidak dipasang. Jalankan manual: cd $APP && runuser -u cctv -- $NODE_BIN server.js"
fi
