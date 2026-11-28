-- ACC Release 1 — outbound-state preflight (READ ONLY). docs/RELEASE.md §10 item 7a.
--
-- Finds state that already exists and would send or execute the moment a sending/execution loop
-- is enabled: campaigns, recipients and dispatch claims, queued messages and the dispatch queue,
-- journeys, triggers, executions and the runner queue, the automation event backlog, providers and
-- assignments that could carry traffic, and live automation authority. RELEASE_MESSAGING_DISABLED
-- refuses new sending; it does not change this state, and this script does not either.
--
-- It changes nothing: the transaction is READ ONLY and ends in ROLLBACK. It neutralises,
-- dispositions, cancels or deletes nothing; any such action needs separate written CTO approval.
-- Output carries identifiers, statuses, counts and timestamps only (no names, content or contacts).
--
-- Usage (as in docs/RELEASE.md §5.2; the postgres superuser, so row-level security hides nothing):
--   $C exec -T postgres psql -U postgres -d acc -X -v ON_ERROR_STOP=1 -f - \
--     < deploy/r1-outbound-preflight.sql > preflight-<UTC>.txt
--
-- Pass criteria: fresh install → every SUMMARY row n = 0. Existing database → every SUMMARY row
-- with n > 0 is listed individually (DETAIL sections), explained and given a proposed disposition
-- for CTO review before the release flag goes on; nothing is changed without that approval.
BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '30s';

\echo '== P1 campaigns that are scheduled, running or paused (executable once dispatch runs)'
SELECT org_id, status::text, count(*) AS n, min(scheduled_at) AS earliest_scheduled
  FROM campaigns WHERE deleted_at IS NULL AND status IN ('scheduled','running','paused')
 GROUP BY 1, 2 ORDER BY 1, 2;
\echo '== P2 campaign dispatch claims and pending/enqueued recipients'
SELECT (SELECT count(*) FROM campaign_dispatch) AS dispatch_rows,
       (SELECT count(*) FROM campaign_dispatch WHERE claimed_until > now()) AS live_claims,
       (SELECT count(*) FROM campaign_recipients WHERE status IN ('pending','enqueued')) AS recipients_pending_or_enqueued;
\echo '== P3 messages not yet terminal, and dispatch queue rows (would be sent by the dispatch worker)'
SELECT status::text, count(*) AS n, min(created_at) AS oldest
  FROM messages WHERE status IN ('queued','routing','submitting') GROUP BY 1 ORDER BY 1;
SELECT count(*) AS dispatch_queue_rows, count(*) FILTER (WHERE claimed_until > now()) AS live_claims
  FROM message_dispatch_queue;
\echo '== P4 journeys active/paused, active triggers (incl. schedules with a next fire time)'
SELECT status::text, count(*) AS n FROM journeys WHERE deleted_at IS NULL AND status IN ('active','paused') GROUP BY 1;
SELECT kind::text, status::text, count(*) AS n, min(next_fire_at) AS next_fire
  FROM journey_triggers WHERE status IN ('active','paused') GROUP BY 1, 2 ORDER BY 1, 2;
\echo '== P5 journey executions not ended, and runner queue rows'
SELECT status::text, count(*) AS n FROM journey_executions WHERE status IN ('running','waiting') GROUP BY 1;
SELECT count(*) AS runner_queue_rows, count(*) FILTER (WHERE claimed_until > now()) AS live_claims
  FROM journey_execution_queue;
\echo '== P6 automation event intake backlog and the capture switch'
SELECT count(*) FILTER (WHERE processed_at IS NULL) AS unprocessed_events FROM automation_events;
SELECT enabled AS event_capture_enabled FROM journey_event_capture;
\echo '== P7 providers and assignments that could carry traffic'
SELECT status::text, count(*) AS n FROM providers GROUP BY 1 ORDER BY 1;
SELECT status::text, count(*) AS n FROM organization_provider_assignments GROUP BY 1 ORDER BY 1;
\echo '== P8 organisation automation controls (unpaused orgs) and unexpired capabilities'
SELECT count(*) FILTER (WHERE NOT sending_paused) AS unpaused_orgs, count(*) AS control_rows FROM automation_controls;
SELECT count(*) AS unexpired_unrevoked_capabilities FROM automation_capabilities
 WHERE revoked_at IS NULL AND expires_at > now();
\echo '== P9 open billing reservations (informational)'
SELECT count(*) AS reservation_facts_24h FROM usage_ledger
 WHERE fact_kind = 'reservation' AND created_at > now() - interval '24 hours';

-- DETAIL: one row per object for the low-volume objects behind P1, P4, P7 and P8 (identifiers and
-- statuses only, capped at 500 rows each). High-volume items (P2 recipients, P3 messages, P5
-- executions, P6 events) are listed per organisation and status instead.
\echo '== D1 campaigns behind P1 (one row each)'
SELECT id, org_id, workspace_id, status::text, scheduled_at, updated_at
  FROM campaigns WHERE deleted_at IS NULL AND status IN ('scheduled','running','paused')
 ORDER BY org_id, status, id LIMIT 500;
\echo '== D2 recipients pending/enqueued by organisation and campaign'
SELECT c.org_id, r.campaign_id, r.status::text, count(*) AS n
  FROM campaign_recipients r JOIN campaigns c ON c.id = r.campaign_id
 WHERE r.status IN ('pending','enqueued') GROUP BY 1, 2, 3 ORDER BY 1, 2, 3 LIMIT 500;
\echo '== D3 non-terminal messages by organisation and status'
SELECT org_id, status::text, count(*) AS n, min(created_at) AS oldest
  FROM messages WHERE status IN ('queued','routing','submitting') GROUP BY 1, 2 ORDER BY 1, 2 LIMIT 500;
\echo '== D4 journeys and triggers behind P4 (one row each)'
SELECT id, org_id, workspace_id, status::text, updated_at
  FROM journeys WHERE deleted_at IS NULL AND status IN ('active','paused')
 ORDER BY org_id, status, id LIMIT 500;
SELECT id, org_id, journey_id, kind::text, status::text, next_fire_at
  FROM journey_triggers WHERE status IN ('active','paused')
 ORDER BY org_id, journey_id, id LIMIT 500;
\echo '== D5 running/waiting executions by organisation, journey and status'
SELECT org_id, journey_id, status::text, count(*) AS n
  FROM journey_executions WHERE status IN ('running','waiting') GROUP BY 1, 2, 3 ORDER BY 1, 2, 3 LIMIT 500;
\echo '== D6 unprocessed automation events by organisation'
SELECT org_id, count(*) AS n, min(created_at) AS oldest
  FROM automation_events WHERE processed_at IS NULL GROUP BY 1 ORDER BY 1 LIMIT 500;
\echo '== D7 providers and assignments that could carry traffic (one row each)'
SELECT id, channel_id, status::text, updated_at
  FROM providers WHERE status IN ('active','draining') ORDER BY id LIMIT 500;
SELECT id, org_id, provider_id, channel_id, status::text, updated_at
  FROM organization_provider_assignments WHERE status = 'active' ORDER BY org_id, id LIMIT 500;
\echo '== D8 unpaused organisations and unexpired capabilities (one row each)'
SELECT org_id, updated_at FROM automation_controls WHERE NOT sending_paused ORDER BY org_id LIMIT 500;
SELECT id, org_id, expires_at FROM automation_capabilities
 WHERE revoked_at IS NULL AND expires_at > now() ORDER BY org_id, id LIMIT 500;

-- SUMMARY: one row per check item. Fresh install: every n = 0. Existing database: every n > 0 is
-- a line in the disposition table (docs/RELEASE.md §10 item 7a).
\echo '== SUMMARY (fresh install: every n = 0)'
SELECT item, n FROM (VALUES
  (1,  'P1 campaigns scheduled/running/paused',      (SELECT count(*) FROM campaigns WHERE deleted_at IS NULL AND status IN ('scheduled','running','paused'))),
  (2,  'P2 campaign dispatch rows',                  (SELECT count(*) FROM campaign_dispatch)),
  (3,  'P2 campaign recipients pending/enqueued',    (SELECT count(*) FROM campaign_recipients WHERE status IN ('pending','enqueued'))),
  (4,  'P3 messages queued/routing/submitting',      (SELECT count(*) FROM messages WHERE status IN ('queued','routing','submitting'))),
  (5,  'P3 message dispatch queue rows',             (SELECT count(*) FROM message_dispatch_queue)),
  (6,  'P4 journeys active/paused',                  (SELECT count(*) FROM journeys WHERE deleted_at IS NULL AND status IN ('active','paused'))),
  (7,  'P4 journey triggers active/paused',          (SELECT count(*) FROM journey_triggers WHERE status IN ('active','paused'))),
  (8,  'P5 journey executions running/waiting',      (SELECT count(*) FROM journey_executions WHERE status IN ('running','waiting'))),
  (9,  'P5 journey runner queue rows',               (SELECT count(*) FROM journey_execution_queue)),
  (10, 'P6 unprocessed automation events',           (SELECT count(*) FROM automation_events WHERE processed_at IS NULL)),
  (11, 'P6 event capture switch on',                 (SELECT count(*) FROM journey_event_capture WHERE enabled)),
  (12, 'P7 providers active/draining',               (SELECT count(*) FROM providers WHERE status IN ('active','draining'))),
  (13, 'P7 provider assignments active',             (SELECT count(*) FROM organization_provider_assignments WHERE status = 'active')),
  (14, 'P8 organisations with sending not paused',   (SELECT count(*) FROM automation_controls WHERE NOT sending_paused)),
  (15, 'P8 unexpired unrevoked capabilities',        (SELECT count(*) FROM automation_capabilities WHERE revoked_at IS NULL AND expires_at > now())),
  (16, 'P9 reservation facts, last 24 h (info)',     (SELECT count(*) FROM usage_ledger WHERE fact_kind = 'reservation' AND created_at > now() - interval '24 hours'))
) AS s(ord, item, n) ORDER BY ord;

ROLLBACK;
