#!/usr/bin/env bash
# Kanka Chat yayın dağıtıcısı (SFU) kurulumu: ses VDS'ine (coturn'ün olduğu Linux sunucu) mediasoup tabanlı SFU kurar.
# Ekran yayınları eşten eşe değil buradan dağıtılır: yayıncı bir kez yükler, SFU her izleyiciye ayrı gönderir.
# Önce vds/coturn-kur.sh kurulmuş olmalı: gizli anahtar (/etc/kanka-turn-secret) ortaktır, Kanka'da ek ayar gerekmez.
# Ubuntu 22.04/24.04 ve Debian 12. Kök kullanıcıyla:
#   curl -fsSL https://raw.githubusercontent.com/Reuskilled/kanka-chat/main/vds/sfu-kur.sh | sudo bash
# Tekrar çalıştırmak güvenli: en yeni sürüme günceller (yayınlar birkaç saniye eşten eşe gider, sonra kendiliğinden döner).
# Ayarlanabilir: PUBLIC_IP (bu sunucunun genel IP'si), ANA_IP (Kanka ana sunucusunun IP'si; sinyal portu sadece ona açılır),
# SFU_KAYNAK (dosyaları GitHub yerine bu klasörden al; deneme için).
set -euo pipefail

if [ "$(id -u)" != 0 ]; then echo "Kök kullanıcıyla çalıştır: sudo bash sfu-kur.sh"; exit 1; fi
command -v apt-get >/dev/null || { echo "Bu betik Ubuntu/Debian içindir (apt-get bulunamadı)."; exit 1; }
[ -s /etc/kanka-turn-secret ] || { echo "Önce ses sunucusunu kur: vds/coturn-kur.sh (gizli anahtar /etc/kanka-turn-secret yok)."; exit 1; }

DIZIN=/opt/kanka-sfu; NODE_DIZIN=/opt/kanka-node; KULLANICI=kankasfu
SINYAL_PORT=4443; MEDYA_PORT=44444
HAM=https://raw.githubusercontent.com/Reuskilled/kanka-chat/main

echo "==> Paketler"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq curl ca-certificates xz-utils >/dev/null

# Node.js (en az 20): yoksa resmi arşivden, sağlama toplamı doğrulanarak /opt/kanka-node'a (sistemdeki Node'a dokunmaz)
NODE=""
for n in "$NODE_DIZIN/bin/node" "$(command -v node || true)"; do
  [ -n "$n" ] && [ -x "$n" ] && [ "$("$n" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)" -ge 20 ] && { NODE="$n"; break; }
done
if [ -z "$NODE" ]; then
  echo "==> Node.js 22 kuruluyor ($NODE_DIZIN)"
  case "$(uname -m)" in x86_64) A=x64;; aarch64) A=arm64;; *) echo "Desteklenmeyen işlemci: $(uname -m)"; exit 1;; esac
  T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
  curl -fsSL https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt -o "$T/SHASUMS256.txt"
  F="$(grep -oE "node-v22\.[0-9]+\.[0-9]+-linux-$A\.tar\.xz" "$T/SHASUMS256.txt" | head -1)"
  [ -n "$F" ] || { echo "Node.js arşivi bulunamadı"; exit 1; }
  curl -fsSL "https://nodejs.org/dist/latest-v22.x/$F" -o "$T/$F"
  (cd "$T" && grep " $F\$" SHASUMS256.txt | sha256sum -c - >/dev/null) || { echo "Node.js sağlama toplamı tutmadı"; exit 1; }
  rm -rf "$NODE_DIZIN"; mkdir -p "$NODE_DIZIN"; tar -xJf "$T/$F" -C "$NODE_DIZIN" --strip-components=1
  NODE="$NODE_DIZIN/bin/node"
fi
NPM="$(dirname "$NODE")/npm"; [ -x "$NPM" ] || NPM="$(command -v npm)"
echo "    Node $("$NODE" -v)"

# Genel IP (izleyiciler bu adrese bağlanır) ve Kanka ana sunucusunun IP'si (sinyal portu sadece ona açılır)
IP="${PUBLIC_IP:-}"
[ -z "$IP" ] && IP="$(curl -4 -fsS --max-time 8 https://api.ipify.org || true)"
[ -z "$IP" ] && IP="$(hostname -I | awk '{print $1}')"
ANA="${ANA_IP:-$(getent ahostsv4 kankahq.com 2>/dev/null | awk 'NR==1{print $1}')}"
echo "==> Genel IP: $IP · Kanka ana sunucusu: ${ANA:-bilinmiyor (sinyal portu imzayla korunur)}"

echo "==> Dosyalar ($DIZIN)"
id "$KULLANICI" >/dev/null 2>&1 || useradd --system --no-create-home --home-dir "$DIZIN" --shell /usr/sbin/nologin "$KULLANICI"
mkdir -p "$DIZIN"
for f in sunucu.js package.json package-lock.json; do
  if [ -n "${SFU_KAYNAK:-}" ]; then cp "$SFU_KAYNAK/$f" "$DIZIN/$f.yeni"; else curl -fsSL "$HAM/sfu/$f" -o "$DIZIN/$f.yeni"; fi
done
for f in sunucu.js package.json package-lock.json; do mv "$DIZIN/$f.yeni" "$DIZIN/$f"; done
echo "==> Bağımlılıklar (mediasoup hazır derlenmiş gelir)"
if ! (cd "$DIZIN" && PATH="$(dirname "$NODE"):$PATH" "$NPM" ci --omit=dev --no-audit --no-fund --loglevel=error); then
  echo "    Hazır derleme inmedi, kaynaktan derleniyor (birkaç dakika)"
  apt-get install -y -qq python3 python3-pip make g++ >/dev/null
  (cd "$DIZIN" && PATH="$(dirname "$NODE"):$PATH" "$NPM" ci --omit=dev --no-audit --no-fund --loglevel=error --build-from-source)
fi
chown -R root:root "$DIZIN"; chmod -R go-w "$DIZIN"

ISCI="$(nproc)"; [ "$ISCI" -gt 4 ] && ISCI=4
SON_PORT=$((MEDYA_PORT + ISCI - 1))

echo "==> Servis (kanka-sfu)"
cat > /etc/systemd/system/kanka-sfu.service <<UNIT
# Kanka Chat yayın dağıtıcısı (vds/sfu-kur.sh yazdı; elle değiştirme, betiği tekrar çalıştır)
[Unit]
Description=Kanka SFU (yayın dağıtıcısı)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$KULLANICI
WorkingDirectory=$DIZIN
Environment=NODE_ENV=production
Environment=SFU_IP=$IP
Environment=SFU_IZINLI=$ANA
Environment=SFU_ISCI=$ISCI
Environment=SFU_PORT=$SINYAL_PORT
Environment=SFU_MEDYA_PORT=$MEDYA_PORT
LoadCredential=turn-secret:/etc/kanka-turn-secret
ExecStart=$NODE $DIZIN/sunucu.js
Restart=always
RestartSec=2
LimitNOFILE=65536
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
PrivateDevices=true

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable kanka-sfu >/dev/null 2>&1
systemctl restart kanka-sfu

if command -v ufw >/dev/null; then
  echo "==> Güvenlik duvarı: medya $MEDYA_PORT-$SON_PORT (UDP+TCP), sinyal $SINYAL_PORT ${ANA:+(sadece $ANA)}"
  ufw allow "$MEDYA_PORT:$SON_PORT/udp" >/dev/null; ufw allow "$MEDYA_PORT:$SON_PORT/tcp" >/dev/null
  if [ -n "$ANA" ]; then ufw allow from "$ANA" to any port "$SINYAL_PORT" proto tcp >/dev/null; else ufw allow "$SINYAL_PORT/tcp" >/dev/null; fi
fi

echo "==> Denetim"
for i in $(seq 1 20); do curl -fsS --max-time 2 "http://127.0.0.1:$SINYAL_PORT/saglik" >/dev/null 2>&1 && break; sleep 1; done
if curl -fsS --max-time 2 "http://127.0.0.1:$SINYAL_PORT/saglik" >/dev/null 2>&1; then
  echo
  echo "  Kanka SFU çalışıyor ($ISCI işçi, medya $MEDYA_PORT-$SON_PORT, IP $IP)."
  echo "  Kanka sunucusu 1 dakika içinde kendiliğinden bağlanır: Yönetim › Mobil bildirimler › Ses sunucusu'nda 'Yayın dağıtıcısı: bağlı'."
  echo "  Günlük: journalctl -u kanka-sfu -f"
else
  echo "  SFU açılmadı. Son kayıtlar:"; journalctl -u kanka-sfu -n 30 --no-pager || true; exit 1
fi
