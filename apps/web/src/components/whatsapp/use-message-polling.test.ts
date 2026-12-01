import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  MESSAGE_STATUSES,
  MESSAGE_TERMINAL_STATUSES,
  isTerminalMessageStatus,
  type MessageStatus,
} from '@acc/contracts';

import {
  calculatePollingInterval,
  DEFAULT_INITIAL_INTERVAL_MS,
  DEFAULT_MAX_BACKOFF_MS,
  DEFAULT_RATE_LIMIT_BACKOFF_MS,
  DEFAULT_TIMEOUT_MS,
} from './use-message-polling';

describe('Week 1 Task A.3: Message polling interval calculation and terminal/backoff state machine', () => {
  // 1. Contract Alignment with ACC Message Status Enum
  it('1. aligns with ACC message status enum and terminal statuses', () => {
    // Verified against @acc/contracts: MESSAGE_STATUSES
    assert.deepEqual(MESSAGE_STATUSES, [
      'queued',
      'routing',
      'submitting',
      'accepted',
      'failed',
      'outcome_unknown',
    ]);

    // Verified against @acc/contracts: MESSAGE_TERMINAL_STATUSES
    assert.deepEqual(MESSAGE_TERMINAL_STATUSES, ['accepted', 'failed', 'outcome_unknown']);

    // Non-terminal states
    assert.equal(isTerminalMessageStatus('queued'), false);
    assert.equal(isTerminalMessageStatus('routing'), false);
    assert.equal(isTerminalMessageStatus('submitting'), false);

    // Terminal states
    assert.equal(isTerminalMessageStatus('accepted'), true);
    assert.equal(isTerminalMessageStatus('failed'), true);
    assert.equal(isTerminalMessageStatus('outcome_unknown'), true);

    // Verify 'read' and 'rejected' are NOT valid submission-terminal states in ACC
    // 'read' is an attribute (readAt timestamp), not a submission status.
    // 'rejected' is an adapter outcome that maps to status 'failed', not a status enum value.
    assert.equal(isTerminalMessageStatus('read' as MessageStatus), false);
    assert.equal(isTerminalMessageStatus('rejected' as MessageStatus), false);
    assert.equal(isTerminalMessageStatus('delivered' as MessageStatus), false);
    assert.equal(isTerminalMessageStatus('undelivered' as MessageStatus), false);
  });

  // 2. Active in-flight polling interval
  it('2. returns 1000ms by default for active in-flight status (queued, routing, submitting)', () => {
    assert.equal(
      calculatePollingInterval({
        status: 'queued',
        elapsedMs: 2000,
        consecutiveErrors: 0,
        isRateLimited: false,
      }),
      DEFAULT_INITIAL_INTERVAL_MS,
    );

    assert.equal(
      calculatePollingInterval({
        status: 'routing',
        elapsedMs: 3000,
        consecutiveErrors: 0,
        isRateLimited: false,
      }),
      DEFAULT_INITIAL_INTERVAL_MS,
    );

    assert.equal(
      calculatePollingInterval({
        status: 'submitting',
        elapsedMs: 5000,
        consecutiveErrors: 0,
        isRateLimited: false,
      }),
      DEFAULT_INITIAL_INTERVAL_MS,
    );
  });

  // 3. Immediate cessation on terminal status
  it('3. returns false (stops polling) immediately when status is terminal (accepted, failed, outcome_unknown)', () => {
    assert.equal(
      calculatePollingInterval({
        status: 'accepted',
        elapsedMs: 2000,
        consecutiveErrors: 0,
        isRateLimited: false,
      }),
      false,
    );

    assert.equal(
      calculatePollingInterval({
        status: 'failed',
        elapsedMs: 2000,
        consecutiveErrors: 0,
        isRateLimited: false,
      }),
      false,
    );

    assert.equal(
      calculatePollingInterval({
        status: 'outcome_unknown',
        elapsedMs: 2000,
        consecutiveErrors: 0,
        isRateLimited: false,
      }),
      false,
    );
  });

  // 4. Timeout cessation
  it('4. returns false (stops polling) when elapsed time reaches or exceeds timeout (60s)', () => {
    assert.equal(
      calculatePollingInterval({
        status: 'queued',
        elapsedMs: DEFAULT_TIMEOUT_MS,
        consecutiveErrors: 0,
        isRateLimited: false,
      }),
      false,
    );

    assert.equal(
      calculatePollingInterval({
        status: 'submitting',
        elapsedMs: DEFAULT_TIMEOUT_MS + 1000,
        consecutiveErrors: 0,
        isRateLimited: false,
      }),
      false,
    );
  });

  // 5. Rate limit backoff (HTTP 429)
  it('5. backs off interval to rateLimitBackoffMs (5000ms) when rate-limited (HTTP 429)', () => {
    assert.equal(
      calculatePollingInterval({
        status: 'submitting',
        elapsedMs: 5000,
        consecutiveErrors: 0,
        isRateLimited: true,
      }),
      DEFAULT_RATE_LIMIT_BACKOFF_MS,
    );
  });

  // 6. Exponential backoff on transient errors
  it('6. applies exponential backoff on consecutive transient errors, bounded by maxBackoffMs (10s)', () => {
    // 1st error: 1000 * 2^1 = 2000ms
    assert.equal(
      calculatePollingInterval({
        status: 'submitting',
        elapsedMs: 5000,
        consecutiveErrors: 1,
        isRateLimited: false,
      }),
      2000,
    );

    // 2nd error: 1000 * 2^2 = 4000ms
    assert.equal(
      calculatePollingInterval({
        status: 'submitting',
        elapsedMs: 5000,
        consecutiveErrors: 2,
        isRateLimited: false,
      }),
      4000,
    );

    // 3rd error: 1000 * 2^3 = 8000ms
    assert.equal(
      calculatePollingInterval({
        status: 'submitting',
        elapsedMs: 5000,
        consecutiveErrors: 3,
        isRateLimited: false,
      }),
      8000,
    );

    // 4th error: 1000 * 2^4 = 16000ms -> capped at maxBackoffMs (10000ms)
    assert.equal(
      calculatePollingInterval({
        status: 'submitting',
        elapsedMs: 5000,
        consecutiveErrors: 4,
        isRateLimited: false,
      }),
      DEFAULT_MAX_BACKOFF_MS,
    );
  });

  // 7. Priority ordering: terminal status and timeout take strict precedence over backoffs
  it('7. terminal status takes precedence over rate-limit and error backoffs', () => {
    assert.equal(
      calculatePollingInterval({
        status: 'accepted',
        elapsedMs: 5000,
        consecutiveErrors: 3,
        isRateLimited: true,
      }),
      false,
    );

    assert.equal(
      calculatePollingInterval({
        status: 'failed',
        elapsedMs: 5000,
        consecutiveErrors: 4,
        isRateLimited: true,
      }),
      false,
    );
  });

  it('8. timeout takes precedence over rate-limit and error backoffs', () => {
    assert.equal(
      calculatePollingInterval({
        status: 'submitting',
        elapsedMs: DEFAULT_TIMEOUT_MS,
        consecutiveErrors: 3,
        isRateLimited: true,
      }),
      false,
    );
  });

  // 9. Manual resume and re-polling semantics
  it('9. manual resume resets elapsed timer and error state, returning to 1s polling', () => {
    // Prior to resume: timed out with errors
    const beforeResume = calculatePollingInterval({
      status: 'submitting',
      elapsedMs: 65000,
      consecutiveErrors: 3,
      isRateLimited: false,
    });
    assert.equal(beforeResume, false);

    // After manual resume: elapsedMs reset to 0, errors reset to 0
    const afterResume = calculatePollingInterval({
      status: 'submitting',
      elapsedMs: 0,
      consecutiveErrors: 0,
      isRateLimited: false,
    });
    assert.equal(afterResume, DEFAULT_INITIAL_INTERVAL_MS);
  });
});
