# Sealed provider credentials (`accpc2` — R-1 Security Remediation)

Status: security-hardened specification (03-Dec-2026) superseding `accpc1`.

## 1. Problem
- SMPP v3.4 limits the bind password to 1–8 printable ASCII characters (§4.1.1, `provider-adapters/smpp/session.ts`).
- The environment secrets backend (`secrets/env-secrets.adapter.ts`, `SECURITY.md` §3) refuses any value shorter than 32 characters.
- Plaintext provider credentials must never be stored in configuration, logs, or databases, and the global `>= 32` policy must remain unrelaxed.

## 2. Envelope Format (`accpc2`)

```
accpc2.<kid>.<iv>.<ciphertext>.<tag>
```

| Property | Value |
|---|---|
| Version prefix | `accpc2` (legacy unpadded `accpc1.*` envelopes are rejected as `not_sealed` to prevent length-leakage downgrade) |
| Key identifier (`kid`) | Lower-case key id `[a-z0-9][a-z0-9_-]{0,31}` from `<kid>:<key>`, `--kek-id`, or non-secret deterministic `k_<sha256[0..12]>` fingerprint |
| Cipher & framing | AES-256-GCM over a **fixed-length 258-byte zero-padded frame** (`uint16BE(len) \|\| utf8_bytes \|\| 0x00*`) so ciphertext length (`344` base64url chars) never reveals whether the secret is 1, 8, or 256 bytes |
| IV & Tag | 12-byte random IV (`16` b64url chars) per seal; 16-byte GCM tag (`22` b64url chars) |
| Additional authenticated data | `accpc2\n<kid>\n<reference>` — cryptographically binds envelope version, key version, and exact `<backend>:<locator>` reference |
| KEK formats | Exact 32 bytes encoded as canonical 64-char hex (`openssl rand -hex 32`), 44-char base64, or 43-char base64url (mixed alphabets, non-zero trailing pad bits, and whitespace refused); optional `<kid>:` prefix |
| Memory hygiene | Transient plaintext, 258-byte padded frame, stdin chunk, and decoded 32-byte KEK `Buffer`s are zeroised in `finally` (`withDecodedKeks`); immutable V8 heap JS `string` values cannot be scrubbed in userland, so OS core dumps (`RLIMIT_CORE=0`) and Node inspector must remain disabled |

## 3. KEK Trust-Plane Separation & Rotation (`CR-6`)

### Why Same-Plane `env` Storage Is Only a QA Compensating Control
If both the sealed envelope (`env:SMPP_BIND_PASSWORD`) and the active KEK (`env:PROVIDER_CREDENTIAL_KEK`) live in the same `deploy/release.env` file and container `process.env`, any dump of `release.env` or `/proc/<pid>/environ` yields both ciphertext and key together. Single-plane `env` storage satisfies the `>= 32` length invariant syntactically, **not** cryptographic separation at rest.

### Sealing (`cli/provider-credential-seal.ts`)
`npm run provider-credential:seal -w @acc/api -- --reference <backend:locator> --secret-stdin [--kek-id <kid>] [--protocol smpp]`
- The credential is read from a pipe only, at most 1 KiB (`SEAL_STDIN_MAX_BYTES = 1024`). Arguments, prompts and the environment are refused. An unexpected argument is reported by flag name only (`--flag=(value withheld)`), never with its value.
- The credential's reference may not be the KEK's own reference. The resolver refuses that too.
- The KEK is resolved exactly as the service resolves it; transient KEK and stdin buffers are zeroised in `finally`.
- stdout carries only the envelope. Errors are fixed messages.

### Required Separation Model
`resolveProviderCredential` and `ProviderCredentialCache` (`secrets/provider-credential.ts`) accept an optional independent `kekSecrets?: SecretsPort` separate from the `secrets` port holding envelopes:
- **Target production/staged deployment:** Envelopes reside in Plane A (`secrets`: DB reference -> KMS/Vault secret manager or config store), while `PROVIDER_CREDENTIAL_KEK_REF` (and `PROVIDER_CREDENTIAL_KEK_PREVIOUS_REF`) reside in Plane B (`kekSecrets`: KMS/HSM unwrap, Vault Transit, or separate root-only tmpfs secret mount). Compromise of Plane A alone reveals only fixed-length `accpc2` ciphertexts.
- **Temporary QA pilot posture (`SECRETS_BACKEND=env`):** Set `PROVIDER_CREDENTIAL_KEK_FILE` to a separate root-owned `mode 600` file mounted independently from `release.env` so `SmppRuntimeModule` loads an isolated `kekSecrets` port rather than reading KEKs from `process.env`, forbid `docker compose config` in shared outputs, disable core dumps, and rotate/purge post-pilot.

### KEK File Reading and Platform Limits (P0-REV-04)

`EnvFileSecretsAdapter` opens `PROVIDER_CREDENTIAL_KEK_FILE` once and does every check on the opened descriptor, so the file that is validated is the file that is read. Known limits:

| Platform | Behaviour | Limitation |
|---|---|---|
| Linux, macOS, BSD | `O_NOFOLLOW` makes `open` fail when the final path component is a symlink (`ELOOP`; FreeBSD reports `EMLINK`); both are refused as "not a regular non-symlink file". | `O_NOFOLLOW` covers the **final component only**. A symlinked or writable parent directory is not detected: every directory on the path must be root-owned and not writable by the service user. |
| All POSIX | `O_NONBLOCK` keeps a FIFO or device from blocking the open; `fstat` then refuses any non-regular file. `nlink !== 1` is refused, so a hard link to another file cannot stand in for the KEK file. | Ownership (`uid`) is **not** checked; a `mode 600` file owned by another account the service can read is accepted. An owner check is a possible follow-up, not part of P0. |
| Windows | Node exposes no `O_NOFOLLOW`; the adapter falls back to an `lstat` pre-check before `open` (`KEK_FILE_NOFOLLOW_SUPPORTED === false`). | The fallback is racy (check then open), and POSIX mode bits are meaningless, so the permission check is skipped. Windows is not a supported host for SMPP pilots. |

The parser fails closed: a line that is not blank, a `#` comment or `NAME=value` refuses the whole file, as do unterminated or embedded quotes and a repeated name. Messages carry the line number only, never content.

### Zero-Downtime Rotation (`current` + `previous` KEK + Cache Invalidation)
1. Provision the new KEK under a distinct `<kid>` (e.g. `k2026-12:<hex>`), move the outgoing KEK to `previousKekReference`, and deploy/signal `invalidateAll()`.
2. Envelopes sealed under either `currentKek` or `previousKek` open transparently by matching `accpc2.<kid>.*`.
3. Re-seal credentials under the new `kid` via:
   ```bash
   printf '%s' "$PW" | npm run provider-credential:seal -w @acc/api -- \
     --reference env:SMPP_QA_BIND --kek-id k2026-12 --protocol smpp --secret-stdin
   ```
4. Once no active envelope references the old `kid`, remove `previousKekReference` and invoke `ProviderCredentialCache.invalidateAll()`.
5. `ProviderCredentialCache.invalidate(ref)` evicts both the in-cache `ResolvedCredential` and the underlying `SecretsPort.invalidate?.(ref)` cache (`EnvSecretsAdapter.cache` no longer pins rotated values permanently).

## 4. Migrating Legacy `accpc1` Envelopes
- **Hard break, no implicit fallback:** `unsealProviderCredential` and `resolveProviderCredential` strictly reject any `accpc1.*` string with `not_sealed`. No dual-version decoder is provided or permitted, because `accpc1` leaked exact secret length (critically fatal for 1–8 character SMPP passwords) and lacked `kid`-addressed rotation.
- **Cutover requirement:** Before enabling `SMPP_ADAPTER_ENABLED=true`, operators must re-seal every provider credential from source using `provider-credential:seal --reference <ref> --kek-id <kid> --protocol smpp --secret-stdin` to produce a `344`-char padded `accpc2.<kid>.*` envelope.

## 5. Unchanged & Open Requirements
- `EnvSecretsAdapter` still enforces `value.length >= 32` and refuses `SECRETS_BACKEND=env` when `APP_ENV=production`.
- `ADR-017` `M2-AR-1` (claim-bound database lookup) and `M2-AR-3` (two-person lifecycle) remain open and mandatory before commercial production launch.
