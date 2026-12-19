#!/usr/bin/env bash
# Kanka Chat ses sunucusu (TURN) kurulumu: ayrı Linux VDS'e coturn kurar.
# Ubuntu 22.04/24.04 ve Debian 12'de çalışır. Kök kullanıcıyla çalıştır:
#   curl -fsSL https://raw.githubusercontent.com/Reuskilled/kanka-chat/main/vds/coturn-kur.sh | sudo bash
# Sonunda bir GİZLİ ANAHTAR yazar: onu Kanka › Yönetim › Mobil bildirimler › Ses sunucusu'na IP ile birlikte gir.
# Tekrar çalıştırmak güvenli: anahtar korunur, ayarlar yenilenir.
set -euo pipefail

if [ "$(id -u)" != 0 ]; then echo "Kök kullanıcıyla çalıştır: sudo bash coturn-kur.sh"; exit 1; fi
command -v apt-get >/dev/null || { echo "Bu betik Ubuntu/Debian içindir (apt-get bulunamadı)."; exit 1; }

echo "==> Paketler kuruluyor"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq coturn curl openssl >/dev/null

# Genel IP (ses paketlerinde karşı tarafa bu adres söylenir)
IP="${PUBLIC_IP:-}"
[ -z "$IP" ] && IP="$(curl -4 -fsS --max-time 8 https://api.ipify.org || true)"
[ -z "$IP" ] && IP="$(hostname -I | awk '{print $1}')"
echo "==> Genel IP: $IP"

# Gizli anahtar: varsa koru (yoksa Kanka'daki ayar bozulur), yoksa üret
SECRET_FILE=/etc/kanka-turn-secret
if [ ! -s "$SECRET_FILE" ]; then openssl rand -hex 32 > "$SECRET_FILE"; chmod 600 "$SECRET_FILE"; fi
SECRET="$(cat "$SECRET_FILE")"

# Makinenin kendi (iç) adresi farklıysa (NAT arkası) external-ip "genel/iç" biçiminde yazılır
LOCAL_IP="$(hostname -I | awk '{print $1}')"
EXT="$IP"; [ -n "$LOCAL_IP" ] && [ "$LOCAL_IP" != "$IP" ] && EXT="$IP/$LOCAL_IP"

echo "==> Ayar yazılıyor (/etc/turnserver.conf)"
[ -f /etc/turnserver.conf ] && [ ! -f /etc/turnserver.conf.orijinal ] && cp /etc/turnserver.conf /etc/turnserver.conf.orijinal
cat > /etc/turnserver.conf <<CONF
# Kanka Chat ses sunucusu (vds/coturn-kur.sh yazdı; elle değiştirme, betiği tekrar çalıştır)
listening-port=3478
external-ip=$EXT
realm=kankahq.com
server-name=kanka-turn
# Kanka sunucusu her bağlantıya süreli şifre üretir (use-auth-secret / REST API)
use-auth-secret
static-auth-secret=$SECRET
fingerprint
# Ses röle portları
min-port=50000
max-port=60000
# Kötüye kullanım sınırları. Kanka her bağlantıya ayrı kullanıcı adı verir; kota o ad başına sayılır. Sesli odada herkes herkese
# bağlandığı için (15 kişilik odada 14 bağlantı × UDP+TCP) kişi başı 64, toplam 4000 röle (röle portu 10.000).
# max-bps: bağlantı başına bayt/sn. IP koruması bütün ses ve yayınları röleden geçirdiği için yayına yetmeli: 4.000.000 B/sn = 32 Mbit/sn
# (1080p60 8, 4K60 25 Mbit). Değiştirirsen Kanka Yönetim › Mobil bildirimler › Ses sunucusu › hız sınırını da güncelle (Mbit/sn).
user-quota=64
total-quota=4000
max-bps=4000000
stale-nonce=600
# İç ağlara ve kendine röle yapma (sunucunun içine sızmak için kullanılmasın)
no-multicast-peers
no-loopback-peers
denied-peer-ip=0.0.0.0-0.255.255.255
denied-peer-ip=10.0.0.0-10.255.255.255
denied-peer-ip=100.64.0.0-100.127.255.255
denied-peer-ip=127.0.0.0-127.255.255.255
denied-peer-ip=169.254.0.0-169.254.255.255
denied-peer-ip=172.16.0.0-172.31.255.255
denied-peer-ip=192.0.0.0-192.0.0.255
denied-peer-ip=192.168.0.0-192.168.255.255
denied-peer-ip=198.18.0.0-198.19.255.255
denied-peer-ip=224.0.0.0-255.255.255.255
denied-peer-ip=::1
denied-peer-ip=fc00::-fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff
denied-peer-ip=fe80::-febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff
no-cli
no-tlsv1
no-tlsv1_1
log-file=/var/log/turnserver.log
simple-log
CONF

# Debian/Ubuntu paketinde servis varsayılan kapalı olabilir
[ -f /etc/default/coturn ] && sed -i 's/^#\?TURNSERVER_ENABLED=.*/TURNSERVER_ENABLED=1/' /etc/default/coturn
touch /var/log/turnserver.log && chown turnserver:turnserver /var/log/turnserver.log 2>/dev/null || true

# Dosya sınırı (çok röle için)
mkdir -p /etc/systemd/system/coturn.service.d
printf '[Service]\nLimitNOFILE=65536\nRestart=always\nRestartSec=3\n' > /etc/systemd/system/coturn.service.d/kanka.conf

echo "==> Güvenlik duvarı"
if command -v ufw >/dev/null && ufw status | grep -q "Status: active"; then
  ufw allow 3478/udp >/dev/null; ufw allow 3478/tcp >/dev/null; ufw allow 50000:60000/udp >/dev/null
  echo "    ufw: 3478 (udp/tcp) ve 50000-60000/udp açıldı"
else
  echo "    ufw kapalı; sağlayıcının panelinde güvenlik duvarı varsa 3478 (UDP+TCP) ve 50000-60000 (UDP) açık olmalı"
fi

echo "==> Servis başlatılıyor"
systemctl daemon-reload
systemctl enable coturn >/dev/null 2>&1 || true
systemctl restart coturn
sleep 2
if systemctl is-active --quiet coturn; then echo "    coturn çalışıyor"; else echo "    coturn başlamadı! Son kayıtlar:"; journalctl -u coturn -n 30 --no-pager; exit 1; fi

cat <<SON

============================================================
 Ses sunucusu hazır.
 Kanka › Yönetim › Mobil bildirimler › Ses sunucusu kısmına gir:
   IP           : $IP
   Gizli anahtar: $SECRET
 Bu anahtarı kimseyle paylaşma. Tekrar görmek için:
   sudo cat $SECRET_FILE
 Sunucuyu botlara karşı kilitle (güvenlik duvarı, fail2ban, SSH):
   curl -fsSL https://raw.githubusercontent.com/Reuskilled/kanka-chat/main/vds/ses-guvenlik.sh | sudo bash
============================================================
SON
