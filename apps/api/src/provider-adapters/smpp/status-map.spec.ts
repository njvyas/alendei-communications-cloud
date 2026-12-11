import { PROVIDER_FAILURE_CATEGORIES, RETRYABLE_FAILURE_CATEGORIES } from '@acc/contracts';

import {
  formatCommandStatus,
  SMPP_COMMAND_STATUS,
  SMPP_MESSAGE_STATE,
  SMPP_RECEIPT_STAT_KINDS,
  smppCommandStatusFailure,
  smppLocalFailure,
  smppReceiptKind,
} from './status-map';

/** W1-3: command_status and receipt-state maps. */
const NO_OVERRIDES = { commandStatusOverrides: {} };

describe('smppCommandStatusFailure (W1-3)', () => {
  it.each([
    [0x58, 'RATE_LIMITED', true, 'ESME_RTHROTTLED'],
    [0x14, 'RATE_LIMITED', true, 'ESME_RMSGQFUL'],
    [0x08, 'PROVIDER_ERROR', true, 'ESME_RSYSERR'],
    [0x0e, 'AUTH_ERROR', false, 'ESME_RINVPASWD'],
    [0x0f, 'AUTH_ERROR', false, 'ESME_RINVSYSID'],
    [0x0d, 'AUTH_ERROR', false, 'ESME_RBINDFAIL'],
    [0x0b, 'INVALID_RECIPIENT', false, 'ESME_RINVDSTADR'],
    [0x0a, 'INVALID_REQUEST', false, 'ESME_RINVSRCADR'],
    [0xc3, 'INVALID_REQUEST', false, 'ESME_RMISSINGOPTPARAM'],
    [0xff, 'UNKNOWN', false, 'ESME_RUNKNOWNERR'],
  ])('maps 0x%s to %s (retryable %s)', (status, category, retryable, name) => {
    const f = smppCommandStatusFailure(status, 'submit_sm_resp', NO_OVERRIDES);
    expect(f).toEqual({
      category,
      retryable,
      providerCode: formatCommandStatus(status),
      message: `SMPP submit_sm_resp ${name} (${formatCommandStatus(status)})`,
      origin: 'provider',
    });
  });

  it('maps every standard code to a real category, with retryability fixed per category', () => {
    for (const [code, entry] of Object.entries(SMPP_COMMAND_STATUS)) {
      expect(PROVIDER_FAILURE_CATEGORIES).toContain(entry.category);
      expect(entry.category).not.toBe('CONFIGURATION_ERROR');
      expect(entry.category).not.toBe('TIMEOUT');
      const f = smppCommandStatusFailure(Number(code), 'bind_resp', NO_OVERRIDES);
      expect(f.retryable).toBe(RETRYABLE_FAILURE_CATEGORIES.includes(f.category));
    }
  });

  it('applies a profile override in the vendor range only, never to a standard code', () => {
    const profile = {
      commandStatusOverrides: {
        '0x00000401': 'INVALID_RECIPIENT' as const,
        '0x00000058': 'UNKNOWN' as const,
      },
    };
    expect(smppCommandStatusFailure(0x401, 'submit_sm_resp', profile)).toMatchObject({
      category: 'INVALID_RECIPIENT',
      message: 'SMPP submit_sm_resp vendor status (0x00000401)',
    });
    expect(smppCommandStatusFailure(0x58, 'submit_sm_resp', profile).category).toBe('RATE_LIMITED');
  });

  it('maps an unmapped vendor or reserved status to UNKNOWN', () => {
    expect(smppCommandStatusFailure(0x402, 'submit_sm_resp', NO_OVERRIDES)).toMatchObject({
      category: 'UNKNOWN',
      retryable: false,
      message: 'SMPP submit_sm_resp vendor status (0x00000402)',
    });
    expect(smppCommandStatusFailure(0x09, 'generic_nack', NO_OVERRIDES).message).toBe(
      'SMPP generic_nack reserved status (0x00000009)',
    );
  });

  it('does not treat an inherited property as an override', () => {
    expect(smppCommandStatusFailure(0x400, 'submit_sm_resp', NO_OVERRIDES).category).toBe(
      'UNKNOWN',
    );
  });

  it('refuses ESME_ROK and values outside 32 bits', () => {
    expect(() => smppCommandStatusFailure(0, 'submit_sm_resp', NO_OVERRIDES)).toThrow(/ESME_ROK/);
    for (const v of [-1, 2 ** 32, 1.5]) {
      expect(() => smppCommandStatusFailure(v, 'submit_sm_resp', NO_OVERRIDES)).toThrow(RangeError);
    }
  });
});

describe('smppLocalFailure (W1-3)', () => {
  it('is origin local, with no provider code', () => {
    expect(smppLocalFailure('response_timeout')).toEqual({
      category: 'TIMEOUT',
      retryable: true,
      providerCode: null,
      message: 'SMPP response timeout',
      origin: 'local',
    });
    expect(smppLocalFailure('window_full').category).toBe('RATE_LIMITED');
    expect(smppLocalFailure('not_bound')).toMatchObject({
      category: 'PROVIDER_ERROR',
      origin: 'local',
    });
    expect(smppLocalFailure('session_closed').retryable).toBe(true);
  });
});

describe('receipt state maps (W1-3, informational only)', () => {
  it('maps the Appendix B stat words', () => {
    expect(smppReceiptKind('DELIVRD')).toBe('delivered');
    expect(smppReceiptKind('delivrd')).toBe('delivered');
    for (const s of ['UNDELIV', 'EXPIRED', 'REJECTD', 'DELETED'])
      expect(smppReceiptKind(s)).toBe('undelivered');
    for (const s of ['ACCEPTD', 'ENROUTE', 'UNKNOWN', 'SOMETHING'])
      expect(smppReceiptKind(s)).toBe('informational');
  });

  it('never yields read on SMS', () => {
    expect(Object.values(SMPP_RECEIPT_STAT_KINDS)).not.toContain('read');
  });

  it('maps every message_state value to a known stat word', () => {
    for (const word of Object.values(SMPP_MESSAGE_STATE))
      expect(SMPP_RECEIPT_STAT_KINDS).toHaveProperty(word);
  });
});
