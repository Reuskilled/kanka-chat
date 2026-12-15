#!/usr/bin/env bash
# Kanka ses sunucusu (Linux, coturn) güvenlik ayarı. Bir kez çalıştır (tekrar çalıştırmak güvenli):
#   curl -fsSL https://raw.githubusercontent.com/Reuskilled/kanka-chat/main/vds/ses-guvenlik.sh | sudo bash
# İnternete açık her sunucuya dakikalar içinde SSH şifresi deneyen botlar gelir. Bu betik:
#  1) Güvenlik duvarı (ufw): gelen her şey kapalı; sadece SSH, TURN 3478 (UDP+TCP) ve röle portları 50000-60000/UDP açık
#  2) fail2ban: SSH'ta 10 dakikada 5 yanlış şifre = 1 saat engel; gün içinde 3 kez engellenen 1 hafta
#  3) SSH: şu an ANAHTARLA bağlandıysan şifreyle girişi kapatır. Şifreyle bağlandıysan dokunmaz (kendini kilitlemeyesin),
#     anahtar eklemeyi anlatır; ekledikten sonra betiği tekrar çalıştır.
#  4) Otomatik güvenlik güncellemeleri
set -euo pipefail

if [ "$(id -u)" != 0 ]; then echo "Kök kullanıcıyla çalıştır: sudo bash ses-guvenlik.sh"; exit 1; fi
command -v apt-get >/dev/null || { echo "Bu betik Ubuntu/Debian içindir (apt-get bulunamadı)."; exit 1; }

# Şu anki SSH bağlantısı (sudo ile çalışınca da ortamda kalır; yoksa oturumun ebeveyninden bul)
CONN="${SSH_CONNECTION:-}"
if [ -z "$CONN" ]; then
  P=$$; for _ in 1 2 3 4 5 6 7 8; do P=$(ps -o ppid= -p "$P" 2>/dev/null | tr -d ' ' || true); if [ -z "$P" ] || [ "$P" = 1 ]; then break; fi
    C=$( (tr '\0' '\n' < "/proc/$P/environ") 2>/dev/null | sed -n 's/^SSH_CONNECTION=//p' || true); if [ -n "$C" ]; then CONN="$C"; break; fi; done
fi
BEN_IP=$(echo "$CONN" | awk '{print $1}'); BEN_PORT=$(echo "$CONN" | awk '{print $2}'); SSH_GIRIS=$(echo "$CONN" | awk '{print $4}')

echo "==> Paketler kuruluyor"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ufw fail2ban python3-systemd unattended-upgrades >/dev/null

# SSH'ın dinlediği portlar (+ şu an bağlı olduğun port): bunlar kapanırsa sunucuya giremezsin
SSH_PORTS="$(sshd -T 2>/dev/null | awk '$1=="port"{print $2}' | sort -u | tr '\n' ' ' || true)"
[ -n "$SSH_GIRIS" ] && SSH_PORTS="$SSH_PORTS $SSH_GIRIS"
SSH_PORTS="$(echo "$SSH_PORTS" | tr ' ' '\n' | grep -E '^[0-9]+$' | sort -un | tr '\n' ' ' || true)"
[ -z "${SSH_PORTS// /}" ] && SSH_PORTS="22"
echo "    SSH portu: $SSH_PORTS${BEN_IP:+ · bağlandığın adres: $BEN_IP}"

echo "==> Güvenlik duvarı (ufw)"
for p in $SSH_PORTS; do ufw allow "$p/tcp" comment 'SSH' >/dev/null; done
ufw allow 3478/udp comment 'TURN' >/dev/null
ufw allow 3478/tcp comment 'TURN' >/dev/null
ufw allow 50000:60000/udp comment 'TURN roleler' >/dev/null
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
ufw --force enable >/dev/null
ufw status | sed 's/^/    /'

echo "==> fail2ban"
F2B_PORTS="$(echo $SSH_PORTS | tr ' ' ',')"
cat > /etc/fail2ban/jail.d/kanka.conf <<CONF
# vds/ses-guvenlik.sh yazdı
[DEFAULT]
bantime = 1h
findtime = 10m
maxretry = 5
ignoreip = 127.0.0.1/8 ::1 ${BEN_IP}

[sshd]
enabled = true
port = ${F2B_PORTS}
backend = systemd

[recidive]
enabled = true
bantime = 1w
findtime = 1d
maxretry = 3
CONF
systemctl enable fail2ban >/dev/null 2>&1 || true
systemctl restart fail2ban
sleep 2
if fail2ban-client status sshd >/dev/null 2>&1; then echo "    fail2ban çalışıyor (sshd + tekrar edenler)"; else echo "    fail2ban başlamadı:"; journalctl -u fail2ban -n 20 --no-pager || true; fi

echo "==> SSH"
ANAHTARLA=""
if [ -n "$BEN_IP" ] && [ -n "$BEN_PORT" ]; then
  if journalctl -q --no-pager -t sshd -t sshd-session --since "-12h" 2>/dev/null | grep -E "Accepted publickey for .* from $BEN_IP port $BEN_PORT( |$)" >/dev/null \
     || grep -sE "Accepted publickey for .* from $BEN_IP port $BEN_PORT( |$)" /var/log/auth.log >/dev/null; then ANAHTARLA=1; fi
fi
if [ -n "$ANAHTARLA" ]; then
  # Ubuntu'daki 50-cloud-init.conf gibi dosyalardan önce okunsun diye 00- (sshd ilk bulduğu değeri kullanır)
  cat > /etc/ssh/sshd_config.d/00-kanka.conf <<CONF
# vds/ses-guvenlik.sh yazdı: sadece anahtarla giriş
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
MaxAuthTries 4
CONF
  if ! grep -qiE '^\s*Include\s+/etc/ssh/sshd_config\.d/' /etc/ssh/sshd_config; then sed -i '1i Include /etc/ssh/sshd_config.d/*.conf' /etc/ssh/sshd_config; fi
  if sshd -t; then systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || true
    echo "    Şifreyle giriş kapandı: artık sadece anahtarla girilir. ($(sshd -T | awk '$1=="passwordauthentication"{print $2}'))"
  else rm -f /etc/ssh/sshd_config.d/00-kanka.conf; echo "    SSH ayarı doğrulanamadı, değiştirilmedi."; fi
else
  cat <<NOT
    Şu an ŞİFREYLE bağlısın; şifreyle giriş açık bırakıldı (fail2ban koruyor).
    Tam koruma için kendi bilgisayarından anahtar ekle (Windows PowerShell):
      ssh-keygen -t ed25519
      type \$env:USERPROFILE\\.ssh\\id_ed25519.pub | ssh root@SUNUCU_IP "mkdir -p ~/.ssh && cat >> ~/.ssh/authorized_keys"
    Sonra ANAHTARLA yeniden bağlan (şifre sormamalı) ve bu betiği tekrar çalıştır: şifreyle giriş o zaman kapanır.
NOT
fi

echo "==> Otomatik güvenlik güncellemeleri"
printf 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n' > /etc/apt/apt.conf.d/20auto-upgrades
echo "    açık"

if systemctl is-active --quiet coturn; then echo "==> coturn çalışıyor"; else echo "==> UYARI: coturn çalışmıyor (systemctl status coturn)"; fi
echo
echo "Bitti. Son 24 saatte SSH'ta yanlış şifre deneyen sayısı: $(journalctl -q --no-pager -t sshd -t sshd-session --since '-24h' 2>/dev/null | grep -cE 'Failed password|Invalid user' || true)"
