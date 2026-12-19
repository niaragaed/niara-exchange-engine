# Pre-mainnet checklist: niara-exchange-engine

Everything this repository must do before any mainnet use. Today the engine is **testnet
only**: no real assets, no real money, no regulatory authorization. This list covers the
engine. The protocol-wide roadmap is in the spec,
`~/niara-exchange-solana/EXCHANGE-MULTICHAIN-DESIGN.md` §9.13, which is never edited from
here.

Each item points to where it is argued. An item is closed by a commit that cites it.

| # | Item | Where it is argued | Status |
|---|---|---|---|
| 1 | Capture a real 806-byte Wallet fixture once a devnet wallet migrates, and replace the DERIVED one. Today the 806-byte layout is tested only on an account built from a real 534-byte wallet, as its first owner action would grow it (`test/solana/niara-wallet-idl.test.ts`, "DERIVED, not on-chain"). Re-run `scripts/fetch-niara-wallet-fixtures.ts` once a devnet wallet has done an owner action after the 2026-12-16 upgrade, and check its size is 806 | `src/solana/niara-wallet.ts` (the three layouts); `docs/webauthn-intent-spec.md` §6 | Open: waits for a devnet wallet to migrate |
| 2 | Move the runtime from Node.js 22 (end of life 2027-04-30) to Node.js 26 LTS, as a separate, reviewed step after the E4d deploy | `docs/crypto-policy.md` §4.1 | Open |
| 3 | On-chain intent verification for every scheme (ed25519, EIP-712, WebAuthn), so that the operator cannot trade without the user | `docs/wallet-settlement-design.md` §6.1, item 3 (W9); spec §3.6 | Open (spec milestone) |
| 4 | Private RPC providers that accept X25519MLKEM768, checked on the `tls_upstream` line | `docs/crypto-policy.md` §4 | Open |
| 5 | The inbound TLS of the Railway edge: ask Railway, or measure from a browser | `docs/crypto-policy.md` §4 | Open |
| 6 | The EVM operator key in a KMS/HSM or a 256-bit envelope, not keystore v3 | `docs/crypto-policy.md` §4 | Open |
| 7 | Follow the Node.js security release line (https://nodejs.org/en/blog/vulnerability) and, on each release that touches the pinned major, repin the `Dockerfile` by tag and digest: check the tag and its multi-arch index digest on Docker Hub and the registry, update `docs/crypto-policy.md` §2 and §4 and the expected `tls_policy` line in `docs/deploy-railway.md`, run the typecheck and the suite on the new version, then deploy and check the `tls_policy` line. Last done in E4a3c: 22.24.0 (OpenSSL 3.5.10) | `docs/crypto-policy.md` §4, §4.1 | Recurring: on every Node.js security release, mainnet or not |
| 8 | Measure each mainnet's clock lag behind UTC (`scripts/measure-evm-clock-lag.py` for EVM, Clock sysvar reads for Solana, several runs) and set the settle deadline margins in `src/adapters/clock-margin.ts`: the testnet margins (Solana 3 s, Base Sepolia 2 s, Robinhood, Tempo, HyperEVM 3 s) do not carry over | `docs/settlement-idempotency.md` §7 | Open |
