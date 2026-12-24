FROM redis:7.4.2-alpine

# The health check needs hostname verification, which redis-cli does not offer.
RUN apk info -vv | sort > /tmp/packages-before \
    && apk add --no-cache openssl \
    && apk info -vv | sort > /tmp/packages-after \
    && while IFS= read -r package; do grep -Fxq "$package" /tmp/packages-after || exit 1; done < /tmp/packages-before \
    && rm /tmp/packages-before /tmp/packages-after
COPY redis-healthcheck.sh /usr/local/bin/siem-redis-healthcheck
