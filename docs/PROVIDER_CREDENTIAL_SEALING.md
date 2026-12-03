# Sealed provider credentials (R-1)

Status: proposed with its implementation, 03-Dec-2026. Under the CTO remediation authorisation of 03-Dec-2026, item R-1. Not merged; not deployed.

## 1. Problem
- SMPP v3.4 limits the bind password to 8 printable characters (§4.1.1, `provider-adapters/smpp/session.ts`).
- The only implemented secrets backend (`env`) refuses any value shorter than 32 characters (`secrets/env-secrets.adapter.ts`; `SECURITY.md` §3).
- So no valid SMPP password could be supplied at all.

The authorisation sets three constraints:
- the global secrets policy must not be weakened;
- no credential may be stored in plaintext;
- the mechanism must be provider-neutral.

## 2. Design
A provider credential is stored only as a **sealed envelope**:

```
accpc1.<iv>.<ciphertext>.<tag>      each part base64url, no padding
```

| Property | Value |
|---|---|
| Cipher | AES-256-GCM, 12-byte random IV per seal, 16-byte tag |
| Additional authenticated data | `accpc1\n<reference>`: the envelope opens only under the exact reference it was sealed for, so envelopes cannot be swapped between providers |
| Key-encryption key (KEK) | 32 random bytes, configured as base64/base64url (43–44 characters), named by the secrets reference `PROVIDER_CREDENTIAL_KEK_REF` |
| Credential size | 1–256 UTF-8 bytes; protocol limits are applied by the adapter (SMPP: at most 8 printable ASCII characters) |
| Envelope size | always more than 32 characters, so it satisfies the unchanged global policy |

### Resolution path (`secrets/provider-credential.ts`)
1. Both references (credential and KEK) must be `<backend>:<locator>` and name the configured backend; otherwise the request fails closed before any lookup (M2-AR-5).
2. `SecretsPort.resolve(credentialRef)` returns the envelope. The global policy applies unchanged.
3. `SecretsPort.resolve(PROVIDER_CREDENTIAL_KEK_REF)` returns the KEK. The global policy applies unchanged.
4. The envelope is opened in memory into a `ResolvedCredential`, which renders as `[REDACTED]` in JSON, string and inspect form.
5. Anything other than an envelope is refused (`not_sealed`). **Plaintext provider credentials are accepted from no backend.**

The 60-second cache and explicit invalidation (M2-AR-4) are unchanged. Errors are fixed codes (`kek_unavailable`, `kek_invalid`, `not_sealed`, `unseal_failed` and the existing ones) and never carry a reference, value, key or envelope (M2-AR-2).

### Sealing (`cli/provider-credential-seal.ts`)
`npm run provider-credential:seal -w @acc/api -- --reference <backend:locator> --secret-stdin`
- The credential is read from a pipe only, at most 1 KiB. Arguments, prompts and the environment are refused. An unexpected argument is reported by flag name only, never with its value.
- The credential's reference may not be the KEK's own reference. The resolver refuses that too.
- The KEK is resolved exactly as the service resolves it.
- stdout carries only the envelope. Errors are fixed messages.

## 3. What this does and does not protect
| Threat | Effect |
|---|---|
| Credential copied from an environment dump, a config diff, a support bundle or a log of `release.env` alone | Not disclosed: only the envelope is there |
| Envelope moved to another provider's reference | Refused (AAD binding) |
| Envelope altered | Refused (GCM tag) |
| Plaintext entered by mistake in place of an envelope | Refused (`not_sealed`); nothing binds |
| Attacker holding **both** the envelope and the KEK, or the running process memory | **Not protected.** This is the residual risk |

**Residual risk and required custody.** With the `env` backend, the KEK is also an environment value. The control is only meaningful if the KEK is held apart from `release.env`: a separate env file, readable by root only, under owner custody, excluded from routine copies of `release.env`. A managed backend (ADR-017, backend not yet selected) removes this risk without changing the envelope format.

## 4. Operating procedure (QA pilot)
1. The owner generates a KEK (32 random bytes, base64) and stores it under its own reference in the separate, root-only env file.
2. The authorised provisioner pipes the provider credential into the sealing command on the host that holds the KEK, and places the envelope under the credential's reference.
3. The credential is never sent by chat or e-mail, and never placed in a commit, ticket or evidence file.
4. **Rotation of the credential:** seal the new value and replace the envelope; a refused bind invalidates the cache at once.
5. **Rotation of the KEK:** reseal every envelope under the new KEK, then switch `PROVIDER_CREDENTIAL_KEK_REF`. There is no dual-KEK window in this version.

## 5. Unchanged and not waived
- `EnvSecretsAdapter` and its 32-character minimum are unchanged, and tested as unchanged in `provider-credential-seal.spec.ts`.
- ADR-017 M2-AR-1 (claim-bound database read) and M2-AR-3 (two-person lifecycle) remain open and mandatory before commercial use. There is no `provider_credentials` table.
- The SMPP bind-time resolution deviation (27-Nov-2026) is unchanged.

## 6. Tests
- `secrets/provider-credential-seal.spec.ts` covers:
  - round trip, fresh IV per seal, AAD binding, tampering, wrong key, non-envelopes, size limits and key decoding;
  - error messages free of secrets;
  - the global policy unchanged: a plaintext 8-character value is still refused, and its envelope is accepted.
- `secrets/provider-credential.spec.ts` covers sealed-only resolution, KEK failures by code, and cache behaviour.
- `cli/provider-credential-seal.spec.ts` covers argument refusal, stdin-only input and fixed error messages.
- `provider-adapters/smpp/smpp-am1.spec.ts` covers bind against the fake SMSC with a sealed credential. The redaction sweep also excludes the KEK and envelopes.
