#!/bin/sh
set -eu
umask 077

out=${1:-deploy/tls}
mkdir -p "$out/postgres" "$out/redis" "$out/neo4j/trusted"
chmod 755 "$out" "$out/postgres" "$out/redis" "$out/neo4j" "$out/neo4j/trusted"
if [ -e "$out/ca.key" ]; then
  echo "Refusing to overwrite existing CA material: $out/ca.key" >&2
  exit 1
fi

openssl genrsa -out "$out/ca.key" 4096
openssl req -x509 -new -nodes -key "$out/ca.key" -sha256 -days 3650 \
  -subj "/CN=SIEM internal deployment CA" -out "$out/ca.crt"
chmod 600 "$out/ca.key"
chmod 644 "$out/ca.crt"

issue() {
  name=$1
  san=$2
  dir="$out/$name"
  openssl genrsa -out "$dir/server.key" 3072
  openssl req -new -key "$dir/server.key" -subj "/CN=$name" -out "$dir/server.csr"
  printf 'subjectAltName=%s\nextendedKeyUsage=serverAuth\nkeyUsage=digitalSignature,keyEncipherment\nbasicConstraints=CA:FALSE\n' "$san" > "$dir/server.ext"
  openssl x509 -req -in "$dir/server.csr" -CA "$out/ca.crt" -CAkey "$out/ca.key" \
    -CAcreateserial -out "$dir/server.crt" -days 825 -sha256 -extfile "$dir/server.ext"
  cp "$out/ca.crt" "$dir/ca.crt"
  chmod 644 "$dir/server.crt" "$dir/ca.crt"
  chmod 600 "$dir/server.key"
  rm -f "$dir/server.csr" "$dir/server.ext"
}

issue postgres 'DNS:postgres'
issue redis 'DNS:redis'
issue neo4j 'DNS:neo4j'
cp "$out/neo4j/ca.crt" "$out/neo4j/trusted/ca.crt"
cp "$out/neo4j/server.key" "$out/neo4j/private.key"
cp "$out/neo4j/server.crt" "$out/neo4j/public.crt"
chmod 600 "$out/neo4j/private.key"
chmod 644 "$out/neo4j/public.crt" "$out/neo4j/trusted/ca.crt"

# Official images run services under fixed unprivileged UIDs. Restrict server
# keys to their owning service accounts while leaving only CA certificates
# readable by the backend. Run on Linux as root on the VM.
if [ "$(id -u)" -eq 0 ]; then
  chown 70:70 "$out/postgres/server.key"
  chown 999:999 "$out/redis/server.key"
  chown 7474:7474 "$out/neo4j/private.key"
else
  echo "Run as root on the VM so service key ownership can be secured." >&2
  exit 1
fi

echo "Created private CA and service certificates under $out. Keep ca.key offline after provisioning."
