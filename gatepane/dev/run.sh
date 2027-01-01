#!/bin/sh
# Builds and starts Gatepane with Lexware. Its key is made up, so Lexware refuses the requests that get through.
set -eu
cd "$(dirname "$0")/.."
export PATH="$HOME/.blood/bin:$PATH"

mkdir -p run/keys run/secrets
chmod 700 run/keys run/secrets
for name in "keys/Lexware API" "secrets/Example Database" "secrets/Example Mailbox"; do
  [ -s "run/$name" ] || (umask 077; openssl rand -hex 24 > "run/$name")
done
[ -s run/ca.pem ] && [ -s run/ca.key ] || openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -noenc -days 3650 \
  -subj "/CN=Gatepane CA" -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign" -keyout run/ca.key -out run/ca.pem
# Example permissions for development. Later changes from the website stay.
[ -s run/services.json ] || cp dev/services.json run/services.json

(cd web && npm ci && npm run build)
blood build -o bin/gatepane
# The first start needs a link for the management, which then invites everybody else.
[ -s run/people.json ] || bin/gatepane link dev/gatepane.yaml .
exec bin/gatepane dev/gatepane.yaml .
