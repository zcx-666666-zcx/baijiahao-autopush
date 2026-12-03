#!/bin/sh
# Refuse to overwrite configuration that changed after this product installation.
set -eu
vhost=/etc/nginx/sites-available/zhanhui.cloud
zones=/etc/nginx/conf.d/baijiahao-product-zones.conf
locations=/etc/nginx/snippets/baijiahao-product-locations.conf
backup=/root/baijiahao-prefix-rollback
candidate=
rollback_started=0

[ "$(id -u)" -eq 0 ] || { echo 'Run as root.' >&2; exit 1; }
if [ "${1:-}" != '--locked' ]; then
    exec 9>/run/lock/baijiahao-prefix.lock
    flock -n 9 || { echo 'Another product deployment is running.' >&2; exit 1; }
fi
for file in "$vhost" "$zones" "$locations" "$backup/original-vhost.conf" "$backup/installed-vhost.conf" "$backup/installed-zones.conf" "$backup/installed-locations.conf" "$backup/original-vhost.sha256" "$backup/installed-vhost.sha256" "$backup/installed-zones.sha256" "$backup/installed-locations.sha256"; do
    [ -f "$file" ] && [ ! -L "$file" ] || { echo 'A required file is missing or is a symlink; inspect manually.' >&2; exit 1; }
done
hash() { sha256sum "$1" | awk '{print $1}'; }
actual=$(hash "$vhost")
original=$(cat "$backup/original-vhost.sha256")
installed=$(cat "$backup/installed-vhost.sha256")
zone_hash=$(cat "$backup/installed-zones.sha256")
location_hash=$(cat "$backup/installed-locations.sha256")
[ "$actual" = "$installed" ] || [ "$actual" = "$original" ] || { echo 'Vhost changed after installation; inspect manually.' >&2; exit 1; }
[ "$(hash "$backup/original-vhost.conf")" = "$original" ] && [ "$(hash "$backup/installed-vhost.conf")" = "$installed" ] || { echo 'Vhost backup changed; inspect manually.' >&2; exit 1; }
[ "$(hash "$zones")" = "$zone_hash" ] && [ "$(hash "$backup/installed-zones.conf")" = "$zone_hash" ] || { echo 'Rate-limit config changed; inspect manually.' >&2; exit 1; }
[ "$(hash "$locations")" = "$location_hash" ] && [ "$(hash "$backup/installed-locations.conf")" = "$location_hash" ] || { echo 'Location config changed; inspect manually.' >&2; exit 1; }

restore_snippet() {
    source=$1 target=$2 expected_hash=$3
    if [ -e "$target" ] || [ -L "$target" ]; then
        [ -f "$target" ] && [ ! -L "$target" ] && [ "$(hash "$target")" = "$expected_hash" ] || return 1
    else
        temp=$(mktemp "$(dirname "$target")/.baijiahao-restore.XXXXXX") || return 1
        cp -p "$source" "$temp" && [ "$(hash "$temp")" = "$expected_hash" ] && mv "$temp" "$target" || { rm -f "$temp"; return 1; }
    fi
}

restore_installed() {
    current=$(hash "$vhost") || return 1
    [ "$current" = "$original" ] || [ "$current" = "$installed" ] || return 1
    restore_snippet "$backup/installed-zones.conf" "$zones" "$zone_hash" || return 1
    restore_snippet "$backup/installed-locations.conf" "$locations" "$location_hash" || return 1
    if [ "$current" = "$original" ]; then
        temp=$(mktemp /etc/nginx/sites-available/.baijiahao-reinstate.XXXXXX) || return 1
        cp -p "$backup/installed-vhost.conf" "$temp" && [ "$(hash "$temp")" = "$installed" ] && [ "$(hash "$vhost")" = "$original" ] && mv "$temp" "$vhost" || { rm -f "$temp"; return 1; }
    fi
    nginx -t && nginx -s reload
}

cleanup() {
    status=$?
    trap - EXIT HUP INT TERM
    if [ -n "$candidate" ]; then rm -f "$candidate"; fi
    if [ "$status" -ne 0 ] && [ "$rollback_started" -eq 1 ]; then
        if [ "$mode" = '--locked' ]; then
            echo 'Automatic installation rollback interrupted; inspect original vhost and nginx running state.' >&2
        else
            echo 'Rollback interrupted; attempting guarded restoration of the installed configuration.' >&2
            restore_installed || echo 'Restoration or reload failed; inspect disk and nginx running state manually.' >&2
        fi
    fi
    exit "$status"
}
mode=${1:-}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
rollback_started=1
if [ "$actual" = "$installed" ]; then
    candidate=$(mktemp /etc/nginx/sites-available/.baijiahao-rollback.XXXXXX)
    cp -p "$backup/original-vhost.conf" "$candidate"
    [ "$(hash "$candidate")" = "$original" ] && [ "$(hash "$vhost")" = "$actual" ] || { echo 'Vhost changed during rollback; inspect manually.' >&2; exit 1; }
    mv "$candidate" "$vhost"
    candidate=
fi
if ! nginx -t; then
    if [ "$mode" != '--locked' ]; then
        echo 'Original vhost failed validation; restoring installed files.' >&2
        exit 1
    fi
    echo 'Installation rollback: retrying validation after removing product snippets.' >&2
fi
rm "$zones" "$locations"
nginx -t
nginx -s reload || { echo 'Nginx reload failed; running state must be checked manually.' >&2; exit 1; }
rollback_started=0
echo "Product path removed; backup retained in $backup."
