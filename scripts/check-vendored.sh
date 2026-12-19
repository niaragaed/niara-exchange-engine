#!/usr/bin/env bash
# Compares the artifacts vendored into this repository (vendored.json) with the sibling
# repositories they come from, read only: niara_exchange IDL and build from
# ~/niara-exchange-solana, NiaraSettlement and the other ABIs and runtime code from
# /mnt/c/Users/henri/niara-contracts, the niara_wallet IDL and build from ~/niara-wallet,
# the dumped devnet binary from ~/niara-logs. Prints MATCH, MISMATCH or ABSENT per artifact
# with the recorded commit and the sibling's HEAD; exits non-zero unless all match.
#
# Run it before every vendoring and every deploy. The test suite does not read these
# repositories. Override a path with NIARA_EXCHANGE_SOLANA_DIR, NIARA_CONTRACTS_DIR,
# NIARA_WALLET_DIR or NIARA_LOGS_DIR. TESTNET ONLY.
set -euo pipefail
cd "$(dirname "$0")/.."
exec node scripts/check-vendored.ts "$@"
