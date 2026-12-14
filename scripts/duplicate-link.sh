#!/usr/bin/env bash
# Paystack TEST MODE only. Creates a second payment link for an existing invoice, so a duplicate
# payment can be demonstrated: same customer email, tagged with the same invoice number.
# Usage: scripts/duplicate-link.sh INV-004 chioma.obi@example.com 40000
# The email and amount must match the invoice exactly, or check_payment won't count it.
set -euo pipefail

if [[ $# -ne 3 ]]; then
  echo "Usage: $0 <invoice id> <customer email> <amount in naira>" >&2
  exit 1
fi
invoice=$1 email=$2 naira=$3

key=$(grep '^PAYSTACK_SECRET_KEY=' .dev.vars | cut -d= -f2- | tr -d "\"' \t\r")
if [[ $key != sk_test_* ]]; then
  echo "Refusing: .dev.vars has no Paystack test key (sk_test_...)." >&2
  exit 1
fi

reference="$invoice-dup-$(openssl rand -hex 3)"
curl -s https://api.paystack.co/transaction/initialize \
  -H "Authorization: Bearer $key" -H "Content-Type: application/json" \
  -d "{\"email\":\"$email\",\"amount\":$((naira * 100)),\"currency\":\"NGN\",\"reference\":\"$reference\",\"metadata\":{\"invoice_id\":\"$invoice\"}}" \
  | python3 -c 'import sys, json
d = json.load(sys.stdin)
print(d["data"]["authorization_url"] if d.get("status") else "Paystack refused: " + d.get("message", ""))'
