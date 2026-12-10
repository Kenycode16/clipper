#!/bin/sh
set -eu

if [ "${VOD_ENFORCE_EGRESS:-0}" = 1 ] || [ -n "${FLY_APP_NAME:-}" ]; then
    nft -f /srv/clipper/egress.nft
fi

install -d -m 0700 -o clipper -g clipper "${VOD_WORK_DIR:-/tmp/clipper-vod}"
exec setpriv --reuid=clipper --regid=clipper --init-groups --inh-caps=-all \
    --ambient-caps=-all --bounding-set=-all --no-new-privs -- "$@"
