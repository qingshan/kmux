#!/bin/sh
# Clear the Library's NEW tag only after kmux is open.

_i=0
while [ "$_i" -lt 20 ]; do
    [ "$(lipc-get-prop com.lab126.appmgrd activeApp 2>/dev/null)" = "dev.qingshan.kmux" ] && break
    sleep 1
    _i=$((_i + 1))
done
[ "$_i" -lt 20 ] || exit 0

cover_is_new() {
    [ "$(sqlite3 /var/local/cc.db "SELECT 1 FROM Entries WHERE p_location='/mnt/us/documents/kmux.sh' AND j_displayTags LIKE '%\"NEW\"%' LIMIT 1;" 2>/dev/null)" = 1 ]
}

_attempt=0
while [ "$_attempt" -lt 2 ] && cover_is_new; do
    sqlite3 /var/local/cc.db "PRAGMA busy_timeout=5000; BEGIN IMMEDIATE; UPDATE Entries SET j_displayTags='[]' WHERE p_location='/mnt/us/documents/kmux.sh' AND j_displayTags='[\"NEW\"]'; COMMIT;" >/dev/null 2>&1 || exit 0
    _attempt=$((_attempt + 1))
    sleep 1
done

if [ "$_attempt" -gt 0 ] && ! cover_is_new; then
    touch /mnt/us/documents/kmux.sh || exit 0
    lipc-set-prop com.lab126.scanner doFullScan 1 >/dev/null 2>&1 || true
fi
