#!/bin/sh
set -eu
export LC_ALL=C

command=${1:-PING}
case "$command" in
  PING) expected='+PONG' ;;
  BGSAVE) expected='+Background saving started' ;;
  *) exit 2 ;;
esac

# Verify the CA and Redis DNS name before sending AUTH and the command over
# one connection. Keep stdin open briefly so s_client can read both replies.
response=$(
  { printf '*2\r\n$4\r\nAUTH\r\n$%s\r\n%s\r\n*1\r\n$%s\r\n%s\r\n' "${#REDIS_PASSWORD}" "$REDIS_PASSWORD" "${#command}" "$command"; sleep 1; } |
  openssl s_client -quiet -no_ign_eof -connect redis:6379 -servername redis \
    -verify_hostname redis -verify_return_error -CAfile /run/redis-tls/ca.crt 2>/dev/null
) || exit 1
response=$(printf '%s' "$response" | tr -d '\r')
[ "$response" = "$(printf '+OK\n%s' "$expected")" ]
