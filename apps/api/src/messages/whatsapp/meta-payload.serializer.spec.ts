import {
  classifyMetaError,
  normalizeMetaRecipient,
  parseMetaSuccessResponse,
  serializeMetaTemplatePayload,
  serializeMetaTextPayload,
  type MetaTemplateComponent,
} from './meta-payload.serializer';

describe('Week 1 Task A.4: Meta Cloud API Payload Serializer & Conformance Tests', () => {
  // --- Recipient Normalization ------------------------------------------------
  describe('normalizeMetaRecipient', () => {
    it('normalizes valid international E.164 phone numbers with leading +', () => {
      expect(normalizeMetaRecipient('+12025550199')).toBe('12025550199');
      expect(normalizeMetaRecipient(' +919876543210 ')).toBe('919876543210');
      expect(normalizeMetaRecipient('+447911123456')).toBe('447911123456');
    });

    it('rejects bare numbers without leading + so national digits are never misinterpreted as country codes', () => {
      expect(() => normalizeMetaRecipient('12025550199')).toThrow(/must start with '\+'/);
      expect(() => normalizeMetaRecipient('919876543210')).toThrow(/must start with '\+'/);
      expect(() => normalizeMetaRecipient('(202) 555-0199')).toThrow(/must start with '\+'/);
      expect(() => normalizeMetaRecipient('+ (202) 555-0199')).toThrow(
        /must begin with a valid country code digit/,
      );
      expect(() => normalizeMetaRecipient('+(202) 555-0199')).toThrow(
        /must begin with a valid country code digit/,
      );
    });

    it('accepts valid formatting characters (spaces, dashes, parentheses, dots) without changing destination', () => {
      expect(normalizeMetaRecipient('+1 (202) 555-0199')).toBe('12025550199');
      expect(normalizeMetaRecipient('+44 7911-123456')).toBe('447911123456');
      expect(normalizeMetaRecipient('+91 98765 43210')).toBe('919876543210');
      expect(normalizeMetaRecipient('+49.30.1234567')).toBe('49301234567');
    });

    it('handles single-quoted numbers from spreadsheet/CSV exports', () => {
      expect(normalizeMetaRecipient("'+12025550199'")).toBe('12025550199');
      expect(normalizeMetaRecipient("'+44 7911 123456'")).toBe('447911123456');
    });

    it('accepts exact boundary lengths for E.164 (7 digits min, 15 digits max)', () => {
      // 7 digits (e.g. Niue +683 XXXX)
      expect(normalizeMetaRecipient('+6831234')).toBe('6831234');
      // 15 digits (ITU-T maximum)
      expect(normalizeMetaRecipient('+123456789012345')).toBe('123456789012345');
    });

    it('rejects numbers starting with 0 without altering or guessing destination (no country code starts with 0)', () => {
      // Domestic/local UK number with leading zero (also rejected for missing '+')
      expect(() => normalizeMetaRecipient('07911123456')).toThrow(/must start with '\+'/);
      expect(() => normalizeMetaRecipient('+07911123456')).toThrow(/cannot start with 0/);
      // IDD international direct dial prefix 00
      expect(() => normalizeMetaRecipient('00447911123456')).toThrow(/must start with '\+'/);
      expect(() => normalizeMetaRecipient('+00447911123456')).toThrow(/cannot start with 0/);
    });

    it('rejects multiple plus signs or plus signs in non-leading positions', () => {
      expect(() => normalizeMetaRecipient('++12025550199')).toThrow(/invalid plus sign placement/);
      expect(() => normalizeMetaRecipient('+ +12025550199')).toThrow(/invalid plus sign placement/);
      expect(() => normalizeMetaRecipient('1202+5550199')).toThrow(/invalid plus sign placement/);
    });

    it('rejects invalid characters and malformed non-digit strings', () => {
      expect(() => normalizeMetaRecipient('+1202abc0199')).toThrow(/invalid characters/);
      expect(() => normalizeMetaRecipient('+1 (202) 555-0199 ext 123')).toThrow(
        /invalid characters/,
      );
      expect(() => normalizeMetaRecipient('+12025550199#')).toThrow(/invalid characters/);
    });

    it('rejects boundary length violations (under 7 digits or over 15 digits)', () => {
      expect(() => normalizeMetaRecipient('+1')).toThrow(/too short/);
      expect(() => normalizeMetaRecipient('+123456')).toThrow(/too short/);
      expect(() => normalizeMetaRecipient('+1234567890123456')).toThrow(/too long/);
    });

    it('rejects empty, whitespace, or invalid types', () => {
      expect(() => normalizeMetaRecipient('')).toThrow(/Recipient phone number cannot be empty/);
      expect(() => normalizeMetaRecipient('   ')).toThrow(/Recipient phone number cannot be empty/);
      expect(() => normalizeMetaRecipient(null as unknown as string)).toThrow(
        /Recipient must be a string/,
      );
    });
  });

  // --- Text Message Serialization --------------------------------------------
  describe('serializeMetaTextPayload', () => {
    it('serializes a standard text message for Meta Graph API v21.0', () => {
      const payload = serializeMetaTextPayload({
        recipient: '+12025550199',
        text: 'Hello from Alendei Cloud!',
        previewUrl: false,
      });

      expect(payload).toEqual({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: '12025550199',
        type: 'text',
        text: {
          preview_url: false,
          body: 'Hello from Alendei Cloud!',
        },
      });
    });

    it('honors previewUrl option', () => {
      const payload = serializeMetaTextPayload({
        recipient: '+12025550199',
        text: 'Visit https://alendei.com',
        previewUrl: true,
      });
      expect(payload.text.preview_url).toBe(true);
    });

    it('rejects empty text bodies', () => {
      expect(() =>
        serializeMetaTextPayload({
          recipient: '+12025550199',
          text: '   ',
        }),
      ).toThrow('Message text body cannot be empty');
    });

    it('rejects text exceeding 4096 character limit', () => {
      const oversized = 'A'.repeat(4097);
      expect(() =>
        serializeMetaTextPayload({
          recipient: '+12025550199',
          text: oversized,
        }),
      ).toThrow('Message text exceeds Meta WhatsApp maximum of 4096 characters');
    });
  });

  // --- Template Message Serialization ----------------------------------------
  describe('serializeMetaTemplatePayload', () => {
    it('serializes a template message with variable interpolation and numeric ordering', () => {
      const payload = serializeMetaTemplatePayload({
        recipient: '+12025550199',
        templateName: 'order_update_v1',
        languageCode: 'en_US',
        variables: {
          '2': '99.99',
          '1': 'Alice',
          '3': 'Confirmed',
        },
      });

      expect(payload).toEqual({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: '12025550199',
        type: 'template',
        template: {
          name: 'order_update_v1',
          language: {
            code: 'en_US',
          },
          components: [
            {
              type: 'body',
              parameters: [
                { type: 'text', text: 'Alice' },
                { type: 'text', text: '99.99' },
                { type: 'text', text: 'Confirmed' },
              ],
            },
          ],
        },
      });
    });

    it('defaults language to en_US when omitted', () => {
      const payload = serializeMetaTemplatePayload({
        recipient: '+12025550199',
        templateName: 'welcome_template',
      });
      expect(payload.template.language.code).toBe('en_US');
      expect(payload.template.components).toEqual([]);
    });

    it('preserves explicitly supplied rich components (header, body, button)', () => {
      const components: MetaTemplateComponent[] = [
        {
          type: 'header',
          parameters: [{ type: 'image', image: { link: 'https://example.com/logo.png' } }],
        },
        {
          type: 'body',
          parameters: [
            { type: 'text', text: 'Customer' },
            {
              type: 'currency',
              currency: {
                defaultValue: '$50.00',
                code: 'USD',
                amount1000: 50000,
              },
            },
          ],
        },
        {
          type: 'button',
          sub_type: 'quick_reply',
          index: '0',
          parameters: [{ type: 'payload', payload: 'CONFIRM_ORDER' }],
        },
      ];

      const payload = serializeMetaTemplatePayload({
        recipient: '+12025550199',
        templateName: 'rich_notification',
        components,
      });

      expect(payload.template.components).toHaveLength(3);
      expect(payload.template.components[0]).toEqual({
        type: 'header',
        parameters: [{ type: 'image', image: { link: 'https://example.com/logo.png' } }],
      });
      expect(payload.template.components[1]).toEqual({
        type: 'body',
        parameters: [
          { type: 'text', text: 'Customer' },
          {
            type: 'currency',
            currency: {
              fallback_value: '$50.00',
              code: 'USD',
              amount_1000: 50000,
            },
          },
        ],
      });
    });

    it('validates template name naming constraints', () => {
      expect(() =>
        serializeMetaTemplatePayload({
          recipient: '+12025550199',
          templateName: 'Invalid-Name-With-Dashes!',
        }),
      ).toThrow('Invalid template name');
    });

    it('rejects empty or whitespace-only template variables and component text parameters', () => {
      expect(() =>
        serializeMetaTemplatePayload({
          recipient: '+12025550199',
          templateName: 'order_update_v1',
          variables: { '1': '' },
        }),
      ).toThrow(/cannot be empty or whitespace-only/);

      expect(() =>
        serializeMetaTemplatePayload({
          recipient: '+12025550199',
          templateName: 'order_update_v1',
          variables: { '1': 'Alice', '2': '   ' },
        }),
      ).toThrow(/cannot be empty or whitespace-only/);

      expect(() =>
        serializeMetaTemplatePayload({
          recipient: '+12025550199',
          templateName: 'order_update_v1',
          components: [{ type: 'body', parameters: [{ type: 'text', text: '   ' }] }],
        }),
      ).toThrow(/cannot be empty or whitespace-only/);
    });

    it('serializes pure named parameters with Meta parameter_name and rejects mixed or invalid keys', () => {
      const namedPayload = serializeMetaTemplatePayload({
        recipient: '+12025550199',
        templateName: 'named_order_update',
        variables: {
          order_id: 'ORD-99',
          customer_name: 'Alice',
        },
      });

      expect(namedPayload.template.components).toEqual([
        {
          type: 'body',
          parameters: [
            { type: 'text', parameter_name: 'customer_name', text: 'Alice' },
            { type: 'text', parameter_name: 'order_id', text: 'ORD-99' },
          ],
        },
      ]);

      expect(() =>
        serializeMetaTemplatePayload({
          recipient: '+12025550199',
          templateName: 'mixed_params',
          variables: { '1': 'Alice', customer_name: 'Alice' },
        }),
      ).toThrow(/Cannot mix positional.*and named/);

      expect(() =>
        serializeMetaTemplatePayload({
          recipient: '+12025550199',
          templateName: 'invalid_key',
          variables: { '0': 'Zero' },
        }),
      ).toThrow(/Invalid template variable key/);

      expect(() =>
        serializeMetaTemplatePayload({
          recipient: '+12025550199',
          templateName: 'invalid_key',
          variables: { 'Customer-Name': 'Alice' },
        }),
      ).toThrow(/Invalid template variable key/);
    });

    it('validates media parameter discriminators, exclusive link/id, and document filename', () => {
      const docPayload = serializeMetaTemplatePayload({
        recipient: '+12025550199',
        templateName: 'invoice_notice',
        components: [
          {
            type: 'header',
            parameters: [
              {
                type: 'document',
                document: { id: 'media-123', filename: 'invoice.pdf' },
              },
            ],
          },
        ],
      });
      expect(docPayload.template.components[0]).toEqual({
        type: 'header',
        parameters: [
          {
            type: 'document',
            document: { id: 'media-123', filename: 'invoice.pdf' },
          },
        ],
      });

      // Neither id nor link
      expect(() =>
        serializeMetaTemplatePayload({
          recipient: '+12025550199',
          templateName: 'media_err',
          components: [{ type: 'header', parameters: [{ type: 'image', image: {} }] }],
        }),
      ).toThrow(/must provide exactly one of "id" or "link"/);

      // Both id and link
      expect(() =>
        serializeMetaTemplatePayload({
          recipient: '+12025550199',
          templateName: 'media_err',
          components: [
            {
              type: 'header',
              parameters: [
                { type: 'image', image: { id: '123', link: 'https://example.com/a.png' } },
              ],
            },
          ],
        }),
      ).toThrow(/must provide exactly one of "id" or "link"/);

      // Mismatched media payload key at runtime
      expect(() =>
        serializeMetaTemplatePayload({
          recipient: '+12025550199',
          templateName: 'media_err',
          components: [
            {
              type: 'header',
              parameters: [
                {
                  type: 'image',
                  video: { link: 'https://example.com/v.mp4' },
                } as unknown as MetaTemplateComponent['parameters'][number],
              ],
            },
          ],
        }),
      ).toThrow(/must not carry mismatched "video" payload/);

      // Invalid URL scheme
      expect(() =>
        serializeMetaTemplatePayload({
          recipient: '+12025550199',
          templateName: 'media_err',
          components: [
            {
              type: 'header',
              parameters: [{ type: 'video', video: { link: 'ftp://example.com/v.mp4' } }],
            },
          ],
        }),
      ).toThrow(/must use http or https protocol/);
    });

    it('validates button component discriminators, index, and parameter types', () => {
      // Missing sub_type
      expect(() =>
        serializeMetaTemplatePayload({
          recipient: '+12025550199',
          templateName: 'btn_err',
          components: [
            {
              type: 'button',
              index: '0',
              parameters: [{ type: 'payload', payload: 'OK' }],
            },
          ],
        }),
      ).toThrow(/requires sub_type/);

      // Missing or invalid index
      expect(() =>
        serializeMetaTemplatePayload({
          recipient: '+12025550199',
          templateName: 'btn_err',
          components: [
            {
              type: 'button',
              sub_type: 'quick_reply',
              parameters: [{ type: 'payload', payload: 'OK' }],
            },
          ],
        }),
      ).toThrow(/non-negative integer string index/);

      // Mismatched button parameter type (quick_reply with text instead of payload)
      expect(() =>
        serializeMetaTemplatePayload({
          recipient: '+12025550199',
          templateName: 'btn_err',
          components: [
            {
              type: 'button',
              sub_type: 'quick_reply',
              index: '0',
              parameters: [{ type: 'text', text: 'wrong' }],
            },
          ],
        }),
      ).toThrow(/requires "payload" parameters/);

      // Mismatched button parameter type (url with payload instead of text)
      expect(() =>
        serializeMetaTemplatePayload({
          recipient: '+12025550199',
          templateName: 'btn_err',
          components: [
            {
              type: 'button',
              sub_type: 'url',
              index: '0',
              parameters: [{ type: 'payload', payload: 'wrong' }],
            },
          ],
        }),
      ).toThrow(/requires "text" parameters/);

      // Non-button with sub_type
      expect(() =>
        serializeMetaTemplatePayload({
          recipient: '+12025550199',
          templateName: 'btn_err',
          components: [
            {
              type: 'body',
              sub_type: 'url',
              parameters: [{ type: 'text', text: 'abc' }],
            },
          ],
        }),
      ).toThrow(/must not specify button sub_type or index/);

      // Empty parameters array
      expect(() =>
        serializeMetaTemplatePayload({
          recipient: '+12025550199',
          templateName: 'empty_params',
          components: [{ type: 'body', parameters: [] }],
        }),
      ).toThrow(/must contain at least one parameter/);
    });
  });

  // --- Meta Success Response Parsing -----------------------------------------
  describe('parseMetaSuccessResponse', () => {
    it('extracts wamid providerMessageId and recipient wa_id from standard Meta response', () => {
      const metaResponse = {
        messaging_product: 'whatsapp',
        contacts: [
          {
            input: '+12025550199',
            wa_id: '12025550199',
          },
        ],
        messages: [
          {
            id: 'wamid.HBgLMTIwMjU1NTAxOTkVAgARGBIzNTkxRDMyQkFGMjM0QzM0NzAA',
          },
        ],
      };

      const result = parseMetaSuccessResponse(metaResponse);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.providerMessageId).toBe(
          'wamid.HBgLMTIwMjU1NTAxOTkVAgARGBIzNTkxRDMyQkFGMjM0QzM0NzAA',
        );
        expect(result.recipientWaId).toBe('12025550199');
      }
    });

    it('handles malformed or empty response payloads gracefully', () => {
      expect(parseMetaSuccessResponse(null)).toEqual({
        ok: false,
        reason: 'Meta response body is not an object',
      });
      expect(parseMetaSuccessResponse({})).toEqual({
        ok: false,
        reason: 'Meta response contains no messages array',
      });
      expect(parseMetaSuccessResponse({ messages: [] })).toEqual({
        ok: false,
        reason: 'Meta response contains no messages array',
      });
      expect(parseMetaSuccessResponse({ messages: [{}] })).toEqual({
        ok: false,
        reason: 'Meta message entry missing valid id',
      });
    });
  });

  // --- Error Classification --------------------------------------------------
  describe('classifyMetaError', () => {
    it('classifies code 190 as AUTHENTICATION / AUTH_ERROR (non-retryable)', () => {
      const err = classifyMetaError(401, {
        error: {
          message: 'Error validating access token: Session has expired',
          type: 'OAuthException',
          code: 190,
          error_subcode: 463,
          fbtrace_id: 'E190Trace123',
        },
      });

      expect(err.category).toBe('AUTH_ERROR');
      expect(err.metaClassification).toBe('AUTHENTICATION');
      expect(err.retryable).toBe(false);
      expect(err.origin).toBe('provider');
      expect(err.providerCode).toBe('190');
      expect(err.fbtraceId).toBe('E190Trace123');
    });

    it('classifies code 131030 as RECIPIENT_ALLOWLIST / INVALID_RECIPIENT (non-retryable)', () => {
      const err = classifyMetaError(400, {
        error: {
          message: 'Recipient phone number not in allowed list',
          type: 'OAuthException',
          code: 131030,
          error_data: {
            messaging_product: 'whatsapp',
            details:
              'Recipient phone number not in allowed list: Add recipient phone number to recipient list and try again.',
          },
        },
      });

      expect(err.category).toBe('INVALID_RECIPIENT');
      expect(err.metaClassification).toBe('RECIPIENT_ALLOWLIST');
      expect(err.retryable).toBe(false);
      expect(err.providerCode).toBe('131030');
      expect(err.details).toContain('Add recipient phone number to recipient list');
    });

    it('classifies code 132000 as TEMPLATE_ERROR (parameter count mismatch, non-retryable)', () => {
      const err = classifyMetaError(400, {
        error: {
          message: '(#132000) Number of parameters does not match the expected number of params',
          type: 'OAuthException',
          code: 132000,
          error_data: {
            details: 'body: number of localizable_params (2) does not match expected (1)',
          },
        },
      });

      expect(err.category).toBe('INVALID_REQUEST');
      expect(err.metaClassification).toBe('TEMPLATE_ERROR');
      expect(err.retryable).toBe(false);
      expect(err.providerCode).toBe('132000');
      expect(err.details).toContain('number of localizable_params');
    });

    it('classifies code 132001 as TEMPLATE_ERROR (template not found / translation missing, non-retryable)', () => {
      const err = classifyMetaError(400, {
        error: {
          message: 'Template name does not exist in the translation',
          type: 'OAuthException',
          code: 132001,
        },
      });

      expect(err.category).toBe('INVALID_REQUEST');
      expect(err.metaClassification).toBe('TEMPLATE_ERROR');
      expect(err.retryable).toBe(false);
      expect(err.providerCode).toBe('132001');
    });

    it('classifies codes 132015 and 132016 as TEMPLATE_ERROR (paused or disabled, non-retryable)', () => {
      const err15 = classifyMetaError(400, {
        error: { code: 132015, message: 'Template is paused' },
      });
      expect(err15.category).toBe('INVALID_REQUEST');
      expect(err15.metaClassification).toBe('TEMPLATE_ERROR');
      expect(err15.retryable).toBe(false);

      const err16 = classifyMetaError(400, {
        error: { code: 132016, message: 'Template is disabled' },
      });
      expect(err16.category).toBe('INVALID_REQUEST');
      expect(err16.metaClassification).toBe('TEMPLATE_ERROR');
      expect(err16.retryable).toBe(false);
    });

    it('classifies codes 131026 and 133010 as RECIPIENT_INCAPABLE / INVALID_RECIPIENT (non-retryable)', () => {
      const err26 = classifyMetaError(400, {
        error: {
          message: 'Message undeliverable: Receiver is incapable of receiving this message',
          code: 131026,
        },
      });
      expect(err26.category).toBe('INVALID_RECIPIENT');
      expect(err26.metaClassification).toBe('RECIPIENT_INCAPABLE');
      expect(err26.retryable).toBe(false);

      const err10 = classifyMetaError(400, {
        error: {
          message: 'Phone number not registered on WhatsApp',
          code: 133010,
        },
      });
      expect(err10.category).toBe('INVALID_RECIPIENT');
      expect(err10.metaClassification).toBe('RECIPIENT_INCAPABLE');
      expect(err10.retryable).toBe(false);
    });

    it('classifies codes 130429, 80007, and 131056 as RATE_LIMITED (retryable)', () => {
      const errRate = classifyMetaError(400, {
        error: {
          message: 'Cloud API message request rate limit reached',
          code: 130429,
        },
      });
      expect(errRate.category).toBe('RATE_LIMITED');
      expect(errRate.metaClassification).toBe('RATE_LIMITED');
      expect(errRate.retryable).toBe(true);

      const err80007 = classifyMetaError(429, { error: { code: 80007 } });
      expect(err80007.category).toBe('RATE_LIMITED');
      expect(err80007.retryable).toBe(true);

      const errPair = classifyMetaError(400, { error: { code: 131056 } });
      expect(errPair.category).toBe('RATE_LIMITED');
      expect(errPair.retryable).toBe(true);
    });

    it('classifies code 131000 ("Something went wrong") as TRANSIENT_PROVIDER_ERROR (retryable)', () => {
      const err = classifyMetaError(500, {
        error: {
          message: 'Something went wrong: Message failed to send due to an unknown error',
          code: 131000,
        },
      });

      expect(err.category).toBe('PROVIDER_ERROR');
      expect(err.metaClassification).toBe('TRANSIENT_PROVIDER_ERROR');
      expect(err.retryable).toBe(true);
      expect(err.providerCode).toBe('131000');
    });

    it('classifies code 2 and 131016 as TRANSIENT_PROVIDER_ERROR (retryable)', () => {
      const err2 = classifyMetaError(500, {
        error: { code: 2, message: 'Temporary service error' },
      });
      expect(err2.category).toBe('PROVIDER_ERROR');
      expect(err2.metaClassification).toBe('TRANSIENT_PROVIDER_ERROR');
      expect(err2.retryable).toBe(true);

      const err16 = classifyMetaError(503, {
        error: { code: 131016, message: 'Service unavailable' },
      });
      expect(err16.category).toBe('PROVIDER_ERROR');
      expect(err16.metaClassification).toBe('TRANSIENT_PROVIDER_ERROR');
      expect(err16.retryable).toBe(true);
    });

    it('classifies code 100 and 131051 as non-retryable invalid request or content', () => {
      const err100 = classifyMetaError(400, { error: { code: 100, message: 'Invalid parameter' } });
      expect(err100.category).toBe('INVALID_REQUEST');
      expect(err100.metaClassification).toBe('INVALID_REQUEST');
      expect(err100.retryable).toBe(false);

      const err51 = classifyMetaError(400, {
        error: { code: 131051, message: 'Unsupported message type' },
      });
      expect(err51.category).toBe('UNSUPPORTED_CONTENT');
      expect(err51.metaClassification).toBe('INVALID_REQUEST');
      expect(err51.retryable).toBe(false);
    });

    it('falls back to HTTP status codes when error object is absent', () => {
      expect(classifyMetaError(401, null)).toMatchObject({
        category: 'AUTH_ERROR',
        metaClassification: 'AUTHENTICATION',
        retryable: false,
      });
      expect(classifyMetaError(429, null)).toMatchObject({
        category: 'RATE_LIMITED',
        metaClassification: 'RATE_LIMITED',
        retryable: true,
      });
      expect(classifyMetaError(503, null)).toMatchObject({
        category: 'PROVIDER_ERROR',
        metaClassification: 'TRANSIENT_PROVIDER_ERROR',
        retryable: true,
      });
      expect(classifyMetaError(400, null)).toMatchObject({
        category: 'INVALID_REQUEST',
        metaClassification: 'INVALID_REQUEST',
        retryable: false,
      });
    });
  });
});
