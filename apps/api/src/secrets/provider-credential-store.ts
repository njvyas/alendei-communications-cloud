/**
 * SMPP P1 (migration 0071; ADR-017 amendment §2.1–§2.2): the database store of sealed provider
 * bind credentials. It is the only code that names the `provider_credentials` table, and it lives
 * in the secrets module so that no provider, catalogue or controller code can reach it.
 *
 * Two principals, two paths, never merged (P0-REV-02):
 *
 * - Platform writes run as `acc_app` in the caller's platform-scoped transaction. RLS admits a
 *   write only for a holder of `providers.credentials.manage`. `acc_app` may WRITE an envelope but
 *   holds no SELECT on the envelope column, so nothing it runs can read one back; every method
 *   here returns only the masked status (`configured`, `version`, `kekId`, `updatedAt`).
 * - The bind lookup runs as `acc_smpp_session`, the P2 session registry's own principal, through
 *   `app_smpp_bind_credential(uuid)`, the only way any principal can reach an envelope. It is for
 *   session start, rebind and reconciliation, never per message, and takes no claim or message.
 *   `acc_dispatch` (per-message dispatch, claim fencing under ADR-014) cannot execute it
 *   (migration 0072, threat-model finding F-3; ADR-017 amendment §2.6.3).
 *
 * Nothing here is registered with Nest in P1: no route, worker or session uses it until P2/P3.
 * Every refusal is a `ProviderCredentialError` with a fixed code and message; no value,
 * envelope or reference is ever placed in an error, a log line or a return value.
 */
import {
  assertSmppBindValue,
  openStoredProviderCredential,
  ProviderCredentialError,
  type ProviderCredentialKekConfig,
  type ResolvedCredential,
  sealStoredProviderCredential,
  storedProviderCredentialReference,
} from './provider-credential';
import { PROVIDER_CHILD_LOCK_CLASS } from '@acc/db';
import type { QueryResult, QueryResultRow } from 'pg';

import type { SecretsPort } from './secrets.port';

/**
 * The query surface the store needs: a `pg` `PoolClient` already inside the caller's transaction
 * (never a `Pool`: each `Pool.query` may run on a different connection, outside any transaction).
 * Platform writes need that transaction to carry the platform user's context
 * (`app.current_user_id`), exactly as every other platform write does. `rotate` refuses to run
 * outside a transaction block (its savepoint cannot be taken there).
 */
export interface StoreSqlRunner {
  query<R extends QueryResultRow>(text: string, values?: unknown[]): Promise<QueryResult<R>>;
}

/** The only view of a stored credential that leaves this module (CR-3, CR-7). */
export interface StoredProviderCredentialStatus {
  readonly providerId: string;
  readonly configured: boolean;
  readonly version: number | null;
  readonly kekId: string | null;
  readonly updatedAt: Date | null;
}

/** Every provider id is checked before it reaches SQL: a lower-case UUID, else `invalid_reference`. */
function checkProviderId(providerId: string): void {
  storedProviderCredentialReference(providerId, 1);
}

const ROTATE_SAVEPOINT = 'acc_provider_credential_rotate';

/** A user id as the API carries it: a lower-case UUID. Anything else never reaches SQL. */
const ACTOR_USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Every write is attributed (threat-model finding F-4): a missing or malformed actor is refused
 * before any SQL. The database refuses an actor other than the session's own user
 * (`provider_credentials_created_by_self`, migration 0072).
 */
function checkActorUserId(actorUserId: unknown): asserts actorUserId is string {
  if (typeof actorUserId !== 'string' || !ACTOR_USER_ID.test(actorUserId)) {
    throw new ProviderCredentialError('actor_required');
  }
}

/**
 * A concurrent writer for the same provider: a duplicate version, a second active row, or a
 * version that no longer exceeds every earlier one. Anything else (RLS refusal, a provider that
 * is not a live smpp provider, a malformed envelope) is `write_refused`.
 */
function isVersionRace(error: unknown): boolean {
  const { code, constraint } = (error ?? {}) as { code?: unknown; constraint?: unknown };
  if (code === '23505') {
    return (
      constraint === 'provider_credentials_provider_version_key' ||
      constraint === 'provider_credentials_one_active_key'
    );
  }
  return code === '23514' && constraint === 'provider_credentials_version_advances';
}

export class ProviderCredentialStore {
  constructor(
    private readonly kekSecrets: SecretsPort,
    private readonly kekConfig: ProviderCredentialKekConfig,
  ) {}

  /**
   * Seals `value` for the provider's next version under the current KEK, retires the active
   * version and inserts the new one, in the caller's transaction, attributed to `actorUserId`
   * (the session's own platform user). A concurrent writer for the same provider makes one of
   * the two fail with `version_conflict` (the version uniqueness and the one-active index
   * decide), never two active rows. A concurrent deletion of the provider, or its move off the
   * smpp adapter, is serialised against the whole rotation (F-2): whichever commits first, no
   * active credential remains on a deleted or non-smpp provider.
   */
  async rotate(
    app: StoreSqlRunner,
    providerId: string,
    value: string,
    actorUserId: string,
  ): Promise<StoredProviderCredentialStatus> {
    checkProviderId(providerId);
    checkActorUserId(actorUserId);
    assertSmppBindValue(value); // before any SQL: an invalid value never reaches the database
    // Retire + insert are one unit (DBSEC-2): a savepoint inside the caller's transaction, which
    // also refuses a caller that is not in a transaction block at all.
    try {
      await app.query(`SAVEPOINT ${ROTATE_SAVEPOINT}`);
    } catch {
      throw new ProviderCredentialError('write_refused');
    }
    try {
      // F-2: the provider's child lock, SHARED, before the first row lock (the retire below).
      // The deletion side takes the row lock on providers, then this key EXCLUSIVE, then the
      // credential rows it revokes; taking the key first here keeps the two orders compatible
      // (no deadlock). The insert trigger takes the same key again, which is a no-op.
      await app.query('SELECT pg_advisory_xact_lock_shared($1::int4, hashtext($2::text))', [
        PROVIDER_CHILD_LOCK_CLASS,
        providerId,
      ]);
      const latest = await app.query<{ next: number }>(
        'SELECT coalesce(max(version), 0) + 1 AS next FROM provider_credentials WHERE provider_id = $1',
        [providerId],
      );
      const version = Number(latest.rows[0]?.next ?? 1);
      const sealed = await sealStoredProviderCredential(
        this.kekSecrets,
        this.kekConfig,
        providerId,
        version,
        value,
      );
      await app.query(
        `UPDATE provider_credentials SET status = 'retired', retired_at = now()
          WHERE provider_id = $1 AND status = 'active'`,
        [providerId],
      );
      const { rows } = await app.query<{ version: number; kek_id: string; created_at: Date }>(
        `INSERT INTO provider_credentials (provider_id, version, kek_id, envelope, created_by_user_id)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING version, kek_id, created_at`,
        [providerId, version, sealed.kekId, sealed.envelope, actorUserId],
      );
      const row = rows[0];
      if (!row) throw new ProviderCredentialError('version_conflict');
      await app.query(`RELEASE SAVEPOINT ${ROTATE_SAVEPOINT}`);
      return {
        providerId,
        configured: true,
        version: Number(row.version),
        kekId: row.kek_id,
        updatedAt: row.created_at,
      };
    } catch (error) {
      // Undo a retire whose insert failed; the caller's transaction stays usable.
      await app.query(`ROLLBACK TO SAVEPOINT ${ROTATE_SAVEPOINT}`).catch(() => undefined);
      if (error instanceof ProviderCredentialError) throw error;
      // The driver's error can quote the statement's parameters; it is never passed on.
      throw new ProviderCredentialError(
        isVersionRace(error) ? 'version_conflict' : 'write_refused',
      );
    }
  }

  /** Revokes the provider's active credential (soft deletion, ADR-017 §2.4). Returns rows changed. */
  async revoke(app: StoreSqlRunner, providerId: string): Promise<number> {
    checkProviderId(providerId);
    const { rows } = await app.query<{ version: number }>(
      `UPDATE provider_credentials SET status = 'revoked', retired_at = now()
        WHERE provider_id = $1 AND status = 'active'
        RETURNING version`,
      [providerId],
    );
    return rows.length;
  }

  /** The masked status of the provider's active credential; `configured: false` when none. */
  async status(app: StoreSqlRunner, providerId: string): Promise<StoredProviderCredentialStatus> {
    checkProviderId(providerId);
    const { rows } = await app.query<{ version: number; kek_id: string; created_at: Date }>(
      `SELECT version, kek_id, created_at FROM provider_credentials
        WHERE provider_id = $1 AND status = 'active'`,
      [providerId],
    );
    const row = rows[0];
    return row
      ? {
          providerId,
          configured: true,
          version: Number(row.version),
          kekId: row.kek_id,
          updatedAt: row.created_at,
        }
      : { providerId, configured: false, version: null, kekId: null, updatedAt: null };
  }

  /**
   * The session registry's bind lookup, as `acc_smpp_session` (never `acc_dispatch`, which holds
   * no EXECUTE on the function): the active credential of a live smpp provider, opened in
   * process, or `null` when the function returns no row (unknown, disabled, deleted, non-smpp,
   * revoked or never configured — it does not say which). P1 registers no caller.
   */
  async openForBind(
    session: StoreSqlRunner,
    providerId: string,
  ): Promise<ResolvedCredential | null> {
    checkProviderId(providerId);
    const { rows } = await session.query<{ version: number; kek_id: string; envelope: string }>(
      'SELECT version, kek_id, envelope FROM app_smpp_bind_credential($1::uuid)',
      [providerId],
    );
    const row = rows[0];
    if (!row) return null;
    return openStoredProviderCredential(this.kekSecrets, this.kekConfig, providerId, {
      version: Number(row.version),
      kekId: row.kek_id,
      envelope: row.envelope,
    });
  }
}
