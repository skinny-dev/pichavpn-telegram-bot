#!/bin/sh
# certbot deploy hook for dmc.theownlypwcha.top: after EVERY successful renewal of that certificate, give the panel (port 8000) the same files,
# restart it (a few seconds; the nodes and the customers' running connections are not touched) and reload Apache (443, graceful).
# Install: curl -fsSL -o /etc/letsencrypt/renewal-hooks/deploy/pasarguard-dmc.sh <raw url of this file> && chmod +x /etc/letsencrypt/renewal-hooks/deploy/pasarguard-dmc.sh
# certbot runs it for every certificate it renews; it acts only for the dmc one.
set -eu
case " ${RENEWED_DOMAINS:-} " in *" dmc.theownlypwcha.top "*) ;; *) exit 0 ;; esac
SRC="${RENEWED_LINEAGE:?RENEWED_LINEAGE is set by certbot}"
DST=/var/lib/pasarguard/certs/dmc.theownlypwcha.top
[ -s "$SRC/fullchain.pem" ] && [ -s "$SRC/privkey.pem" ] || { echo "certbot files missing in $SRC" >&2; exit 1; }
mkdir -p "$DST"
cp "$SRC/fullchain.pem" "$DST/fullchain.pem.new"
cp "$SRC/privkey.pem" "$DST/privkey.pem.new"
chmod 600 "$DST/privkey.pem.new"
mv "$DST/fullchain.pem.new" "$DST/fullchain.pem"
mv "$DST/privkey.pem.new" "$DST/privkey.pem"
docker restart pasarguard-pasarguard-1 >/dev/null 2>&1 || true
systemctl reload apache2 >/dev/null 2>&1 || true
