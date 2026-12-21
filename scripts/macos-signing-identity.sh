#!/usr/bin/env bash
# Creates "FalaTrace Local Code Signing": a self-signed certificate, trusted for code signing only,
# in this user's login keychain. make install-helper, make install-studio and make dmg sign with it
# when it exists (src/macos/signing.ts).
#
# Why: an ad hoc signature is the code hash, so every rebuild is a "new" app to macOS and the
# Microphone, System Audio and Calendar permissions are asked again. Signed with this certificate,
# the app's designated requirement names the certificate instead of the hash, and the permissions
# survive rebuilds. No Apple account is involved and nothing leaves this Mac; the certificate is not
# trusted by any other Mac (it does not replace notarization).
#
# Idempotent: an existing identity is kept. Creating a new one means a new certificate, so the
# permissions are asked once more. The private key never leaves the temporary folder except into the
# keychain; the folder is removed on exit. Nothing is printed from the key.
set -euo pipefail

name="FalaTrace Local Code Signing"
keychain="$HOME/Library/Keychains/login.keychain-db"
openssl=/usr/bin/openssl   # LibreSSL: writes a PKCS#12 that `security import` reads.

if [ "$(uname -s)" != Darwin ]; then echo "Only on macOS." >&2; exit 1; fi

if /usr/bin/security find-identity -v -p codesigning | grep -qF "\"$name\""; then
  echo "The identity \"$name\" already exists; nothing changed."
  exit 0
fi

if /usr/bin/security find-certificate -c "$name" "$keychain" >/dev/null 2>&1; then
  echo "A certificate named \"$name\" is in the keychain but is not a valid code-signing identity." >&2
  echo "Remove it in Keychain Access (certificate and key), then run this again." >&2
  exit 1
fi

work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
umask 077

cat > "$work/openssl.cnf" <<EOF
[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = $name
[ext]
basicConstraints = critical, CA:false
keyUsage = critical, digitalSignature
extendedKeyUsage = critical, codeSigning
subjectKeyIdentifier = hash
EOF

"$openssl" req -x509 -newkey rsa:2048 -nodes -sha256 -days 3650 \
  -config "$work/openssl.cnf" -keyout "$work/key.pem" -out "$work/cert.pem" 2>/dev/null
# A random one-time passphrase: the PKCS#12 only lives until the import below.
pass="$("$openssl" rand -hex 24)"
"$openssl" pkcs12 -export -inkey "$work/key.pem" -in "$work/cert.pem" -name "$name" \
  -out "$work/identity.p12" -passout "pass:$pass"

# -T lets codesign use the key without asking each time (macOS may still ask once: "Always Allow").
/usr/bin/security import "$work/identity.p12" -k "$keychain" -P "$pass" -T /usr/bin/codesign
# Trusted for code signing only, for this user; macOS asks for the login password to confirm.
/usr/bin/security add-trusted-cert -r trustRoot -p codeSign -k "$keychain" "$work/cert.pem"

if /usr/bin/security find-identity -v -p codesigning | grep -qF "\"$name\""; then
  echo "Created \"$name\". Rebuild with make install-helper / make install-studio / make dmg;"
  echo "macOS asks for the permissions once more, then keeps them across rebuilds."
else
  echo "The certificate was imported but is not listed as a valid code-signing identity." >&2
  exit 1
fi
