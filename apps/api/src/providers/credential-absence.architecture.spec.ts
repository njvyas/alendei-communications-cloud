import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * Phase 2 invariant — **Phase 2 contains no provider credential storage or
 * runtime credential implementation** (ADR-013 PD-2, F-1; `PROVIDER_ADAPTER.md`
 * §4a; D-2 hardening). The only secret resolution in the codebase is the
 * deployment plane behind `SecretsPort` (`apps/api/src/secrets/`); every other
 * use is pinned here by name, so a new credential type, port, resolver or
 * resolution path fails this test until it is reviewed.
 *
 * Comments are stripped before matching: documentation about credential
 * concepts is allowed; code is not.
 */
const ROOT = join(__dirname, '..', '..', '..', '..');
const SECRETS = 'apps/api/src/secrets/';

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'test' ? [] : sources(path);
    return path.endsWith('.ts') && !/\.(spec|int-spec|sec-spec)\.ts$/.test(path) ? [path] : [];
  });
}
const strip = (text: string) =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
    .replace(/^import\s[\s\S]*?;$/gm, '');
const files = ['apps/api/src', 'packages/contracts/src', 'packages/db/src']
  .flatMap((dir) => sources(join(ROOT, dir)))
  .map((path) => ({ rel: relative(ROOT, path), text: strip(readFileSync(path, 'utf8')) }));
const outsideSecrets = files.filter((f) => !f.rel.startsWith(SECRETS));
const matches = (pattern: RegExp, render: (f: { rel: string }, m: RegExpMatchArray) => string) =>
  [
    ...new Set(
      outsideSecrets.flatMap((f) => [...f.text.matchAll(pattern)].map((m) => render(f, m))),
    ),
  ].sort();

/**
 * SMPP P1 (CTO authorisation 04-Dec-2026; ADR-013 and ADR-017 amendments): the one migration
 * that stores provider bind credentials, and every credential-shaped identifier it may contain.
 * Each is an identifier of the sealed-envelope table and its guards, the dedicated NOLOGIN
 * owner, the worker's definer lookup, the catalogue permission, or one of the bind-field NAMES
 * that the profile CHECK refuses (`password`, `passwd`, `secret`, `bindPassword`,
 * `credentialRef`, `credential`). A new identifier fails the scan below until it is reviewed.
 */
const SMPP_P1_MIGRATION = '0071_smpp_p1_provider_credential_storage.sql';
const SMPP_P1_STORAGE_0071 = new Set([
  'provider_credentials',
  'provider_credentials_created_active',
  'provider_credentials_created_by_user_id_idx',
  'provider_credentials_created_by_user_id_users_id_fk',
  'provider_credentials_envelope_format',
  'provider_credentials_envelope_kid',
  'provider_credentials_immutable',
  'provider_credentials_kek_id_format',
  'provider_credentials_one_active_key',
  'provider_credentials_platform_insert',
  'provider_credentials_platform_read',
  'provider_credentials_platform_update',
  'provider_credentials_provider_id_providers_id_fk',
  'provider_credentials_provider_version_key',
  'provider_credentials_retired_at',
  'provider_credentials_retired_at_once',
  'provider_credentials_smpp_credential_owner_select',
  'provider_credentials_status',
  'provider_credentials_status_forward',
  'provider_credentials_version_advances',
  'provider_credentials_version_positive',
  'fn_provider_credentials_guard',
  'trg_provider_credentials_configuration_changed',
  'trg_provider_credentials_guard',
  'trg_provider_credentials_live_smpp',
  // DBSEC-7: a provider's deletion, or its move off smpp, revokes its active credential.
  'fn_providers_revoke_credentials',
  'trg_providers_revoke_credentials',
  'acc_smpp_credential_owner',
  'providers_smpp_credential_owner_select',
  'app_smpp_bind_credential',
  // the permission key providers.credentials.manage
  'credentials',
  // the profile CHECK: the bind-field names it refuses, and its constraint name
  'provider_smpp_profiles_no_secret_field',
  'password',
  'passwd',
  'secret',
  'bindPassword',
  'credentialRef',
  'credential',
]);

/**
 * SMPP P1 threat-model remediation (migration 0072; findings F-1..F-4, F-6): the second and last
 * migration that may name provider_credentials. It creates no table or column and grants no
 * table privilege; each identifier below is a trigger, function or constraint of the 0071
 * table, the definer owner it hardens, or the bind lookup whose EXECUTE moves to
 * acc_smpp_session. `PASSWORD` is the `PASSWORD NULL` clause; `credential` is message text.
 */
const SMPP_P1_REMEDIATION_MIGRATION = '0072_smpp_p1_threat_model_remediation.sql';
const SMPP_P1_REMEDIATION_0072 = new Set([
  'provider_credentials',
  'provider_credentials_created_active',
  'provider_credentials_created_by_self',
  'provider_credentials_immutable',
  'provider_credentials_retired_at_once',
  'provider_credentials_status_forward',
  'provider_credentials_version_advances',
  'fn_provider_credentials_guard',
  'fn_provider_credentials_configuration_changed',
  'trg_provider_credentials_configuration_changed',
  'trg_provider_credentials_configuration_inserted',
  'trg_provider_credentials_configuration_updated',
  'trg_provider_credentials_0_serialize',
  'acc_smpp_credential_owner',
  'app_smpp_bind_credential',
  'PASSWORD',
  'credential',
]);

/** Provider code: the registry, the adapters, their contracts and the catalogue schema. */
const isProviderCode = (rel: string) =>
  /^apps\/api\/src\/(providers|provider-adapters)\//.test(rel) ||
  /^packages\/contracts\/src\/(provider[\w-]*|providers)\.ts$/.test(rel) ||
  rel === 'packages/db/src/schema/providers.ts';

describe('Phase 2 has no provider credential storage or runtime credential implementation (D-2)', () => {
  it('scans the backend: provider code, the secrets module and both packages are in view', () => {
    const rels = files.map((f) => f.rel);
    expect(rels).toContain('apps/api/src/secrets/secrets.port.ts');
    expect(rels).toContain('apps/api/src/providers/provider-registry.service.ts');
    expect(rels).toContain('apps/api/src/provider-adapters/simulator.adapter.ts');
    expect(rels).toContain('packages/contracts/src/provider-adapter.ts');
    expect(rels).toContain('packages/db/src/schema/providers.ts');
    expect(files.filter((f) => isProviderCode(f.rel)).length).toBeGreaterThan(20);
  });

  it('only the pinned deployment-plane files reach the secrets module, and no provider code does', () => {
    const users = outsideSecrets
      .filter((f) =>
        /\b(SECRETS_PORT|SecretsPort|SecretsModule|EnvSecretsAdapter|parseSecretReference|SecretResolutionError)\b/.test(
          f.text,
        ),
      )
      .map((f) => f.rel)
      .sort();
    expect(users).toEqual([
      'apps/api/src/app.module.ts', // registers SecretsModule
      'apps/api/src/auth/jwt.service.ts', // the JWT signing secret
      'apps/api/src/cli/bootstrap.ts', // the bootstrap administrator password
      'apps/api/src/cli/dev-fixture/environment.ts', // the dev/test fixture passwords
      // R-1 (03-Dec-2026): the operator's sealing command resolves the provider credential
      // key-encryption key (deployment plane); it reads the credential from stdin, never stores it.
      'apps/api/src/cli/provider-credential-seal.ts',
      'apps/api/src/common/http/http.module.ts', // the cursor-signing key
      // R-2 (CTO authorisation 03-Dec-2026): the SMPP deployment plane builds the provider
      // credential cache (sealed envelopes, R-1) and hands provider code only a token.
      'apps/api/src/provider-runtime/smpp-runtime.module.ts',
      // Phase 5.0 PR-C: the ingress-key pepper (OD-6) and the simulator's NON-PRODUCTION
      // receipt-signing key (spec §E.4) — deployment plane, not provider credentials.
      'apps/api/src/webhooks/webhook-key-material.module.ts',
    ]);
    expect(users.filter(isProviderCode)).toEqual([]);
  });

  it('every secret resolution outside the secrets module is a pinned deployment-plane reference — no new resolution path', () => {
    expect(
      matches(
        /\b(\w*secrets?\w*)\s*\.\s*resolve\s*\(\s*([^)]*?)\s*\)/gi,
        (f, m) => `${f.rel}: ${m[1]}.resolve(${m[2]})`,
      ),
    ).toEqual([
      'apps/api/src/auth/jwt.service.ts: secrets.resolve(this.config.secrets.jwtSecretRef)',
      'apps/api/src/cli/bootstrap.ts: secrets.resolve(passwordRef)',
      'apps/api/src/cli/dev-fixture/environment.ts: secrets.resolve(operatorRef)',
      'apps/api/src/cli/dev-fixture/environment.ts: secrets.resolve(userRef)',
      // R-1: the sealing command resolves the key-encryption key only (deployment plane).
      'apps/api/src/cli/provider-credential-seal.ts: secrets.resolve(kekReference)',
      'apps/api/src/common/http/http.module.ts: secrets.resolve(config.secrets.jwtSecretRef)',
      // SMS R1 W1-6/W1-7 (owner authorisation 27-Nov-2026, item 4): the SMPP bind credential, by
      // reference only. The profile holds a `<backend>:<locator>` reference; the secrets module
      // (`secrets/provider-credential.ts`) resolves it, at each bind, into a redacted
      // `ResolvedCredential` (M2-AR-2, -4, -5); the session reveals it only into the bind PDU.
      // Provider code does not import the secrets module: the cache is injected.
      // The call is the injected `ProviderCredentialCache.resolve(credentialRef)`; the adapter
      // never holds SecretsPort. This deviates from ADR-017 §2 item 2 (executor-side, per call):
      // an SMPP session binds once, not per submission.
      'apps/api/src/provider-adapters/smpp/smpp.adapter.ts: bindSecrets.resolve(ref)',
      'apps/api/src/webhooks/webhook-key-material.module.ts: secrets.resolve(reference)',
    ]);
  });

  it('no credential type, interface, class, enum or exported symbol is declared outside the secrets module beyond the pinned user-authentication ones', () => {
    expect(
      matches(
        /\b(?:(?:interface|type|class|enum)\s+|export\s+(?:const|function|let)\s+)(\w*(?:credential|secret)\w*)/gi,
        (f, m) => `${f.rel}: ${m[1]}`,
      ),
    ).toEqual([
      'apps/api/src/iam/credential.service.ts: CredentialService', // password hashing (identity)
      'apps/api/src/openapi/accepted-credentials.decorator.ts: ACCEPTED_CREDENTIALS', // request credentials
      'apps/api/src/openapi/accepted-credentials.decorator.ts: AcceptedCredentials',
      'apps/api/src/openapi/accepted-credentials.decorator.ts: CREDENTIALS',
      'apps/api/src/openapi/accepted-credentials.decorator.ts: Credential',
      // SMS R1 W1-6/W1-7 (owner authorisation 27-Nov-2026, item 4): the SMPP bind credential, by
      // reference only. The profile holds a `<backend>:<locator>` reference; the secrets module
      // (`secrets/provider-credential.ts`) resolves it, at each bind, into a redacted
      // `ResolvedCredential` (M2-AR-2, -4, -5); the session reveals it only into the bind PDU.
      // Provider code does not import the secrets module: the cache is injected.
      'apps/api/src/provider-adapters/smpp/profile.ts: SMPP_CREDENTIAL_REFERENCE',
      'apps/api/src/provider-adapters/smpp/session.ts: SmppBindSecret',
      // R-2: the source interface moved, unchanged, out of the adapter into its config types.
      'apps/api/src/provider-adapters/smpp/smpp-config.ts: SmppBindSecretSource',
      // SMPP P1 (CTO authorisation 04-Dec-2026; ADR-017 amendment §2.1, §2.3): the MASKED status
      // contract of a stored bind credential — configured, version, kekId, updatedAt. No value,
      // envelope or reference field exists in any of these shapes. No route uses them until P3.
      'packages/contracts/src/provider-smpp.ts: PROVIDER_CREDENTIAL_STATUSES',
      'packages/contracts/src/provider-smpp.ts: ProviderCredentialStatus',
      'packages/contracts/src/provider-smpp.ts: ProviderCredentialStatusDto',
      'packages/db/src/cli/role-reconcile.ts: RoleCredential', // database role passwords (deployment plane)
    ]);
  });

  it('provider code names no credential or secret beyond the pinned refusals, request-credential plumbing and the simulated rejection', () => {
    const found = [
      ...new Set(
        files
          .filter((f) => isProviderCode(f.rel))
          .flatMap((f) =>
            [...f.text.matchAll(/[\w-]*(?:credential|secret|passw|api_?key)[\w-]*/gi)].map(
              (m) => `${f.rel}: ${m[0]}`,
            ),
          ),
      ),
    ].sort();
    expect(found).toEqual(
      [
        // The simulated INVALID_CREDENTIALS behaviour and its message (no credential is held).
        'apps/api/src/provider-adapters/simulator.adapter.ts: INVALID_CREDENTIALS',
        'apps/api/src/provider-adapters/simulator.adapter.ts: credential',
        'packages/contracts/src/provider-adapter.ts: INVALID_CREDENTIALS',
        // Request authentication on the routes (the caller's session, not a provider credential).
        'apps/api/src/providers/channels.controller.ts: AUTH_CREDENTIAL_REQUIRED',
        'apps/api/src/providers/channels.controller.ts: AcceptedCredentials',
        'apps/api/src/providers/organization-provider-assignments.controller.ts: AcceptedCredentials',
        'apps/api/src/providers/provider-circuit-policy.controller.ts: AcceptedCredentials',
        'apps/api/src/providers/providers.controller.ts: AcceptedCredentials',
        // The refusal of secret-named capability keys and its message.
        'apps/api/src/providers/provider-registry.service.ts: SECRET_KEY_FORBIDDEN',
        'apps/api/src/providers/provider-registry.service.ts: credential',
        'apps/api/src/providers/provider-registry.service.ts: non-secret',
        'packages/contracts/src/providers.ts: api_key',
        'packages/contracts/src/providers.ts: apikey',
        'packages/contracts/src/providers.ts: credential',
        'packages/contracts/src/providers.ts: passwd',
        'packages/contracts/src/providers.ts: password',
        'packages/contracts/src/providers.ts: secret',
        // SMS R1 W1-6/W1-7 (owner authorisation 27-Nov-2026, item 4): the SMPP bind credential, by
        // reference only. The profile holds a `<backend>:<locator>` reference; the secrets module
        // (`secrets/provider-credential.ts`) resolves it, at each bind, into a redacted
        // `ResolvedCredential` (M2-AR-2, -4, -5); the session reveals it only into the bind PDU.
        // Provider code does not import the secrets module: the cache is injected.
        'apps/api/src/provider-adapters/smpp/profile.ts: SMPP_CREDENTIAL_REFERENCE',
        'apps/api/src/provider-adapters/smpp/profile.ts: credentialRef',
        'apps/api/src/provider-adapters/smpp/session.ts: BIND_PASSWORD',
        'apps/api/src/provider-adapters/smpp/session.ts: SmppBindSecret',
        'apps/api/src/provider-adapters/smpp/session.ts: bind_secret_unavailable',
        'apps/api/src/provider-adapters/smpp/session.ts: bind_secret_unusable',
        'apps/api/src/provider-adapters/smpp/session.ts: credential',
        'apps/api/src/provider-adapters/smpp/session.ts: invalidateCredential',
        'apps/api/src/provider-adapters/smpp/session.ts: password',
        'apps/api/src/provider-adapters/smpp/session.ts: secret',
        'apps/api/src/provider-adapters/smpp/smpp-transport.ts: password',
        'apps/api/src/provider-adapters/smpp/smpp.adapter.ts: SmppBindSecretSource',
        'apps/api/src/provider-adapters/smpp/smpp.adapter.ts: bindSecrets',
        'apps/api/src/provider-adapters/smpp/smpp.adapter.ts: credential',
        'apps/api/src/provider-adapters/smpp/smpp.adapter.ts: credentialRef',
        'apps/api/src/provider-adapters/smpp/smpp.adapter.ts: invalidateCredential',
        // R-2 (CTO authorisation 03-Dec-2026): registration. The module passes the injected
        // credential source (a token from the deployment plane) to the adapter; the config types
        // and runtime token name that source. Provider code still holds no SecretsPort and no value.
        'apps/api/src/provider-adapters/provider-adapters.module.ts: bindSecrets',
        'apps/api/src/provider-adapters/smpp/smpp-config.ts: SmppBindSecret',
        'apps/api/src/provider-adapters/smpp/smpp-config.ts: SmppBindSecretSource',
        'apps/api/src/provider-adapters/smpp/smpp-runtime.ts: SmppBindSecretSource',
        'apps/api/src/provider-adapters/smpp/smpp-runtime.ts: bindSecrets',
        // SMPP P1 (CTO authorisation 04-Dec-2026): the masked-status contract only (see above).
        'packages/contracts/src/provider-smpp.ts: PROVIDER_CREDENTIAL_STATUSES',
        'packages/contracts/src/provider-smpp.ts: ProviderCredentialStatus',
        'packages/contracts/src/provider-smpp.ts: ProviderCredentialStatusDto',
      ].sort(),
    );
  });

  it('no code and no migration names provider_credentials, and the Phase 2 migrations declare nothing credential-shaped', () => {
    expect(
      files
        .filter((f) => /provider_?credentials?|providerCredentials?/i.test(f.text))
        .map((f) => f.rel),
    ).toEqual(
      [
        // SMS R1 W1-6/W1-7 (owner item 4): resolution of a provider credential REFERENCE inside
        // the secrets module (M2-AR-2, -4, -5). No table, column or stored value: the migration
        // check below still forbids `provider_credentials` in every migration.
        'apps/api/src/secrets/provider-credential.ts',
        // R-1 (CTO authorisation 03-Dec-2026): sealing of a provider credential (AES-256-GCM
        // envelope bound to its reference), inside the secrets module. Pure: no table, column,
        // stored value or I/O; the envelope itself lives in the secrets backend.
        'apps/api/src/secrets/provider-credential-seal.ts',
        // R-1: the operator's sealing command (stdin in, envelope out; nothing stored).
        'apps/api/src/cli/provider-credential-seal.ts',
        // R-1/R-2: the key-encryption key REFERENCE setting (PROVIDER_CREDENTIAL_KEK_REF) and the
        // deployment plane that builds the credential cache. References only; no table or value.
        'apps/api/src/config/app-config.service.ts',
        'apps/api/src/config/env.schema.ts',
        'apps/api/src/provider-runtime/smpp-runtime.module.ts',
        // SMPP P1 (CTO authorisation 04-Dec-2026; ADR-017 amendment §2.1–§2.2): the ONLY code
        // that names the provider_credentials table — inside the secrets module, parameterised
        // SQL, masked status out, the worker's envelope only through app_smpp_bind_credential.
        // Not registered with Nest in P1 (no route, worker or session reaches it).
        'apps/api/src/secrets/provider-credential-store.ts',
        // SMPP P1: the masked-status contract (no table access; types and constants only).
        'packages/contracts/src/provider-smpp.ts',
      ].sort(),
    );
    const dir = join(ROOT, 'packages/db/migrations');
    const migrations = readdirSync(dir)
      .filter((n) => /^\d{4}_.*\.sql$/.test(n))
      .map((n) => ({
        n,
        sql: readFileSync(join(dir, n), 'utf8')
          .replace(/--.*$/gm, '')
          .replace(/\/\*[\s\S]*?\*\//g, ''),
      }));
    expect(migrations.filter((m) => m.n.startsWith('0024_')).length).toBe(1);
    // SMPP P1 (CTO authorisation 04-Dec-2026): migration 0071 is the one migration that creates
    // provider_credentials; 0072 (threat-model remediation) is the only other one that names it.
    // Both shapes are pinned exactly in the P1 tests below.
    expect(migrations.filter((m) => /provider_credentials/i.test(m.sql)).map((m) => m.n)).toEqual([
      SMPP_P1_MIGRATION,
      SMPP_P1_REMEDIATION_MIGRATION,
    ]);
    const phase2 = migrations.filter((m) => Number(m.n.slice(0, 4)) >= 18);
    // 0018–0024 at the end of Phase 2; a later migration is checked the same way.
    expect(phase2.length).toBeGreaterThanOrEqual(7);
    // ADR-015 R-2 (migration 0025) narrows privileges on identity credential
    // columns that already exist; it creates no table or column. Its references
    // are exactly these existing identifiers — anything else still fails here.
    const IDENTITY_BACKSTOP_0025 = new Set([
      'actor_api_key_id',
      'api_keys',
      'mfa_secret_ref',
      'password_hash',
      'password_updated_at',
      'trg_api_keys_org_id_immutable',
      'trg_api_keys_revocation_terminal',
    ]);
    const adr015 = migrations.find((m) => m.n.startsWith('0025_'));
    expect(adr015).toBeDefined();
    expect(adr015!.sql).not.toMatch(/CREATE\s+TABLE|ADD\s+COLUMN/i);
    // ADR-015 R-5 (migration 0026) classifies the existing permission catalogue;
    // its only credential-shaped references are the three existing
    // `api_keys.*` permission keys it names. It creates no table, and its only
    // new columns are on `permissions`.
    const PERMISSION_KEYS_0026 = new Set(['api_keys']);
    const adr015Classification = migrations.find((m) => m.n.startsWith('0026_'));
    expect(adr015Classification).toBeDefined();
    expect(adr015Classification!.sql).not.toMatch(/CREATE\s+TABLE/i);
    expect(
      [
        ...adr015Classification!.sql.matchAll(/ADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?(\w+)/gi),
      ].map((x) => x[1]),
    ).toEqual(['classification', 'allowed_scope_types']);
    expect(
      [...adr015Classification!.sql.matchAll(/'api_keys\.\w+'/g)].map((x) => x[0]).sort(),
    ).toEqual(["'api_keys.create'", "'api_keys.read'", "'api_keys.revoke'"]);
    // ADR-015 R-7 (migration 0027) creates one function and no table or
    // column; its API-key arm reads the existing `api_keys` table through the
    // seventh tenant-context claim, `app.current_api_key_id`. Those two names
    // are its only credential-shaped references.
    const CONTENT_CONTEXT_0027 = new Set(['api_keys', 'current_api_key_id']);
    const adr015Content = migrations.find((m) => m.n.startsWith('0027_'));
    expect(adr015Content).toBeDefined();
    expect(adr015Content!.sql).not.toMatch(/CREATE\s+TABLE|ADD\s+COLUMN/i);
    // Phase 3.2 (migration 0032): creates app_dispatch_claim_token() and the
    // session variable app.dispatch_claim_token (ADR-014 §9.1–§9.2 fencing token).
    const DISPATCH_FENCING_0032 = new Set(['app_dispatch_claim_token', 'dispatch_claim_token']);
    const phase32Assignments = migrations.find((m) => m.n.startsWith('0032_'));
    expect(phase32Assignments).toBeDefined();
    // Phase 3.3 (migration 0033): message tables, dispatch queue and claim_token fencing (ADR-014 §9.1–§9.2).
    const DISPATCH_FENCING_0033 = new Set([
      'app_dispatch_claim_token',
      'claim_token',
      'message_attempts_claim_token_idx',
    ]);
    const phase33Dispatch = migrations.find((m) => m.n.startsWith('0033_'));
    expect(phase33Dispatch).toBeDefined();
    // Phase 3.4 (migration 0034): fallback state transition guard checks claim_token fencing and app_dispatch_claim_token().
    const DISPATCH_FENCING_0034 = new Set(['app_dispatch_claim_token', 'claim_token']);
    const phase34Fallback = migrations.find((m) => m.n.startsWith('0034_'));
    expect(phase34Fallback).toBeDefined();
    // Phase 4.3 G-2 (migration 0037): app_dispatch_recipient_block() checks the live claim through claim_token fencing and app_dispatch_claim_token().
    const DISPATCH_FENCING_0037 = new Set(['app_dispatch_claim_token', 'claim_token']);
    const phase43Recheck = migrations.find((m) => m.n.startsWith('0037_'));
    expect(phase43Recheck).toBeDefined();
    // Phase 5.0 PR-A (migration 0044): the unchanged 0034 fallback requeue check inside the
    // replaced messages terminal guard, and the acc_dispatch webhook_events policies that bind
    // settlement to a live dispatch claim — claim_token fencing only, no credential.
    const DISPATCH_FENCING_0044 = new Set(['app_dispatch_claim_token', 'claim_token']);
    const phase50Delivery = migrations.find((m) => m.n.startsWith('0044_'));
    expect(phase50Delivery).toBeDefined();
    // Phase 5.0 PR-B (migration 0047, forward fix): the acc_dispatch webhook_events select
    // policy, still bound to a live dispatch claim — claim_token fencing only, no credential.
    const DISPATCH_FENCING_0047 = new Set(['app_dispatch_claim_token', 'claim_token']);
    const phase50Fix = migrations.find((m) => m.n.startsWith('0047_'));
    expect(phase50Fix).toBeDefined();
    // Phase 7 PR 7-2 (migration 0051): the platform namespace of idempotency_keys forbids an API
    // key as the owner of a platform record — the actor identity column, no credential.
    const IDEMPOTENCY_PLATFORM_0051 = new Set(['actor_api_key_id']);
    const phase72Pricing = migrations.find((m) => m.n.startsWith('0051_'));
    expect(phase72Pricing).toBeDefined();
    // Phase 7 PR 7-5 (migration 0054): the settlement functions verify the caller's live
    // dispatch claim — claim_token fencing through app_dispatch_claim_token(), no credential.
    const DISPATCH_FENCING_0054 = new Set(['app_dispatch_claim_token', 'claim_token']);
    const phase75Settlement = migrations.find((m) => m.n.startsWith('0054_'));
    expect(phase75Settlement).toBeDefined();
    // Phase 8C PR 8C-2 (migration 0063): the journey execution queue's claim column and its
    // claim-shape CHECK — claim fencing for the future runner (8C-3), no credential.
    const JOURNEY_QUEUE_FENCING_0063 = new Set(['claim_token']);
    const phase8c2Executions = migrations.find((m) => m.n.startsWith('0063_'));
    expect(phase8c2Executions).toBeDefined();
    // Phase 8C PR 8C-3 (migration 0064): the journey runner's claim fencing — the claim column,
    // its session accessor and setting — and the audit policy's requirement that the runner's
    // audit rows name no API key. No credential: acc_journey is created NOLOGIN.
    const JOURNEY_RUNNER_FENCING_0064 = new Set([
      'claim_token',
      'journey_claim_token',
      'app_journey_claim_token',
      'actor_api_key_id',
    ]);
    const phase8c3Runner = migrations.find((m) => m.n.startsWith('0064_'));
    expect(phase8c3Runner).toBeDefined();
    // Phase 8C PR 8C-4 (migration 0065): the schedule claim's fencing column, session setting
    // and accessor. No credential.
    const JOURNEY_SCHEDULE_FENCING_0065 = new Set([
      'claim_token',
      'journey_trigger_claim_token',
      'app_journey_trigger_claim_token',
    ]);
    const phase8c4Triggers = migrations.find((m) => m.n.startsWith('0065_'));
    expect(phase8c4Triggers).toBeDefined();
    // Phase 8B PR 8B-3a (migration 0068): the automation capability is an opaque, short-lived,
    // execution-scoped send authorisation stored ONLY as its sha256 (token_hash), generated in the
    // mint function (v_token); the campaign claim's fencing column, session setting and accessor;
    // and the organisation-authority check that REFUSES API-key sessions (current_api_key_id).
    // No credential: acc_campaign is created NOLOGIN.
    const CAMPAIGN_AUTOMATION_0068 = new Set([
      'token_hash',
      'uq_automation_capabilities_token_hash',
      'automation_capabilities_token_hash_length',
      'v_token',
      'claim_token',
      'campaign_claim_token',
      'app_campaign_claim_token',
      'current_api_key_id',
      // the executor's audit policy requires its rows to name no API key (as 0064).
      'actor_api_key_id',
    ]);
    const phase8b3Automation = migrations.find((m) => m.n.startsWith('0068_'));
    expect(phase8b3Automation).toBeDefined();
    // Phase 8B PR 8B-3b (migration 0070): the API-key INITIATOR attribution of a campaign
    // scheduled or dispatched with an API key (OD-8C-1) — two FK columns to api_keys, their
    // constraints, and the write-once guard. It names the key; it stores no key material.
    const CAMPAIGN_INITIATOR_0070 = new Set([
      'scheduled_by_api_key_id',
      'started_by_api_key_id',
      'campaigns_scheduled_by_api_key_id_api_keys_id_fk',
      'campaigns_started_by_api_key_id_api_keys_id_fk',
      'api_keys',
      'app_campaigns_api_key_initiator_guard',
      'trg_campaigns_api_key_initiator_guard',
      // the scheduler's audit metadata names the initiating key id.
      'initiatorApiKeyId',
    ]);
    const phase8b3bScheduler = migrations.find((m) => m.n.startsWith('0070_'));
    expect(phase8b3bScheduler).toBeDefined();
    const smppP1Storage = migrations.find((m) => m.n === SMPP_P1_MIGRATION);
    expect(smppP1Storage).toBeDefined();
    const smppP1Remediation = migrations.find((m) => m.n === SMPP_P1_REMEDIATION_MIGRATION);
    expect(smppP1Remediation).toBeDefined();
    expect(
      phase2.flatMap((m) =>
        [...m.sql.matchAll(/\w*(?:credential|secret|passw|api_?key|token)\w*/gi)]
          .filter((x) => !(m === adr015 && IDENTITY_BACKSTOP_0025.has(x[0])))
          .filter((x) => !(m === adr015Classification && PERMISSION_KEYS_0026.has(x[0])))
          .filter((x) => !(m === adr015Content && CONTENT_CONTEXT_0027.has(x[0])))
          .filter((x) => !(m === phase32Assignments && DISPATCH_FENCING_0032.has(x[0])))
          .filter((x) => !(m === phase33Dispatch && DISPATCH_FENCING_0033.has(x[0])))
          .filter((x) => !(m === phase34Fallback && DISPATCH_FENCING_0034.has(x[0])))
          .filter((x) => !(m === phase43Recheck && DISPATCH_FENCING_0037.has(x[0])))
          .filter((x) => !(m === phase50Delivery && DISPATCH_FENCING_0044.has(x[0])))
          .filter((x) => !(m === phase50Fix && DISPATCH_FENCING_0047.has(x[0])))
          .filter((x) => !(m === phase72Pricing && IDEMPOTENCY_PLATFORM_0051.has(x[0])))
          .filter((x) => !(m === phase75Settlement && DISPATCH_FENCING_0054.has(x[0])))
          .filter((x) => !(m === phase8c2Executions && JOURNEY_QUEUE_FENCING_0063.has(x[0])))
          .filter((x) => !(m === phase8c3Runner && JOURNEY_RUNNER_FENCING_0064.has(x[0])))
          .filter((x) => !(m === phase8c4Triggers && JOURNEY_SCHEDULE_FENCING_0065.has(x[0])))
          .filter((x) => !(m === phase8b3Automation && CAMPAIGN_AUTOMATION_0068.has(x[0])))
          .filter((x) => !(m === phase8b3bScheduler && CAMPAIGN_INITIATOR_0070.has(x[0])))
          .filter((x) => !(m === smppP1Storage && SMPP_P1_STORAGE_0071.has(x[0])))
          .filter((x) => !(m === smppP1Remediation && SMPP_P1_REMEDIATION_0072.has(x[0])))
          .map((x) => `${m.n}: ${x[0]}`),
      ),
    ).toEqual([]);
  });

  it('SMPP P1 (0071): provider_credentials holds sealed envelopes only, writable by acc_app without read-back, readable by the worker only through the definer lookup', () => {
    const sql = readFileSync(join(ROOT, 'packages/db/migrations', SMPP_P1_MIGRATION), 'utf8')
      .replace(/--.*$/gm, '')
      .replace(/\/\*[\s\S]*?\*\//g, '');
    // Exactly two tables, and the credential table has exactly these columns: no plaintext,
    // hash, reference or "secret" column can be added without failing here.
    expect([...sql.matchAll(/CREATE\s+TABLE\s+"?(\w+)"?/gi)].map((m) => m[1])).toEqual([
      'provider_smpp_profiles',
      'provider_credentials',
    ]);
    const table = /CREATE TABLE "provider_credentials" \(([\s\S]*?)\n\);/.exec(sql)?.[1] ?? '';
    expect([...table.matchAll(/^\s*"(\w+)"\s/gm)].map((m) => m[1])).toEqual([
      'id',
      'provider_id',
      'version',
      'kek_id',
      'envelope',
      'status',
      'created_by_user_id',
      'created_at',
      'retired_at',
    ]);
    // Only the fixed-length accpc2 grammar is storable, and its kid must be the row's kek_id.
    expect(table).toContain(
      `"envelope" ~ '^accpc2\\.[a-z0-9][a-z0-9_-]{0,31}\\.[A-Za-z0-9_-]{16}\\.[A-Za-z0-9_-]{172}[A-Za-z0-9_-]{172}\\.[A-Za-z0-9_-]{22}$'`,
    );
    expect(table).toContain(
      `split_part("provider_credentials"."envelope", '.', 2) = "provider_credentials"."kek_id"`,
    );
    // Every grant on the table: acc_app writes without reading the envelope; the owner reads.
    expect(
      [...sql.matchAll(/^(GRANT|REVOKE)\b[^;]*\bON\s+"provider_credentials"[^;]*;/gim)].map((m) =>
        m[0].replace(/\s+/g, ' '),
      ),
    ).toEqual([
      'REVOKE ALL ON "provider_credentials" FROM PUBLIC;',
      'GRANT SELECT ("id", "provider_id", "version", "kek_id", "status", "created_by_user_id", "created_at", "retired_at") ON "provider_credentials" TO acc_app;',
      'GRANT INSERT ("provider_id", "version", "kek_id", "envelope", "created_by_user_id") ON "provider_credentials" TO acc_app;',
      'GRANT UPDATE ("status", "retired_at") ON "provider_credentials" TO acc_app;',
      'GRANT SELECT ("provider_id", "version", "kek_id", "envelope", "status") ON "provider_credentials" TO acc_smpp_credential_owner;',
    ]);
    // The one function that returns an envelope: definer, fixed search_path, owned by the
    // NOLOGIN owner. 0071 granted EXECUTE to acc_dispatch alone; 0072 (F-3) moves it to
    // acc_smpp_session (pinned in the next test). No other EXECUTE grant in 0071.
    const fn =
      /CREATE FUNCTION public\.app_smpp_bind_credential\(p_provider_id uuid\)([\s\S]*?)\$\$;/.exec(
        sql,
      )?.[1] ?? '';
    expect(fn).toContain('SECURITY DEFINER');
    expect(fn).toContain('SET search_path = pg_catalog, pg_temp');
    expect(fn).not.toMatch(/claim|message/i);
    expect(sql).toContain(
      'ALTER FUNCTION public.app_smpp_bind_credential(uuid) OWNER TO acc_smpp_credential_owner;',
    );
    expect([...sql.matchAll(/GRANT EXECUTE[^;]*;/gi)].map((m) => m[0])).toEqual([
      'GRANT EXECUTE ON FUNCTION public.app_smpp_bind_credential(uuid) TO acc_dispatch;',
    ]);
    expect(sql).toMatch(/CREATE ROLE acc_smpp_credential_owner NOLOGIN /);
    // DBSEC-7: the only other definer function in 0071 is the revocation trigger. Its body is
    // one fixed UPDATE that moves the active row to revoked; it reads and returns no envelope.
    expect([...sql.matchAll(/SECURITY DEFINER/g)]).toHaveLength(2);
    const revoke =
      /CREATE FUNCTION fn_providers_revoke_credentials\(\) RETURNS trigger([\s\S]*?)\$\$;/.exec(
        sql,
      )?.[1] ?? '';
    expect(revoke).toContain('SECURITY DEFINER SET search_path = pg_catalog, pg_temp');
    expect(revoke).not.toMatch(/envelope|SELECT|EXECUTE|claim|message/i);
    expect(
      revoke.match(
        /UPDATE public\.provider_credentials\s+SET status = 'revoked', retired_at = pg_catalog\.now\(\)\s+WHERE provider_id = NEW\.id AND status = 'active';/,
      ),
    ).not.toBeNull();
    expect(sql).toContain('REVOKE ALL ON FUNCTION fn_providers_revoke_credentials() FROM PUBLIC;');
  });

  it('SMPP P1 remediation (0072): no table, column or table grant; one fixed definer bump; the bind lookup moves from acc_dispatch to acc_smpp_session', () => {
    const sql = readFileSync(
      join(ROOT, 'packages/db/migrations', SMPP_P1_REMEDIATION_MIGRATION),
      'utf8',
    )
      .replace(/--.*$/gm, '')
      .replace(/\/\*[\s\S]*?\*\//g, '');
    expect(sql).not.toMatch(/CREATE\s+TABLE|ADD\s+COLUMN|ALTER\s+TABLE/i);
    // No table privilege is granted or revoked; only these function and schema statements.
    expect(
      [...sql.matchAll(/^\s*(GRANT|REVOKE)\b[^;]*;/gim)].map((m) =>
        m[0].trim().replace(/\s+/g, ' '),
      ),
    ).toEqual([
      'REVOKE ALL ON FUNCTION public.fn_providers_deleted_at_write_once() FROM PUBLIC;',
      'REVOKE ALL ON FUNCTION public.fn_provider_smpp_profiles_guard() FROM PUBLIC;',
      'REVOKE ALL ON FUNCTION fn_providers_child_serialize() FROM PUBLIC;',
      'REVOKE ALL ON FUNCTION fn_provider_child_serialize() FROM PUBLIC;',
      'REVOKE ALL ON FUNCTION fn_provider_credentials_configuration_changed() FROM PUBLIC;',
      'REVOKE ALL ON FUNCTION fn_provider_credentials_guard() FROM PUBLIC;',
      'GRANT USAGE ON SCHEMA public TO acc_smpp_session;',
      'REVOKE EXECUTE ON FUNCTION public.app_smpp_bind_credential(uuid) FROM acc_dispatch;',
      'GRANT EXECUTE ON FUNCTION public.app_smpp_bind_credential(uuid) TO acc_smpp_session;',
    ]);
    // One definer: the configuration bump. It touches the revision row and the notification
    // only — no credential column, no envelope, no argument.
    expect([...sql.matchAll(/SECURITY DEFINER/g)]).toHaveLength(1);
    const bump =
      /CREATE FUNCTION fn_provider_credentials_configuration_changed\(\) RETURNS trigger([\s\S]*?)\$\$;/.exec(
        sql,
      )?.[1] ?? '';
    expect(bump).toContain('SECURITY DEFINER SET search_path = pg_catalog, pg_temp');
    expect(bump).not.toMatch(/envelope|kek_id|provider_credentials|EXECUTE|claim|message/i);
    expect(bump.match(/UPDATE public\.provider_configuration_revision/g)).toHaveLength(1);
    expect(bump).toContain("pg_catalog.pg_notify('acc_provider_configuration', v_revision::text)");
    // The session principal and the hardened owner: NOLOGIN, no password, no attribute.
    expect(sql).toMatch(
      /CREATE ROLE acc_smpp_session NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD NULL;/,
    );
    expect(sql).toMatch(/^ALTER ROLE acc_smpp_credential_owner PASSWORD NULL;/m);
    // N-2 / N2R-2: the session principal's attributes are restated outside the IF NOT EXISTS block,
    // with no superuser-only clause (F-5) and no CREATEDB clause (refused instead, so a runner
    // without CREATEDB can run it). These are the only two ALTER ROLE statements.
    expect([...sql.matchAll(/^ALTER ROLE [^;]*;/gm)].map((m) => m[0])).toEqual([
      'ALTER ROLE acc_smpp_credential_owner PASSWORD NULL;',
      'ALTER ROLE acc_smpp_session NOLOGIN NOCREATEROLE NOINHERIT PASSWORD NULL;',
    ]);
    // N2R-1/3/7: one posture check (session-temporary, invoker rights) before the grants and
    // again after them; then it is dropped. It refuses residue; it never revokes or repairs.
    const at = (needle: string) => sql.indexOf(needle);
    const order = [
      at('CREATE FUNCTION pg_temp.acc_smpp_session_posture(p_stage text)'),
      at('CREATE ROLE acc_smpp_session'),
      at("SELECT pg_temp.acc_smpp_session_posture('before grants');"),
      at('ALTER ROLE acc_smpp_session NOLOGIN'),
      at('GRANT USAGE ON SCHEMA public TO acc_smpp_session;'),
      at('GRANT EXECUTE ON FUNCTION public.app_smpp_bind_credential'),
      at("SELECT pg_temp.acc_smpp_session_posture('after grants');"),
      at('DROP FUNCTION pg_temp.acc_smpp_session_posture(text);'),
    ];
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    const check =
      /CREATE FUNCTION pg_temp\.acc_smpp_session_posture\(p_stage text\)([\s\S]*?)\$\$;/.exec(
        sql,
      )?.[1] ?? '';
    expect(check).toContain('LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp');
    expect(check).not.toMatch(/\b(GRANT|REVOKE|ALTER|DROP|UPDATE|INSERT|DELETE)\b/);
    for (const reason of [
      'holds SUPERUSER, REPLICATION, BYPASSRLS or CREATEDB',
      'is not NOLOGIN NOCREATEROLE NOINHERIT',
      'is a member of another role',
      "has a member other than the migrating role''s automatic ADMIN-only grant",
      'has role-level settings',
      'holds privileges, ownership, policies or default privileges',
      'holds CREATE on schema public or a grant option',
      'lacks EXECUTE on the bind lookup or USAGE on schema public',
    ]) {
      expect(check).toContain(reason);
    }
    // P2-B: after the grants the bind lookup's EXECUTE list is exactly owner + session role.
    expect(check).toContain('bind lookup EXECUTE grant list is not exactly its designated owner');
    expect(check).toContain('a.grantee NOT IN (p.proowner, v_role)');
    // O-2: the explicit PostgreSQL 16+ guard is the migration's first statement.
    const firstStatement = sql.split('--> statement-breakpoint')[0]?.trim() ?? '';
    expect(firstStatement).toMatch(/^DO \$\$/);
    expect(firstStatement).toContain(
      "IF pg_catalog.current_setting('server_version_num')::integer < 160000 THEN",
    );
    expect(firstStatement).toContain('migration 0072 requires PostgreSQL 16 or later');
    // The runner exemption is the automatic ADMIN-only grant, nothing wider.
    expect(check).toContain(
      'NOT (member = v_runner AND admin_option AND NOT inherit_option AND NOT set_option)',
    );
    expect(sql).not.toMatch(/\bLOGIN\b(?<!NOLOGIN)/);
    expect([...sql.matchAll(/\bGRANT\s+acc_\w+\s+TO\b/gi)]).toEqual([]);
  });

  it('R-2 (review R2-F3): the SMPP runtime token, which carries the credential source, is named only by its definition, its deployment-plane provider and ProviderAdaptersModule', () => {
    // SmppRuntimeModule is @Global, so this pin is what keeps any other module from injecting
    // the credential source.
    const users = files
      .filter((f) => /\bSMPP_RUNTIME\b/.test(f.text))
      .map((f) => f.rel)
      .sort();
    expect(users).toEqual([
      'apps/api/src/provider-adapters/provider-adapters.module.ts',
      'apps/api/src/provider-adapters/smpp/smpp-runtime.ts',
      'apps/api/src/provider-runtime/smpp-runtime.module.ts',
    ]);
  });
});
