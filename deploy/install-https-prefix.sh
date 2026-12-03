#!/bin/sh
# Run only after checking the expected existing vhost checksum and no active jobs.
set -eu

expected=${1:-}
case "$expected" in
  *[!0-9a-f]*|'') echo 'Provide the verified lowercase SHA-256 of the current vhost.' >&2; exit 2 ;;
esac
[ "${#expected}" -eq 64 ] || { echo 'Invalid SHA-256 length.' >&2; exit 2; }

dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
vhost=/etc/nginx/sites-available/zhanhui.cloud
zones=/etc/nginx/conf.d/baijiahao-product-zones.conf
locations=/etc/nginx/snippets/baijiahao-product-locations.conf
backup=/root/baijiahao-prefix-rollback
candidate=
zone_temp=
location_temp=
installed=0
zones_created=0
locations_created=0
backup_created=0

[ "$(id -u)" -eq 0 ] || { echo 'Run as root.' >&2; exit 1; }
exec 9>/run/lock/baijiahao-prefix.lock
flock -n 9 || { echo 'Another product deployment is running.' >&2; exit 1; }
[ -f "$vhost" ] && [ ! -L "$vhost" ] || { echo 'Vhost is missing or is a symlink.' >&2; exit 1; }
[ ! -e "$zones" ] && [ ! -L "$zones" ] && [ ! -e "$locations" ] && [ ! -L "$locations" ] && [ ! -e "$backup" ] || { echo 'A product configuration or backup already exists.' >&2; exit 1; }
[ "$(sha256sum "$vhost" | awk '{print $1}')" = "$expected" ] || { echo 'Vhost changed; inspect it again.' >&2; exit 1; }
[ "$(awk '/^[[:space:]]*server_name zhanhui[.]cloud;[[:space:]]*$/ { n++ } END { print n+0 }' "$vhost")" -eq 1 ] || { echo 'The target server block is not unique.' >&2; exit 1; }
[ -f "$dir/nginx-product-zones.conf" ] && [ -f "$dir/nginx-product-locations.conf" ] || { echo 'Missing product snippets.' >&2; exit 1; }

cleanup() {
    status=$?
    trap - EXIT HUP INT TERM
    if [ -n "$candidate" ]; then rm -f "$candidate"; fi
    if [ -n "$zone_temp" ]; then rm -f "$zone_temp"; fi
    if [ -n "$location_temp" ]; then rm -f "$location_temp"; fi
    if [ "$status" -ne 0 ]; then
        if [ "$installed" -eq 1 ]; then
            echo 'Installation interrupted; attempting guarded rollback.' >&2
            sh "$dir/rollback-https-prefix.sh" --locked || echo 'Guarded rollback refused or reload failed; inspect configuration and running nginx manually.' >&2
        else
            if [ "$locations_created" -eq 1 ] && cmp -s "$dir/nginx-product-locations.conf" "$locations"; then rm "$locations"; fi
            if [ "$zones_created" -eq 1 ] && cmp -s "$dir/nginx-product-zones.conf" "$zones"; then rm "$zones"; fi
        fi
        if [ "$backup_created" -eq 1 ]; then echo "Backup directory retained for inspection: $backup" >&2; fi
    fi
    exit "$status"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
mkdir -m 700 "$backup"
backup_created=1
cp -p "$vhost" "$backup/original-vhost.conf"
[ "$(sha256sum "$backup/original-vhost.conf" | awk '{print $1}')" = "$expected" ] || { echo 'Backup does not match the verified vhost.' >&2; exit 1; }
candidate=$(mktemp /etc/nginx/sites-available/.baijiahao-prefix.XXXXXX)
awk '{ print; if ($0 ~ /^[[:space:]]*server_name zhanhui[.]cloud;[[:space:]]*$/) print "    include /etc/nginx/snippets/baijiahao-product-locations.conf;" }' "$vhost" > "$candidate"
chmod --reference="$vhost" "$candidate"
chown --reference="$vhost" "$candidate"
[ "$(sha256sum "$vhost" | awk '{print $1}')" = "$expected" ] || { echo 'Vhost changed during preparation; no site was modified.' >&2; exit 1; }

zone_temp=$(mktemp /etc/nginx/conf.d/.baijiahao-zone.XXXXXX)
location_temp=$(mktemp /etc/nginx/snippets/.baijiahao-location.XXXXXX)
install -m 644 "$dir/nginx-product-zones.conf" "$zone_temp"
install -m 644 "$dir/nginx-product-locations.conf" "$location_temp"
cmp -s "$dir/nginx-product-zones.conf" "$zone_temp" && cmp -s "$dir/nginx-product-locations.conf" "$location_temp" || { echo 'Prepared snippets do not match source.' >&2; exit 1; }
zones_created=1
mv "$zone_temp" "$zones"
zone_temp=
locations_created=1
mv "$location_temp" "$locations"
location_temp=
cp -p "$candidate" "$backup/installed-vhost.conf"
cp -p "$zones" "$backup/installed-zones.conf"
cp -p "$locations" "$backup/installed-locations.conf"
sha256sum "$candidate" | awk '{print $1}' > "$backup/installed-vhost.sha256"
sha256sum "$backup/original-vhost.conf" | awk '{print $1}' > "$backup/original-vhost.sha256"
sha256sum "$zones" | awk '{print $1}' > "$backup/installed-zones.sha256"
sha256sum "$locations" | awk '{print $1}' > "$backup/installed-locations.sha256"
[ "$(sha256sum "$vhost" | awk '{print $1}')" = "$expected" ] || { echo 'Vhost changed before replacement; product snippets will be removed.' >&2; exit 1; }
installed=1
mv "$candidate" "$vhost"
candidate=
if ! nginx -t; then
    echo 'Nginx validation failed.' >&2
    exit 1
fi
nginx -s reload
echo "Product path installed. Rollback state: $backup"
