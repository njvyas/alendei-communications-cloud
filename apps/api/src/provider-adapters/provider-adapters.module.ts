import { Logger, Module } from '@nestjs/common';

import { AppConfigService } from '../config/app-config.service';
import { MetricsService } from '../observability/metrics.service';
import {
  SIMULATOR_WEBHOOK_KEY_SOURCE,
  type SimulatorWebhookKeySourceFn,
} from '../webhooks/simulator-webhook-key';
import { CircuitAdmissions } from './circuit-admission';
import { SimulatorAdapter } from './simulator.adapter';
import { SmppReceiptDiagnosticStore } from './smpp/receipt-diagnostics';
import { SmppAdapter } from './smpp/smpp.adapter';
import { SMPP_RUNTIME, SmppLifecycle, smppSessionLog, type SmppRuntime } from './smpp/smpp-runtime';
import { ProviderSubmissionExecutor } from './submission-executor';
import { RealSubmissionTimer, SUBMISSION_TIMER, type SubmissionTimer } from './submission-timer';

/**
 * Provider adapters (Phase 2.2, ADR-013; structural admission, ADR-015 R-13).
 *
 * Exactly two things leave this module: the submission executor (`execute`,
 * `probe` and the registered keys) and the admission ledger (whose issuer
 * `ProviderStateStore` claims). The adapters and their registry are **not**
 * DI providers: they are built here, inside the executor's factory, and live
 * only in the executor's private registry, so neither `app.get()` nor any
 * exported service can hand out an adapter. Phase 2 registers exactly
 * `SimulatorAdapter`.
 *
 * R-2 (CTO authorisation 03-Dec-2026): the generic `SmppAdapter` is registered too, always,
 * so the registry matches `PROVIDER_ADAPTER_KEYS`. Its profiles and credential source come
 * from the deployment plane by token (`SMPP_RUNTIME`); disabled (the default), it has no
 * profiles and refuses every submission locally. `SmppLifecycle` (R-8) receives only a
 * start and a stop closure, never the adapter. SMPP deliver_sm receipts are logged as
 * informational evidence only (R-3(b), D-6); the adapter has no trusted receipt path.
 */
@Module({
  providers: [
    { provide: SUBMISSION_TIMER, useClass: RealSubmissionTimer },
    {
      provide: CircuitAdmissions,
      useFactory: (timer: SubmissionTimer) => new CircuitAdmissions(timer),
      inject: [SUBMISSION_TIMER],
    },
    {
      provide: ProviderSubmissionExecutor,
      useFactory: (
        timer: SubmissionTimer,
        admissions: CircuitAdmissions,
        webhookKey: SimulatorWebhookKeySourceFn,
        smppRuntime: SmppRuntime,
        smppLifecycle: SmppLifecycle,
        config: AppConfigService,
        metrics?: MetricsService,
      ) => {
        const smppLogger = new Logger('SmppAdapter');
        const receiptDiagnostics = new SmppReceiptDiagnosticStore({
          onPersist: (entry) =>
            smppLogger.log({
              msg: 'smpp informational receipt',
              evidence: 'smpp_receipt_informational',
              ...entry,
            }),
        });
        const smpp = new SmppAdapter({
          providers: smppRuntime.providers,
          bindSecrets: smppRuntime.bindSecrets,
          // R-3(b): no signed HTTP receipt profile is accepted, so this is never called.
          receiptKeys: () => Promise.reject(new Error('no SMPP receipt keys are configured')),
          // R-9: enforce the configured E.164 allow-list inside the adapter as well as the executor.
          recipientPolicy: {
            mode: 'allowlist',
            recipients: config.realProviderPermittedRecipients,
            requireLeadingPlus: true,
          },
          // D-6: bounded, redacted, informational-only correlation diagnostics (never writes delivery status).
          receiptDiagnostics,
          log: smppSessionLog(smppLogger),
        });
        smppLifecycle.attach(
          () => smpp.warmAll(),
          () => smpp.closeAll(),
          smppRuntime.enabled && smppRuntime.warmOnStart,
        );
        return new ProviderSubmissionExecutor(
          timer,
          admissions,
          [
            // Phase 5.0 PR-C: the simulator's receipt-signing key source, resolved in the
            // deployment plane (webhooks/webhook-key-material.module.ts) — never here (D-2).
            new SimulatorAdapter(timer, { webhookKey }),
            smpp,
          ],
          metrics,
          // R-9: real (non-simulator) providers send only to these; empty refuses them all.
          { permittedRealRecipients: config.realProviderPermittedRecipients },
        );
      },
      inject: [
        SUBMISSION_TIMER,
        CircuitAdmissions,
        SIMULATOR_WEBHOOK_KEY_SOURCE,
        SMPP_RUNTIME,
        SmppLifecycle,
        AppConfigService,
        { token: MetricsService, optional: true },
      ],
    },
    SmppLifecycle,
  ],
  exports: [ProviderSubmissionExecutor, CircuitAdmissions],
})
export class ProviderAdaptersModule {}
