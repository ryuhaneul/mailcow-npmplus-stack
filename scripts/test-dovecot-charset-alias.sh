#!/bin/bash
# Synthetic Docker/Dovecot only; never contact real containers or servers.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
export MAILCOW_DIR="$TMP/mailcow" CHARSET_TEST_TMP="$TMP"
CONF="$MAILCOW_DIR/data/conf/dovecot"
mkdir -p "$CONF" "$TMP/bin" "$TMP/project/scripts"
cp "$ROOT/scripts/apply-dovecot-charset-alias.sh" "$TMP/project/scripts/"
export PATH="$TMP/bin:$PATH"
cat > "$TMP/bin/docker" <<'MOCK'
#!/bin/bash
set -euo pipefail
printf '%s\n' "$*" >> "$CHARSET_TEST_TMP/calls"
[ "$1 $2 $3 $4" = 'compose exec -T dovecot-mailcow' ] || exit 90
shift 4
conf="$MAILCOW_DIR/data/conf/dovecot/extra.conf"
case "$*" in
    'test -f /usr/lib/dovecot/lib20_charset_alias_plugin.so')
        [ ! -f "$CHARSET_TEST_TMP/no-plugin" ] ;;
    'doveconf -n')
        [ ! -f "$CHARSET_TEST_TMP/fail-config" ] || exit 7
        if [ -f "$CHARSET_TEST_TMP/live" ]; then cat "$CHARSET_TEST_TMP/live"
        elif [ -f "$conf" ]; then cat "$conf"; fi ;;
    'doveconf -h mail_plugins'|'doveconf -h -f protocol=imap mail_plugins'|'doveconf -h -f protocol=lmtp mail_plugins')
        protocol=global
        if [ "$3" = -f ]; then protocol="${4#protocol=}"; fi
        # Model additive plugin declarations in the corresponding scope.
        if [ ! -f "$conf" ]; then echo "acl quota"; exit 0; fi
        plugins=$(awk -v protocol="$protocol" '
            BEGIN { scope="global"; plugins="acl quota" }
            /^protocol / { scope=$2 }
            /^}/ { scope="global" }
            /^[[:space:]]*mail_plugins = / && scope==protocol { plugins=plugins " " $NF }
            END { print plugins }
        ' "$conf")
        if [ -f "$CHARSET_TEST_TMP/missing-$protocol" ]; then plugins="${plugins/ charset_alias/}"; fi
        if [ -f "$CHARSET_TEST_TMP/drop-virtual" ] && [[ "$plugins" == *charset_alias* ]]; then plugins="${plugins/ virtual/}"; fi
        echo "$plugins" ;;
    'doveadm reload')
        if [ -f "$CHARSET_TEST_TMP/fail-reload" ]; then rm "$CHARSET_TEST_TMP/fail-reload"; exit 8; fi ;;
    *) exit 91 ;;
esac
MOCK
chmod +x "$TMP/bin/docker"
n=0
pass() { n=$((n+1)); echo "ok $n - $1"; }
fail() { cat "$TMP/result" >&2; echo "FAIL: $*" >&2; exit 1; }
run() { bash "$TMP/project/scripts/apply-dovecot-charset-alias.sh" "$@" > "$TMP/result" 2>&1; }
cat > "$CONF/extra.conf" <<'CONF'
# BEGIN mailstack-webmail virtual (apply-dovecot-webmail.sh)
mail_plugins = $mail_plugins virtual
protocol imap {
  mail_plugins = $mail_plugins virtual
}
protocol lmtp {
  mail_plugins = $mail_plugins virtual
}
# END mailstack-webmail virtual
CONF
printf '# operator config without EOF newline' >> "$CONF/extra.conf"
chmod 600 "$CONF/extra.conf"
cp "$CONF/extra.conf" "$TMP/original"
if run --check; then fail 'unapplied check passed'; fi
cmp -s "$CONF/extra.conf" "$TMP/original" || fail 'check mutated'
pass 'unapplied check fails'
touch "$TMP/no-plugin"
if run apply -y; then fail 'missing plugin accepted'; fi
cmp -s "$CONF/extra.conf" "$TMP/original" || fail 'missing plugin mutation'
[ "$(find "$CONF" -name '*.bak.*' | wc -l)" -eq 0 ] || fail 'unexpected backup'
! grep -q 'doveadm reload' "$TMP/calls" || fail 'unexpected reload'
rm "$TMP/no-plugin"
pass 'missing .so rejects apply before mutation'
run apply -y || fail apply
grep -qx '  charset_aliases = ks_c_5601-1987=cp949' "$CONF/extra.conf" || fail 'alias missing'
[ "$(grep -c '^# BEGIN mailstack charset-alias' "$CONF/extra.conf")" -eq 1 ] || fail 'block count'
cp "$CONF/extra.conf" "$TMP/applied"
: > "$TMP/calls"
run apply -y || fail 'second apply'
cmp -s "$CONF/extra.conf" "$TMP/applied" || fail 'idempotent bytes'
[ "$(find "$CONF" -name '*.bak.*' | wc -l)" -eq 1 ] || fail 'backup count'
! grep -q 'doveadm reload' "$TMP/calls" || fail 'identical apply reloaded'
pass 'apply twice preserves bytes and one additive block'
run --check || fail 'applied check'
pass 'applied check succeeds'
printf 'plugin {\n  charset_aliases = other=cp949\n}\n' > "$TMP/live"
if run --check; then fail 'wrong alias accepted'; fi
rm "$TMP/live"
for protocol in global imap lmtp; do
    touch "$TMP/missing-$protocol"
    if run --check; then fail "missing $protocol plugin accepted"; fi
    rm "$TMP/missing-$protocol"
done
cmp -s "$CONF/extra.conf" "$TMP/applied" || fail 'check mutated'
pass 'check rejects wrong alias and each missing plugin'
run --revert -y || fail revert
cmp -s "$CONF/extra.conf" "$TMP/original" || fail 'revert original bytes'
run --revert -y || fail 'repeated revert'
pass 'revert restores byte-exact original and is idempotent'
touch "$TMP/drop-virtual"
if run apply -y; then fail 'loss of existing plugin accepted'; fi
cmp -s "$CONF/extra.conf" "$TMP/original" || fail 'plugin loss rollback'
rm "$TMP/drop-virtual"
touch "$TMP/fail-config"
if run apply -y; then fail 'doveconf failure accepted'; fi
cmp -s "$CONF/extra.conf" "$TMP/original" || fail 'config failure rollback'
rm "$TMP/fail-config"
touch "$TMP/fail-reload"
if run apply -y; then fail 'reload failure accepted'; fi
cmp -s "$CONF/extra.conf" "$TMP/original" || fail 'reload failure rollback'
pass 'plugin loss, config failure and reload failure restore original'
echo "1..$n"
