#!/bin/sh
set -eu
umask 077

# The official entrypoint recursively chowns NEO4J_HOME. Keep bind-mounted
# sources outside it and create a fresh, container-owned copy on each start.
source_dir=/run/siem-neo4j-source
target_dir=/run/siem-neo4j-tls
install -d -o 0 -g 0 -m 711 "$target_dir"
rm -rf "$target_dir/bolt"
rm -f "$target_dir/health-truststore.p12"
install -d -o 7474 -g 7474 -m 700 "$target_dir/bolt" "$target_dir/bolt/trusted"
install -o 7474 -g 7474 -m 600 "$source_dir/private.key" "$target_dir/bolt/private.key"
install -o 7474 -g 7474 -m 644 "$source_dir/public.crt" "$target_dir/bolt/public.crt"
install -o 7474 -g 7474 -m 644 "$source_dir/trusted/ca.crt" "$target_dir/bolt/trusted/ca.crt"

# The health check uses a CA-only Java truststore; this password protects no
# private key. Rebuild it on every start, including after certificate rotation.
keytool -importcert -noprompt -alias siem-ca -file "$source_dir/ca.crt" \
  -keystore "$target_dir/health-truststore.p12" -storetype PKCS12 -storepass siem-health >/dev/null
chmod 600 "$target_dir/health-truststore.p12"

exec /startup/docker-entrypoint.sh "$@"
