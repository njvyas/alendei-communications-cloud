# Proposed temporary exception to the QA simulator-only policy: SMPP real-handset pilot

| Field | Value |
|---|---|
| Status | **PROPOSED — NOT APPROVED. Not in force.** |
| Prepared | 03-Dec-2026, under the CTO remediation authorisation of 03-Dec-2026 |
| Policy affected | `docs/qa/INTERNAL_QA_DEPLOYMENT.md` §"Simulator only" (no real provider, credential, webhook or customer contact on QA) |
| Approver | CTO (policy exception). Platform owner (credential and KEK custody). |
| Expiry | 14 calendar days from activation, or the end of the pilot, whichever comes first. Renewal requires a fresh approval. |

Until this document is marked APPROVED, with an approver and a date:
- QA stays simulator-only;
- `SMPP_ADAPTER_ENABLED` stays `false`;
- `REAL_PROVIDER_PERMITTED_RECIPIENTS` stays empty;
- no connection to a provider is attempted.

## 1. Purpose

The pilot proves that the generic SMPP adapter can submit DLT-compliant SMS to a real aggregator and that real handsets receive them. It also collects SMPP delivery receipts as **informational test evidence** (CTO decision R-3(b)).

The pilot does **not**:
- approve live, commercial or customer SMS;
- mark any message delivered on the strength of an SMPP receipt;
- give regulatory approval.

## 2. Scope (every limit is mandatory)

| Limit | Value | How it is enforced |
|---|---|---|
| Provider connections | **One** SMPP provider entry: one host, one bind (the adapter holds one session per provider entry), `throughputPerSecond` no higher than the provider's agreed limit | Runtime document `SMPP_PROFILE_FILE` (strict parser, R-2). The operator check before activation confirms exactly one `providers[]` entry |
| Organisations | **One** QA test organisation (synthetic; no customer data) | The pilot provider is assigned to that organisation only (`organization_provider_assignments`). Other organisations keep the simulator. This is an **operational control**: it is not enforced in code |
| Templates | DLT-approved template(s) registered to the principal entity, with matching header | `submit-plan.ts` refuses a submission without valid DLT metadata and header. The template's registration status itself is an **operational control** |
| Recipients | Explicitly allow-listed handsets, at most 10, E.164 | `REAL_PROVIDER_PERMITTED_RECIPIENTS` (R-9): every non-simulator submission to any other number is refused locally (`INVALID_RECIPIENT`) **before** the adapter is called; an empty list refuses all. The cap of 10 and the `+`-prefixed E.164 form are **code-enforced**: by the configuration schema at start-up and again by the executor, which refuses to start with a malformed or over-long list. The setting is refused when `APP_ENV=production` (see Environment) |
| Handsets | Company-owned test devices held by named QA staff. No customer or personal numbers | Operational control. The numbers are recorded only in the restricted pilot register, never in this repository or the evidence reports |
| Volume | At most 50 submissions in the pilot window | Operational control (plan §6). Throughput is capped by the profile's `throughputPerSecond` |
| Content | Synthetic test text that matches the approved template; no customer data, no links unless the template includes them | Operational control |
| Delivery status | ACC's trusted delivery status is **not** set from SMPP receipts | No receipt path to the delivery writer exists (R-3(b); `runtime-config.ts` refuses `receipts`). Receipts are logged as `evidence: 'smpp_receipt_informational'` only |
| Environment | QA host only | **Per-host configuration only.** `SMPP_ADAPTER_ENABLED` defaults to `false` and an empty `REAL_PROVIDER_PERMITTED_RECIPIENTS` refuses every real-provider send, so a host that does not set both is inert. The code refusal applies only when `APP_ENV=production`. Every release host currently runs `APP_ENV=staging` (`deploy/release.env.example`, until a non-env secrets backend exists), so **that refusal does not by itself distinguish QA from any other release host**. The activation record must show both settings are absent on every non-QA host |

## 3. Preconditions for approval

Each item needs evidence in the pilot folder before the CTO decides.

1. **Code and configuration**
   - Confirm that `SMPP_ADAPTER_ENABLED` and `REAL_PROVIDER_PERMITTED_RECIPIENTS` are absent on every release host other than QA (§2, Environment).
   - The remediation PR is reviewed independently, has green CI on its exact head and is merged with CTO approval.
   - The release containing it is deployed to QA under a separate deployment authorisation.
2. **Security re-review (ADR-014).** The ADR-014 threat model requires a re-review before any real provider is connected. That re-review must be completed and recorded.
3. **Provider facts.** The compatibility questionnaire (`smpp-provider-compatibility-questionnaire.md` in the remediation evidence) must be answered in writing by the provider. Without these answers the profile cannot be completed: host and port, TLS, bind type, `system_type`, DLT TLV tags and value format, receipt format and the provider's limits.
4. **Credential custody (R-1).**
   - The KEK is generated by the platform owner and held in a separate, root-only env file, apart from `release.env`.
   - The provider credential is sealed with `provider-credential:seal` on the QA host.
   - Only the envelope is stored. No plaintext credential exists in any file, ticket, chat or evidence.
5. **Egress.** A firewall/egress change is authorised separately, to the provider's SMPP host and port only.
6. **DLT.**
   - The principal entity ID, header and template IDs are confirmed as registered on the DLT platform for the pilot content.
   - *Regulatory point (TRAI TCCCPR 2018 and the operators' DLT rules): verify with a qualified professional before acting.*
7. **Handset register.** The allow-listed numbers belong to company devices. Each holder has acknowledged receiving test messages. The register is held under restricted access.
8. **Rollback rehearsed.** The §5 steps have been rehearsed on a non-QA environment, or read through by the operator with a second person.

## 4. Activation (only after APPROVED)

Each step is performed by the authorised operator and witnessed by a second person. The record holds key names and checksums only.

1. Record the QA release, `release.env` checksum and container state (before image).
2. Place the KEK in its separate env file under the reference named by `PROVIDER_CREDENTIAL_KEK_REF`. The file is owned by root with mode `0400` on the host. It is supplied to the API container's environment only, and is not copied with `release.env`.
3. Seal the credential from stdin and place the envelope under the profile's `credentialRef`.
4. Write the one-provider runtime document. Set `SMPP_PROFILE_FILE` to its absolute path inside the API container. Least privilege: the file is owned by root and readable only by the container's service user (for example mode `0440` with that user's group). It is never world-readable, and the worker does not run as root to read it. The document holds no secret, only references.
5. Set `REAL_PROVIDER_PERMITTED_RECIPIENTS` to the allow-listed handsets and `SMPP_ADAPTER_ENABLED=true`.
6. Assign the pilot provider to the one test organisation only.
7. Restart the dispatch worker, then confirm:
   - one `smpp session bound` log line;
   - no credential, host or recipient appears in any log.
8. Send one submission to an **unlisted company-owned test handset**, never a customer or personal number, in case the allow-list were misconfigured. Expect a local `INVALID_RECIPIENT`, no provider traffic and no message on that handset.
9. Run the test cases in the pilot plan (audit report Addendum A).

## 5. Rollback (any time; mandatory at expiry or on any stop condition)

1. Set `SMPP_ADAPTER_ENABLED=false` and empty `REAL_PROVIDER_PERMITTED_RECIPIENTS`, then restart the dispatch worker. Sessions unbind at shutdown (R-8). With SMPP disabled, every SMPP submission is refused locally.
2. Remove the pilot provider's assignment from the test organisation.
3. Remove the envelope, the KEK file and the runtime document from the host.
4. Revert the egress rule (separate authorisation).
5. Record the after state against the before image, then mark this exception CLOSED.

**Stop conditions (immediate rollback):**
- any message to a non-listed number;
- any credential or recipient found in a log;
- any provider complaint or DLT rejection pattern not covered by the plan;
- any unexpected bind or throughput behaviour;
- expiry.

## 6. Residual risks accepted by this exception

- **Host scoping.** QA-only use rests on per-host configuration (see §2, Environment). The `APP_ENV=production` refusal is not a host boundary while release hosts run `staging`.

- **KEK custody.** Under the `env` backend, the KEK and the envelope sit on the same host. A host compromise discloses the credential (`docs/PROVIDER_CREDENTIAL_SEALING.md` §3).
- **Organisation scoping.** It relies on provider assignment, an operational control. The recipient allow-list is the code-enforced backstop.
- **ADR-017 controls.** M2-AR-1 and M2-AR-3 remain open. This exception does not satisfy them for any non-QA use.

## 7. Approval record

| Role | Decision | Date |
|---|---|---|
| CTO | — | — |
| Platform owner (custody) | — | — |
