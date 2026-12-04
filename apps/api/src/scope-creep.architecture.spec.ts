import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

import { PROVIDER_ADAPTER_KEYS } from '@acc/contracts';

/**
 * Gate D "No scope creep" (`ROADMAP.md` §5c, `TESTING.md` §6u, ADR-013): Phase 2
 * introduces no outbox, worker harness, SIEM export, routing/failover, billing,
 * real provider adapter or network call, message lifecycle, reseller/white-label
 * provider administration or WebSocket gateway.
 *
 * Each category is a pattern over the backend source with comments stripped
 * (documentation may describe later phases; code may not). Every match that
 * already exists is pinned, file by file, with the reason it is legitimate; any
 * new match fails until it is reviewed. Structural pins — the API module list,
 * the adapter files and keys, the tables every migration creates and the
 * declared dependencies — catch what a name pattern cannot.
 */
const ROOT = join(__dirname, '..', '..', '..');

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'test' ? [] : sources(path);
    return path.endsWith('.ts') && !/\.(spec|int-spec|sec-spec)\.ts$/.test(path) ? [path] : [];
  });
}
const strip = (text: string) =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
const files = ['apps/api/src', 'packages/contracts/src', 'packages/db/src']
  .flatMap((dir) => sources(join(ROOT, dir)))
  .map((path) => ({ rel: relative(ROOT, path), text: strip(readFileSync(path, 'utf8')) }));
const isProviderCode = (rel: string) =>
  /^apps\/api\/src\/(providers|provider-adapters)\//.test(rel) ||
  /^packages\/contracts\/src\/(provider[\w-]*|providers)\.ts$/.test(rel) ||
  rel === 'packages/db/src/schema/providers.ts';

interface Category {
  key: string;
  forbids: string;
  exceptions: string;
  pattern: RegExp;
  providerCodeOnly: boolean;
  pinned: Record<string, string[]>;
}

const CATEGORIES: Category[] = [
  {
    key: 'outbox',
    forbids: 'the transactional outbox and event publication (ADR-013 PD-1)',
    exceptions:
      'Pre-existing, not Phase 2: Phase 0/1 relay and Kafka configuration keys, the `acc_relay` database role, and outbox metrics that are defined but never incremented; `published` in the adapter registry is the published adapter-key list. No outbox table, relay loop, producer or publish call exists. Phase 8C PR 8C-1 (owner-authorised 10-Nov-2026): journey version *publication* — freezing a draft graph (`published`, `published_at`, `published_by`, the publish route and DTO, the `journey.version_published` audit action). Publication is a version-lifecycle state; nothing is published to any bus, outbox or relay. Phase 8C PR 8C-2 (owner-authorised 10-Nov-2026): the same vocabulary in the lifecycle, view and executions modules — promotion of a newly published version of an active or paused journey (`promoteOnPublish`, retiring older published versions), `JOURNEY_NO_PUBLISHED_VERSION`, and statistics over published versions. Still no bus, outbox or relay.',
    pattern: /[\w-]*(?:outbox|relay|publish|kafka|producer|event_?bus)[\w-]*/gi,
    providerCodeOnly: false,
    pinned: {
      'apps/api/src/cli/dev-fixture/run.ts': ['OUTBOX_RELAY_ENABLED'],
      'apps/api/src/config/app-config.service.ts': [
        'DATABASE_RELAY_URL',
        'KAFKA_BROKERS',
        'KAFKA_CLIENT_ID',
        'KAFKA_SSL',
        'OUTBOX_RELAY_BATCH_SIZE',
        'OUTBOX_RELAY_ENABLED',
        'OUTBOX_RELAY_MAX_ATTEMPTS',
        'OUTBOX_RELAY_POLL_INTERVAL_MS',
        'relayBatchSize',
        'relayEnabled',
        'relayMaxAttempts',
        'relayPollIntervalMs',
        'relayUrl',
      ],
      'apps/api/src/config/env.schema.ts': [
        'DATABASE_RELAY_URL',
        'KAFKA_BROKERS',
        'KAFKA_CLIENT_ID',
        'KAFKA_SSL',
        'OUTBOX_RELAY_BATCH_SIZE',
        'OUTBOX_RELAY_ENABLED',
        'OUTBOX_RELAY_MAX_ATTEMPTS',
        'OUTBOX_RELAY_POLL_INTERVAL_MS',
      ],
      // 8C-2: the statistics route describes published (and retired) versions.
      'apps/api/src/journeys/journey-executions.controller.ts': ['Published'],
      'apps/api/src/journeys/journey-lifecycle.service.ts': [
        'JOURNEY_NO_PUBLISHED_VERSION',
        'promoteOnPublish',
        'published',
        'retireOtherPublished',
      ],
      // 8C-2: the version summaries moved here from journeys.service.ts.
      'apps/api/src/journeys/journey-views.ts': [
        'latestPublishedVersion',
        'published',
        'publishedAt',
        'publishedBy',
      ],
      'apps/api/src/journeys/journeys.controller.ts': [
        'Publish',
        'PublishJourneyVersionDto',
        'publish',
        'published',
      ],
      'apps/api/src/journeys/journeys.dto.ts': ['PublishJourneyVersionDto'],
      'apps/api/src/journeys/journeys.service.ts': [
        'VERSION_PUBLISHED',
        'promoteOnPublish',
        'publish',
        'published',
        'publishedAt',
        'publishedBy',
      ],
      // Generated Swagger metadata for the 8C-1 publish route's DTO.
      'apps/api/src/metadata.ts': ['PublishJourneyVersionDto', 'publish'],
      'apps/api/src/observability/metrics.service.ts': [
        'Outbox',
        'acc_events_published_total',
        'acc_outbox_backlog',
        'eventsPublished',
        'outbox',
        'outboxBacklog',
        'published',
      ],
      'apps/api/src/openapi/openapi-cli.ts': ['KAFKA_BROKERS'],
      // The 8C-1 journey response schemas (version publication state).
      'apps/api/src/openapi/openapi-schemas.ts': [
        'latestPublishedVersion',
        'published',
        'publishedAt',
        'publishedBy',
      ],
      'apps/api/src/provider-adapters/adapter-registry.ts': ['published'],
      // 8C-2: activation without a published version.
      'packages/contracts/src/errors.ts': ['JOURNEY_NO_PUBLISHED_VERSION'],
      'packages/contracts/src/journeys.ts': [
        'VERSION_PUBLISHED',
        'latestPublishedVersion',
        'published',
        'publishedAt',
        'publishedBy',
        'version_published',
      ],
      'packages/db/src/cli/role-reconcile.ts': ['DATABASE_RELAY_PASSWORD', 'RELAY'],
      'packages/db/src/constants.ts': ['RELAY', 'acc_relay'],
      'packages/db/src/schema/journeys.ts': [
        'journey_versions_published_shape',
        'published',
        'publishedAt',
        'publishedBy',
        'published_at',
        'published_by',
      ],
    },
  },
  {
    key: 'worker',
    forbids:
      'a worker/job harness or new messaging worker infrastructure (ADR-013 PD-1, ADR-004 D-5)',
    exceptions:
      "Pre-existing: the hot-reload listener reconnect timer and an ioredis option. No queue, processor, cron, interval or job runner exists; `@nestjs/schedule` is a declared but unused dependency (pinned below). Phase 3.3: message_dispatch_queue table class and dispatcher worker (ADR-014 §9). B1 (first release, 20-Oct-2026): the in-process loop that runs that dispatcher (`DispatchWorker`, ADR-014 D18 — poll 1 s ±20 %, batch ≤ 10, lease 30 s) and its three configuration keys. It is a single setTimeout chain over the existing PostgreSQL queue: no queue library, job framework, cron or `@nestjs/schedule`. UI readiness (20-Oct-2026): the documentation-only `QueuedMessage` OpenAPI schema describing the existing `POST /messages` 202 body, and the `queued` value of the `GET /messages` `status` filter enum in the generated `metadata.ts`. Phase 7 PR 7-3 (owner approval 08-Nov-2026): the enqueue (`messageDispatchQueue`, the `queued` status) moved unchanged from `messages.service.ts` into the shared submission core (`messages/submission/`); no new queue, worker or behaviour. Phase 8C PR 8C-1 (owner-authorised 10-Nov-2026): the `schedule` entry-trigger kind of the journey graph contract and its validation. Vocabulary only: no scheduler, timer, poller or job exists in 8C-1; the journey runner is 8C-3, behind JOURNEY_RUNNER_ENABLED (default off). Phase 8C PR 8C-2 (owner-authorised 10-Nov-2026): the `journey_execution_queue` table (content-free claim rows shaped like `message_dispatch_queue`), which API enrolment fills and operator cancel/archive empty — **nothing claims it**: no runner, poller, timer or role other than `acc_app` exists for it — and the pure `nextJourneyScheduleFire` computation that stores the `next_fire_at` of a schedule trigger at activation (plus `SCHEDULE_ELAPSED`). No scheduler processes it; trigger processing is 8C-4. Phase 8C PR 8C-3 (owner-authorised 10-Nov-2026; 8C-3 started 14-Nov-2026): the journey runner (`JourneyRunner`, a single setTimeout chain with `scheduleNext`, as `DispatchWorker`; `JourneyRunnerService` claiming `journey_execution_queue` rows through `app_journey_claim`, its `workerId` and queue-row release/delete). **Off by default and refused at startup outside tests** (`JOURNEY_RUNNER_ENABLED`, `journeyRunnerProblems`); no queue library, cron or `@nestjs/schedule`; it processes waits, conditions, `update_contact`, exits and placeholders only, and never sends. Phase 8C PR 8C-4 (owner-authorised 10-Nov-2026; 8C-4 started 14-Nov-2026): scheduled-trigger firing (`JourneyTriggerProcessingService`: `claimSchedule`, `fireDueSchedules`, the definer `app_journey_claim_schedule`/`app_journey_enrol_scheduled`/`app_journey_finish_schedule`, the batch bounds and `JOURNEY_SCHEDULE_ERROR_CODES`) and its flag `JOURNEY_SCHEDULER_ENABLED`, run only inside the same disabled runner loop. **Off by default and refused at startup outside tests**; it enrols segment audiences into journeys and never sends. Phase 8B PR 8B-3b (owner-authorised 15-Nov-2026, PHASE-8B-3-HANDOVER-Rev2 §6): the campaign executor and scheduler loop (`CampaignDispatchWorker`, a single setTimeout chain with `scheduleNext`, as `DispatchWorker`; `CampaignDispatchService` with its `workerId`, claiming `campaign_dispatch` rows through `app_campaign_claim` and starting due scheduled campaigns through `app_campaign_start_due` in bounded batches, `scheduledStartsPerCycle`), and the `scheduled_by_api_key_id` initiator column. **Off by default and refused at startup outside tests** (`CAMPAIGN_DISPATCH_ENABLED`, `campaignDispatchProblems`, which also requires billing enforcement); no queue library, cron or `@nestjs/schedule`. SMS Release 1 Wave 1 (owner authorisation B-1, 27-Nov-2026): `scheduleDeliveryTime`, the SMPP v3.4 submit_sm field `schedule_delivery_time` in the pure submission plan (always empty). No scheduler, timer or job. SMS R1 Wave 1 W1-6 (owner authorisation 27-Nov-2026): the same field under its library name in the SMPP transport. The session's keepalive, backoff and pause timers are per-connection timers, not a scheduler or job runner.",
    pattern: /[\w-]*(?:worker|queue|bullmq|processor|cron|setInterval|schedul|job)[\w-]*/gi,
    providerCodeOnly: false,
    pinned: {
      // SMS R1 W1-2/W1-6 (B-1): the submit_sm schedule_delivery_time field (always empty) and its
      // library name in the transport; no scheduler, timer service or job.
      'apps/api/src/provider-adapters/smpp/smpp-transport.ts': [
        'scheduleDeliveryTime',
        'schedule_delivery_time',
      ],
      'apps/api/src/provider-adapters/smpp/submit-plan.ts': ['scheduleDeliveryTime'],
      // R-2/R-8 (CTO authorisation 03-Dec-2026): the SMPP deployment plane reads the existing
      // DISPATCH_WORKER_ENABLED flag to start sessions only where dispatch runs; no worker.
      'apps/api/src/provider-runtime/smpp-runtime.module.ts': ['workerEnabled'],
      'apps/api/src/campaigns/campaigns.controller.ts': [
        'Schedule',
        'ScheduleCampaignDto',
        'schedule',
        // 8B-3b: the dispatch route's OpenAPI description (a draft or scheduled campaign).
        'scheduled',
      ],
      'apps/api/src/campaigns/campaigns.dto.ts': [
        'ALL_CAMPAIGN_SCHEDULE_MODES',
        'CampaignScheduleMode',
        'ScheduleCampaignDto',
        'scheduleMode',
        'scheduledAt',
      ],
      'apps/api/src/campaigns/campaigns.service.ts': [
        'ScheduleCampaignDto',
        'effectiveScheduleMode',
        'effectiveScheduledAt',
        'schedule',
        'scheduleMode',
        'scheduled',
        'scheduledAt',
        'scheduledAtDate',
        // 8B-3b: the scheduling initiator recorded at schedule time (OD-8C-1).
        'scheduledBy',
        'scheduledByApiKeyId',
        'schedules',
        'scheduling',
      ],
      // 8B-3b: the campaign executor and scheduler (disabled by default; refused outside tests).
      'apps/api/src/campaigns/campaigns.module.ts': ['CampaignDispatchWorker', 'worker'],
      'apps/api/src/campaigns/dispatch/campaign-dispatch.service.ts': [
        'scheduledStartsPerCycle',
        'workerId',
      ],
      'apps/api/src/campaigns/dispatch/campaign-dispatch.worker.ts': [
        'CampaignDispatchWorker',
        'scheduleNext',
      ],
      'apps/api/src/config/app-config.service.ts': [
        'DISPATCH_WORKER_BATCH_SIZE',
        'DISPATCH_WORKER_ENABLED',
        'DISPATCH_WORKER_POLL_INTERVAL_MS',
        'JOURNEY_SCHEDULER_ENABLED',
        'schedulerEnabled',
        'workerEnabled',
      ],
      'apps/api/src/config/env.schema.ts': [
        'DISPATCH_WORKER_BATCH_SIZE',
        'DISPATCH_WORKER_ENABLED',
        'DISPATCH_WORKER_POLL_INTERVAL_MS',
        'JOURNEY_SCHEDULER_ENABLED',
      ],
      'apps/api/src/journeys/journey-executions.service.ts': [
        'journeyExecutionQueue',
        'journey_execution_queue',
        'queue',
        'schedule',
      ],
      'apps/api/src/journeys/journey-lifecycle.service.ts': [
        'SCHEDULE_ELAPSED',
        'journey_execution_queue',
        'nextJourneyScheduleFire',
        'schedule',
        'scheduled',
      ],
      // 8C-2: the referential report moved here from journeys.service.ts (schedule segment check).
      'apps/api/src/journeys/journey-validation.ts': ['schedule'],
      // 8C-3: the runner (disabled by default; refused outside tests).
      'apps/api/src/journeys/journeys.module.ts': ['worker'],
      'apps/api/src/journeys/runner/journey-runner.service.ts': [
        'deleteQueueRow',
        'journeyExecutionQueue',
        'journey_execution_queue',
        'queue',
        'workerId',
      ],
      'apps/api/src/journeys/runner/journey-runner.worker.ts': [
        'fireDueSchedules',
        'schedule',
        'scheduleNext',
        'schedulerEnabled',
      ],
      // 8C-4: scheduled-trigger firing (disabled; refused outside tests).
      'apps/api/src/journeys/runner/journey-trigger-processing.service.ts': [
        'JOURNEY_SCHEDULE_ERROR_CODES',
        'Schedule',
        'ScheduleClaim',
        'app_journey_claim_schedule',
        'app_journey_enrol_scheduled',
        'app_journey_finish_schedule',
        'claimSchedule',
        'fireDueSchedules',
        'journey-scheduler-',
        'nextJourneyScheduleFire',
        'schedule',
        'scheduleBatch',
        'scheduleBatchesPerClaim',
        'workerId',
      ],
      'apps/api/src/messages/dispatch/dispatch.worker.ts': [
        'DISPATCH_WORKER_ENABLED',
        'DispatchWorker',
        'scheduleNext',
        'workerEnabled',
      ],
      'apps/api/src/messages/dispatch/dispatcher.service.ts': [
        'dispatcher-worker',
        'message_dispatch_queue',
        'queue',
        'queueResult',
        'queueRows',
        'queued',
        'worker',
      ],
      'apps/api/src/messages/messages.controller.ts': ['QueuedMessageSchema'],
      'apps/api/src/messages/messages.module.ts': ['DispatchWorker', 'worker'],
      'apps/api/src/messages/messages.service.ts': ['QueuedMessageResponse'],
      'apps/api/src/messages/submission/message-submission.core.ts': [
        'messageDispatchQueue',
        'queued',
      ],
      'apps/api/src/messages/submission/submission.types.ts': ['queued'],
      'apps/api/src/metadata.ts': [
        'ScheduleCampaignDto',
        'enqueued',
        'queued',
        'schedule',
        'scheduleMode',
        'scheduled',
        'scheduledAt',
      ],
      'apps/api/src/openapi/openapi-schemas.ts': ['QueuedMessage', 'QueuedMessageSchema', 'queued'],
      'apps/api/src/platform-support/platform-support-schemas.ts': ['queue'],
      'apps/api/src/platform-support/platform-support.controller.ts': ['queue'],
      'apps/api/src/platform-support/platform-support.service.ts': ['queue'],
      'apps/api/src/providers/provider-configuration.listener.ts': ['scheduleReconnect'],
      'apps/api/src/redis/redis.module.ts': ['enableOfflineQueue'],
      'packages/contracts/src/campaigns.ts': [
        'ALL_CAMPAIGN_SCHEDULE_MODES',
        'CampaignScheduleMode',
        'ScheduleCampaignRequest',
        'enqueued',
        'scheduleMode',
        'scheduled',
        'scheduledAt',
        // 8B-3b: the executor's bound on scheduled starts per cycle.
        'scheduledStartsPerCycle',
      ],
      'packages/contracts/src/journeys.ts': [
        'JOURNEY_SCHEDULE_ERROR_CODES',
        'SCHEDULE_ELAPSED',
        'nextJourneyScheduleFire',
        'schedule',
        'scheduleBatch',
        'scheduleBatchesPerClaim',
        'schedules',
      ],
      'packages/contracts/src/messages.ts': ['QUEUED', 'QueuedMessageResponse', 'queued'],
      'packages/contracts/src/platform-support.ts': ['queue'],
      'packages/db/src/schema/campaigns.ts': [
        'campaignScheduleMode',
        'campaign_schedule_mode',
        'campaigns_scheduled_idx',
        'enqueued',
        'scheduleMode',
        'schedule_mode',
        'scheduled',
        'scheduledAt',
        // Phase 8B-3a (0068): the scheduling user, the initiator attributed when a scheduled
        // campaign starts (OD-8C-1 initiator attribution). No scheduler runs.
        'scheduledBy',
        // Phase 8B-3b (0070): the scheduling API key, for API-key initiators.
        'scheduledByApiKeyId',
        'scheduled_at',
        'scheduled_by',
        'scheduled_by_api_key_id',
      ],
      // 8C-2 (0063): the journey execution claim queue (unclaimed until 8C-3) and the
      // schedule trigger column.
      'packages/db/src/schema/journeys.ts': [
        'journeyExecutionQueue',
        'journey_execution_queue',
        'journey_execution_queue_attempts_nonnegative',
        'journey_execution_queue_claim_idx',
        'journey_execution_queue_claim_shape',
        'journey_execution_queue_epoch_nonnegative',
        'journey_execution_queue_error_code_length',
        'journey_execution_queue_execution_org_fk',
        'journey_execution_queue_org_id_idx',
        'schedule',
      ],
      'packages/db/src/schema/messages.ts': [
        'messageDispatchQueue',
        'message_dispatch_queue',
        'message_dispatch_queue_claim_idx',
        'message_dispatch_queue_message_org_fk',
        'message_dispatch_queue_org_id_idx',
        'queued',
      ],
      // 8C-2: the journey claim queue is a tenancy record, as message_dispatch_queue.
      'packages/db/src/table-classes.ts': ['journey_execution_queue', 'message_dispatch_queue'],
    },
  },
  {
    key: 'siem',
    forbids: 'SIEM export (ADR-013 PD-1)',
    exceptions: 'None exist.',
    pattern: /[\w-]*(?:siem|splunk|syslog|opensearch|elastic)[\w-]*/gi,
    providerCodeOnly: false,
    pinned: {},
  },
  {
    key: 'routing',
    forbids: 'provider routing, failover, weights, priorities or canary (ADR-013 PD-4, PD-6)',
    exceptions:
      'Pre-existing: HTTP error-status fallbacks and a tracing fallback; the approved routing-eligibility contract (`routingEligibility`, `PROVIDER_ADAPTER.md` §6h) and the advisory in-process candidate view (§3a.1). Neither routes or fails over. Phase 3.2: organization_provider_assignments priority column and constraints (ADR-014 §4, §17.1). Phase 3.3: message status "routing" and priority selection (ADR-014 §4, §9). Phase 3.4: same-channel WhatsApp fallback and candidate exhaustion (P3-D13, P3-D14, P3-D15, P3-D03). UI readiness (20-Oct-2026): the existing message status "routing" as a value of the `GET /messages` `status` filter enum in the generated `metadata.ts`; no routing behaviour. SMS Release 1 Wave 1 (owner authorisation B-1, 27-Nov-2026): `priorityFlag`, the SMPP v3.4 submit_sm field `priority_flag` in the pure submission plan (always 0). No routing, failover or priority selection. SMS R1 Wave 1 W1-6 (owner authorisation 27-Nov-2026): the same field under its library name in the SMPP transport.',
    pattern: /[\w-]*(?:rout(?:er|ing)|failover|fallback|priorit|weight|canary)[\w-]*/gi,
    providerCodeOnly: false,
    pinned: {
      // SMS R1 W1-2/W1-6 (B-1): the submit_sm priority_flag field (always 0) and its library name
      // in the transport; no routing, failover or priority selection.
      'apps/api/src/provider-adapters/smpp/smpp-transport.ts': ['priorityFlag', 'priority_flag'],
      'apps/api/src/provider-adapters/smpp/submit-plan.ts': ['priorityFlag'],
      'apps/api/src/campaigns/campaigns.service.ts': ['routingPolicyId'],
      'apps/api/src/common/filters/all-exceptions.filter.ts': ['STATUS_CODE_FALLBACKS', 'fallback'],
      'apps/api/src/messages/dispatch/dispatcher.service.ts': [
        'fallback',
        'isFallbackEligible',
        'priority',
      ],
      'apps/api/src/metadata.ts': ['getRouting', 'priority', 'routing'],
      'apps/api/src/observability/tracing.ts': ['fallback'],
      'apps/api/src/openapi/openapi-schemas.ts': ['priority'],
      'apps/api/src/platform-support/platform-support-schemas.ts': [
        'PlatformSupportRoutingDiagnostics',
        'PlatformSupportRoutingDiagnosticsSchema',
        'fallbackProviderId',
        'isFallback',
        'priority',
      ],
      'apps/api/src/platform-support/platform-support.controller.ts': [
        'PlatformSupportRoutingDiagnosticsSchema',
        'getOrganizationRouting',
        'getRouting',
        'routing',
      ],
      'apps/api/src/platform-support/platform-support.service.ts': [
        'PlatformSupportRoutingDiagnostics',
        'fallbackProviderId',
        'getOrganizationRouting',
        'isFallback',
        'priority',
        'routing',
      ],
      'apps/api/src/providers/organization-provider-assignments.controller.ts': ['priority'],
      'apps/api/src/providers/organization-provider-assignments.dto.ts': ['priority'],
      'apps/api/src/providers/organization-provider-assignments.service.ts': [
        'ASSIGNMENT_PRIORITY_CONFLICT',
        'Priority',
        'existingPriority',
        'priority',
      ],
      'apps/api/src/providers/provider-catalogue.service.ts': [
        'RoutingCandidatesView',
        'routingCandidates',
      ],
      'apps/api/src/providers/provider-state-machine.ts': [
        'RoutingEligibility',
        'routingEligibility',
      ],
      'packages/contracts/src/assignments.ts': ['priority'],
      'packages/contracts/src/errors.ts': ['ASSIGNMENT_PRIORITY_CONFLICT'],
      'packages/contracts/src/messages.ts': ['ROUTING', 'routing'],
      'packages/contracts/src/platform-support.ts': [
        'PlatformSupportRoutingDiagnostics',
        'fallbackProviderId',
        'isFallback',
        'priority',
      ],
      'packages/db/src/schema/assignments.ts': [
        'org_provider_assignments_priority_check',
        'priority',
        'uq_org_provider_assignments_org_channel_priority',
      ],
      'packages/db/src/schema/campaigns.ts': ['routingPolicyId', 'routing_policy_id'],
      'packages/db/src/schema/messages.ts': ['routing'],
    },
  },
  {
    key: 'billing',
    forbids: 'billing or rating (ADR-013 PD-6)',
    exceptions:
      "Pre-existing: the organization billing mode and policy fields (Phase 1C; no rating or charging) and the `estimateCost` interface member, which the simulator refuses (PD-6). ADR-015 R-13: `estimateCost` is also an abstract member of `GuardedProviderAdapter`, and the circuit-admission *ledger* is admission bookkeeping (issued → recorded), not a billing ledger. Phase 7 PR 7-1 (DECISIONS.md §1zi, owner-authorised 08-Nov-2026): the ledger and billing-account foundation — the four inert billing and pricing permission keys and their role grants, the ledger partition maintenance (owner-only creation after db:migrate and by the operator command, the shared verdict, the read-only API startup verification and its metrics, the lock class), the attempt FK the 0045 index guard admits, and the financial-table exemption. No billing route, enforcement, rating, account creation or money movement. Phase 7 PR 7-2 (owner-authorised 08-Nov-2026; OD-P-1 to OD-P-3): the pricing catalogue (rate cards, versions, rules, provider cost rates, assignments) with its platform-scope administration API, audit actions and query models, and the evaluation attempt FK the 0045 guard admits. Rating is database-only and executable by no application role; no reservation, settlement or ledger posting. Phase 7 PR 7-4 (owner-authorised 09-Nov-2026; D-4, D-74-1 to D-74-4): funds reservation at submission behind BILLING_ENFORCEMENT_ENABLED — the reservation service (sole caller of app_message_reserve, the only billing function the application role may execute), the core's last step, the conditional mandatory key, the five billing error codes and the message units and billing snapshot. No settlement, release, charge, account creation or money movement. Phase 7 PR 7-5 (owner-authorised 09-Nov-2026): dispatcher settlement — charges on confirmed accepted chains, provider cost for attempts that reached the provider, releases at every terminal site, per-attempt top-ups before the provider call — through three acc_dispatch-only functions, gated on the message's billing_enforced. No account creation, recharge, refund, invoice or operator money movement. Phase 7 PR 7-6c (owner-authorised 09-Nov-2026; D-76-1, D-76-3, D-76c-1, O-1, O-2, C-1, C-2): operator resolution of unknown outcomes — request, approve and reject a charge or write-off under dual control, through acc_app-only SECURITY DEFINER functions that post through the ledger writer's operator-charge mode; the dual-control threshold setting and its startup log; the resolution audit actions, error codes and metric. No account creation, recharge, refund or invoice. Phase 7 PR 7-6d-1 (owner-authorised 09-Nov-2026; D-76d-1, D-76d-4): billing-account administration — empty wallet and credit-account provisioning, credit-limit changes and freeze/unfreeze under dual control, through acc_app-only SECURITY DEFINER functions; platform reads; audit actions, error codes and metric. No ledger fact, recharge, refund or invoice. Phase 7 PR 7-6d-2 (owner-authorised 09-Nov-2026; D-76d-1 to D-76d-5): wallet recharge — a dual-controlled, evidence-bound request recording money received off-system as one ledger fact through the writer's recharge branch, its approval refusals, and tenant visibility of recharge entries (amount and time only). No refund, reversal, adjustment, payment integration or invoice. Phase 7 PR 7-7a (owner-authorised 10-Nov-2026): the read-only `billing:reconcile` operator command and its checks C-1 to C-6 — one READ ONLY transaction as the schema owner that reports only; no write, repair, resolution, ledger change, route or migration. Phase 8B PR 8B-3b (owner-authorised 15-Nov-2026, OD-8B3-3): the campaign executor maps the shared core's billing refusal codes to an automatic campaign pause (`billing_account`, `insufficient_funds`, a pause reason CHECKed by 0068) or a retry (`BILLING_BUSY`); refusal codes only, no billing logic. SMS R1 Wave 1 W1-7 (owner authorisation B-1, 27-Nov-2026): the generic SMPP adapter's `estimateCost`, refused like the simulator's (PD-6); no cost is computed or recorded by it.",
    pattern:
      /[\w-]*(?:billing|rating|ledger|invoice|wallet|tariff|estimate_?cost|charge|pricing|price)[\w-]*/gi,
    providerCodeOnly: false,
    pinned: {
      // SMS R1 W1-7 (B-1): the SMPP adapter refuses estimateCost, as the simulator does (PD-6).
      'apps/api/src/provider-adapters/smpp/smpp.adapter.ts': ['estimateCost'],
      // Phase 7 PR 7-1: the BillingModule registration (startup check only, no routes).
      'apps/api/src/app.module.ts': ['BillingModule', 'billing'],
      'apps/api/src/billing/billing.module.ts': [
        'BillingControlsStartupLog',
        'BillingModule',
        'BillingReadController',
        'BillingReadService',
        'LedgerPartitionStartupCheck',
        'PricingController',
        'PricingService',
        'billing-controls-startup',
        'billing-read',
        'ledger-partition-startup',
        'pricing',
      ],
      'apps/api/src/billing/ledger-partition-startup.check.ts': [
        'LedgerPartitionStartupCheck',
        'evaluateLedgerPartitions',
        'ledger',
        'ledgerPartitionCheckFailures',
        'ledgerPartitionHeadroomMonths',
        'ledgerPartitionUnprotected',
        'readLedgerPartitionReport',
        'usage_ledger',
      ],
      'apps/api/src/campaigns/campaigns.service.ts': ['billing'],
      // Phase 8B PR 8B-3b (OD-8B3-3): the executor maps the shared core's billing refusals to an
      // automatic campaign pause (`billing_account`, `insufficient_funds`) or a retry
      // (`BILLING_BUSY`). Refusal codes only; no billing logic.
      'apps/api/src/campaigns/dispatch/campaign-refusals.ts': [
        'BILLING_ACCOUNT_FROZEN',
        'BILLING_ACCOUNT_NOT_CONFIGURED',
        'BILLING_BUSY',
        'BILLING_INSUFFICIENT_FUNDS',
        'BILLING_PRICE_NOT_CONFIGURED',
        'billing_account',
      ],
      // 8B-3b: the `billing_account` pause reason (CHECKed by 0068).
      'packages/contracts/src/campaigns.ts': ['billing_account'],
      'apps/api/src/metadata.ts': [
        'ActivatePricingVersionDto',
        'BillingReadController',
        'BillingUsageQueryDto',
        'CreatePricingAssignmentDto',
        'CreatePricingPlanDto',
        'ListBillingLedgerQueryDto',
        'ListPricingAssignmentsQueryDto',
        'PricingController',
        'PricingRuleInputDto',
        'ReplacePricingRulesDto',
        'WalletRechargeDto',
        'billing',
        'billing-read',
        'billingMode',
        'billingPolicy',
        'charge',
        'charge_per_attempt',
        'charge_per_logical_message',
        'charged',
        'charged_without_cost',
        'customer_charge',
        'freezeWallet',
        'ledger',
        'pricing',
        'provisionWallet',
        'recharge',
        'unfreezeWallet',
        'unitPriceE4',
        'wallet',
      ],
      // Phase 7 PR 7-1: the partition gauges and failure counter (no labels).
      'apps/api/src/observability/metrics.service.ts': [
        'Billing-account',
        'Recharge',
        'acc_billing_account_operations_total',
        'acc_billing_account_refusal_record_failures_total',
        'acc_billing_ledger_partition_check_failures_total',
        'acc_billing_ledger_partition_headroom_months',
        'acc_billing_ledger_partition_unprotected',
        'acc_billing_outcome_unknown_open',
        'acc_billing_outcome_unknown_resolutions_total',
        'billingAccountOperations',
        'billingAccountRefusalRecordFailures',
        'billingOutcomeUnknownOpen',
        'billingOutcomeUnknownResolutions',
        'charge',
        'charged',
        'ledgerPartitionCheckFailures',
        'ledgerPartitionHeadroomMonths',
        'ledgerPartitionUnprotected',
        'recharge',
        'usage_ledger',
        'wallet',
      ],
      'apps/api/src/openapi/openapi-schemas.ts': [
        'BILLING_MODES',
        'BILLING_POLICIES',
        'BillingAccount',
        'BillingAccountSchema',
        'BillingAccounts',
        'BillingAccountsSchema',
        'BillingLedgerEntry',
        'BillingLedgerEntrySchema',
        'BillingUsage',
        'BillingUsageChannelRow',
        'BillingUsageChannelRowSchema',
        'BillingUsageDayRow',
        'BillingUsageDayRowSchema',
        'BillingUsageSchema',
        'BillingUsageTotals',
        'BillingUsageTotalsSchema',
        'PLATFORM_BILLING_ACCOUNT',
        'PRICING_RATE_MAX_E4',
        'PRICING_UNITS',
        'PRICING_VERSION_STATUSES',
        'PricingAssignment',
        'PricingAssignmentSchema',
        'PricingPlan',
        'PricingPlanDetail',
        'PricingPlanDetailSchema',
        'PricingPlanSchema',
        'PricingPlanVersion',
        'PricingPlanVersionSchema',
        'PricingPlanVersionSummary',
        'PricingPlanVersionSummarySchema',
        'PricingRule',
        'PricingRuleSchema',
        'Recharge',
        'Wallet',
        'billingMode',
        'billingPolicy',
        'charge',
        'charge_per_attempt',
        'charge_per_logical_message',
        'charged',
        'chargedPaise',
        'charged_without_cost',
        'charges',
        'customer_charge',
        'ledger',
        'price',
        'recharge',
        'resultLedgerId',
        'unitPriceE4',
        'wallet',
      ],
      'apps/api/src/organizations/organization-administration.service.ts': [
        'billingMode',
        'billingPolicy',
        'wantsBilling',
      ],
      'apps/api/src/organizations/organization.dto.ts': [
        'BILLING_MODES',
        'BILLING_POLICIES',
        'billingMode',
        'billingPolicy',
        'charge_per_attempt',
        'charge_per_logical_message',
      ],
      'apps/api/src/provider-adapters/circuit-admission.ts': ['estimateCost', 'ledger'],
      'apps/api/src/provider-adapters/simulator.adapter.ts': ['estimateCost'],
      // Phase 7 PR 7-1: the four inert keys (DP-1) and the role grants (org_admin, DP-2 support).
      'packages/contracts/src/permissions.ts': [
        'BILLING_MANAGE',
        'BILLING_READ',
        'PRICING_MANAGE',
        'PRICING_READ',
        'billing',
        'pricing',
      ],
      'packages/contracts/src/provider-adapter.ts': ['estimateCost'],
      'packages/contracts/src/roles.ts': ['BILLING_READ', 'PRICING_READ'],
      // Phase 7 PR 7-1: partition maintenance (operator command, shared verdict, lock class),
      // the attempt FK the 0045 index guard admits, and the financial-table exemption (DP-3).
      'packages/db/src/cli/billing-reconcile.ts': [
        'acc-billing-reconcile',
        'billing',
        'billing-reconcile',
      ],
      'packages/db/src/cli/ledger-partitions.ts': [
        'LEDGER_PARTITION_MONTHS_AHEAD',
        'LedgerPartitionsMode',
        'acc-ledger-partitions',
        'ensureAndVerifyLedgerPartitions',
        'evaluateLedgerPartitions',
        'ledger',
        'ledger-partitions',
        'parseLedgerPartitionsArgs',
        'readLedgerPartitionReport',
        'runLedgerPartitions',
      ],
      // db:migrate's post-migration owner step: ensure 24 months, then verify (owner decision 08-Nov-2026).
      'packages/db/src/cli/migrate.ts': [
        'Ledger',
        'app_ledger_ensure_partitions',
        'ensureAndVerifyLedgerPartitions',
        'ledger',
        'ledger-partitions',
        'maintainLedgerPartitions',
      ],
      'packages/db/src/constants.ts': ['LEDGER_PARTITION_LOCK_CLASS'],
      'packages/db/src/index.ts': ['ledger-partitions'],
      'packages/db/src/maintenance/billing-reconcile.ts': [
        'Ledger',
        'LedgerPartitionVerdict',
        'SQL_C1_WALLETS',
        'WalletRow',
        'autoCharge',
        'auto_charged',
        'billing',
        'billing_enforced',
        'billing_policy',
        'billing_policy_snapshot',
        'billing_unknown_resolutions',
        'charge',
        'charge_anchor',
        'charge_mismatch',
        'charge_note',
        'charge_per_attempt',
        'charged',
        'charged_without_cost',
        'charges',
        'customer-price',
        'customer_charge',
        'evaluateLedgerPartitions',
        'ledger',
        'ledger-partitions',
        'message_attempt_billing',
        'opCharge',
        'operator_charge_mismatch',
        'price',
        'pricing_evaluations',
        'readLedgerPartitionReport',
        'recharge',
        'recharged',
        'total_customer_price_paise',
        'unauthorised_operator_charge',
        'unexpected_charge',
        'unexpected_operator_charge',
        'usage_ledger',
        'wallet',
        'wallet_balance',
        'wallet_id',
        'wallet_reserved',
        'wallets',
      ],
      'packages/db/src/maintenance/ledger-partitions.ts': [
        'LEDGER_PARTITION_CRITICAL_BELOW_MONTHS',
        'LEDGER_PARTITION_ENSURE_LOCK_TIMEOUT_MS',
        'LEDGER_PARTITION_MONTHS_AHEAD',
        'LEDGER_PARTITION_WARNING_BELOW_MONTHS',
        'LedgerPartitionLevel',
        'LedgerPartitionMaintenanceResult',
        'LedgerPartitionReportRow',
        'LedgerPartitionVerdict',
        'app_ledger_ensure_partitions',
        'app_ledger_partition_report',
        'ensureAndVerifyLedgerPartitions',
        'ensureLedgerPartitions',
        'evaluateLedgerPartitions',
        'readLedgerPartitionReport',
        'usage_ledger',
      ],
      'packages/db/src/maintenance/message-attempts-delivery.ts': [
        'pricing_evaluations_message_attempt_fkey',
        'usage_ledger_message_attempt_fkey',
      ],
      'packages/db/src/schema/tenancy.ts': [
        'billingMode',
        'billingPolicy',
        'billing_mode',
        'billing_policy',
        'charge_per_attempt',
        'charge_per_logical_message',
      ],
      'packages/db/src/table-classes.ts': [
        'billing_account_operations',
        'billing_unknown_resolutions',
        'customer_pricing_assignments',
        'message_attempt_billing',
        'pricing_evaluations',
        'usage_ledger',
        'wallets',
      ],
      // Phase 7 PR 7-2 (DECISIONS.md §1zi; OD-P-1 to OD-P-3): pricing and rating.
      'apps/api/src/billing/pricing.controller.ts': [
        'ActivatePricingVersionDto',
        'CreatePricingAssignmentDto',
        'CreatePricingPlanDto',
        'ListPricingAssignmentsQueryDto',
        'PRICING_CATALOGUE',
        'PRICING_MANAGE',
        'PRICING_READ',
        'PricingAssignmentSchema',
        'PricingController',
        'PricingPlanDetailSchema',
        'PricingPlanSchema',
        'PricingPlanVersionSchema',
        'PricingService',
        'ReplacePricingRulesDto',
        'prices',
        'pricing',
      ],
      'apps/api/src/billing/pricing.dto.ts': [
        'ActivatePricingVersionDto',
        'CreatePricingAssignmentDto',
        'CreatePricingPlanDto',
        'ListPricingAssignmentsQueryDto',
        'PRICING_RATE_MAX_E4',
        'PRICING_RULES_MAX',
        'PricingRuleInputDto',
        'ReplacePricingRulesDto',
        'unitPriceE4',
      ],
      'apps/api/src/billing/pricing.service.ts': [
        'ActivatePricingVersionDto',
        'CreatePricingAssignmentDto',
        'CreatePricingPlanDto',
        'ListPricingAssignmentsQueryDto',
        'PRICING_ASSIGNMENT_CREATED',
        'PRICING_MANAGE',
        'PRICING_PLAN_CREATED',
        'PRICING_PROVIDER_COST_RATE_CREATED',
        'PRICING_READ',
        'PRICING_RULES_REPLACED',
        'PRICING_VERSION_ACTIVATED',
        'PRICING_VERSION_CREATED',
        'Pricing',
        'PricingAssignment',
        'PricingAssignmentResponse',
        'PricingPlan',
        'PricingPlanDetailResponse',
        'PricingPlanResponse',
        'PricingPlanVersion',
        'PricingPlanVersionResponse',
        'PricingPlanVersionSummaryResponse',
        'PricingRuleResponse',
        'PricingService',
        'PricingUnit',
        'ReplacePricingRulesDto',
        'customerPricingAssignments',
        'priced',
        'pricing',
        'pricingPlanVersions',
        'pricingPlans',
        'pricingRules',
        'unitPriceE4',
      ],
      'packages/contracts/src/audit.ts': [
        'BILLING_ACCOUNT_FROZEN',
        'BILLING_ACCOUNT_OPERATION_APPROVED',
        'BILLING_ACCOUNT_OPERATION_REFUSED',
        'BILLING_ACCOUNT_OPERATION_REJECTED',
        'BILLING_ACCOUNT_OPERATION_REQUESTED',
        'BILLING_ACCOUNT_UNFROZEN',
        'BILLING_CREDIT_ACCOUNT_PROVISIONED',
        'BILLING_CREDIT_LIMIT_CHANGED',
        'BILLING_OUTCOME_UNKNOWN_CHARGED',
        'BILLING_OUTCOME_UNKNOWN_RESOLUTION_APPROVED',
        'BILLING_OUTCOME_UNKNOWN_RESOLUTION_REJECTED',
        'BILLING_OUTCOME_UNKNOWN_RESOLUTION_REQUESTED',
        'BILLING_OUTCOME_UNKNOWN_WRITTEN_OFF',
        'BILLING_WALLET_PROVISIONED',
        'BILLING_WALLET_RECHARGED',
        'PRICING_ASSIGNMENT_CREATED',
        'PRICING_PLAN_CREATED',
        'PRICING_PROVIDER_COST_RATE_CREATED',
        'PRICING_RULES_REPLACED',
        'PRICING_VERSION_ACTIVATED',
        'PRICING_VERSION_CREATED',
        'billing',
        'charged',
        'pricing',
        'recharged',
        'wallet',
      ],
      'packages/contracts/src/index.ts': ['pricing'],
      'packages/contracts/src/pricing.ts': [
        'PRICING_RATE_MAX_E4',
        'PRICING_RATE_SCALE',
        'PRICING_RULES_MAX',
        'PRICING_UNITS',
        'PRICING_VERSION_STATUSES',
        'PricingAssignmentResponse',
        'PricingPlanDetailResponse',
        'PricingPlanResponse',
        'PricingPlanVersionResponse',
        'PricingPlanVersionSummaryResponse',
        'PricingRuleResponse',
        'PricingUnit',
        'PricingVersionStatus',
        'unitPriceE4',
      ],
      'packages/db/src/schema/index.ts': ['billing', 'pricing'],
      'packages/db/src/schema/pricing.ts': [
        'customerPricingAssignments',
        'customer_pricing_assignments',
        'pricingPlanVersions',
        'pricingPlans',
        'pricingRules',
        // Phase 7 PR 7-4: the rating unit enum, modelled for messages.billable_unit.
        'pricingUnit',
        'pricingVersionStatus',
        'pricing_plan_versions',
        'pricing_plans',
        'pricing_rules',
        'pricing_unit',
        'pricing_version_status',
        'unitPriceE4',
        'unit_price_e4',
      ],
      // Phase 7 PR 7-4 (DECISIONS.md §1zi.7, owner-authorised 09-Nov-2026): funds
      // reservation at submission, behind BILLING_ENFORCEMENT_ENABLED (off by default,
      // refused at startup outside tests until 7-5). The reservation service is the only
      // caller of app_message_reserve; the core calls it as its last step; the adapter
      // requires the key under enforcement (D-4); the five approved error codes (D-74-1);
      // the units and billing snapshot on messages. No settlement, release or charge.
      'apps/api/src/billing/message-reservation.service.ts': [
        'BILLING_ACCOUNT_FROZEN',
        'BILLING_ACCOUNT_NOT_CONFIGURED',
        'BILLING_BUSY',
        'BILLING_INSUFFICIENT_FUNDS',
        'BILLING_PRICE_NOT_CONFIGURED',
        'Billing',
        'billing',
        'price',
      ],
      'apps/api/src/config/app-config.service.ts': [
        'BILLING_DUAL_CONTROL_THRESHOLD_PAISE',
        'BILLING_ENFORCEMENT_ENABLED',
        'billing',
      ],
      'apps/api/src/config/env.schema.ts': [
        'BILLING_DUAL_CONTROL_THRESHOLD_PAISE',
        'BILLING_ENFORCEMENT_ENABLED',
        'billing',
        'billingEnforcementProblems',
      ],
      'apps/api/src/messages/messages.controller.ts': [
        'BILLING_ACCOUNT_FROZEN',
        'BILLING_ACCOUNT_NOT_CONFIGURED',
        'BILLING_BUSY',
        'BILLING_INSUFFICIENT_FUNDS',
        'BILLING_PRICE_NOT_CONFIGURED',
        'billing',
      ],
      // Phase 7 PR 7-5 (DECISIONS.md §1zi.8, owner-authorised 09-Nov-2026): dispatcher
      // settlement through the three acc_dispatch settlement functions, gated on the
      // message's billing_enforced; the pre-submit top-up refusal codes.
      // Phase 8C PR 8C-5b (handover Rev 2 §7.3): the send node's refusal mapping names the
      // core's billing refusal codes to route them (refused / transient); it computes nothing.
      'apps/api/src/journeys/runner/journey-send.port.ts': [
        'BILLING_ACCOUNT_FROZEN',
        'BILLING_ACCOUNT_NOT_CONFIGURED',
        'BILLING_BUSY',
        'BILLING_INSUFFICIENT_FUNDS',
        'BILLING_PRICE_NOT_CONFIGURED',
      ],
      'apps/api/src/journeys/runner/runner-errors.ts': ['BILLING_BUSY'],
      'apps/api/src/messages/dispatch/dispatcher.service.ts': [
        'ATTEMPT_BILLING_REFUSALS',
        'BILLING_ACCOUNT_FROZEN',
        'BILLING_ACCOUNT_NOT_CONFIGURED',
        'BILLING_INSUFFICIENT_FUNDS',
        'BILLING_PRICE_NOT_CONFIGURED',
        'BILLING_PROVIDER_COST_NOT_CONFIGURED',
        'BILLING_UNITS_CHANGED',
        'billing',
        'billing_attempt',
        'billing_enforced',
        'settleAttemptBilling',
        'settleMessageBilling',
      ],
      'apps/api/src/messages/messages.module.ts': ['BillingModule', 'billing'],
      'apps/api/src/messages/messages.service.ts': ['billing'],
      'apps/api/src/messages/submission/message-submission.core.ts': [
        'BillingMode',
        'BillingPolicy',
        'billing',
        'billingEnforced',
        'billingMode',
        'billingModeSnapshot',
        'billingPolicy',
        'billingPolicySnapshot',
      ],
      'apps/api/src/openapi/openapi-responses.ts': ['BILLING_INSUFFICIENT_FUNDS'],
      'packages/contracts/src/errors.ts': [
        'BILLING_ACCOUNT_FROZEN',
        'BILLING_ACCOUNT_NOT_CONFIGURED',
        'BILLING_ACCOUNT_OPERATION_CONFLICT',
        'BILLING_ACCOUNT_OPERATION_STALE',
        'BILLING_BUSY',
        'BILLING_INSUFFICIENT_FUNDS',
        'BILLING_PRICE_NOT_CONFIGURED',
        'BILLING_RESOLUTION_CONFLICT',
        'BILLING_RESOLUTION_SELF_APPROVAL',
        'BILLING_RESOLUTION_STALE',
      ],
      'packages/db/src/schema/messages.ts': [
        'billingEnforced',
        'billingMode',
        'billingModeSnapshot',
        'billingPolicy',
        'billingPolicySnapshot',
        'billing_enforced',
        'billing_mode_snapshot',
        'billing_policy_snapshot',
        'pricing',
        'pricingUnit',
      ],
      // Phase 7 PR 7-6a (DECISIONS.md §1zi.9, owner-authorised 09-Nov-2026): tenant billing reads
      // (read-only; billing.read; RLS SELECT policies, migration 0055).
      'apps/api/src/billing/billing-read.controller.ts': [
        'BILLING_ACCOUNT_NOT_CONFIGURED',
        'BILLING_READ',
        'BillingAccountSchema',
        'BillingLedgerEntrySchema',
        'BillingReadController',
        'BillingReadService',
        'BillingUsageQueryDto',
        'BillingUsageSchema',
        'Ledger',
        'ListBillingLedgerQueryDto',
        'billing',
        'billing-read',
        'charges',
        'ledger',
        'wallet',
      ],
      // Phase 7 PR 7-6a (DECISIONS.md §1zi.9, owner-authorised 09-Nov-2026): tenant billing reads
      // (read-only; billing.read; RLS SELECT policies, migration 0055).
      'apps/api/src/billing/billing-read.dto.ts': [
        'BILLING_USAGE_MAX_DAYS',
        'BillingUsageQueryDto',
        'ListBillingLedgerQueryDto',
        'TENANT_LEDGER_ENTRY_TYPES',
        'TenantLedgerEntryType',
        'customer_charge',
        'recharge',
      ],
      // Phase 7 PR 7-6a (DECISIONS.md §1zi.9, owner-authorised 09-Nov-2026): tenant billing reads
      // (read-only; billing.read; RLS SELECT policies, migration 0055).
      'apps/api/src/billing/billing-read.service.ts': [
        'BILLING_ACCOUNT_NOT_CONFIGURED',
        'BILLING_READ',
        'BILLING_USAGE_MAX_DAYS',
        'Billing',
        'BillingAccountView',
        'BillingLedgerEntryView',
        'BillingReadService',
        'BillingUsageQueryDto',
        'BillingUsageView',
        'ListBillingLedgerQueryDto',
        'billing',
        'billing-read',
        'billingMode',
        'billingPolicy',
        'charged',
        'chargedPaise',
        'customer_charge',
        'ledger',
        'ledgerSpec',
        'usageLedger',
        'usage_ledger',
        'wallets',
      ],
      // Phase 7 PR 7-6a (DECISIONS.md §1zi.9, owner-authorised 09-Nov-2026): tenant billing reads
      // (read-only; billing.read; RLS SELECT policies, migration 0055).
      // Phase 8B-3a (0068): a campaign pause reason (a billing-account refusal pauses the
      // campaign, OD-8B3-3); a CHECK value only, no billing code.
      'packages/db/src/schema/campaigns.ts': ['billing_account'],
      'packages/db/src/schema/billing.ts': [
        'billingAccountStatus',
        'billing_account_status',
        'customer_charge',
        'recharge',
        'usageLedger',
        'usageLedgerEntryType',
        'usage_ledger',
        'usage_ledger_entry_type',
        'walletId',
        'wallet_id',
        'wallets',
      ],
      // Phase 7 PR 7-6b (DECISIONS.md §1zi.9 D-76-5, owner-authorised 09-Nov-2026): the
      // unknown-outcome register — platform billing.manage, read-only, through the 0056
      // SECURITY DEFINER read functions; estimates only, never ledger entries.
      'apps/api/src/billing/unknown-register.controller.ts': [
        'BILLING_MANAGE',
        'PLATFORM_BILLING',
        'billing',
        'charged',
        'ledger',
      ],
      'apps/api/src/billing/unknown-register.dto.ts': ['charged', 'charged_without_cost'],
      'apps/api/src/billing/unknown-register.service.ts': [
        'BILLING_MANAGE',
        'Billing',
        'app_billing_unknown_open_counts',
        'app_billing_unknown_register',
        'billingOutcomeUnknownOpen',
        'billingPolicy',
        'billing_policy',
      ],
      // Phase 7 PR 7-6c (DECISIONS.md §1zi.12, owner-authorised 09-Nov-2026): operator resolution of
      // unknown outcomes — platform billing.manage, dual control (BILLING_DUAL_CONTROL_THRESHOLD_PAISE),
      // charges and write-offs executed only by the 0057 SECURITY DEFINER functions.
      'apps/api/src/billing/billing-controls-startup.log.ts': [
        'BILLING_DUAL_CONTROL_THRESHOLD_PAISE',
        'Billing',
        'BillingControlsStartupLog',
        'billing',
        'charge',
      ],
      'apps/api/src/billing/unknown-resolution.controller.ts': [
        'BILLING_ACCOUNT_FROZEN',
        'BILLING_DUAL_CONTROL_THRESHOLD_PAISE',
        'BILLING_MANAGE',
        'BILLING_RESOLUTION_SELF_APPROVAL',
        'BILLING_RESOLUTION_STALE',
        'PLATFORM_BILLING',
        'billing',
        'charge',
        'charge_per_attempt',
      ],
      'apps/api/src/billing/unknown-resolution.dto.ts': ['charge'],
      'apps/api/src/billing/unknown-resolution.service.ts': [
        'BILLING_ACCOUNT_FROZEN',
        'BILLING_ACCOUNT_NOT_CONFIGURED',
        'BILLING_BUSY',
        'BILLING_INSUFFICIENT_FUNDS',
        'BILLING_MANAGE',
        'BILLING_OUTCOME_UNKNOWN_CHARGED',
        'BILLING_OUTCOME_UNKNOWN_RESOLUTION_APPROVED',
        'BILLING_OUTCOME_UNKNOWN_RESOLUTION_REJECTED',
        'BILLING_OUTCOME_UNKNOWN_RESOLUTION_REQUESTED',
        'BILLING_OUTCOME_UNKNOWN_WRITTEN_OFF',
        'BILLING_RESOLUTION_CONFLICT',
        'BILLING_RESOLUTION_SELF_APPROVAL',
        'BILLING_RESOLUTION_STALE',
        'Billing',
        'BillingResolution',
        'app_billing_resolution_approve',
        'app_billing_resolution_note_refusal',
        'app_billing_resolution_reject',
        'app_billing_resolution_request',
        'app_billing_resolutions_list',
        'billing',
        'billingOutcomeUnknownResolutions',
        'billingPolicy',
        'billing_policy',
        'charge',
        'charged',
        'chargedPaise',
        'charged_paise',
      ],
      // Phase 7 PR 7-6d-1 (DECISIONS.md §1zi.13, owner-authorised 09-Nov-2026): billing-account
      // administration — provisioning, credit limits, freeze/unfreeze through the 0059 definers;
      // platform billing.manage, dual control; no ledger fact, no recharge.
      'apps/api/src/billing/account-operations.controller.ts': [
        'BILLING_ACCOUNT_FROZEN',
        'BILLING_ACCOUNT_OPERATION_STALE',
        'BILLING_DUAL_CONTROL_THRESHOLD_PAISE',
        'BILLING_MANAGE',
        'BILLING_RESOLUTION_SELF_APPROVAL',
        'BillingAccountsSchema',
        'PLATFORM_BILLING',
        'WalletRechargeDto',
        'billing',
        'billing-account',
        'freezeWallet',
        'ledger',
        'provisionWallet',
        'recharge',
        'recharges',
        'unfreezeWallet',
        'wallet',
      ],
      'apps/api/src/billing/account-operations.dto.ts': [
        'BILLING_ACCOUNTS',
        'BillingAccountName',
        'WalletRechargeDto',
        'recharge',
        'wallet',
      ],
      'apps/api/src/billing/account-operations.service.ts': [
        'BILLING_ACCOUNT_FROZEN',
        'BILLING_ACCOUNT_NOT_CONFIGURED',
        'BILLING_ACCOUNT_OPERATION_APPROVED',
        'BILLING_ACCOUNT_OPERATION_CONFLICT',
        'BILLING_ACCOUNT_OPERATION_REFUSED',
        'BILLING_ACCOUNT_OPERATION_REJECTED',
        'BILLING_ACCOUNT_OPERATION_REQUESTED',
        'BILLING_ACCOUNT_OPERATION_STALE',
        'BILLING_ACCOUNT_UNFROZEN',
        'BILLING_BUSY',
        'BILLING_CREDIT_ACCOUNT_PROVISIONED',
        'BILLING_CREDIT_LIMIT_CHANGED',
        'BILLING_MANAGE',
        'BILLING_RESOLUTION_SELF_APPROVAL',
        'BILLING_WALLET_PROVISIONED',
        'BILLING_WALLET_RECHARGED',
        'Billing',
        'BillingAccountName',
        'BillingAccountOperation',
        'BillingAccountView',
        'BillingAccountsView',
        'app_billing_account_approve',
        'app_billing_account_approve_recharge',
        'app_billing_account_note_refusal',
        'app_billing_account_operations_list',
        'app_billing_account_reject',
        'app_billing_account_request',
        'app_billing_account_request_recharge',
        'app_billing_accounts_get',
        'billing',
        'billingAccountOperations',
        'billingAccountRefusalRecordFailures',
        'recharge',
        'recharges',
        'resultLedgerId',
        'result_ledger_id',
        'wallet',
      ],
    },
  },
  {
    key: 'network',
    forbids: 'real provider adapters or outbound network calls (ADR-013 F-9)',
    exceptions:
      "Pre-existing: the dev fixtures' clients for the local in-process API (Phase 1C.4a, and the Phase 2.6 provider-console fixture), and the Express route registration of the dev-only Swagger UI. No provider-facing network call exists; the only adapter key is `simulator` (pinned below).",
    pattern:
      /(?:\bfetch\s*\(|axios|undici|\bhttps?\.(?:request|get)\s*\(|XMLHttpRequest|net\.connect|tls\.connect|dgram|twilio|gupshup|karix|sendgrid|infobip|vonage|plivo|msg91|kaleyra|nodemailer|smtp|graph\.facebook)/gi,
    providerCodeOnly: false,
    pinned: {
      'apps/api/src/cli/dev-fixture/api-client.ts': ['fetch('],
      'apps/api/src/cli/provider-fixture/api-client.ts': ['fetch('],
      'apps/api/src/openapi/openapi-dev-ui.ts': ['http.get('],
    },
  },
  {
    key: 'lifecycle',
    forbids: 'the message lifecycle \u2014 messages, attempts, delivery, webhooks (ADR-013 PD-3)',
    exceptions:
      "Pre-existing: the `checkStatus`/`parseWebhook` interface members, which the simulator refuses (PD-6) and `GuardedProviderAdapter` declares abstract (ADR-015 R-13), a role description and a forbidden metric label name. Phase 3.3: message attempts table and lifecycle status (ADR-014 §4, §9.2). UI readiness (20-Oct-2026): the `MessageAttemptResponse` contract type and the documentation-only `MessageAttempt` OpenAPI schema, describing the attempts `GET /messages/:id` already returns. Phase 5.0 PR-A (owner authorisation 07-Nov-2026; design spec Rev 2 §B–§D, implementation plan T1–T5): the delivery axis (`message_delivery_status`, delivery columns, write-once `provider_message_id`), the `webhook_events` table and its outcome enum, the provider ingress-key hash columns and kill switch, the `acc_delivery` principal (role, session variables, reconcile entry, optional pool behind `DELIVERY_WEBHOOKS_ENABLED`, default off), the delivery contracts and capability validators, the ingress-administration audit actions and the M2 concurrent-index barrier and runner. Schema, contracts and safeguards only: no route, controller, ingestion service, timer or worker exists until PR-C, and ingress stays disabled until OD-19 is verified. Phase 5.0 PR-B (implementation plan T6–T7): the dispatcher settlement writes the provider message id and initial delivery status and applies held receipts under the message-then-attempt lock order; the shared delivery rules and writer (`messages/delivery/`), reused by the PR-C ingestion; the simulator `verifyWebhook`/`parseWebhook`, its receipt format and signed-request factory; the `delivery_receipts`/`simulator_delivery` capability validation; and forward-fix migration 0047 (acc_dispatch visibility of the receipts it settles). Still no route, controller, timer or worker. Phase 5.0 PR-C (implementation plan T8-T9): the provider webhook ingress (`webhooks/`: one public route, disabled unless DELIVERY_WEBHOOKS_ENABLED, raw-body capture on that path only, rate limits, adapter verification and parsing, per-event insert-or-count, ingestion as acc_delivery through the shared delivery writer, log and span redaction of the key) and the ingress-key administration endpoints and resolver facts (migration 0048). No outbound webhook, timer, worker or event publishing. Phase 5.0 PR-D (implementation plan T10): read-only exposure of the delivery axis: `deliveryStatus`/`deliveredAt`/`readAt` on the message and attempt responses, the optional `deliveryStatus` list filter, the additive usage `delivery` block and their OpenAPI schemas; and (owner decision 07-Nov-2026) the platform-support dispatch `deliveryStatus` filter with migration 0049, which recreates the definer `app_platform_support_dispatch_diagnostics` with one optional parameter and unchanged result shape, security and grants. No write path, route or provider reference (OD-9: platform-staff-only, not returned) is added. Phase 5.0 PR-E (implementation plan T11-T12; owner decisions 07-Nov-2026): the header form of the ingress route (the same pipeline; key in `X-Acc-Webhook-Ingress-Key`, redacted) and the operator simulator trigger (`POST /providers/:id/simulator/delivery-events`, simulator providers only, platform `providers.test_send`, posting signed simulator receipts through the ingress over loopback; the escalation-race fixture is test-only). No timer, worker, outbound client to any non-loopback destination, real adapter or migration. Phase 8A (07-Nov-2026): genuine contact activity timeline derives persisted message delivery outcomes (`message_delivered`, `deliveredAt`, `deliveryStatus`). Phase 7 PR 7-7a (owner-authorised 10-Nov-2026): `billing:reconcile` reads message attempts, their billing facts and the delivery status read-only, to check charges and provider costs; no write. Phase 8C PR 8C-1 (owner-authorised 10-Nov-2026): the journey graph contract names the `message.delivered` trigger event and outcome, and the placeholder `webhook` action node (owner decision 3: placeholder only; no outbound HTTP). Vocabulary only: nothing reads or writes delivery state or calls out. Phase 8C PR 8C-3: the runner records the `webhook` placeholder node as `stubbed` and performs nothing (owner decision 3); no outbound HTTP. Phase 8B PR 8B-3b (owner-authorised 15-Nov-2026, Rev 2 §6.4): campaign progress derived on read from the messages of the campaign (`delivery_status` delivered/undelivered); read only, nothing writes delivery state. SMS Release 1 Wave 1 (owner authorisation B-1, 27-Nov-2026): the vendor-neutral signed HTTP receipt profile, verifier and parser (`provider-adapters/http-receipt/`, W1-5): the bodies of an adapter's `verifyWebhook`/`parseWebhook` over the existing Phase 5.0 contract types, called only through the existing ingress (no route, store or second trusted receipt pathway; the echoed client reference is required, H-1); and the SMPP vocabulary of `provider-adapters/smpp/` (W1-1 to W1-4): the submit_sm `registered_delivery` and `schedule_delivery_time` fields, the receipt-state and ESME_RDELIVERYFAILURE maps, and the deliver_sm receipt parser, whose result is informational only (owner decision D-6: no `kind` field, never input to the delivery writer, never billing evidence). No SMPP adapter, session or socket exists in Wave 1.",
    pattern:
      /[\w-]*(?:message_?attempt|webhook|deliver|dlr|checkStatus|parseWebhook|inbound_?message|conversation)[\w-]*/gi,
    providerCodeOnly: false,
    pinned: {
      // SMS R1 Wave 1 (B-1, D-6): the signed HTTP receipt verifier/parser (W1-5) behind the SMPP
      // adapter SMS R1 Wave 1 W1-6 to W1-8 (owner authorisation 27-Nov-2026): the SMPP transport and session acknowledge deliver_sm and record its parsed receipt as informational only (D-6; never the delivery writer, never billing), and the generic SMPP adapter (`smpp`, not registered in Wave 1) exposes `verifyWebhook`/`parseWebhook` only by delegating to the signed HTTP receipt verifier (D-5, H-1) and refuses `checkStatus`.'s verifyWebhook/parseWebhook (W1-7), and the SMPP receipt vocabulary of the planner,
      // transport, session and informational deliver_sm parser (W1-1 to W1-6).
      'apps/api/src/provider-adapters/http-receipt/http-receipt.ts': [
        'MalformedWebhookElementReason',
        'NormalizedDeliveryEvent',
        'ParsedWebhookElement',
        'ParsedWebhookRequest',
        'RawWebhookRequest',
        'VerifiedWebhook',
        'WEBHOOK_MAX_EVENTS_PER_REQUEST',
        'WebhookVerification',
        'simulator-webhook',
      ],
      'apps/api/src/provider-adapters/http-receipt/profile.ts': [
        'NormalizedDeliveryEventKind',
        'WEBHOOK_REPLAY_WINDOW_SECONDS',
        'delivered',
        'undelivered',
      ],
      'apps/api/src/provider-adapters/smpp/dlr-text.ts': [
        'NormalizedDeliveryEventKind',
        'SMPP_ESM_CLASS_DELIVERY_RECEIPT',
        'SmppDeliverSmReceiptInput',
        'delivered',
        'parseSmppDeliveryReceipt',
      ],
      'apps/api/src/provider-adapters/smpp/profile.ts': ['registeredDelivery'],
      // R-1/D-6 security remediation: redacted informational-only deliver_sm diagnostic persistence
      // (never mutates messages.delivery_status, message_attempts.delivery_status, or billing).
      'apps/api/src/provider-adapters/smpp/receipt-diagnostics.ts': [
        'NormalizedDeliveryEventKind',
        'delivered',
        'dlr-text',
      ],
      'apps/api/src/provider-adapters/smpp/session.ts': [
        'SmppInboundDeliverSm',
        'dlr-text',
        'onDeliverSm',
        'parseSmppDeliveryReceipt',
      ],
      // R-3(b) (03-Dec-2026): the informational receipt's `delivered` count, logged as test
      // evidence only; it never reaches the delivery writer (D-6).
      'apps/api/src/provider-adapters/smpp/smpp-runtime.ts': ['delivered'],
      'apps/api/src/provider-adapters/smpp/smpp-transport.ts': [
        'SmppInboundDeliverSm',
        'deliver_sm',
        'deliver_sm_handler',
        'inboundDeliverSm',
        'onDeliverSm',
        'registeredDelivery',
        'registered_delivery',
        'scheduleDeliveryTime',
        'schedule_delivery_time',
      ],
      'apps/api/src/provider-adapters/smpp/smpp.adapter.ts': [
        'ParsedWebhookRequest',
        'RawWebhookRequest',
        'VerifiedWebhook',
        'WebhookVerification',
        'checkStatus',
        'parseWebhook',
        'verifyWebhook',
      ],
      'apps/api/src/provider-adapters/smpp/status-map.ts': [
        'ESME_RDELIVERYFAILURE',
        'NormalizedDeliveryEventKind',
        'delivered',
        'undelivered',
      ],
      'apps/api/src/provider-adapters/smpp/submit-plan.ts': [
        'registeredDelivery',
        'scheduleDeliveryTime',
      ],
      'apps/api/src/app.factory.ts': [
        'configureWebhookBodyParsing',
        'webhook-body-parsing',
        'webhooks',
      ],
      'apps/api/src/app.module.ts': [
        'WebhookKeyMaterialModule',
        'WebhooksModule',
        'webhook-key-material',
        'webhooks',
      ],
      'apps/api/src/config/app-config.service.ts': [
        'DATABASE_DELIVERY_PASSWORD',
        'DATABASE_DELIVERY_URL',
        'DELIVERY_WEBHOOKS_ENABLED',
        'SIMULATOR_WEBHOOK_SIGNING_KEY_REF',
        'WEBHOOK_INGRESS_KEY_PEPPER_REF',
        'WEBHOOK_KEY_ROTATION_GRACE_SECONDS',
        'WEBHOOK_MAX_BODY_BYTES',
        'WEBHOOK_RATE_LIMIT_GLOBAL_MAX',
        'WEBHOOK_RATE_LIMIT_IP_MAX',
        'WEBHOOK_RATE_LIMIT_PROVIDER_IP_MAX',
        'WEBHOOK_RATE_LIMIT_PROVIDER_MAX',
        'WEBHOOK_RATE_LIMIT_WINDOW_SECONDS',
        'delivery',
        'deliveryPassword',
        'deliveryUrl',
        'webhooksEnabled',
      ],
      'apps/api/src/config/env.schema.ts': [
        'DATABASE_DELIVERY_PASSWORD',
        'DATABASE_DELIVERY_URL',
        'DELIVERY_ROLE',
        'DELIVERY_WEBHOOKS_ENABLED',
        'DEVELOPMENT_DELIVERY_PASSWORD',
        'SIMULATOR_WEBHOOK_SIGNING_KEY_REF',
        'WEBHOOK_INGRESS_KEY_PEPPER_REF',
        'WEBHOOK_KEY_ROTATION_GRACE_SECONDS',
        'WEBHOOK_MAX_BODY_BYTES',
        'WEBHOOK_RATE_LIMIT_GLOBAL_MAX',
        'WEBHOOK_RATE_LIMIT_IP_MAX',
        'WEBHOOK_RATE_LIMIT_PROVIDER_IP_MAX',
        'WEBHOOK_RATE_LIMIT_PROVIDER_MAX',
        'WEBHOOK_RATE_LIMIT_WINDOW_SECONDS',
        'acc_delivery',
        'acc_delivery_dev_password',
        'deliveryCredentialProblems',
      ],
      // Phase 8B-3b (Rev 2 §6.4): campaign metrics derived on read from the campaign's own
      // messages (delivery_status delivered/undelivered). Read only.
      'apps/api/src/campaigns/campaigns.service.ts': [
        'delivered',
        'deliveryRate',
        'delivery_status',
        'undelivered',
      ],
      'apps/api/src/contacts/contacts.service.ts': [
        '-delivered',
        'Delivered',
        'Delivery',
        'delivered',
        'deliveredAt',
        'delivery',
        'deliveryStatus',
        'message_delivered',
        'undelivered',
      ],
      'apps/api/src/database/database.module.ts': [
        '-delivery',
        'DELIVERY_DB',
        'DELIVERY_POOL',
        'DELIVERY_ROLE',
        'DEVELOPMENT_DELIVERY_PASSWORD',
        'acc_delivery',
        'delivery',
        'deliveryPassword',
        'deliveryPool',
        'deliveryUrl',
        'resolveDeliveryUrl',
        'webhooksEnabled',
      ],
      'apps/api/src/database/database.tokens.ts': ['DELIVERY_DB', 'DELIVERY_POOL'],
      'apps/api/src/messages/delivery/delivery-rules.ts': [
        'AttemptDeliveryChange',
        'AttemptDeliveryState',
        'DeliveryDecision',
        'DeliveryEventEmission',
        'DeliveryEventInput',
        'DeliveryFlag',
        'DeliveryOutcome',
        'DeliveryReceiptType',
        'MessageAttemptStatus',
        'MessageDeliveryState',
        'MessageDeliveryStatus',
        'MessageDeliveryTarget',
        'NormalizedDeliveryEventKind',
        'aggregateMessageDelivery',
        'decideAttemptDelivery',
        'delivered',
        'deliveredAt',
        'deliveredAttemptId',
        'deliveryRank',
        'deliveryStatus',
        'delivery_conflict',
        'initialDeliveryStatus',
        'reportsDeliveryOutcome',
        'undelivered',
        'wasUndelivered',
      ],
      'apps/api/src/messages/delivery/delivery-writer.ts': [
        'ApplyDeliveryEventInput',
        'DELIVERED',
        'DELIVERY_CONFLICT',
        'DELIVERY_DUPLICATE',
        'DeliveryDecision',
        'DeliveryEventEmission',
        'DeliveryOutcome',
        'DeliveryReceiptType',
        'MessageAttemptStatus',
        'MessageDeliveryStatus',
        'NormalizedDeliveryEventKind',
        'StoredDeliveryEnvelope',
        'UNDELIVERED',
        'aggregateMessageDelivery',
        'applyDeliveryEvent',
        'decideAttemptDelivery',
        'delivered',
        'deliveredAt',
        'deliveredAttemptId',
        'delivered_at',
        'delivered_attempt_id',
        'delivery',
        'delivery-rules',
        'deliveryStatus',
        'delivery_conflict',
        'delivery_status',
        'delivery_updated_at',
        'message_attempts',
        'refreshMessageDelivery',
        'refreshMessageDeliveryState',
        'undelivered',
        'webhookEventId',
        'webhook_events',
      ],
      'apps/api/src/messages/dispatch/dispatcher.service.ts': [
        'DELIVERY_RECEIPTS_CAPABILITY',
        'DeliveryReceiptType',
        'declaredDeliveryReceipts',
        'delivery',
        'delivery-rules',
        'delivery-writer',
        'deliveryReceiptsOf',
        'delivery_status',
        'delivery_updated_at',
        'initialDelivery',
        'initialDeliveryStatus',
        'message_attempts',
        'message_delivery_status',
        'refreshMessageDeliveryState',
        'settleDelivery',
      ],
      'apps/api/src/messages/dto/list-messages.dto.ts': [
        'MESSAGE_DELIVERY_STATUSES',
        'MessageDeliveryStatus',
        'deliveryStatus',
      ],
      'apps/api/src/messages/messages.service.ts': [
        'MessageDeliveryStatus',
        'deliveredAt',
        'deliveryStatus',
        'deliveryView',
        'messageAttempts',
      ],
      'apps/api/src/messages/usage/message-usage.service.ts': [
        'DeliveryTally',
        'MessageUsageDeliveryCounts',
        'addDelivery',
        'delivered',
        'delivery',
        'deliveryRate',
        'deliveryStatus',
        'delivery_status',
        'finalDelivery',
        'undelivered',
      ],
      'apps/api/src/metadata.ts': [
        'ProviderSimulatorDeliveryEventsDto',
        'ProviderWebhooksController',
        'delivered',
        'deliveryStatus',
        'disableWebhookIngress',
        'enableWebhookIngress',
        'issueWebhookIngressKey',
        'provider-webhooks',
        'simulatorDeliveryEvents',
        'undelivered',
        'webhooks',
      ],
      'apps/api/src/observability/metrics.service.ts': [
        'Webhook',
        'acc_delivery_receipt_latency_seconds',
        'acc_delivery_transitions_total',
        'acc_webhook_events_total',
        'acc_webhook_requests_total',
        'acc_webhook_verification_failures_total',
        'conversation_id',
        'delivered',
        'delivery',
        'delivery-status',
        'deliveryReceiptLatency',
        'deliveryTransitions',
        'undelivered',
        'webhookEvents',
        'webhookRequests',
        'webhookVerificationFailures',
      ],
      'apps/api/src/observability/pino-http-options.ts': ['webhooks', 'x-acc-webhook-ingress-key'],
      'apps/api/src/observability/tracing.ts': ['webhooks'],
      'apps/api/src/openapi/openapi-schemas.ts': [
        'Delivery',
        'MESSAGE_ATTEMPT_STATUSES',
        'MESSAGE_DELIVERY_STATUSES',
        'MessageAttempt',
        'MessageAttemptSchema',
        'MessageUsageDelivery',
        'MessageUsageDeliverySchema',
        'ProviderSimulatorDeliveryEvents',
        'ProviderSimulatorDeliveryEventsSchema',
        'ProviderSimulatorDeliveryRequestOutcome',
        'ProviderSimulatorDeliveryRequestOutcomeSchema',
        'ProviderWebhookIngress',
        'ProviderWebhookIngressKey',
        'ProviderWebhookIngressKeySchema',
        'ProviderWebhookIngressSchema',
        'delivered',
        'deliveredAt',
        'deliveredAtProperty',
        'delivery',
        'deliveryRate',
        'deliveryStatus',
        'deliveryStatusProperty',
        'non-delivery',
        'positive-delivery',
        'simulator_delivery',
        'undelivered',
      ],
      'apps/api/src/platform-support/platform-support.dto.ts': [
        'MESSAGE_DELIVERY_STATUSES',
        'MessageDeliveryStatus',
        'deliveryStatus',
      ],
      'apps/api/src/platform-support/platform-support.service.ts': ['deliveryStatus'],
      'apps/api/src/provider-adapters/circuit-admission.ts': [
        'ParsedWebhookRequest',
        'RawWebhookRequest',
        'VerifiedWebhook',
        'WebhookVerification',
        'checkStatus',
        'parseWebhook',
        'verifyWebhook',
      ],
      'apps/api/src/provider-adapters/provider-adapters.module.ts': [
        'SIMULATOR_WEBHOOK_KEY_SOURCE',
        'SimulatorWebhookKeySourceFn',
        'simulator-webhook-key',
        'webhookKey',
        'webhooks',
      ],
      'apps/api/src/provider-adapters/simulator-webhook.ts': [
        'DELIVERED',
        'MalformedWebhookElementReason',
        'NormalizedDeliveryEvent',
        'NormalizedDeliveryEventKind',
        'ParsedWebhookElement',
        'ParsedWebhookRequest',
        'RawWebhookRequest',
        'SIM-UNDELIVERABLE',
        'SimulatorDeliveryScenario',
        'SimulatorWebhookFactory',
        'UNDELIVERED',
        'WEBHOOK_MAX_EVENTS_PER_REQUEST',
        'WEBHOOK_REPLAY_WINDOW_SECONDS',
        'WebhookVerification',
        'delivered',
        'delivery',
        'parseSimulatorWebhook',
        'signSimulatorWebhook',
        'undelivered',
        'verifySimulatorWebhook',
      ],
      'apps/api/src/provider-adapters/simulator.adapter.ts': [
        'ParsedWebhookRequest',
        'RawWebhookRequest',
        'SimulatorWebhookKeySource',
        'SimulatorWebhookKeyUnavailable',
        'VerifiedWebhook',
        'WebhookVerification',
        'checkStatus',
        'parseSimulatorWebhook',
        'parseWebhook',
        'simulator-webhook',
        'verifySimulatorWebhook',
        'verifyWebhook',
        'webhook',
        'webhookKey',
      ],
      'apps/api/src/provider-adapters/submission-executor.ts': [
        'ParsedWebhookRequest',
        'RawWebhookRequest',
        'SimulatorWebhookKeyUnavailable',
        'VerifiedWebhook',
        'WebhookSigningKeyUnavailable',
        'WebhookVerification',
        'WebhookVerificationUnavailable',
        'parseWebhook',
        'simulator-webhook-key',
        'verifyWebhook',
        'webhook',
        'webhooks',
      ],
      'apps/api/src/providers/provider-registry.service.ts': [
        'DELIVERY_RECEIPTS_CAPABILITY',
        'SIMULATOR_DELIVERY_CAPABILITY',
        'simulator_delivery',
        'validateDeliveryReceiptsCapability',
        'validateSimulatorDeliveryCapability',
      ],
      'apps/api/src/providers/provider-simulator-trigger.service.ts': [
        'DELIVERY_WEBHOOKS_ENABLED',
        'SIMULATOR_DELIVERY_CAPABILITY',
        'SIMULATOR_DELIVERY_EVENTS_TOOL',
        'SIMULATOR_WEBHOOK_KEY_SOURCE',
        'SimulatorDeliveryEventsView',
        'SimulatorDeliveryRequestOutcome',
        'SimulatorDeliveryScenario',
        'SimulatorWebhookFactory',
        'SimulatorWebhookKeySourceFn',
        'WEBHOOK_INGRESS_DISABLED',
        'WEBHOOK_INGRESS_NOT_CONFIGURED',
        'Webhook',
        'WebhookSigningKeyUnavailable',
        'delivery',
        'simulator-webhook',
        'simulator-webhook-key',
        'simulator_delivery',
        'simulator_delivery_events',
        'validateSimulatorDeliveryCapability',
        'webhooks',
        'webhooksEnabled',
      ],
      'apps/api/src/providers/provider-webhook-ingress.service.ts': [
        'PROVIDER_WEBHOOK_INGRESS_DISABLED',
        'PROVIDER_WEBHOOK_INGRESS_ENABLED',
        'PROVIDER_WEBHOOK_INGRESS_KEY_ROTATED',
        'ProviderWebhookIngressKeyView',
        'ProviderWebhookIngressService',
        'ProviderWebhookIngressView',
        'WEBHOOK_INGRESS_KEY_REQUIRED',
        'delivery',
        'webhook',
        'webhook-key-material',
        'webhookIngressEnabled',
        'webhookIngressKeyHash',
        'webhookIngressKeyPreviousExpiresAt',
        'webhookIngressKeyPreviousHash',
        'webhookIngressKeyRotatedAt',
        'webhooks',
      ],
      'apps/api/src/providers/provider.dto.ts': [
        'ProviderSimulatorDeliveryEventsDto',
        'simulator_delivery',
      ],
      'apps/api/src/providers/providers.controller.ts': [
        'ProviderSimulatorDeliveryEventsDto',
        'ProviderSimulatorDeliveryEventsSchema',
        'ProviderWebhookIngressKeySchema',
        'ProviderWebhookIngressSchema',
        'ProviderWebhookIngressService',
        'WEBHOOK_INGRESS_DISABLED',
        'X-Acc-Webhook-Ingress-Key',
        'delivery',
        'delivery-events',
        'disableWebhookIngress',
        'enableWebhookIngress',
        'issueWebhookIngressKey',
        'provider-webhook-ingress',
        'simulatorDeliveryEvents',
        'simulator_delivery',
        'webhook',
        'webhook-ingress',
        'webhook-ingress-key',
        'webhookIngress',
        'webhooks',
      ],
      'apps/api/src/providers/providers.module.ts': [
        'ProviderWebhookIngressService',
        'provider-webhook-ingress',
      ],
      'apps/api/src/webhooks/delivery-ingestion.service.ts': [
        'DELIVERY_POOL',
        'DELIVERY_SESSION_VARS',
        'DeliveryIngestionService',
        'DeliveryOutcome',
        'DeliveryReceiptType',
        'NormalizedDeliveryEvent',
        'ParsedWebhookElement',
        'StoredDeliveryEnvelope',
        'acc_delivery',
        'app_delivery_resolve',
        'applyDeliveryEvent',
        'delivered',
        'delivery',
        'delivery-rules',
        'delivery-writer',
        'deliveryReceiptLatency',
        'deliveryStatus',
        'deliveryTransitions',
        'webhookEventId',
        'webhook_event_outcome',
        'webhook_events',
      ],
      'apps/api/src/webhooks/ingress-path.ts': ['webhooks', 'x-acc-webhook-ingress-key'],
      'apps/api/src/webhooks/provider-webhooks.controller.ts': [
        'ProviderWebhooksController',
        'WebhookIngressService',
        'delivery',
        'webhook-body-parsing',
        'webhook-ingress',
        'webhooksEnabled',
      ],
      'apps/api/src/webhooks/simulator-webhook-key.ts': [
        'SIMULATOR_WEBHOOK_KEY_SOURCE',
        'SimulatorWebhookKeySourceFn',
        'WebhookSigningKeyUnavailable',
        'webhook',
      ],
      'apps/api/src/webhooks/webhook-body-parsing.ts': [
        'WEBHOOK_PAYLOAD_INVALID',
        'WEBHOOK_PAYLOAD_TOO_LARGE',
        'configureWebhookBodyParsing',
        'delivery',
        'webhook',
        'webhookRequests',
      ],
      'apps/api/src/webhooks/webhook-ingress.service.ts': [
        'DELIVERY_POOL',
        'DeliveryIngestionService',
        'WEBHOOK_INGRESS_NOT_CONFIGURED',
        'WEBHOOK_NOT_ACCEPTED',
        'WEBHOOK_PAYLOAD_INVALID',
        'WEBHOOK_PAYLOAD_TOO_LARGE',
        'WEBHOOK_REPLAY_WINDOW_SECONDS',
        'WEBHOOK_UNSUPPORTED_MEDIA_TYPE',
        'Webhook',
        'WebhookIngressService',
        'WebhookRateLimiter',
        'WebhookVerification',
        'WebhookVerificationUnavailable',
        'app_webhook_provider_resolve',
        'declaredDeliveryReceipts',
        'delivery-ingestion',
        'delivery_receipts',
        'parseWebhook',
        'verifyWebhook',
        'webhook',
        'webhook-key-material',
        'webhook-rate-limiter',
        'webhookEvents',
        'webhookRequests',
        'webhookVerificationFailures',
      ],
      'apps/api/src/webhooks/webhook-key-material.module.ts': [
        'SIMULATOR_WEBHOOK_KEY_SOURCE',
        'SimulatorWebhookKeySourceFn',
        'WEBHOOK_INGRESS_NOT_CONFIGURED',
        'Webhook',
        'WebhookKeyMaterialModule',
        'WebhookSigningKeyUnavailable',
        'delivery',
        'simulator-webhook-key',
      ],
      'apps/api/src/webhooks/webhook-rate-limiter.ts': [
        'WebhookRateLimiter',
        'WebhookRateVerdict',
        'delivery',
        'webhook',
        'webhook-ingress',
      ],
      'apps/api/src/webhooks/webhooks.module.ts': [
        'DeliveryIngestionService',
        'ProviderWebhooksController',
        'WebhookIngressService',
        'WebhookRateLimiter',
        'WebhooksModule',
        'delivery-ingestion',
        'provider-webhooks',
        'webhook-ingress',
        'webhook-rate-limiter',
      ],
      'packages/contracts/src/audit.ts': [
        'PROVIDER_WEBHOOK_INGRESS_DISABLED',
        'PROVIDER_WEBHOOK_INGRESS_ENABLED',
        'PROVIDER_WEBHOOK_INGRESS_KEY_ROTATED',
        'webhook_ingress_disabled',
        'webhook_ingress_enabled',
        'webhook_ingress_key_rotated',
      ],
      'packages/contracts/src/campaigns.ts': ['delivered', 'deliveryRate'],
      'packages/contracts/src/contacts.ts': ['message_delivered'],
      'packages/contracts/src/errors.ts': [
        'WEBHOOK_INGRESS_DISABLED',
        'WEBHOOK_INGRESS_KEY_REQUIRED',
        'WEBHOOK_INGRESS_NOT_CONFIGURED',
        'WEBHOOK_NOT_ACCEPTED',
        'WEBHOOK_PAYLOAD_INVALID',
        'WEBHOOK_PAYLOAD_TOO_LARGE',
        'WEBHOOK_UNSUPPORTED_MEDIA_TYPE',
      ],
      // 8C-3: the runner records the webhook placeholder as stubbed; nothing is called.
      // 8C-5b (handover Rev 2 §7.4): wait_for_outcome / send_outcome read the claimed
      // execution's message delivery outcome (read only, 0067); nothing is written.
      'apps/api/src/journeys/runner/journey-node-evaluator.ts': ['deliveryStatus', 'webhook'],
      'apps/api/src/journeys/runner/journey-send.port.ts': [
        'delivered',
        'deliveryStatus',
        'undelivered',
      ],
      'packages/contracts/src/journeys.ts': ['delivered', 'webhook'],
      'packages/db/src/maintenance/billing-reconcile.ts': [
        'delivered',
        'delivery_status',
        'message_attempt_billing',
        'message_attempt_id',
        'message_attempts',
        'undelivered',
      ],
      'packages/db/src/schema/campaigns.ts': ['delivered', 'deliveryRate'],
      'packages/contracts/src/messages.ts': [
        'DELIVERED',
        'DELIVERED_AFTER_ESCALATION',
        'DELIVERY_CONFLICT',
        'DELIVERY_DUPLICATE',
        'MESSAGE_ATTEMPT_STATUSES',
        'MESSAGE_DELIVERY_STATUSES',
        'MessageAttemptResponse',
        'MessageAttemptStatus',
        'MessageDeliveryStatus',
        'MessageUsageDeliveryCounts',
        'UNDELIVERED',
        'delivered',
        'deliveredAt',
        'delivered_after_escalation',
        'delivery',
        'deliveryRank',
        'deliveryRate',
        'deliveryStatus',
        'delivery_conflict',
        'delivery_duplicate',
        'isDeliveryFinal',
        'undelivered',
      ],
      'packages/contracts/src/provider-adapter.ts': [
        'DELIVERED',
        'DELIVERY_RECEIPTS_CAPABILITY',
        'DELIVERY_RECEIPT_TYPES',
        'DeliveryReceiptType',
        'MALFORMED_WEBHOOK_ELEMENT_REASONS',
        'MALFORMED_WEBHOOK_REQUEST_REASONS',
        'MalformedWebhookElementReason',
        'MalformedWebhookRequestReason',
        'NORMALIZED_DELIVERY_EVENT_KINDS',
        'NormalizedDeliveryEvent',
        'NormalizedDeliveryEventKind',
        'ParsedWebhookElement',
        'ParsedWebhookRequest',
        'RawWebhookRequest',
        'SIMULATOR_DELIVERY_CAPABILITY',
        'SIMULATOR_DELIVERY_KEYS',
        'SimulatorDeliveryScenario',
        'UNDELIVERED',
        'VerifiedWebhook',
        'WEBHOOK_MAX_EVENTS_PER_REQUEST',
        'WEBHOOK_REPLAY_WINDOW_SECONDS',
        'WebhookVerification',
        'WebhookVerificationFailure',
        'checkStatus',
        'declaredDeliveryReceipts',
        'delivered',
        'delivery_receipts',
        'parseWebhook',
        'reportsDeliveryOutcome',
        'simulator_delivery',
        'undelivered',
        'validateDeliveryReceiptsCapability',
        'validateSimulatorDeliveryCapability',
        'verifyWebhook',
      ],
      'packages/contracts/src/roles.ts': ['Conversation'],
      'packages/db/src/cli/index-message-attempts-delivery.ts': [
        'MESSAGE_ATTEMPTS_DELIVERY_INDEXES',
        'message-attempts-delivery',
        'parseDeliveryIndexRunnerArgs',
        'runDeliveryIndexRunner',
      ],
      'packages/db/src/cli/role-reconcile.ts': ['DATABASE_DELIVERY_PASSWORD', 'DELIVERY'],
      'packages/db/src/cli/schema-migrate.ts': [
        '0045_message_attempts_delivery_indexes_guard',
        'MESSAGE_ATTEMPTS_DELIVERY_INDEXES_BARRIER',
        'delivery',
        'ensureMessageAttemptsDeliveryIndexes',
        'message-attempts-delivery',
        'message_attempts',
        'verifyMessageAttemptsDeliveryIndexes',
      ],
      'packages/db/src/constants.ts': [
        'DELIVERY',
        'DELIVERY_SESSION_VARS',
        'acc_delivery',
        'delivery_message_id',
        'delivery_provider_id',
      ],
      'packages/db/src/maintenance/concurrent-index.ts': ['message_attempts'],
      'packages/db/src/maintenance/message-attempts-delivery.ts': [
        '0044_phase5_0_delivery_foundation',
        'DELIVERY_FOUNDATION_MIGRATION',
        'MESSAGE_ATTEMPTS_DELIVERY_INDEXES',
        'MESSAGE_ATTEMPTS_ID_MESSAGE_ID_UQ',
        'MESSAGE_ATTEMPTS_PROVIDER_MESSAGE_UQ',
        'ensureMessageAttemptsDeliveryIndexes',
        'message-attempts-delivery',
        'message_attempts',
        'message_attempts_provider_message_uq',
        'messages_delivered_attempt_fk',
        'pricing_evaluations_message_attempt_fkey',
        'uq_message_attempts_id_message_id',
        'usage_ledger_message_attempt_fkey',
        'verifyMessageAttemptsDeliveryIndexes',
      ],
      'packages/db/src/schema/index.ts': ['webhooks'],
      'packages/db/src/schema/messages.ts': [
        'delivered',
        'deliveredAt',
        'deliveredAttemptId',
        'delivered_at',
        'delivered_attempt_id',
        'deliveryStatus',
        'deliveryUpdatedAt',
        'delivery_status',
        'delivery_updated_at',
        'messageAttemptStatus',
        'messageAttempts',
        'messageDeliveryStatus',
        'message_attempt_status',
        'message_attempts',
        'message_attempts_assignment_fk',
        'message_attempts_claim_token_idx',
        'message_attempts_latency_ms_nonnegative',
        'message_attempts_message_id_idx',
        'message_attempts_message_org_fk',
        'message_attempts_org_id_idx',
        'message_attempts_provider_id_idx',
        'message_attempts_provider_message_uq',
        'message_delivery_status',
        'undelivered',
        'uq_message_attempts_id_message_id',
        'uq_message_attempts_id_provider_id',
        'uq_message_attempts_message_attempt_num',
      ],
      'packages/db/src/schema/providers.ts': [
        'webhookIngressEnabled',
        'webhookIngressKeyHash',
        'webhookIngressKeyPreviousExpiresAt',
        'webhookIngressKeyPreviousHash',
        'webhookIngressKeyRotatedAt',
        'webhook_ingress_enabled',
        'webhook_ingress_key_hash',
        'webhook_ingress_key_previous_expires_at',
        'webhook_ingress_key_previous_hash',
        'webhook_ingress_key_rotated_at',
      ],
      'packages/db/src/schema/webhooks.ts': [
        'messageAttempts',
        'webhookEventOutcome',
        'webhookEvents',
        'webhook_event_outcome',
        'webhook_events',
        'webhook_events_duplicate_count_nonnegative',
        'webhook_events_event_index_nonnegative',
        'webhook_events_match_consistent',
        'webhook_events_matched_attempt_idx',
        'webhook_events_pending_idx',
        'webhook_events_provider_event_uq',
        'webhook_events_provider_hash_uq',
        'webhook_events_received_at_idx',
        'webhook_events_request_event_uq',
      ],
      // Phase 7 PR 7-5 (0054): the definer-only attempt classification is census-listed.
      'packages/db/src/table-classes.ts': ['message_attempt_billing', 'message_attempts'],
      // Phase 7 PR 7-6a (DECISIONS.md §1zi.9, owner-authorised 09-Nov-2026): tenant billing reads
      // (read-only; billing.read; RLS SELECT policies, migration 0055).
      'apps/api/src/billing/billing-read.service.ts': ['messageAttemptId'],
      // Phase 7 PR 7-6a (DECISIONS.md §1zi.9, owner-authorised 09-Nov-2026): tenant billing reads
      // (read-only; billing.read; RLS SELECT policies, migration 0055).
      'packages/db/src/schema/billing.ts': ['messageAttemptId', 'message_attempt_id'],
    },
  },
  {
    key: 'resellerProvider',
    forbids:
      'reseller or white-label provider administration (ADR-013 PD-5, PD-6) \u2014 provider code only',
    exceptions:
      "Pre-existing: provider-access attributes a refusal to the caller's own organization or reseller in the audit trail; it never scopes a provider. The catalogue has no tenant column. Phase 3.2: organization_provider_assignments platform assignment API (ADR-014 \u00a74, P3-D01). ACC Batch 2 (owner decision, 21-Oct-2026): the channel catalogue list admits a tenant operator on a tenant-content read asserted at its own resolved, active organization; the organization is the authorization target only, never a provider scope, and no provider data is reachable.",
    pattern: /[\w-]*(?:reseller|white_?label|whitelabel|org_?id|organization)[\w-]*/gi,
    providerCodeOnly: true,
    pinned: {
      'apps/api/src/providers/organization-provider-assignments.controller.ts': [
        'CreateOrganizationProviderAssignmentDto',
        'ListOrganizationProviderAssignmentsQueryDto',
        'OrganizationProviderAssignmentSchema',
        'OrganizationProviderAssignmentsController',
        'OrganizationProviderAssignmentsService',
        'UpdateOrganizationProviderAssignmentDto',
        'orgId',
        'organization',
        'organization-provider-assignments',
        'organizations',
      ],
      'apps/api/src/providers/organization-provider-assignments.dto.ts': [
        'CreateOrganizationProviderAssignmentDto',
        'ListOrganizationProviderAssignmentsQueryDto',
        'UpdateOrganizationProviderAssignmentDto',
      ],
      'apps/api/src/providers/organization-provider-assignments.service.ts': [
        'CreateOrganizationProviderAssignmentDto',
        'ListOrganizationProviderAssignmentsQueryDto',
        'ORGANIZATION_PROVIDER_ASSIGNED',
        'ORGANIZATION_PROVIDER_DISABLED',
        'ORGANIZATION_PROVIDER_ENABLED',
        'ORGANIZATION_PROVIDER_UPDATED',
        'Organization',
        'OrganizationProviderAssignment',
        'OrganizationProviderAssignmentsService',
        'UpdateOrganizationProviderAssignmentDto',
        'orgId',
        'organization',
        'organization-provider-assignments',
        'organizationProviderAssignments',
        'organizations',
      ],
      'apps/api/src/providers/channels.controller.ts': ['organization'],
      'apps/api/src/providers/provider-access.service.ts': [
        'Organization',
        'OrganizationProviderAssignment',
        'orgId',
        'organization',
        'organizationActive',
        'organizationStatus',
        'reseller',
        'resellerId',
      ],
      'apps/api/src/providers/providers.module.ts': [
        'OrganizationProviderAssignmentsController',
        'OrganizationProviderAssignmentsService',
        'organization-provider-assignments',
      ],
    },
  },
  {
    key: 'websocket',
    forbids: 'a WebSocket gateway (D15, ADR-013 PD-8)',
    exceptions:
      'Pre-existing: the WebSocket **ticket** mint (Phase 1B, D15 \u2014 a ticket can be issued, never consumed: no gateway, no upgrade handler) and two unrelated `ws` aliases (a workspace slug and a list-query local). ADR-015 R-7: the table-class registry names the existing `ws_tickets` table as a tenancy record. Phase 7 PR 7-7a: a `rows:` property in `billing:reconcile` (the `ws:` inside `rows:`, not a WebSocket).',
    pattern:
      /[\w-]*(?:websocket|socket\.io|WebSocketGateway|upgrade|\bws\b|ws[-_]?ticket|wss?:)[\w-]*/gi,
    providerCodeOnly: false,
    pinned: {
      'apps/api/src/cli/dev-fixture/inspect.ts': ['ws'],
      'apps/api/src/common/http/list-query.ts': ['rows:'],
      'apps/api/src/config/app-config.service.ts': [
        'AUTH_WS_TICKET_TTL_SECONDS',
        'wsTicketTtlSeconds',
      ],
      'apps/api/src/config/env.schema.ts': ['AUTH_WS_TICKET_TTL_SECONDS'],
      'apps/api/src/iam/iam.module.ts': ['WsTicketController', 'WsTicketService', 'ws-ticket'],
      'apps/api/src/iam/index.ts': ['ws-ticket'],
      'apps/api/src/iam/ws-ticket.controller.ts': [
        'WebSocket',
        'WsTicketController',
        'WsTicketSchema',
        'WsTicketService',
        'websocket',
        'ws',
        'ws-ticket',
      ],
      'apps/api/src/iam/ws-ticket.service.ts': [
        'WS_TICKET_ISSUED',
        'WebSocket',
        'WsTicket',
        'WsTicketService',
        'WsTicketView',
        'issueWsTicket',
        'ws',
        'ws-ticket',
        'wsTicketTtlSeconds',
        'wsTickets',
      ],
      'apps/api/src/iam/ws-ticket.ts': ['WsTicketMaterial', 'hashWsTicket', 'issueWsTicket'],
      'apps/api/src/metadata.ts': ['WsTicketController', 'ws-ticket'],
      'apps/api/src/openapi/openapi-schemas.ts': ['WsTicket', 'WsTicketSchema'],
      'packages/contracts/src/audit.ts': [
        'WS_TICKET_CONSUMED',
        'WS_TICKET_ISSUED',
        'WS_TICKET_REJECTED',
        'ws_ticket',
      ],
      'packages/contracts/src/errors.ts': [
        'WS_TICKET_ALREADY_CONSUMED',
        'WS_TICKET_EXPIRED',
        'WS_TICKET_INVALID',
      ],
      'packages/db/src/maintenance/billing-reconcile.ts': ['rows:'],
      'packages/db/src/table-classes.ts': ['ws_tickets'],
      'packages/db/src/schema/iam.ts': [
        'NewWsTicket',
        'WsTicket',
        'wsTickets',
        'ws_tickets',
        'ws_tickets_expires_at_idx',
        'ws_tickets_org_id_idx',
        'ws_tickets_scope_is_array',
        'ws_tickets_ticket_hash_key',
        'ws_tickets_ttl_positive',
        'ws_tickets_workspace_org_fk',
      ],
    },
  },
];

function found(category: Category): Record<string, string[]> {
  const byFile: Record<string, Set<string>> = {};
  for (const f of files.filter((f) => !category.providerCodeOnly || isProviderCode(f.rel))) {
    for (const m of f.text.matchAll(category.pattern)) (byFile[f.rel] ??= new Set()).add(m[0]);
  }
  return Object.fromEntries(
    Object.keys(byFile)
      .sort()
      .map((rel) => [rel, [...byFile[rel]!].sort()]),
  );
}

describe('Gate D — Phase 2 introduces no out-of-scope capability (no scope creep)', () => {
  it('scans the whole backend', () => {
    expect(files.length).toBeGreaterThan(150);
    expect(files.filter((f) => isProviderCode(f.rel)).length).toBeGreaterThan(20);
  });

  it.each(CATEGORIES.map((c) => [c.key, c] as const))(
    'no new %s code beyond the pinned, pre-existing exceptions',
    (_key, category) => {
      expect(found(category)).toEqual(category.pinned);
    },
  );

  it('the API modules are exactly the Phase 0–3.3 set: no outbox, worker, routing, billing, messaging, webhook or gateway module', () => {
    const modules = readdirSync(join(ROOT, 'apps/api/src'))
      .filter((n) => statSync(join(ROOT, 'apps/api/src', n)).isDirectory())
      .sort();
    expect(modules).toEqual([
      'api-keys',
      'audit',
      'audit-read',
      'auth',
      // Phase 8B PR 8B-3a: the organisation-wide automation sending controls (pause, resume,
      // revoke) of the shared automation identity (OD-8C-1, OD-8B3-5). No worker or send.
      'automation',
      // Phase 7 PR 7-1 (DECISIONS.md §1zi): the ledger partition startup check; no routes.
      'billing',
      // Phase 8B.1 PR 8B-1: Campaigns foundation & CRUD APIs
      'campaigns',
      'cli',
      'common',
      'config',
      'contacts',
      'database',
      'health',
      'iam',
      'idempotency',
      // Phase 8C PR 8C-1: journey definitions (create, version, validate, publish); no runner or send.
      'journeys',
      'messages',
      'observability',
      'openapi',
      'organizations',
      'platform-support',
      'provider-adapters',
      // R-2 (CTO authorisation 03-Dec-2026): the SMPP adapter's deployment plane (runtime
      // document and credential source, by token); no worker, route or gateway.
      'provider-runtime',
      'providers',
      'rbac',
      'redis',
      'secrets',
      'suppressions',
      'templates',
      'tenancy',
      'users',
      // Phase 5.0 PR-C (implementation plan T8): the provider webhook ingress — disabled
      // unless DELIVERY_WEBHOOKS_ENABLED; no outbound webhooks, no worker, no gateway.
      'webhooks',
      'workspaces',
    ]);
  });

  it('the provider adapters are the simulator and the generic SMPP adapter, and the adapter module holds nothing else', () => {
    // R-2 (CTO authorisation 03-Dec-2026): the vendor-neutral SMPP adapter is registered, off by
    // default and refused in production. No named-vendor adapter key exists.
    expect([...PROVIDER_ADAPTER_KEYS]).toEqual(['simulator', 'smpp']);
    const adapterFiles = readdirSync(join(ROOT, 'apps/api/src/provider-adapters'))
      .filter((n) => n.endsWith('.ts') && !n.endsWith('.spec.ts'))
      .sort();
    expect(adapterFiles).toEqual([
      'adapter-registry.ts',
      'circuit-admission.ts',
      'provider-adapters.module.ts',
      // Phase 5.0 PR-B (T7): the simulator receipt signature, parser and signed-request factory.
      'simulator-webhook.ts',
      'simulator.adapter.ts',
      'submission-executor.ts',
      'submission-timer.ts',
    ]);
  });

  it('SMPP networking stays inside the SMPP transport: one library importer, no other socket code (B-1)', () => {
    // Owner authorisation B-1 (27-Nov-2026) and D-3: network and socket operations are confined
    // to `provider-adapters/smpp/`, and within it to the ACC-owned transport, the only production
    // importer of the SMPP library. The fake SMSC (test-only) and the wrapper's own spec are the
    // only other importers; the fake is imported by specs alone. Every file under the backend
    // sources is read here, specs and `test/` directories included.
    const dir = join(ROOT, 'apps/api/src/provider-adapters');
    const subdirs = readdirSync(dir)
      .filter((n) => statSync(join(dir, n)).isDirectory())
      .sort();
    expect(subdirs).toEqual(['conformance', 'http-receipt', 'smpp']);
    // SMPP-INT-01 / P0-REV-05: the conformance kit is test code only. The whole directory is
    // walked recursively: only `*.spec.ts` files directly inside it; no subdirectory, symlink or
    // other file of any extension (see `conformanceDirectoryViolations` and its regression tests).
    const conformance = join(dir, 'conformance');
    expect(readdirSync(conformance).filter((n) => n.endsWith('.spec.ts')).length).toBeGreaterThan(
      0,
    );
    expect(conformanceDirectoryViolations(conformance)).toEqual([]);

    const everything = (d: string): string[] =>
      readdirSync(d).flatMap((name) => {
        const path = join(d, name);
        if (statSync(path).isDirectory()) return everything(path);
        return path.endsWith('.ts') ? [path] : [];
      });
    const all = ['apps/api/src', 'apps/api/test', 'packages/contracts/src', 'packages/db/src']
      .flatMap((d) => everything(join(ROOT, d)))
      .map((path) => ({ rel: relative(ROOT, path), text: readFileSync(path, 'utf8') }));
    const importing = (specifier: RegExp) =>
      all
        .filter((f) =>
          new RegExp(
            `(?:\\bfrom\\s+|\\brequire\\s*\\(\\s*|\\bimport\\s*\\(\\s*|\\bjest\\.(?:do)?[mM]ock\\(\\s*)['"]${specifier.source}['"]`,
          ).test(f.text),
        )
        .map((f) => f.rel)
        .sort();

    expect(importing(/@semyonf\/smpp/)).toEqual([
      'apps/api/src/provider-adapters/smpp/smpp-transport.spec.ts',
      'apps/api/src/provider-adapters/smpp/smpp-transport.ts',
      'apps/api/src/provider-adapters/smpp/test/fake-smsc.ts',
    ]);
    expect(importing(/\.\/test\/fake-smsc/)).toEqual([
      'apps/api/src/provider-adapters/smpp/smpp-am1.spec.ts',
    ]);
    const socketish =
      /(?:\bfrom\s+|\brequire\s*\(\s*|\bimport\s*\(\s*)['"](?:node:)?(?:net|tls|dgram|http|https|http2)['"]|\bfetch\s*\(|\bnew\s+(?:Socket|WebSocket)\b|\bcreate(?:Connection|Server)\s*\(/;
    expect(
      files
        .filter((f) => /^apps\/api\/src\/provider-adapters\/(?:http-receipt|smpp)\//.test(f.rel))
        .filter((f) => socketish.test(f.text))
        .map((f) => f.rel),
    ).toEqual([]);
  });

  it('the migrations create exactly the Phase 0–3.3 tables: no outbox, job, message, attempt, webhook, billing, routing or SIEM table', () => {
    const dir = join(ROOT, 'packages/db/migrations');
    const created = new Set<string>();
    for (const name of readdirSync(dir).filter((n) => /^\d{4}_.*\.sql$/.test(n))) {
      const sql = readFileSync(join(dir, name), 'utf8').replace(/--.*$/gm, '');
      for (const m of sql.matchAll(/create\s+table\s+(?:if\s+not\s+exists\s+)?"?(\w+)"?/gi))
        created.add(m[1]!.toLowerCase());
    }
    expect([...created].sort()).toEqual([
      'api_keys',
      'audit_logs',
      // Phase 8B PR 8B-3a (0068): the shared automation identity — definer-only capabilities
      // (one per authorised send, hash only) and the organisation controls (pause, revoke).
      'automation_capabilities',
      'automation_controls',
      // Phase 8C PR 8C-4 (0065): the journey event inbox (definer-only; written by capture
      // triggers, read only by the disabled runner's intake).
      'automation_events',
      // Phase 7 PR 7-6d-1 (0059): billing-account operations (definer-only).
      'billing_account_operations',
      // Phase 7 PR 7-6c (0057): operator resolutions of unknown outcomes (definer-only).
      'billing_unknown_resolutions',
      // Phase 8B PR 8B-3a (0068): the content-free claim row of a running campaign. No executor
      // runs (8B-3b, disabled by default).
      'campaign_dispatch',
      'campaign_recipients',
      'campaigns',
      'channels',
      'consent_events',
      'contact_identities',
      'contacts',
      // Phase 7 PR 7-1 (0050): the billing accounts and the partitioned ledger parent. Its monthly
      // partitions are created by app_ledger_ensure_partitions, never by a literal CREATE TABLE.
      'credit_accounts',
      // Phase 7 PR 7-2 (0051): the pricing catalogue and the pricing evaluations.
      'customer_pricing_assignments',
      'idempotency_keys',
      // Phase 8C PR 8C-4 (0065): the platform journey event-capture switch (created off).
      'journey_event_capture',
      // Phase 8C PR 8C-2 (0063): executions, their unclaimed claim queue, append-only step
      // history and derived triggers. No runner, trigger intake or send exists.
      'journey_execution_queue',
      'journey_execution_steps',
      'journey_executions',
      'journey_triggers',
      // Phase 8C PR 8C-1 (0062): journey definitions and their immutable published versions.
      'journey_versions',
      'journeys',
      // Phase 7 PR 7-5: the immutable reached-provider classification of settled attempts.
      'message_attempt_billing',
      'message_attempts',
      'message_dispatch_queue',
      'message_events',
      'messages',
      'organization_domains',
      'organization_provider_assignments',
      'organizations',
      'permissions',
      'pricing_evaluation_components',
      'pricing_evaluations',
      'pricing_plan_versions',
      'pricing_plans',
      'pricing_rules',
      'provider_capabilities',
      'provider_circuit_policy',
      'provider_configuration_revision',
      'provider_cost_rates',
      // SMPP P1 (0071; CTO authorisation 04-Dec-2026, ADR-017 amendment §2.1): sealed bind
      // credentials only (fixed-length accpc2 envelopes, no plaintext), read by the worker only
      // through the definer lookup app_smpp_bind_credential. Pinned with credential-absence.
      'provider_credentials',
      'provider_health',
      // SMPP P1 (0071; ADR-013 amendment §2.1): the non-secret SMPP profile of an smpp provider.
      'provider_smpp_profiles',
      'providers',
      'resellers',
      'role_permissions',
      'roles',
      'segments',
      'sessions',
      'suppressions',
      'teams',
      'templates',
      'usage_ledger',
      'user_roles',
      'users',
      'wallets',
      'webhook_events',
      'workspaces',
      'ws_tickets',
    ]);
  });

  it('the declared dependencies are exactly the pinned set: no queue, WebSocket, HTTP-client, vendor-SDK or billing library', () => {
    const declared = (pkg: string) => {
      const json = JSON.parse(readFileSync(join(ROOT, pkg, 'package.json'), 'utf8')) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      return Object.keys({ ...json.dependencies, ...json.devDependencies }).sort();
    };
    // kafkajs and @nestjs/schedule are pre-existing Phase 0 declarations, imported nowhere (the
    // outbox and worker patterns above prove it).
    expect(declared('apps/api')).toEqual([
      '@acc/contracts',
      '@acc/db',
      '@nestjs/cli',
      '@nestjs/common',
      '@nestjs/config',
      '@nestjs/core',
      '@nestjs/jwt',
      '@nestjs/platform-express',
      '@nestjs/schedule',
      '@nestjs/schematics',
      '@nestjs/swagger',
      '@nestjs/terminus',
      '@nestjs/testing',
      '@node-rs/argon2',
      '@opentelemetry/api',
      '@opentelemetry/exporter-trace-otlp-http',
      '@opentelemetry/instrumentation-http',
      '@opentelemetry/instrumentation-ioredis',
      '@opentelemetry/instrumentation-pg',
      '@opentelemetry/resources',
      '@opentelemetry/sdk-node',
      '@opentelemetry/semantic-conventions',
      // SMS R1 D-3 (owner decision 27-Nov-2026): the SMPP PDU codec and socket library, exact
      // 1.8.0, imported only by `provider-adapters/smpp/smpp-transport.ts` (see the test above).
      '@semyonf/smpp',
      '@types/cookie-parser',
      '@types/express',
      '@types/jest',
      '@types/node',
      '@types/pg',
      '@types/supertest',
      'ajv',
      'ajv-formats',
      'class-transformer',
      'class-validator',
      'cookie-parser',
      'dotenv',
      'helmet',
      'ioredis',
      'jest',
      'kafkajs',
      'nestjs-pino',
      'pg',
      'pino',
      'pino-http',
      'pino-pretty',
      'prom-client',
      'reflect-metadata',
      'rxjs',
      'supertest',
      'ts-jest',
      'tsx',
      'typescript',
      'uuidv7',
      'zod',
    ]);
    expect(declared('packages/db')).toEqual([
      '@acc/contracts',
      '@types/jest',
      '@types/node',
      '@types/pg',
      'dotenv',
      'drizzle-kit',
      'drizzle-orm',
      'jest',
      'pg',
      'ts-jest',
      'tsx',
      'typescript',
      'uuidv7',
    ]);
    expect(declared('packages/contracts')).toEqual(['typescript']);
  });
});

/**
 * P0-REV-05: every entry under the conformance directory, walked recursively without following
 * symlinks, that is not a regular `*.spec.ts` file directly inside it. Subdirectories (and
 * anything within them), symlinks and every other file are violations, reported as paths
 * relative to the directory.
 */
function conformanceDirectoryViolations(root: string): string[] {
  const violations: string[] = [];
  const walk = (d: string, depth: number): void => {
    for (const name of readdirSync(d).sort()) {
      const path = join(d, name);
      const rel = relative(root, path);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) {
        violations.push(`${rel} (symlink)`);
      } else if (stat.isDirectory()) {
        violations.push(`${rel}/ (subdirectory)`);
        walk(path, depth + 1);
      } else if (!stat.isFile()) {
        violations.push(`${rel} (not a regular file)`);
      } else if (depth > 0 || !/^[A-Za-z0-9][A-Za-z0-9._-]*\.spec\.ts$/.test(name)) {
        violations.push(rel);
      }
    }
  };
  walk(root, 0);
  return violations;
}

describe('P0-REV-05: the conformance-directory guard is recursive', () => {
  const made: string[] = [];
  const fixture = (files: Record<string, string>, links: Record<string, string> = {}) => {
    const root = mkdtempSync(join(tmpdir(), 'acc-conformance-guard-'));
    made.push(root);
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(join(root, rel, '..'), { recursive: true });
      writeFileSync(join(root, rel), text);
    }
    for (const [rel, target] of Object.entries(links)) symlinkSync(target, join(root, rel));
    return root;
  };
  afterAll(() => {
    for (const root of made) rmSync(root, { recursive: true, force: true });
  });

  it('accepts a flat directory of *.spec.ts files', () => {
    expect(
      conformanceDirectoryViolations(fixture({ 'a.spec.ts': '', 'b.conformance.spec.ts': '' })),
    ).toEqual([]);
  });

  it('rejects source files of any kind at the top level', () => {
    const root = fixture({
      'ok.spec.ts': '',
      'helper.ts': '',
      'runner.js': '',
      'data.json': '',
      'types.d.ts': '',
      'x.int-spec.ts': '',
    });
    expect(conformanceDirectoryViolations(root)).toEqual([
      'data.json',
      'helper.ts',
      'runner.js',
      'types.d.ts',
      'x.int-spec.ts',
    ]);
  });

  it('catches nested violations, including a spec file hidden in a subdirectory', () => {
    const root = fixture({
      'ok.spec.ts': '',
      'nested/hidden.spec.ts': '',
      'nested/deeper/socket-client.ts': '',
    });
    expect(conformanceDirectoryViolations(root)).toEqual([
      'nested/ (subdirectory)',
      'nested/deeper/ (subdirectory)',
      'nested/deeper/socket-client.ts',
      'nested/hidden.spec.ts',
    ]);
  });

  it('does not follow symlinks: a linked file or directory is itself a violation', () => {
    const outside = fixture({ 'app.ts': '', 'pkg/index.ts': '' });
    const root = fixture(
      { 'ok.spec.ts': '' },
      { 'linked.spec.ts': join(outside, 'app.ts'), 'linked-dir': join(outside, 'pkg') },
    );
    expect(conformanceDirectoryViolations(root)).toEqual([
      'linked-dir (symlink)',
      'linked.spec.ts (symlink)',
    ]);
  });
});
