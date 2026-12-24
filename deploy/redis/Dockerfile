FROM redis:7.4.2-alpine

# The health check needs hostname verification, which redis-cli does not offer.
RUN redis_server_version="$(redis-server --version)" \
    && redis_cli_version="$(redis-cli --version)" \
    && apk info | sort > /tmp/packages-before \
    && apk add --no-cache openssl \
    && apk info | sort > /tmp/packages-after \
    && while IFS= read -r package; do grep -Fxq "$package" /tmp/packages-after || { echo "Package removed: $package" >&2; exit 1; }; done < /tmp/packages-before \
    && [ "$(redis-server --version)" = "$redis_server_version" ] \
    && [ "$(redis-cli --version)" = "$redis_cli_version" ] \
    && openssl version \
    && { openssl s_client -help > /tmp/openssl-help 2>&1 || true; } \
    && grep -Fq -- '-verify_hostname' /tmp/openssl-help \
    && grep -Fq -- '-verify_return_error' /tmp/openssl-help \
    && grep -Fq -- '-no_ign_eof' /tmp/openssl-help \
    && rm /tmp/packages-before /tmp/packages-after /tmp/openssl-help
COPY redis-healthcheck.sh /usr/local/bin/siem-redis-healthcheck
