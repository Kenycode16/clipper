#!/bin/sh
set -eu

# Fail closed: refuse to start without the private-network egress filter unless the operator opts out explicitly.
if [ "${VOD_ENFORCE_EGRESS:-1}" != 0 ] || [ -n "${FLY_APP_NAME:-}" ]; then
    nft -f /srv/clipper/egress.nft
fi

work_dir="${VOD_WORK_DIR:-/tmp/clipper-vod}"
install -d -m 0700 -o clipper -g clipper -- "$work_dir"
chown -hR clipper:clipper -- "$work_dir"
exec setpriv --reuid=clipper --regid=clipper --init-groups --inh-caps=-all \
    --ambient-caps=-all --bounding-set=-all --no-new-privs -- "$@"
