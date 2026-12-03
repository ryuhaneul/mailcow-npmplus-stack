#!/bin/bash
# Managed charset alias block; backups are kept beside extra.conf.
# Reads the stack .env. Changes reload dovecot-mailcow (no restart).
set +x
set -euo pipefail
umask 077
usage() { echo "Usage: $0 [apply|--check|--revert] [-y]"; }
MODE=apply
YES=0
for arg in "$@"; do
    case "$arg" in
        apply) MODE=apply ;;
        --check) MODE=check ;;
        --revert) MODE=revert ;;
        -y) YES=1 ;;
        -h|--help) usage; exit 0 ;;
        *) usage >&2; exit 2 ;;
    esac
done
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
if [ -f "$PROJECT_DIR/.env" ]; then
    set -a
    # shellcheck disable=SC1091
    source "$PROJECT_DIR/.env"
    set +a
fi
MAILCOW_DIR="${MAILCOW_DIR:-/home/mailcow-dockerized}"
log() { echo "[apply-dovecot-charset-alias] $*"; }
die() { echo "[apply-dovecot-charset-alias] ERROR: $*" >&2; exit 1; }
CONF_DIR="$MAILCOW_DIR/data/conf/dovecot"
EXTRA_CONF="$CONF_DIR/extra.conf"
[ -d "$CONF_DIR" ] || die "Dovecot configuration directory not found: $CONF_DIR"
command -v python3 >/dev/null 2>&1 || die "python3 not found; nothing changed"
WORK=$(mktemp -d)
HAD_EXTRA=0
PENDING=0
cleanup() {
    local rc=$?
    trap - EXIT
    if [ "$PENDING" -eq 1 ]; then
        restore_extra_conf
        log "original file restored; backup retained: $BACKUP"
    fi
    rm -rf "$WORK"
    exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
if [ -f "$EXTRA_CONF" ]; then
    HAD_EXTRA=1
    cp -p "$EXTRA_CONF" "$WORK/original"
else
    : > "$WORK/original"
fi
python3 - "$WORK/original" "$WORK/next" "$MODE" <<'PYEDIT' || die "cannot edit managed charset alias block; nothing changed"
from pathlib import Path
import re, sys
source, dest, mode = sys.argv[1:]
data = Path(source).read_bytes()
begin = b'# BEGIN mailstack charset-alias (apply-dovecot-charset-alias.sh)\n'
end = b'# END mailstack charset-alias\n'
block = begin + b'''mail_plugins = $mail_plugins charset_alias
protocol imap {
  mail_plugins = $mail_plugins charset_alias
}
protocol lmtp {
  mail_plugins = $mail_plugins charset_alias
}
plugin {
  charset_aliases = ks_c_5601-1987=cp949
}
''' + end
lines = data.splitlines(keepends=True)
first = last = None
inside = False
for i, line in enumerate(lines):
    if line == begin:
        if first is not None: sys.exit('duplicate charset-alias block')
        first = i
        inside = True
    elif line == end:
        if not inside: sys.exit('unpaired charset-alias END')
        last = i
        inside = False
    elif line.startswith((b'# BEGIN mailstack charset-alias', b'# END mailstack charset-alias')):
        sys.exit('malformed charset-alias marker')
if inside: sys.exit('unterminated charset-alias block')
outside = b''.join(lines if first is None else lines[:first] + lines[last+1:])
if re.search(rb'^\s*charset_aliases\s*=', outside, re.M):
    sys.exit('charset_aliases exists outside managed block; resolve manually')
desired = b'' if mode == 'revert' else block
if first is None:
    result = desired + data
else:
    result = b''.join(lines[:first]) + desired + b''.join(lines[last+1:])
Path(dest).write_bytes(result)
PYEDIT
protect_extra_conf() {
    [ "$(stat -c '%a' "$EXTRA_CONF")" = 600 ] || chmod 600 "$EXTRA_CONF"
}
restore_extra_conf() {
    if [ "$HAD_EXTRA" -eq 0 ]; then
        rm -f "$EXTRA_CONF"
    else
        protect_extra_conf
        cat "$WORK/original" > "$EXTRA_CONF"
        protect_extra_conf
    fi
}
dove() { (cd "$MAILCOW_DIR" && docker compose exec -T dovecot-mailcow "$@") 2>/dev/null; }
dove_config() { dove doveconf -n > "$WORK/live"; }
read_plugins() {
    local protocol="$1"
    if [ "$protocol" = global ]; then
        dove doveconf -h mail_plugins
    else
        dove doveconf -h -f "protocol=$protocol" mail_plugins
    fi
}
verify_live() {
    local protocol plugins word
    local -a original
    if [ "$MODE" != revert ]; then
        grep -Eq '^[[:space:]]*charset_aliases[[:space:]]*=[[:space:]]*ks_c_5601-1987=cp949[[:space:]]*$' "$WORK/live" || return 1
    else
        ! grep -Eq '^[[:space:]]*charset_aliases[[:space:]]*=' "$WORK/live" || return 1
    fi
    for protocol in global imap lmtp; do
        plugins=$(read_plugins "$protocol") || return 1
        if [ "$MODE" = revert ]; then
            [[ " $plugins " != *' charset_alias '* ]] || return 1
        else
            [[ " $plugins " == *' charset_alias '* ]] || return 1
        fi
        if [ -f "$WORK/plugins-$protocol" ]; then
            read -r -a original < "$WORK/plugins-$protocol"
            for word in "${original[@]}"; do
                [ "$word" = charset_alias ] && continue
                [[ " $plugins " == *" $word "* ]] || return 1
            done
        fi
    done
}
if [ "$MODE" != revert ]; then
    dove test -f /usr/lib/dovecot/lib20_charset_alias_plugin.so || die "charset_alias plugin unavailable; nothing changed"
fi
if cmp -s "$WORK/original" "$WORK/next"; then
    if [ "$MODE" = check ] && [ -f "$EXTRA_CONF" ]; then
        [ "$(stat -c '%a' "$EXTRA_CONF")" = 600 ] || die "extra.conf permissions differ; update required"
    elif [ "$MODE" = apply ]; then
        protect_extra_conf
    fi
    if [ "$MODE" != revert ]; then
        dove_config && verify_live || die "effective charset alias differs"
    fi
    log "already $MODE; no changes"
    exit 0
fi
if [ "$MODE" = check ]; then die "managed charset-alias block differs"; fi
command -v docker >/dev/null 2>&1 || die "docker not found; nothing changed"
if [ "$YES" -eq 0 ]; then
    [ -t 0 ] || die "Dovecot reload required; use -y for non-interactive execution"
    read -r -p 'Reload Dovecot (may disconnect IMAP/POP clients)? [y/N] ' answer
    [[ "$answer" =~ ^[Yy]$ ]] || die "cancelled; nothing changed"
fi
for protocol in global imap lmtp; do
    read_plugins "$protocol" > "$WORK/plugins-$protocol" || die "cannot read existing $protocol plugins; nothing changed"
done
BACKUP=$(mktemp "$EXTRA_CONF.bak.$(date +%Y%m%d-%H%M%S).XXXXXX")
cp "$WORK/original" "$BACKUP"
log "backup: $BACKUP"
PENDING=1
if [ "$MODE" != check ]; then
    [ -f "$EXTRA_CONF" ] || : > "$EXTRA_CONF"
    protect_extra_conf
fi
cat "$WORK/next" > "$EXTRA_CONF"
dove_config && verify_live || die "doveconf rejected charset alias; reload skipped"
dove_reload() { (cd "$MAILCOW_DIR" && docker compose exec -T dovecot-mailcow doveadm reload) >/dev/null 2>&1; }
# Do not forward Docker output: configuration diagnostics can include the API key.
log "Dovecot 설정을 다시 읽어 열린 IMAP·POP 연결이 한 번 끊깁니다"
if ! dove_reload; then
    restore_extra_conf
    PENDING=0
    dove_reload || log "original reload failed; manual recovery required"
    die "reload failed; original file restored (backup: $BACKUP)"
fi
PENDING=0
log "$MODE complete"
