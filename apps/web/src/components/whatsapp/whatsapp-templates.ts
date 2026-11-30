import type { ChannelView } from '@/lib/api-client';
import type { ContactIdentityResponse, ContactResponse, TemplateResponse } from '@acc/contracts';

/** The WhatsApp channel's id in the channel catalogue, or '' when it is not there. */
export function findWhatsAppChannelId(
  channels: readonly Pick<ChannelView, 'id' | 'code'>[],
): string {
  return channels.find((c) => c.code === 'whatsapp')?.id ?? '';
}

/**
 * The templates the WhatsApp send form may offer: approved and on the WhatsApp
 * channel (QAF-018, #28). The list request already asks the API for exactly
 * these; this keeps any other template out of the form even if a response
 * contains one. With no known WhatsApp channel nothing is offered.
 */
export function approvedWhatsAppTemplates(
  templates: readonly TemplateResponse[],
  whatsappChannelId: string,
): TemplateResponse[] {
  if (!whatsappChannelId) return [];
  return templates.filter(
    (t) => t.approvalStatus === 'approved' && t.channelId === whatsappChannelId,
  );
}

/**
 * Extracts and orders template parameter variables from template body placeholders
 * (`{{1}}`, `{{name}}`) and declared variables.
 * Numeric indices are sorted in ascending numerical order, followed by named parameters.
 */
export function extractTemplateParameters(
  body: string,
  declaredVariables?: readonly string[],
): string[] {
  const paramSet = new Set<string>();

  if (declaredVariables) {
    for (const v of declaredVariables) {
      if (v && v.trim()) paramSet.add(v.trim());
    }
  }

  const matches = body.matchAll(/\{\{([a-zA-Z0-9_-]+)\}\}/g);
  for (const match of matches) {
    if (match[1] && match[1].trim()) {
      paramSet.add(match[1].trim());
    }
  }

  return Array.from(paramSet).sort((a, b) => {
    const numA = Number(a);
    const numB = Number(b);
    const isNumA = !Number.isNaN(numA);
    const isNumB = !Number.isNaN(numB);

    if (isNumA && isNumB) return numA - numB;
    if (isNumA) return -1;
    if (isNumB) return 1;
    return a.localeCompare(b);
  });
}

/**
 * Performs ordered template text interpolation. Placeholders with defined,
 * non-empty values are replaced; empty or missing values retain their placeholder.
 */
export function interpolateTemplateBody(body: string, variables: Record<string, string>): string {
  return body.replace(/\{\{([a-zA-Z0-9_-]+)\}\}/g, (match, key) => {
    const val = variables[key];
    return val !== undefined && val.trim() !== '' ? val : match;
  });
}

/**
 * Validates that all required template parameters have non-empty values.
 */
export function validateTemplateParameters(
  parameters: readonly string[],
  variables: Record<string, string>,
): { valid: boolean; missing: string[] } {
  const missing = parameters.filter((p) => {
    const val = variables[p];
    return val === undefined || val.trim() === '';
  });
  return { valid: missing.length === 0, missing };
}

/**
 * Formats a contact display name.
 */
export function formatContactDisplayName(contact: ContactResponse): string {
  const name = `${contact.firstName ?? ''} ${contact.lastName ?? ''}`.trim();
  return name || 'Unnamed Contact';
}

/**
 * Filters a workspace contact list by name, id, or metadata text.
 */
export function filterContactsForPicker(
  contacts: readonly ContactResponse[],
  query: string,
): ContactResponse[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...contacts];
  return contacts.filter((c) => {
    const fullName = `${c.firstName ?? ''} ${c.lastName ?? ''}`.toLowerCase();
    const idMatch = c.id.toLowerCase().includes(q);
    const nameMatch = fullName.includes(q);
    return nameMatch || idMatch;
  });
}

/**
 * Finds the preferred WhatsApp or phone address from a contact's identities list.
 */
export function resolveContactPhoneAddress(
  identities: readonly ContactIdentityResponse[],
  whatsappChannelId?: string,
): string | null {
  if (identities.length === 0) return null;

  // 1. WhatsApp channel match
  if (whatsappChannelId) {
    const wa = identities.find((i) => i.channelId === whatsappChannelId && i.status === 'active');
    if (wa) return wa.normalizedAddress || wa.rawAddress;
  }

  // 2. Primary active identity
  const primary = identities.find((i) => i.isPrimary && i.status === 'active');
  if (primary) return primary.normalizedAddress || primary.rawAddress;

  // 3. Any active identity
  const active = identities.find((i) => i.status === 'active');
  if (active) return active.normalizedAddress || active.rawAddress;

  // 4. Fallback to first
  const first = identities[0];
  return first ? first.normalizedAddress || first.rawAddress : null;
}

/** Client-side E.164 regex matching 7 to 15 digits starting with country code 1-9 (IR-01). */
export const CLIENT_E164_REGEX = /^\+[1-9]\d{6,14}$/;

/**
 * Validates international E.164 phone number syntax for client-side forms.
 * Enforces: leading '+', valid country code zone (1-9), and 7 to 15 digits.
 */
export function isValidE164Recipient(recipient: string): boolean {
  return CLIENT_E164_REGEX.test(recipient.trim());
}
