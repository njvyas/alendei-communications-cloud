import {
  compileSmppRecipientPolicy,
  evaluateSmppRecipientPolicy,
  normalizeE164Recipient,
  parseSmppRecipientAllowlistCsv,
  SmppRecipientAllowlistError,
} from './recipient-allowlist';

describe('R-9 fail-closed SMPP recipient allowlist', () => {
  it('fails closed when policy is omitted or allowlist is empty', () => {
    const omitted = compileSmppRecipientPolicy(undefined);
    expect(evaluateSmppRecipientPolicy(omitted, '+919800000123')).toEqual({
      allowed: false,
      reason: 'allowlist_unconfigured',
    });

    const empty = compileSmppRecipientPolicy({ mode: 'allowlist', recipients: [] });
    expect(evaluateSmppRecipientPolicy(empty, '+919800000123')).toEqual({
      allowed: false,
      reason: 'allowlist_empty',
    });
  });

  it('normalizes valid E.164 recipients and rejects unapproved or malformed inputs', () => {
    const policy = compileSmppRecipientPolicy({
      mode: 'allowlist',
      recipients: ['+919800000123', '919800000456'],
    });
    expect(evaluateSmppRecipientPolicy(policy, '919800000123')).toEqual({
      allowed: true,
      canonical: '+919800000123',
    });
    expect(evaluateSmppRecipientPolicy(policy, '+919800000456')).toEqual({
      allowed: true,
      canonical: '+919800000456',
    });
    expect(evaluateSmppRecipientPolicy(policy, '+919800000999')).toEqual({
      allowed: false,
      reason: 'recipient_not_allowed',
    });

    for (const malformed of [
      '',
      '+019800000123',
      ' +919800000123',
      '+919800000123 ',
      '+91 9800000123',
      '00919800000123',
      'abc',
    ]) {
      expect(normalizeE164Recipient(malformed)).toBeNull();
      expect(evaluateSmppRecipientPolicy(policy, malformed)).toEqual({
        allowed: false,
        reason: 'recipient_invalid',
      });
    }

    const tooMany = Array.from(
      { length: 11 },
      (_, i) => `+9198000001${String(i).padStart(2, '0')}`,
    );
    expect(() => compileSmppRecipientPolicy({ mode: 'allowlist', recipients: tooMany })).toThrow(
      SmppRecipientAllowlistError,
    );
    expect(() =>
      compileSmppRecipientPolicy({
        mode: 'allowlist',
        recipients: ['919800000123'],
        requireLeadingPlus: true,
      }),
    ).toThrow(SmppRecipientAllowlistError);
  });

  it('parses CSV allowlist entries strictly without echoing phone numbers on errors', () => {
    expect(parseSmppRecipientAllowlistCsv(' +919800000123 , 919800000456, +919800000123 ')).toEqual(
      ['+919800000123', '+919800000456'],
    );
    const badNumber = '+91-9800-bad';
    const err = (() => {
      try {
        parseSmppRecipientAllowlistCsv(`+919800000123, ${badNumber}`);
      } catch (e) {
        return e as Error;
      }
      return null;
    })();
    expect(err).toBeInstanceOf(SmppRecipientAllowlistError);
    expect(err!.message).not.toContain('9800');
  });

  it('requires explicit unrestricted opt-in and still validates E.164 shape', () => {
    const unrestricted = compileSmppRecipientPolicy({ mode: 'unrestricted' });
    expect(evaluateSmppRecipientPolicy(unrestricted, '+919800000999')).toEqual({
      allowed: true,
      canonical: '+919800000999',
    });
    expect(evaluateSmppRecipientPolicy(unrestricted, 'invalid')).toEqual({
      allowed: false,
      reason: 'recipient_invalid',
    });
  });
});
