#!/usr/bin/env bash
# scripts/guard-deploy-log.test.sh [GUARD]
#
# Tests scripts/guard-deploy-log.sh (or GUARD): clean output passes unchanged,
# a failing status is kept, and every secret marker is withheld and fails.
# Run by the Deploy guards workflow.
set -euo pipefail
g="${1:-scripts/guard-deploy-log.sh}"
out="$("$g" bash -c 'echo arn:ok')"
[ "$out" = "arn:ok" ] || { echo "::error::The log guard changed clean output."; exit 1; }
if "$g" bash -c 'exit 3'; then echo "::error::The log guard hid a failing command."; exit 1; fi
for sample in \
  '{\n  "Variables": {\n    "KEY": "canary-value"\n  }\n}\n' \
  '{\n  "Name": "x",\n  "SecretString": "canary-value"\n}\n' \
  '{\n  "Parameter": {\n    "Type": "SecureString",\n    "Value": "canary-value"\n  }\n}\n' \
  '-----BEGIN RSA PRIVATE KEY-----\ncanary-value\n'; do
  set +e
  out="$("$g" bash -c "printf '%b' '$sample'")"
  status=$?
  set -e
  if [ "$status" -eq 0 ] || printf '%s' "$out" | grep -q canary-value; then
    echo "::error::The log guard let a secret through: $sample"; exit 1
  fi
done
echo "The log guard passes clean output, keeps a failing status, and withholds and fails on a Lambda environment, a Secrets Manager or SSM secret, and a private key."
