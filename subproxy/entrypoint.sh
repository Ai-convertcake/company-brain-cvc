#!/bin/sh
# The container's disk is wiped on every sleep, so the login comes back from
# the worker's SUBSCRIPTION_AUTH_JSON secret (base64 of the proxy's auth file)
# on each start; the proxy refreshes the access token from its refresh token.
set -eu
umask 077
mkdir -p /data/auth
printf '%s' "$SUBSCRIPTION_AUTH_JSON" | base64 -d > /data/auth/antigravity.json
cat > /data/config.yaml <<CFG
config-version: 8
server:
  host: "0.0.0.0"
  port: 8317
management:
  secret-key: ""
  disable-control-panel: true
access:
  api-keys:
    - "internal"
oauth:
  auth-dir: "/data/auth"
CFG
exec /opt/cpa/cli-proxy-api -config /data/config.yaml
