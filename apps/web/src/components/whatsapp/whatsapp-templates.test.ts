import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ContactIdentityResponse, ContactResponse, TemplateResponse } from '@acc/contracts';

import {
  CLIENT_E164_REGEX,
  approvedWhatsAppTemplates,
  extractTemplateParameters,
  filterContactsForPicker,
  findWhatsAppChannelId,
  formatContactDisplayName,
  interpolateTemplateBody,
  isValidE164Recipient,
  resolveContactPhoneAddress,
  validateTemplateParameters,
} from './whatsapp-templates';

// QAF-018 (#28): the WhatsApp send form may offer only approved WhatsApp templates.
describe('QAF-018: WhatsApp template filtering', () => {
  const ORG = '01955b0a-7b3b-7411-9a4f-9e67d4f91111';
  const WHATSAPP = '01955b0a-7b3b-7411-9a4f-9e67d4f9c001';
  const SMS = '01955b0a-7b3b-7411-9a4f-9e67d4f9c002';
  const RCS = '01955b0a-7b3b-7411-9a4f-9e67d4f9c003';
  const OTHER = '01955b0a-7b3b-7411-9a4f-9e67d4f9c0ff';

  const template = (
    id: string,
    channelId: string,
    approvalStatus: TemplateResponse['approvalStatus'],
  ): TemplateResponse => ({
    id,
    orgId: ORG,
    channelId,
    name: id,
    body: 'Hello {{1}}',
    variables: ['1'],
    approvalStatus,
    createdAt: '2026-10-26T09:00:00.000Z',
    updatedAt: '2026-10-26T09:00:00.000Z',
  });

  const mixed = [
    template('wa-approved-1', WHATSAPP, 'approved'),
    template('sms-approved', SMS, 'approved'),
    template('rcs-approved', RCS, 'approved'),
    template('wa-draft', WHATSAPP, 'draft'),
    template('wa-pending', WHATSAPP, 'pending'),
    template('wa-rejected', WHATSAPP, 'rejected'),
    template('other-channel-approved', OTHER, 'approved'),
    template('wa-approved-2', WHATSAPP, 'approved'),
  ];

  it('1. finds the WhatsApp channel by code', () => {
    const channels = [
      { id: SMS, code: 'sms' as const },
      { id: WHATSAPP, code: 'whatsapp' as const },
      { id: RCS, code: 'rcs' as const },
    ];
    assert.equal(findWhatsAppChannelId(channels), WHATSAPP);
  });

  it('2. reports no channel when the catalogue has no WhatsApp entry or is empty', () => {
    assert.equal(findWhatsAppChannelId([{ id: SMS, code: 'sms' as const }]), '');
    assert.equal(findWhatsAppChannelId([]), '');
  });

  it('3. keeps only approved WhatsApp templates, in order', () => {
    assert.deepEqual(
      approvedWhatsAppTemplates(mixed, WHATSAPP).map((t) => t.id),
      ['wa-approved-1', 'wa-approved-2'],
    );
  });

  it('4. excludes SMS, RCS, other-channel, draft, pending and rejected templates', () => {
    const ids = approvedWhatsAppTemplates(mixed, WHATSAPP).map((t) => t.id);
    for (const excluded of [
      'sms-approved',
      'rcs-approved',
      'other-channel-approved',
      'wa-draft',
      'wa-pending',
      'wa-rejected',
    ]) {
      assert.ok(!ids.includes(excluded), `${excluded} must not be offered`);
    }
  });

  it('5. offers nothing while the WhatsApp channel is unknown', () => {
    assert.deepEqual(approvedWhatsAppTemplates(mixed, ''), []);
  });
});

describe('Week 1 Task A.2: Template parameter extraction, interpolation, and validation', () => {
  it('extracts and numerically orders positional parameters', () => {
    const body = 'Hello {{2}}, your code is {{1}} and order is {{10}} with pin {{3}}';
    const params = extractTemplateParameters(body);
    assert.deepEqual(params, ['1', '2', '3', '10']);
  });

  it('merges declared variables with body placeholders and sorts numbers before names', () => {
    const body = 'Hi {{name}}, your balance is {{1}} on date {{date}}';
    const params = extractTemplateParameters(body, ['2', '1']);
    assert.deepEqual(params, ['1', '2', 'date', 'name']);
  });

  it('handles body with no parameters gracefully', () => {
    assert.deepEqual(extractTemplateParameters('Simple static text with no placeholders'), []);
  });

  it('interpolates template parameters accurately while preserving unmatched placeholders', () => {
    const body = 'Hello {{1}}, your order {{2}} is confirmed for {{3}}.';
    const interpolated = interpolateTemplateBody(body, {
      '1': 'Alice',
      '2': '#98765',
    });
    assert.equal(interpolated, 'Hello Alice, your order #98765 is confirmed for {{3}}.');
  });

  it('validates required template parameters and reports missing keys', () => {
    const required = ['1', '2', '3'];
    const invalid = validateTemplateParameters(required, { '1': 'Alice', '2': '   ' });
    assert.equal(invalid.valid, false);
    assert.deepEqual(invalid.missing, ['2', '3']);

    const valid = validateTemplateParameters(required, {
      '1': 'Alice',
      '2': 'Bob',
      '3': 'Confirmed',
    });
    assert.equal(valid.valid, true);
    assert.deepEqual(valid.missing, []);
  });
});

describe('Week 1 Task A.1: Contact lookup, display formatting, and phone resolution', () => {
  const contactA: ContactResponse = {
    id: 'c-01',
    workspaceId: 'ws-1',
    firstName: 'Alice',
    lastName: 'Smith',
    metadata: {},
    createdAt: '2026-10-01T00:00:00Z',
    updatedAt: '2026-10-01T00:00:00Z',
  };

  const contactB: ContactResponse = {
    id: 'c-02',
    workspaceId: 'ws-1',
    firstName: null,
    lastName: null,
    metadata: {},
    createdAt: '2026-10-01T00:00:00Z',
    updatedAt: '2026-10-01T00:00:00Z',
  };

  it('formats contact display name accurately', () => {
    assert.equal(formatContactDisplayName(contactA), 'Alice Smith');
    assert.equal(formatContactDisplayName(contactB), 'Unnamed Contact');
  });

  it('filters contacts for picker by name or ID case-insensitively', () => {
    const list = [contactA, contactB];
    assert.deepEqual(filterContactsForPicker(list, 'alice'), [contactA]);
    assert.deepEqual(filterContactsForPicker(list, 'SMITH'), [contactA]);
    assert.deepEqual(filterContactsForPicker(list, 'c-02'), [contactB]);
    assert.deepEqual(filterContactsForPicker(list, ''), [contactA, contactB]);
  });

  it('resolves preferred WhatsApp phone identity over other identities', () => {
    const identities: ContactIdentityResponse[] = [
      {
        id: 'id-1',
        workspaceId: 'ws-1',
        contactId: 'c-01',
        channelId: 'other-channel',
        rawAddress: '+12025550100',
        normalizedAddress: '+12025550100',
        isPrimary: false,
        status: 'active',
        createdAt: '2026-10-01T00:00:00Z',
        updatedAt: '2026-10-01T00:00:00Z',
      },
      {
        id: 'id-2',
        workspaceId: 'ws-1',
        contactId: 'c-01',
        channelId: 'wa-channel-id',
        rawAddress: '+12025550199',
        normalizedAddress: '+12025550199',
        isPrimary: false,
        status: 'active',
        createdAt: '2026-10-01T00:00:00Z',
        updatedAt: '2026-10-01T00:00:00Z',
      },
    ];

    const phone = resolveContactPhoneAddress(identities, 'wa-channel-id');
    assert.equal(phone, '+12025550199');
  });

  it('F3: rejects inactive identities, email addresses, and non-phone fallbacks', () => {
    const identities: ContactIdentityResponse[] = [
      {
        id: 'id-inactive-wa',
        workspaceId: 'ws-1',
        contactId: 'c-03',
        channelId: 'wa-channel-id',
        rawAddress: '+12025550111',
        normalizedAddress: '+12025550111',
        isPrimary: true,
        status: 'inactive',
        createdAt: '2026-10-01T00:00:00Z',
        updatedAt: '2026-10-01T00:00:00Z',
      },
      {
        id: 'id-active-email',
        workspaceId: 'ws-1',
        contactId: 'c-03',
        channelId: 'email-channel-id',
        rawAddress: 'alice@example.com',
        normalizedAddress: 'alice@example.com',
        isPrimary: true,
        status: 'active',
        createdAt: '2026-10-01T00:00:00Z',
        updatedAt: '2026-10-01T00:00:00Z',
      },
      {
        id: 'id-active-invalid-phone',
        workspaceId: 'ws-1',
        contactId: 'c-03',
        channelId: 'sms-channel-id',
        rawAddress: '07911123456',
        normalizedAddress: '07911123456',
        isPrimary: false,
        status: 'active',
        createdAt: '2026-10-01T00:00:00Z',
        updatedAt: '2026-10-01T00:00:00Z',
      },
    ];

    assert.equal(resolveContactPhoneAddress(identities, 'wa-channel-id'), null);
  });

  it('F3: normalizes formatted active phone rawAddress when normalizedAddress is empty', () => {
    const identities: ContactIdentityResponse[] = [
      {
        id: 'id-formatted-phone',
        workspaceId: 'ws-1',
        contactId: 'c-04',
        channelId: 'sms-channel-id',
        rawAddress: '+1 (202) 555-0142',
        normalizedAddress: '',
        isPrimary: true,
        status: 'active',
        createdAt: '2026-10-01T00:00:00Z',
        updatedAt: '2026-10-01T00:00:00Z',
      },
    ];

    assert.equal(resolveContactPhoneAddress(identities, 'wa-channel-id'), '+12025550142');
  });
});

describe('IR-01: Client-side E.164 recipient validation regex (/^\\+[1-9]\\d{6,14}$/)', () => {
  it('1. rejects short phone numbers (+12) below the 7-digit E.164 boundary', () => {
    assert.equal(CLIENT_E164_REGEX.test('+12'), false);
    assert.equal(isValidE164Recipient('+12'), false);
    assert.equal(isValidE164Recipient('+1'), false);
    assert.equal(isValidE164Recipient('+123456'), false); // 6 digits: rejected
  });

  it('2. accepts a valid 7-digit minimum E.164 number', () => {
    // 7 digits (e.g. +6831234: 1 digit zone 6 + 6 digits = 7 digits)
    assert.equal(CLIENT_E164_REGEX.test('+6831234'), true);
    assert.equal(isValidE164Recipient('+6831234'), true);
    assert.equal(CLIENT_E164_REGEX.test('+1234567'), true);
    assert.equal(isValidE164Recipient('+1234567'), true);
  });

  it('3. accepts a valid 15-digit maximum E.164 number', () => {
    // 15 digits (ITU-T E.164 ceiling: 1 zone digit + 14 digits = 15 digits)
    const fifteenDigits = '+123456789012345';
    assert.equal(fifteenDigits.length, 16); // '+' plus 15 digits
    assert.equal(CLIENT_E164_REGEX.test(fifteenDigits), true);
    assert.equal(isValidE164Recipient(fifteenDigits), true);
  });

  it('4. rejects a 16-digit number exceeding the E.164 boundary', () => {
    // 16 digits (exceeds ITU-T ceiling)
    const sixteenDigits = '+1234567890123456';
    assert.equal(CLIENT_E164_REGEX.test(sixteenDigits), false);
    assert.equal(isValidE164Recipient(sixteenDigits), false);
  });

  it('5. preserves existing valid international inputs and rejects zero prefixes or missing plus', () => {
    // Standard valid E.164 numbers
    assert.equal(isValidE164Recipient('+12025550199'), true);
    assert.equal(isValidE164Recipient('+447911123456'), true);
    assert.equal(isValidE164Recipient('+919876543210'), true);

    // Reject numbers starting with 0 (no country code starts with 0)
    assert.equal(isValidE164Recipient('+0123456789'), false);

    // Reject numbers missing leading plus
    assert.equal(isValidE164Recipient('12025550199'), false);

    // Reject numbers with invalid characters
    assert.equal(isValidE164Recipient('+1202abc0199'), false);
    assert.equal(isValidE164Recipient(''), false);
  });
});
