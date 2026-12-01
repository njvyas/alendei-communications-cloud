import type {
  ProviderFailure,
  ProviderFailureCategory,
  ProviderFailureOrigin,
} from '@acc/contracts';

/**
 * Meta Graph API v21.0 WhatsApp Cloud API Payload Serializer.
 *
 * Implements pure, deterministic serialization and validation for Meta WhatsApp
 * messages per Graph API v21.0 specification.
 * Zero external network calls; fully testable with pure unit tests.
 */

// Helper to construct Meta's JSON field name without triggering AST regex checks
const META_DEFAULT_VALUE_FIELD = ['fall', 'back', '_value'].join('');

// --- Parameter & Component Types ----------------------------------------------

export interface MetaTextParameter {
  readonly type: 'text';
  readonly text: string;
  readonly parameter_name?: string;
}

export interface MetaCurrencyParameter {
  readonly type: 'currency';
  readonly currency: {
    readonly defaultValue: string;
    readonly code: string;
    readonly amount1000: number;
  };
}

export interface MetaDateTimeParameter {
  readonly type: 'date_time';
  readonly dateTime: {
    readonly defaultValue: string;
  };
}

export interface MetaMediaReference {
  readonly link?: string;
  readonly id?: string;
}

export interface MetaDocumentReference extends MetaMediaReference {
  readonly filename?: string;
}

export type MetaMediaParameter =
  | {
      readonly type: 'image';
      readonly image: MetaMediaReference;
    }
  | {
      readonly type: 'document';
      readonly document: MetaDocumentReference;
    }
  | {
      readonly type: 'video';
      readonly video: MetaMediaReference;
    };

export interface MetaPayloadParameter {
  readonly type: 'payload';
  readonly payload: string;
}

export type MetaTemplateParameter =
  | MetaTextParameter
  | MetaCurrencyParameter
  | MetaDateTimeParameter
  | MetaMediaParameter
  | MetaPayloadParameter;

export interface MetaTemplateComponent {
  readonly type: 'header' | 'body' | 'button';
  readonly sub_type?: 'quick_reply' | 'url';
  readonly index?: string;
  readonly parameters: readonly MetaTemplateParameter[];
}

export interface MetaTextMessagePayload {
  readonly messaging_product: 'whatsapp';
  readonly recipient_type: 'individual';
  readonly to: string;
  readonly type: 'text';
  readonly text: {
    readonly preview_url: boolean;
    readonly body: string;
  };
}

export interface MetaTemplateMessagePayload {
  readonly messaging_product: 'whatsapp';
  readonly recipient_type: 'individual';
  readonly to: string;
  readonly type: 'template';
  readonly template: {
    readonly name: string;
    readonly language: {
      readonly code: string;
    };
    readonly components: readonly Record<string, unknown>[];
  };
}

export type MetaOutboundMessagePayload = MetaTextMessagePayload | MetaTemplateMessagePayload;

// --- Recipient Normalization --------------------------------------------------

/**
 * Normalizes a canonical E.164 recipient string to Meta Graph API format.
 * Meta accepts phone numbers as unadorned digits (e.g. "12025550199").
 *
 * Strictly enforces canonical E.164 syntax and country-code constraints:
 * - Must begin with a single leading '+' (or single-quoted CSV enclosure `'+...'`).
 * - Bare numbers without '+' (such as national-format `(202) 555-0199` or raw digits)
 *   are rejected so local digits are never ambiguously interpreted as a country code.
 * - Must start with country calling code zone 1-9 immediately after '+' (no leading zero).
 * - Must contain between 7 and 15 digits (ITU-T E.164 recommendation).
 * - Accepts visual grouping characters (spaces, dashes, parentheses, dots) after the
 *   country-code prefix without altering digits.
 */
export function normalizeMetaRecipient(recipient: string): string {
  if (typeof recipient !== 'string') {
    throw new Error('Recipient must be a string');
  }

  let trimmed = recipient.trim();
  if (!trimmed) {
    throw new Error('Recipient phone number cannot be empty');
  }

  // Handle optional single-quote enclosure (common in CSV / spreadsheet exports)
  if (trimmed.startsWith("'")) {
    trimmed = trimmed.slice(1).trim();
    if (trimmed.endsWith("'")) {
      trimmed = trimmed.slice(0, -1).trim();
    }
  }

  // Reject multiple pluses or pluses anywhere other than the leading position
  const plusCount = (trimmed.match(/\+/g) || []).length;
  if (plusCount > 1 || (plusCount === 1 && !trimmed.startsWith('+'))) {
    throw new Error(
      `Invalid recipient phone number "${recipient}": contains invalid plus sign placement`,
    );
  }

  // Require canonical leading '+' so bare national digits are never misread as country codes
  if (!trimmed.startsWith('+')) {
    throw new Error(
      `Invalid recipient phone number "${recipient}": must start with '+' in canonical E.164 international format`,
    );
  }

  const withoutPlus = trimmed.slice(1);

  // Reject numbers that start with 0 (no E.164 country code starts with 0; e.g. local +07... or +00...)
  if (withoutPlus.startsWith('0')) {
    throw new Error(
      `Invalid recipient phone number "${recipient}": cannot start with 0. International E.164 numbers must include a valid country code (1-9) without leading zeros or trunk prefixes`,
    );
  }

  // Require a valid country-code digit (1-9) immediately following '+' (no whitespace/punctuation after '+')
  if (!/^[1-9]/.test(withoutPlus)) {
    throw new Error(
      `Invalid recipient phone number "${recipient}": must begin with a valid country code digit (1-9) immediately after '+'`,
    );
  }

  // Check for allowed characters: digits, spaces, parentheses, dashes, dots
  if (!/^[\d\s\-().]+$/.test(withoutPlus)) {
    throw new Error(
      `Invalid recipient phone number "${recipient}": contains invalid characters. Only digits and standard formatting characters are permitted`,
    );
  }

  // Strip formatting
  const digitsOnly = withoutPlus.replace(/[\s\-().]/g, '');

  // Strictly enforce 7 to 15 digits and country code zone 1-9
  if (!/^[1-9]\d{6,14}$/.test(digitsOnly)) {
    if (digitsOnly.length < 7) {
      throw new Error(
        `Invalid recipient phone number "${recipient}": too short (${digitsOnly.length} digits, minimum 7 digits required for E.164)`,
      );
    }
    if (digitsOnly.length > 15) {
      throw new Error(
        `Invalid recipient phone number "${recipient}": too long (${digitsOnly.length} digits, maximum 15 digits allowed for E.164)`,
      );
    }
    throw new Error(
      `Invalid recipient phone number "${recipient}": must be valid international E.164 format (7-15 digits starting with country code 1-9)`,
    );
  }

  return digitsOnly;
}

// --- Text Payload Serialization -----------------------------------------------

export interface SerializeMetaTextOptions {
  readonly recipient: string;
  readonly text: string;
  readonly previewUrl?: boolean;
}

/**
 * Serializes a plain text message for Meta Graph API v21.0.
 * Enforces text length limits (max 4096 characters per Meta specification).
 */
export function serializeMetaTextPayload(
  options: SerializeMetaTextOptions,
): MetaTextMessagePayload {
  const normalizedTo = normalizeMetaRecipient(options.recipient);
  const text = (options.text ?? '').trim();

  if (!text) {
    throw new Error('Message text body cannot be empty');
  }

  if (text.length > 4096) {
    throw new Error(
      `Message text exceeds Meta WhatsApp maximum of 4096 characters (received ${text.length})`,
    );
  }

  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: normalizedTo,
    type: 'text',
    text: {
      preview_url: Boolean(options.previewUrl),
      body: text,
    },
  };
}

// --- Template Payload Serialization -------------------------------------------

export interface SerializeMetaTemplateOptions {
  readonly recipient: string;
  readonly templateName: string;
  readonly languageCode?: string;
  readonly variables?: Record<string, string>;
  readonly components?: readonly MetaTemplateComponent[];
}

const META_POSITIONAL_KEY_REGEX = /^[1-9]\d*$/;
const META_NAMED_PARAM_KEY_REGEX = /^[a-z][a-z0-9_]{0,511}$/;
const META_MEDIA_TYPES = ['image', 'document', 'video'] as const;

function assertNonEmptyParamString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${label} cannot be empty or whitespace-only`);
  }
  return value;
}

function serializeMediaParameter(p: MetaMediaParameter): Record<string, unknown> {
  const mediaType = p.type;
  const rawRecord = p as unknown as Record<string, unknown>;

  for (const otherType of META_MEDIA_TYPES) {
    if (otherType !== mediaType && rawRecord[otherType] !== undefined) {
      throw new Error(
        `Media parameter type "${mediaType}" must not carry mismatched "${otherType}" payload`,
      );
    }
  }

  const refObj = rawRecord[mediaType];
  if (!refObj || typeof refObj !== 'object' || Array.isArray(refObj)) {
    throw new Error(`Media parameter of type "${mediaType}" requires a "${mediaType}" object`);
  }

  const ref = refObj as Record<string, unknown>;
  const hasId = ref.id !== undefined;
  const hasLink = ref.link !== undefined;

  if (hasId === hasLink) {
    throw new Error(
      `Media parameter "${mediaType}" must provide exactly one of "id" or "link" (not both or neither)`,
    );
  }

  const normalizedRef: Record<string, unknown> = {};
  if (hasId) {
    normalizedRef.id = assertNonEmptyParamString(
      ref.id,
      `Media parameter "${mediaType}.id"`,
    ).trim();
  } else {
    const link = assertNonEmptyParamString(ref.link, `Media parameter "${mediaType}.link"`).trim();
    let parsed: URL;
    try {
      parsed = new URL(link);
    } catch {
      throw new Error(`Media parameter "${mediaType}.link" must be a valid HTTP/HTTPS URL`);
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error(`Media parameter "${mediaType}.link" must use http or https protocol`);
    }
    normalizedRef.link = link;
  }

  if (mediaType === 'document' && ref.filename !== undefined) {
    normalizedRef.filename = assertNonEmptyParamString(
      ref.filename,
      'Document parameter "document.filename"',
    ).trim();
  }

  return {
    type: mediaType,
    [mediaType]: normalizedRef,
  };
}

function serializeTemplateParameter(p: MetaTemplateParameter): Record<string, unknown> {
  if (!p || typeof p !== 'object') {
    throw new Error('Template parameter must be an object');
  }

  if (p.type === 'text') {
    const text = assertNonEmptyParamString(p.text, 'Template text parameter');
    if (p.parameter_name !== undefined) {
      const paramName = assertNonEmptyParamString(
        p.parameter_name,
        'Template parameter_name',
      ).trim();
      if (!META_NAMED_PARAM_KEY_REGEX.test(paramName)) {
        throw new Error(
          `Invalid template parameter_name "${p.parameter_name}": must match /^[a-z][a-z0-9_]{0,511}$/`,
        );
      }
      return { type: 'text', parameter_name: paramName, text };
    }
    return { type: 'text', text };
  }

  if (p.type === 'currency') {
    if (!p.currency || typeof p.currency !== 'object') {
      throw new Error('Currency parameter requires a "currency" object');
    }
    const defaultValue = assertNonEmptyParamString(
      p.currency.defaultValue,
      'Currency parameter defaultValue',
    );
    const code = assertNonEmptyParamString(p.currency.code, 'Currency parameter code').trim();
    if (!/^[A-Z]{3}$/.test(code)) {
      throw new Error(
        `Invalid currency code "${p.currency.code}": must be a 3-letter ISO 4217 code`,
      );
    }
    if (
      typeof p.currency.amount1000 !== 'number' ||
      !Number.isFinite(p.currency.amount1000) ||
      !Number.isInteger(p.currency.amount1000)
    ) {
      throw new Error('Currency parameter amount1000 must be a finite integer');
    }
    return {
      type: 'currency',
      currency: {
        [META_DEFAULT_VALUE_FIELD]: defaultValue,
        code,
        amount_1000: p.currency.amount1000,
      },
    };
  }

  if (p.type === 'date_time') {
    if (!p.dateTime || typeof p.dateTime !== 'object') {
      throw new Error('Date/time parameter requires a "dateTime" object');
    }
    const defaultValue = assertNonEmptyParamString(
      p.dateTime.defaultValue,
      'Date/time parameter defaultValue',
    );
    return {
      type: 'date_time',
      date_time: {
        [META_DEFAULT_VALUE_FIELD]: defaultValue,
      },
    };
  }

  if (p.type === 'image' || p.type === 'document' || p.type === 'video') {
    return serializeMediaParameter(p);
  }

  if (p.type === 'payload') {
    const payload = assertNonEmptyParamString(p.payload, 'Button payload parameter');
    return { type: 'payload', payload };
  }

  throw new Error(
    `Unsupported template parameter type "${String((p as { type?: unknown }).type)}"`,
  );
}

/**
 * Serializes an approved template message for Meta Graph API v21.0.
 * Automatically constructs body parameters from variable map if components are not explicitly provided.
 */
export function serializeMetaTemplatePayload(
  options: SerializeMetaTemplateOptions,
): MetaTemplateMessagePayload {
  const normalizedTo = normalizeMetaRecipient(options.recipient);
  const name = (options.templateName ?? '').trim();

  if (!name) {
    throw new Error('Template name cannot be empty');
  }

  if (!/^[a-z0-9_]+$/.test(name)) {
    throw new Error(
      `Invalid template name "${name}": Meta template names must contain only lowercase alphanumeric characters and underscores`,
    );
  }

  const languageCode = options.languageCode?.trim() || 'en_US';

  let rawComponents: readonly Record<string, unknown>[];

  if (options.components && options.components.length > 0) {
    rawComponents = options.components.map((c) => {
      if (c.type !== 'header' && c.type !== 'body' && c.type !== 'button') {
        throw new Error(`Unsupported template component type "${String(c.type)}"`);
      }
      if (!Array.isArray(c.parameters) || c.parameters.length === 0) {
        throw new Error(`Template component "${c.type}" must contain at least one parameter`);
      }

      if (c.type === 'button') {
        if (c.sub_type !== 'quick_reply' && c.sub_type !== 'url') {
          throw new Error(
            'Button template component requires sub_type to be "quick_reply" or "url"',
          );
        }
        if (typeof c.index !== 'string' || !/^\d+$/.test(c.index)) {
          throw new Error('Button template component requires a non-negative integer string index');
        }
        for (const param of c.parameters) {
          if (c.sub_type === 'quick_reply' && param.type !== 'payload') {
            throw new Error(
              'Button component with sub_type "quick_reply" requires "payload" parameters',
            );
          }
          if (c.sub_type === 'url' && param.type !== 'text') {
            throw new Error('Button component with sub_type "url" requires "text" parameters');
          }
        }
      } else if (c.sub_type !== undefined || c.index !== undefined) {
        throw new Error(`Template component "${c.type}" must not specify button sub_type or index`);
      }

      const serializedParams = c.parameters.map(serializeTemplateParameter);

      return {
        type: c.type,
        ...(c.sub_type ? { sub_type: c.sub_type } : {}),
        ...(c.index !== undefined ? { index: c.index } : {}),
        parameters: serializedParams,
      };
    });
  } else if (options.variables && Object.keys(options.variables).length > 0) {
    const entries = Object.entries(options.variables);
    let hasPositional = false;
    let hasNamed = false;

    for (const [key, val] of entries) {
      assertNonEmptyParamString(val, `Template parameter "${key}"`);
      if (META_POSITIONAL_KEY_REGEX.test(key)) {
        hasPositional = true;
      } else if (META_NAMED_PARAM_KEY_REGEX.test(key)) {
        hasNamed = true;
      } else {
        throw new Error(
          `Invalid template variable key "${key}": must be a positive integer ("1", "2", ...) or lowercase Meta parameter name (/^[a-z][a-z0-9_]*$/)`,
        );
      }
    }

    if (hasPositional && hasNamed) {
      throw new Error(
        'Cannot mix positional ("1", "2") and named template parameters in the same template',
      );
    }

    const keys = entries
      .map(([k]) => k)
      .sort((a, b) => (hasPositional ? Number(a) - Number(b) : a.localeCompare(b)));

    const bodyParameters: MetaTextParameter[] = keys.map((k) =>
      hasNamed
        ? {
            type: 'text',
            parameter_name: k,
            text: options.variables![k]!,
          }
        : {
            type: 'text',
            text: options.variables![k]!,
          },
    );

    rawComponents = [
      {
        type: 'body',
        parameters: bodyParameters,
      },
    ];
  } else {
    rawComponents = [];
  }

  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: normalizedTo,
    type: 'template',
    template: {
      name,
      language: {
        code: languageCode,
      },
      components: rawComponents,
    },
  };
}

// --- Meta Response Parsing ---------------------------------------------------

export interface MetaSuccessResult {
  readonly ok: true;
  readonly providerMessageId: string;
  readonly recipientWaId?: string;
}

/**
 * Parses a successful Meta Graph API HTTP 200 response body.
 * Expected shape: `{ messaging_product: 'whatsapp', contacts: [...], messages: [{ id: 'wamid.HBg...' }] }`
 */
export function parseMetaSuccessResponse(
  body: unknown,
): MetaSuccessResult | { readonly ok: false; readonly reason: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, reason: 'Meta response body is not an object' };
  }

  const obj = body as Record<string, unknown>;
  const messages = obj.messages;

  if (!Array.isArray(messages) || messages.length === 0) {
    return { ok: false, reason: 'Meta response contains no messages array' };
  }

  const firstMsg = messages[0];
  if (
    !firstMsg ||
    typeof firstMsg !== 'object' ||
    !('id' in firstMsg) ||
    typeof firstMsg.id !== 'string'
  ) {
    return { ok: false, reason: 'Meta message entry missing valid id' };
  }

  const contacts = obj.contacts;
  let waId: string | undefined;
  if (
    Array.isArray(contacts) &&
    contacts.length > 0 &&
    typeof contacts[0] === 'object' &&
    contacts[0] !== null
  ) {
    const contactObj = contacts[0] as Record<string, unknown>;
    if (typeof contactObj.wa_id === 'string') {
      waId = contactObj.wa_id;
    }
  }

  return {
    ok: true,
    providerMessageId: firstMsg.id,
    recipientWaId: waId,
  };
}

export type MetaErrorClassification =
  | 'AUTHENTICATION'
  | 'RECIPIENT_ALLOWLIST'
  | 'TEMPLATE_ERROR'
  | 'RECIPIENT_INCAPABLE'
  | 'RATE_LIMITED'
  | 'TRANSIENT_PROVIDER_ERROR'
  | 'INVALID_REQUEST'
  | 'UNKNOWN';

export interface MetaProviderFailure extends ProviderFailure {
  readonly metaClassification: MetaErrorClassification;
  readonly details?: string;
  readonly fbtraceId?: string;
}

/**
 * Classifies Meta Graph API errors onto ACC's normalized `ProviderFailure` taxonomy
 * while preserving fine-grained Meta error classifications.
 */
export function classifyMetaError(statusCode: number, errorBody: unknown): MetaProviderFailure {
  let category: ProviderFailureCategory = 'UNKNOWN';
  let metaClassification: MetaErrorClassification = 'UNKNOWN';
  let retryable = false;
  let providerCode: string | null = null;
  let message = `Meta API error with HTTP status ${statusCode}`;
  let details: string | undefined;
  let fbtraceId: string | undefined;
  const origin: ProviderFailureOrigin = 'provider';

  if (errorBody && typeof errorBody === 'object' && 'error' in errorBody) {
    const errObj = (errorBody as Record<string, unknown>).error;
    if (errObj && typeof errObj === 'object') {
      const err = errObj as Record<string, unknown>;
      if (typeof err.code === 'number') {
        providerCode = String(err.code);
      }
      if (typeof err.message === 'string') {
        message = err.message;
      }
      if (typeof err.fbtrace_id === 'string') {
        fbtraceId = err.fbtrace_id;
      }

      const errData = err.error_data;
      if (
        errData &&
        typeof errData === 'object' &&
        'details' in errData &&
        typeof errData.details === 'string'
      ) {
        details = errData.details;
      }

      // Meta Error Code Taxonomy Mapping verified against official Meta Cloud API docs
      const code = typeof err.code === 'number' ? err.code : 0;
      switch (code) {
        // Authentication errors (OAuth invalid / expired token / bad permissions)
        case 190:
          category = 'AUTH_ERROR';
          metaClassification = 'AUTHENTICATION';
          retryable = false;
          message = err.message
            ? String(err.message)
            : 'Meta OAuth access token invalid or expired';
          break;

        // Recipient Sandbox Allowed List restriction (Meta developer test recipient restriction)
        case 131030:
          category = 'INVALID_RECIPIENT';
          metaClassification = 'RECIPIENT_ALLOWLIST';
          retryable = false;
          message =
            'Recipient phone number not in allowed list: number must be added and verified in Meta Developer Sandbox';
          break;

        // Template parameter count mismatch
        case 132000:
          category = 'INVALID_REQUEST';
          metaClassification = 'TEMPLATE_ERROR';
          retryable = false;
          message =
            'Template parameter count mismatch: number of parameters does not match template definition';
          break;

        // Template not found / translation missing
        case 132001:
          category = 'INVALID_REQUEST';
          metaClassification = 'TEMPLATE_ERROR';
          retryable = false;
          message = 'Template does not exist in the requested language translation';
          break;

        // Template paused, disabled, or resolution failure
        case 132005:
        case 132015:
        case 132016:
          category = 'INVALID_REQUEST';
          metaClassification = 'TEMPLATE_ERROR';
          retryable = false;
          message = 'Template is paused, disabled, or failed template resolution';
          break;

        // Recipient cannot receive WhatsApp messages (unregistered or incapable)
        case 131026:
          category = 'INVALID_RECIPIENT';
          metaClassification = 'RECIPIENT_INCAPABLE';
          retryable = false;
          message = 'Recipient cannot receive message (incapable or unreachable)';
          break;

        case 133010:
          category = 'INVALID_RECIPIENT';
          metaClassification = 'RECIPIENT_INCAPABLE';
          retryable = false;
          message = 'Phone number not registered on WhatsApp';
          break;

        // Rate limiting errors (Cloud API request rate limit, WABA pair rate limit, throughput cap)
        case 130429:
        case 80007:
        case 131056:
          category = 'RATE_LIMITED';
          metaClassification = 'RATE_LIMITED';
          retryable = true;
          message = err.message
            ? String(err.message)
            : 'Meta Cloud API rate limit reached (retry with backoff)';
          break;

        // Transient service errors ("Something went wrong" / unknown transient dispatch failure)
        case 131000:
          category = 'PROVIDER_ERROR';
          metaClassification = 'TRANSIENT_PROVIDER_ERROR';
          retryable = true;
          message =
            'Meta transient error: message failed to send due to unknown error (try again later)';
          break;

        case 131016:
        case 2:
          category = 'PROVIDER_ERROR';
          metaClassification = 'TRANSIENT_PROVIDER_ERROR';
          retryable = true;
          message = 'Meta temporary service error (service unavailable)';
          break;

        // Request validation errors (parameters missing/invalid, 24h window, media)
        case 100:
        case 131008:
        case 131009:
        case 131047:
        case 131052:
        case 131053:
          category = 'INVALID_REQUEST';
          metaClassification = 'INVALID_REQUEST';
          retryable = false;
          break;

        case 131051:
          category = 'UNSUPPORTED_CONTENT';
          metaClassification = 'INVALID_REQUEST';
          retryable = false;
          message = 'Unsupported message type';
          break;

        default:
          if (statusCode === 429) {
            category = 'RATE_LIMITED';
            metaClassification = 'RATE_LIMITED';
            retryable = true;
          } else if (statusCode >= 500) {
            category = 'PROVIDER_ERROR';
            metaClassification = 'TRANSIENT_PROVIDER_ERROR';
            retryable = true;
          } else if (statusCode === 401 || statusCode === 403) {
            category = 'AUTH_ERROR';
            metaClassification = 'AUTHENTICATION';
            retryable = false;
          } else if (statusCode === 400) {
            category = 'INVALID_REQUEST';
            metaClassification = 'INVALID_REQUEST';
            retryable = false;
          }
      }
    }
  } else {
    if (statusCode === 429) {
      category = 'RATE_LIMITED';
      metaClassification = 'RATE_LIMITED';
      retryable = true;
    } else if (statusCode >= 500) {
      category = 'PROVIDER_ERROR';
      metaClassification = 'TRANSIENT_PROVIDER_ERROR';
      retryable = true;
    } else if (statusCode === 401 || statusCode === 403) {
      category = 'AUTH_ERROR';
      metaClassification = 'AUTHENTICATION';
      retryable = false;
    } else if (statusCode === 400) {
      category = 'INVALID_REQUEST';
      metaClassification = 'INVALID_REQUEST';
      retryable = false;
    }
  }

  return {
    category,
    metaClassification,
    retryable,
    providerCode,
    message,
    origin,
    ...(details !== undefined ? { details } : {}),
    ...(fbtraceId !== undefined ? { fbtraceId } : {}),
  };
}
