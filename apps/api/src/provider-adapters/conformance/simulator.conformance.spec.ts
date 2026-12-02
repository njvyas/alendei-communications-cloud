/**
 * The provider conformance kit (design pack §3, C-1 to C-11) against the simulator adapter,
 * with the single-part SMS restriction on (D5/E). TEST CODE ONLY.
 *
 * The simulator *is* its own provider: a behaviour view (`forBehavior`) scripts the answer,
 * `simulate` is the point where a submission "reaches the provider", and
 * `SimulatorWebhookFactory` writes receipts in its wire format with a non-production signing
 * key. The SMPP adapter's run (wrapping `smpp/test/fake-smsc.ts`) joins when the SMS engine is
 * on develop; it lives on `feat/sms-r1-recovery`, not on this branch.
 */
import { randomBytes } from 'node:crypto';

import type {
  ProviderFailureCategory,
  ProviderSubmission,
  RawWebhookRequest,
  SimulatorBehavior,
} from '@acc/contracts';

import { SimulatorAdapter } from '../simulator.adapter';
import { SIMULATOR_SIGNATURE_HEADER, SimulatorWebhookFactory } from '../simulator-webhook';
import type { SubmissionTimer } from '../submission-timer';
import {
  runConformance,
  type ConformanceFakeProvider,
  type ConformanceHealthScript,
  type ConformanceReceipt,
  type ConformanceSignature,
  type ConformanceSubmissionScript,
} from './conformance-kit.spec';

/** The simulator behaviour that produces each failure category it can answer with. */
const REJECTIONS: Readonly<Partial<Record<ProviderFailureCategory, SimulatorBehavior>>> = {
  PROVIDER_ERROR: '500',
  RATE_LIMITED: '429',
  AUTH_ERROR: 'INVALID_CREDENTIALS',
  INVALID_REQUEST: 'INVALID_REQUEST',
};

type SimulateSpy = jest.SpyInstance<
  Promise<unknown>,
  [unknown, unknown, ProviderSubmission, unknown]
>;

function simulatorFakeProvider(): ConformanceFakeProvider {
  // A fresh, recognisable non-production key per fake: it must never surface (C-8).
  const keyText = `conformance-simulator-webhook-key-${randomBytes(8).toString('hex')}`;
  const key = new TextEncoder().encode(keyText);
  const factory = new SimulatorWebhookFactory(key);
  const webhookKey = async () => key;
  let spy: SimulateSpy | undefined;

  const simulate = (): SimulateSpy => {
    const target = SimulatorAdapter.prototype as unknown as { simulate: () => Promise<unknown> };
    if (!spy || !jest.isMockFunction(target.simulate)) {
      spy = jest.spyOn(target, 'simulate') as unknown as SimulateSpy;
    }
    return spy;
  };

  return {
    adapterKey: 'simulator',
    rejections: Object.keys(REJECTIONS) as ProviderFailureCategory[],
    statusVocabulary: {
      delivered: ['DELIVERED', 'delivered'],
      undelivered: ['UNDELIVERED'],
      read: ['READ'],
      informational: ['ENROUTE', 'ACCEPTED'],
    },
    secrets: [keyText, Buffer.from(key).toString('hex'), Buffer.from(key).toString('base64')],

    reset() {
      simulate().mockClear();
    },

    adapterFor(timer: SubmissionTimer, script: ConformanceSubmissionScript) {
      const base = new SimulatorAdapter(timer, { webhookKey });
      switch (script.kind) {
        case 'accept':
          return base.forBehavior('SUCCESS');
        case 'delay':
          // The simulator's one slow answer (300 ms), inside every submission timeout.
          return base.forBehavior('SLOW_RESPONSE');
        case 'timeout':
          return base.forBehavior('TIMEOUT');
        case 'reject': {
          const behavior = REJECTIONS[script.category];
          if (!behavior) throw new Error(`simulator fake: cannot answer ${script.category}`);
          return base.forBehavior(behavior);
        }
      }
    },

    adapterForHealth(timer: SubmissionTimer, script: ConformanceHealthScript) {
      const base = new SimulatorAdapter(timer, { webhookKey });
      return base.forHealthBehavior(
        script === 'healthy' ? 'HEALTHY' : script === 'unhealthy' ? 'UNHEALTHY' : 'TIMEOUT',
      );
    },

    providerCalls() {
      return simulate().mock.calls.length;
    },

    clientReferences() {
      // The simulator's provider idempotency key is the submission (attempt) id it received.
      return simulate().mock.calls.map((call) => call[2].submissionId);
    },

    receiptRequest(
      receipts: readonly ConformanceReceipt[],
      signature: ConformanceSignature,
      nowMs: number,
    ): RawWebhookRequest {
      const events = receipts.map((r) => ({ type: 'delivery', ...r }));
      const signed = factory.request(events, {
        nowMs,
        signature: signature === 'invalid' ? 'INVALID' : signature === 'stale' ? 'STALE' : 'VALID',
      });
      const headers: Record<string, string> = { ...signed.headers };
      let rawBody = signed.rawBody;
      if (signature === 'missing') delete headers[SIMULATOR_SIGNATURE_HEADER];
      if (signature === 'tampered') {
        rawBody = new TextEncoder().encode(
          new TextDecoder().decode(signed.rawBody).replace('"delivery"', '"delivery" '),
        );
      }
      return { headers, rawBody, receivedAt: new Date(nowMs) };
    },
  };
}

runConformance('simulator (sms, single-part)', simulatorFakeProvider, {
  channel: 'sms',
  singlePartSms: true,
});
