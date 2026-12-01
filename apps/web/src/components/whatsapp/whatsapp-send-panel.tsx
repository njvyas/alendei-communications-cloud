'use client';

import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  ApiError,
  channelsApi,
  contactsApi,
  messagesApi,
  templatesApi,
  workspacesApi,
} from '@/lib/api-client';
import { humanizeApiError } from '@/lib/error-mapping';
import { toast } from '@/lib/toast';
import { useCanReadContacts, useCanSendMessages, useSession } from '@/lib/session-store';
import { CONTACTS_SORT, resolveActiveWorkspaceId } from '@/components/contacts/workspace-selection';
import {
  approvedWhatsAppTemplates,
  extractTemplateParameters,
  filterContactsForPicker,
  findWhatsAppChannelId,
  formatContactDisplayName,
  interpolateTemplateBody,
  resolveContactPhoneAddress,
  validateTemplateParameters,
} from './whatsapp-templates';
import { NOT_AVAILABLE_IN_RELEASE, isMessagingDisabledInRelease } from '@/lib/release';
import type { ContactResponse } from '@acc/contracts';

interface WhatsAppSendPanelProps {
  onMessageDispatched: (messageId: string) => void;
  activeMessageId?: string | null;
}

export function WhatsAppSendPanel({
  onMessageDispatched,
  activeMessageId: _activeMessageId,
}: WhatsAppSendPanelProps) {
  const canSendMessages = useCanSendMessages();
  const canReadContacts = useCanReadContacts();
  const selectedOrganizationId = useSession((state) => state.selectedOrganizationId);

  // State
  const [workspaceId, setWorkspaceId] = useState('');
  const [recipient, setRecipient] = useState('+12025550199');
  const [contactSearchQuery, setContactSearchQuery] = useState('');
  const [selectedContact, setSelectedContact] = useState<ContactResponse | null>(null);
  const [isResolvingContact, setIsResolvingContact] = useState(false);
  const [isContactDropdownOpen, setIsContactDropdownOpen] = useState(false);

  const contactLookupSeqRef = useRef(0);
  const contactLookupAbortRef = useRef<AbortController | null>(null);

  const [sendMode, setSendMode] = useState<'template' | 'custom'>('template');
  const [selectedTemplateId, setSelectedTemplateId] = useState('');
  const [templateVariables, setTemplateVariables] = useState<Record<string, string>>({});
  const [customText, setCustomText] = useState('Hello from Alendei Communications Cloud!');
  const [idempotencyKey, setIdempotencyKey] = useState<string>(() => crypto.randomUUID());
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [manualMessageId, setManualMessageId] = useState('');

  // State adjustment during render when the organization changes (React recommended
  // pattern, as in MessageListCard and the contacts page): no render under the new
  // organization may use the previous organization's workspace, template or variables.
  const [prevOrganizationId, setPrevOrganizationId] = useState(selectedOrganizationId);
  const organizationChanged = selectedOrganizationId !== prevOrganizationId;
  if (organizationChanged) {
    setPrevOrganizationId(selectedOrganizationId);
    setWorkspaceId('');
    setSelectedContact(null);
    setContactSearchQuery('');
    setIsContactDropdownOpen(false);
    setIsResolvingContact(false);
    setSelectedTemplateId('');
    setTemplateVariables({});
    setErrorMessage(null);
  }
  const effectiveWorkspaceId = organizationChanged ? '' : workspaceId;
  const effectiveSelectedContact = organizationChanged ? null : selectedContact;
  const effectiveTemplateId = organizationChanged ? '' : selectedTemplateId;
  const effectiveVariables = organizationChanged ? {} : templateVariables;

  // Workspaces of the active organization only
  const { data: workspacesData, isLoading: isWorkspacesLoading } = useQuery({
    queryKey: ['workspaces', 'list', selectedOrganizationId, { limit: 50 }],
    queryFn: ({ signal }) => workspacesApi.list({ limit: 50 }, signal),
    enabled: Boolean(selectedOrganizationId),
  });

  const workspaces = workspacesData?.data ?? [];
  const activeWorkspaceId = resolveActiveWorkspaceId(effectiveWorkspaceId, workspaces);

  const activeContextRef = useRef({
    orgId: selectedOrganizationId,
    workspaceId: activeWorkspaceId,
    selectedContactId: effectiveSelectedContact?.id ?? null,
  });
  activeContextRef.current = {
    orgId: selectedOrganizationId,
    workspaceId: activeWorkspaceId,
    selectedContactId: effectiveSelectedContact?.id ?? null,
  };

  // Abort any in-flight contact identity resolution when org/workspace changes or on unmount.
  useEffect(() => {
    contactLookupSeqRef.current += 1;
    contactLookupAbortRef.current?.abort();
    contactLookupAbortRef.current = null;
    setIsResolvingContact(false);
    return () => {
      contactLookupAbortRef.current?.abort();
    };
  }, [selectedOrganizationId, activeWorkspaceId]);

  // Channel catalogue (same organization-scoped query as the messages and suppressions pages)
  const { data: channelsData, isLoading: isChannelsLoading } = useQuery({
    queryKey: ['channels', 'list', selectedOrganizationId],
    queryFn: ({ signal }) => channelsApi.list({ limit: 50, tenantScoped: true }, signal),
    enabled: Boolean(selectedOrganizationId),
  });
  const whatsappChannelId = findWhatsAppChannelId(channelsData?.data ?? []);

  // Contacts of the active workspace for contact picker (Task A.1 / F1)
  const {
    data: contactsData,
    isLoading: isContactsLoading,
    isError: isContactsError,
    error: contactsError,
    refetch: refetchContacts,
  } = useQuery({
    queryKey: [
      'contacts',
      'list',
      selectedOrganizationId,
      activeWorkspaceId,
      { limit: 50, sort: CONTACTS_SORT },
    ],
    queryFn: ({ signal }) =>
      contactsApi.list(activeWorkspaceId, { limit: 50, sort: CONTACTS_SORT }, signal),
    enabled: Boolean(selectedOrganizationId && activeWorkspaceId && canReadContacts),
  });
  const workspaceContacts = contactsData?.data ?? [];
  const filteredContacts = filterContactsForPicker(workspaceContacts, contactSearchQuery);

  // Approved WhatsApp templates only (QAF-018, #28); requested once the channel is known
  const { data: templatesData, isLoading: isTemplatesLoading } = useQuery({
    queryKey: [
      'templates',
      'list',
      selectedOrganizationId,
      { channelId: whatsappChannelId, approvalStatus: 'approved' },
    ],
    queryFn: ({ signal }) =>
      templatesApi.list(
        { channelId: whatsappChannelId, approvalStatus: 'approved', limit: 50 },
        signal,
      ),
    enabled: Boolean(selectedOrganizationId && whatsappChannelId),
  });

  const approvedTemplates = approvedWhatsAppTemplates(templatesData?.data ?? [], whatsappChannelId);
  const activeTemplate =
    approvedTemplates.find((t) => t.id === effectiveTemplateId) ?? approvedTemplates[0];

  // Template-mode states, in order: loading → channel unavailable → none approved → selector.
  const isLoadingTemplates = isChannelsLoading || isTemplatesLoading;
  const isWhatsAppChannelMissing =
    Boolean(selectedOrganizationId) && !isChannelsLoading && !whatsappChannelId;

  // Task A.2: Dynamic parameter extraction and live interpolation
  const templateParameters = activeTemplate
    ? extractTemplateParameters(activeTemplate.body, activeTemplate.variables)
    : [];
  const interpolatedPreviewText = activeTemplate
    ? interpolateTemplateBody(activeTemplate.body, effectiveVariables)
    : '';

  const handleTemplateChange = (tplId: string) => {
    setSelectedTemplateId(tplId);
    setTemplateVariables({});
  };

  const handleVariableChange = (variableName: string, value: string) => {
    setTemplateVariables((prev) => ({ ...prev, [variableName]: value }));
  };

  const handleSelectContact = async (contact: ContactResponse) => {
    contactLookupAbortRef.current?.abort();
    const controller = new AbortController();
    contactLookupAbortRef.current = controller;

    const lookupSeq = ++contactLookupSeqRef.current;
    const requestOrgId = selectedOrganizationId;
    const requestWorkspaceId = activeWorkspaceId;

    setSelectedContact(contact);
    activeContextRef.current = {
      orgId: requestOrgId,
      workspaceId: requestWorkspaceId,
      selectedContactId: contact.id,
    };
    setIsContactDropdownOpen(false);
    setIsResolvingContact(true);

    const isStale = () =>
      controller.signal.aborted ||
      lookupSeq !== contactLookupSeqRef.current ||
      activeContextRef.current.orgId !== requestOrgId ||
      activeContextRef.current.workspaceId !== requestWorkspaceId ||
      activeContextRef.current.selectedContactId !== contact.id;

    try {
      const res = await contactsApi.listIdentities(contact.id, controller.signal);
      if (isStale()) return;

      const phone = resolveContactPhoneAddress(res.data ?? [], whatsappChannelId);
      if (phone) {
        setRecipient(phone);
        toast.success(
          'Contact Selected',
          `Populated ${phone} for ${formatContactDisplayName(contact)}`,
        );
      } else {
        toast.error(
          'No Phone Identity',
          'Selected contact does not have an active phone address registered.',
        );
      }
    } catch {
      if (isStale()) return;
      toast.error(
        'Identity Lookup Error',
        'Failed to retrieve identities for the selected contact.',
      );
    } finally {
      if (lookupSeq === contactLookupSeqRef.current) {
        setIsResolvingContact(false);
      }
    }
  };

  const handleClearContact = () => {
    contactLookupSeqRef.current += 1;
    contactLookupAbortRef.current?.abort();
    contactLookupAbortRef.current = null;
    setIsResolvingContact(false);
    setSelectedContact(null);
  };

  const handleRegenerateKey = () => {
    setIdempotencyKey(crypto.randomUUID());
  };

  const handleSubmit = async (e: React.FormEvent) => {
    if (isMessagingDisabledInRelease()) {
      e.preventDefault();
      return;
    }
    e.preventDefault();
    setErrorMessage(null);

    const trimmedRecipient = recipient.trim();
    if (!trimmedRecipient) {
      setErrorMessage('Recipient phone number is required.');
      return;
    }

    if (!/^\+[1-9]\d{6,14}$/.test(trimmedRecipient)) {
      setErrorMessage(
        'Recipient phone number must be in valid E.164 international format (e.g. +12025550199).',
      );
      return;
    }

    let payload: Record<string, unknown>;
    let targetTemplateId: string | undefined;

    if (sendMode === 'template') {
      if (!activeTemplate) {
        setErrorMessage('An approved template is required for template dispatch.');
        return;
      }

      // Task A.2: Required parameter validation
      const validation = validateTemplateParameters(templateParameters, effectiveVariables);
      if (!validation.valid) {
        setErrorMessage(
          `Please provide values for required template parameters: {{${validation.missing.join('}}, {{')}}}.`,
        );
        return;
      }

      targetTemplateId = activeTemplate.id;
      payload = {
        templateId: activeTemplate.id,
        templateName: activeTemplate.name,
        variables: effectiveVariables,
      };
    } else {
      const trimmedCustom = customText.trim();
      if (!trimmedCustom) {
        setErrorMessage('Custom text content cannot be empty.');
        return;
      }
      payload = {
        text: trimmedCustom,
      };
    }

    setIsSubmitting(true);
    try {
      const res = await messagesApi.send(
        {
          channelCode: 'whatsapp',
          recipient: trimmedRecipient,
          workspaceId: activeWorkspaceId || undefined,
          templateId: targetTemplateId,
          payload,
        },
        idempotencyKey,
      );

      // Successfully queued message!
      onMessageDispatched(res.data.id);
      toast.success(
        'Message Queued',
        `WhatsApp message accepted for dispatch to ${trimmedRecipient}.`,
      );
    } catch (err) {
      const humanized = humanizeApiError(err, 'Failed to dispatch message');
      setErrorMessage(
        err instanceof ApiError && err.code && !humanized.message.includes(err.code)
          ? `${humanized.message} (${err.code})`
          : humanized.message,
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleManualLookup = (e: React.FormEvent) => {
    e.preventDefault();
    if (manualMessageId.trim()) {
      onMessageDispatched(manualMessageId.trim());
      setManualMessageId('');
    }
  };

  return (
    <div className="space-y-6">
      {/* Send Form Card */}
      <div className="rounded-xl border border-[var(--color-border-subtle)] bg-[var(--color-surface)] p-6 shadow-xs">
        <div className="border-b border-[var(--color-border-subtle)] pb-4">
          <h2 className="text-sm font-semibold text-[var(--color-ink)]">
            Dispatch WhatsApp Test Message
          </h2>
          <p className="mt-1 text-xs text-[var(--color-ink-muted)]">
            Asynchronously enqueue a WhatsApp message through the simulator pipeline to observe
            orchestrator dispatch, fencing, and fallback
          </p>
        </div>

        <form onSubmit={handleSubmit} className="mt-4 space-y-4">
          {errorMessage && (
            <div
              className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-400"
              role="alert"
            >
              {errorMessage}
            </div>
          )}

          {/* Workspace selection */}
          <div>
            <label
              htmlFor="send-workspace"
              className="block text-xs font-medium text-[var(--color-ink-muted)]"
            >
              Sending Workspace
            </label>
            <select
              id="send-workspace"
              value={activeWorkspaceId}
              onChange={(e) => {
                contactLookupSeqRef.current += 1;
                contactLookupAbortRef.current?.abort();
                contactLookupAbortRef.current = null;
                setIsResolvingContact(false);
                setWorkspaceId(e.target.value);
                setSelectedContact(null);
              }}
              disabled={isWorkspacesLoading || isSubmitting}
              className="mt-1 w-full rounded-md border border-[var(--color-border-subtle)] bg-[var(--color-surface-raised)] px-3 py-2 text-xs text-[var(--color-ink)]"
            >
              {workspaces.map((ws) => (
                <option key={ws.id} value={ws.id}>
                  {ws.name} ({ws.id.slice(0, 8)}…)
                </option>
              ))}
            </select>
          </div>

          {/* Recipient and Searchable Contact Picker (Task A.1) */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <label
                htmlFor="send-recipient"
                className="block text-xs font-medium text-[var(--color-ink-muted)]"
              >
                Recipient Phone Number (E.164)
              </label>
              {effectiveSelectedContact && (
                <button
                  type="button"
                  onClick={handleClearContact}
                  className="text-[11px] text-emerald-400 hover:underline"
                >
                  Clear Selected Contact
                </button>
              )}
            </div>

            {effectiveSelectedContact && (
              <div
                className="flex items-center justify-between rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 text-xs text-emerald-400"
                data-testid="selected-contact-badge"
              >
                <span>
                  Linked to contact:{' '}
                  <strong>{formatContactDisplayName(effectiveSelectedContact)}</strong> (
                  {effectiveSelectedContact.id.slice(0, 8)}…)
                </span>
                {isResolvingContact && (
                  <span className="text-[10px] text-emerald-300">Resolving address…</span>
                )}
              </div>
            )}

            <div className="relative">
              <input
                id="send-recipient"
                type="tel"
                value={recipient}
                onChange={(e) => setRecipient(e.target.value)}
                disabled={isSubmitting}
                placeholder="+12025550199"
                className="w-full rounded-md border border-[var(--color-border-subtle)] bg-[var(--color-surface-raised)] px-3 py-2 font-mono text-xs text-[var(--color-ink)]"
                required
              />
            </div>

            {/* Contact Quick Picker */}
            <div className="rounded-md border border-[var(--color-border-subtle)] bg-[var(--color-surface-raised)] p-2.5">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-medium text-[var(--color-ink-muted)]">
                  Pick from Workspace Contacts
                </span>
                {canReadContacts ? (
                  <button
                    type="button"
                    onClick={() => setIsContactDropdownOpen(!isContactDropdownOpen)}
                    disabled={!activeWorkspaceId || isContactsLoading}
                    className="text-[11px] text-emerald-400 hover:underline disabled:opacity-50"
                  >
                    {isContactDropdownOpen ? 'Hide Contacts' : 'Search Contacts…'}
                  </button>
                ) : (
                  <span
                    className="text-[11px] text-[var(--color-ink-muted)]"
                    data-testid="contacts-permission-notice"
                  >
                    Requires contacts.read permission
                  </span>
                )}
              </div>

              {canReadContacts && isContactDropdownOpen && (
                <div className="mt-2 space-y-2 border-t border-[var(--color-border-subtle)] pt-2">
                  <input
                    type="text"
                    id="contact-search-input"
                    aria-label="Search contacts by name or ID"
                    value={contactSearchQuery}
                    onChange={(e) => setContactSearchQuery(e.target.value)}
                    placeholder="Search contacts by name or ID…"
                    className="w-full rounded border border-[var(--color-border-subtle)] bg-[var(--color-surface)] px-2.5 py-1 text-xs text-[var(--color-ink)]"
                  />
                  <div className="max-h-36 overflow-y-auto space-y-1">
                    {isContactsLoading ? (
                      <p
                        className="p-2 text-center text-xs text-[var(--color-ink-muted)]"
                        role="status"
                      >
                        Loading workspace contacts…
                      </p>
                    ) : isContactsError ? (
                      <div
                        role="alert"
                        data-testid="contacts-fetch-error"
                        className="rounded border border-rose-500/30 bg-rose-500/10 p-2 text-xs text-rose-400 flex items-center justify-between gap-2"
                      >
                        <span>
                          {
                            humanizeApiError(contactsError, 'Failed to load workspace contacts')
                              .message
                          }
                        </span>
                        <button
                          type="button"
                          onClick={() => void refetchContacts()}
                          className="shrink-0 font-medium underline hover:text-rose-300"
                        >
                          Retry
                        </button>
                      </div>
                    ) : filteredContacts.length === 0 ? (
                      <p className="p-2 text-center text-xs text-[var(--color-ink-muted)]">
                        {contactSearchQuery ? 'No matching contacts.' : 'No contacts in workspace.'}
                      </p>
                    ) : (
                      filteredContacts.map((c) => (
                        <button
                          key={c.id}
                          type="button"
                          onClick={() => handleSelectContact(c)}
                          className="w-full text-left rounded px-2 py-1 text-xs text-[var(--color-ink)] hover:bg-[var(--color-surface)] flex justify-between items-center transition-colors"
                        >
                          <span className="font-medium truncate">
                            {formatContactDisplayName(c)}
                          </span>
                          <span className="font-mono text-[10px] text-[var(--color-ink-muted)] shrink-0 ml-2">
                            {c.id.slice(0, 8)}…
                          </span>
                        </button>
                      ))
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Mode Switcher */}
          <div className="flex gap-4 border-b border-[var(--color-border-subtle)] pb-2 text-xs">
            <button
              type="button"
              onClick={() => setSendMode('template')}
              className={`pb-1 font-medium transition-colors ${
                sendMode === 'template'
                  ? 'border-b-2 border-emerald-500 text-emerald-400'
                  : 'text-[var(--color-ink-muted)] hover:text-[var(--color-ink)]'
              }`}
            >
              Approved Template Message
            </button>
            <button
              type="button"
              onClick={() => setSendMode('custom')}
              className={`pb-1 font-medium transition-colors ${
                sendMode === 'custom'
                  ? 'border-b-2 border-emerald-500 text-emerald-400'
                  : 'text-[var(--color-ink-muted)] hover:text-[var(--color-ink)]'
              }`}
            >
              Custom Payload / Text
            </button>
          </div>

          {/* Template mode (Task A.2) */}
          {sendMode === 'template' && (
            <div className="space-y-4">
              <div>
                <label
                  htmlFor="send-template"
                  className="block text-xs font-medium text-[var(--color-ink-muted)]"
                >
                  Select Approved Template
                </label>
                {isLoadingTemplates ? (
                  <p
                    className="mt-1 text-xs text-[var(--color-ink-muted)]"
                    role="status"
                    data-testid="whatsapp-templates-loading"
                  >
                    Loading approved templates…
                  </p>
                ) : isWhatsAppChannelMissing ? (
                  <p
                    className="mt-1 text-xs text-amber-400"
                    role="status"
                    data-testid="whatsapp-channel-unavailable"
                  >
                    The WhatsApp channel could not be loaded, so no approved templates can be
                    offered. Custom text sending is still available.
                  </p>
                ) : approvedTemplates.length === 0 ? (
                  <p className="mt-1 text-xs text-amber-400">
                    No approved templates found. Please create a template and use{' '}
                    <em>Simulate Approval</em> in the Templates section.
                  </p>
                ) : (
                  <select
                    id="send-template"
                    value={activeTemplate?.id ?? ''}
                    onChange={(e) => handleTemplateChange(e.target.value)}
                    disabled={isTemplatesLoading || isSubmitting}
                    className="mt-1 w-full rounded-md border border-[var(--color-border-subtle)] bg-[var(--color-surface-raised)] px-3 py-2 text-xs text-[var(--color-ink)]"
                  >
                    {approvedTemplates.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name} (ID: {t.id.slice(0, 8)}…)
                      </option>
                    ))}
                  </select>
                )}
              </div>

              {activeTemplate && (
                <div className="space-y-3">
                  {/* Dynamic Template Parameters Form */}
                  <div className="rounded-md border border-[var(--color-border-subtle)] bg-[var(--color-surface-raised)] p-3.5">
                    <div className="flex items-center justify-between">
                      <p className="text-[11px] font-semibold text-[var(--color-ink)]">
                        Template Parameters ({templateParameters.length})
                      </p>
                      {templateParameters.length === 0 && (
                        <span className="text-[10px] text-[var(--color-ink-muted)]">
                          Static template (no parameters required)
                        </span>
                      )}
                    </div>

                    {templateParameters.length > 0 && (
                      <div className="mt-2.5 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                        {templateParameters.map((p) => (
                          <div key={p}>
                            <label
                              htmlFor={`var-${p}`}
                              className="block text-[10px] font-medium text-[var(--color-ink-muted)]"
                            >
                              Parameter <code className="font-mono">{`{{${p}}}`}</code>{' '}
                              <span className="text-rose-400">*</span>
                            </label>
                            <input
                              id={`var-${p}`}
                              type="text"
                              value={effectiveVariables[p] ?? ''}
                              onChange={(e) => handleVariableChange(p, e.target.value)}
                              disabled={isSubmitting}
                              placeholder={`Value for {{${p}}}`}
                              className="mt-1 w-full rounded border border-[var(--color-border-subtle)] bg-[var(--color-surface)] px-2.5 py-1.5 text-xs text-[var(--color-ink)]"
                              required
                            />
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Task A.2: Real-Time Live Message Preview Card & Character Counter */}
                  <div className="rounded-lg border border-emerald-500/20 bg-emerald-950/20 p-4">
                    <div className="flex items-center justify-between pb-2 border-b border-emerald-500/20">
                      <span className="text-xs font-semibold text-emerald-400 flex items-center gap-1.5">
                        <span className="size-2 rounded-full bg-emerald-400" />
                        Live Message Preview
                      </span>
                      <span className="font-mono text-[10px] text-emerald-300">
                        {interpolatedPreviewText.length} chars (Max recommended: 1024)
                      </span>
                    </div>

                    {/* WhatsApp Bubble Preview */}
                    <div className="mt-3 flex justify-start">
                      <div className="max-w-[85%] rounded-lg rounded-tl-none border border-emerald-500/30 bg-[var(--color-surface-raised)] p-3 text-xs text-[var(--color-ink)] shadow-xs">
                        <p className="whitespace-pre-wrap leading-relaxed font-sans">
                          {interpolatedPreviewText || activeTemplate.body}
                        </p>
                        <div className="mt-1 flex items-center justify-end gap-1 text-[10px] text-[var(--color-ink-muted)]">
                          <span>12:00 PM</span>
                          <span className="text-sky-400 font-bold">✓✓</span>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Custom text mode */}
          {sendMode === 'custom' && (
            <div>
              <div className="flex justify-between items-center">
                <label
                  htmlFor="send-custom-text"
                  className="block text-xs font-medium text-[var(--color-ink-muted)]"
                >
                  Custom Message Text
                </label>
                <span className="font-mono text-[10px] text-[var(--color-ink-muted)]">
                  {customText.length} chars
                </span>
              </div>
              <textarea
                id="send-custom-text"
                value={customText}
                onChange={(e) => setCustomText(e.target.value)}
                disabled={isSubmitting}
                rows={3}
                className="mt-1 w-full rounded-md border border-[var(--color-border-subtle)] bg-[var(--color-surface-raised)] px-3 py-2 text-xs text-[var(--color-ink)] font-mono"
              />
            </div>
          )}

          {/* Idempotency Key Callout */}
          <div className="rounded-md border border-[var(--color-border-subtle)] bg-[var(--color-surface-raised)] p-3 text-xs">
            <div className="flex items-center justify-between">
              <span className="text-[var(--color-ink-muted)]">Idempotency Key:</span>
              <button
                type="button"
                onClick={handleRegenerateKey}
                disabled={isSubmitting}
                className="text-[11px] text-emerald-400 hover:underline"
              >
                Regenerate for New Send
              </button>
            </div>
            <p className="mt-1 font-mono text-[11px] text-[var(--color-ink)] truncate">
              {idempotencyKey}
            </p>
            <p className="mt-1 text-[10px] text-[var(--color-ink-muted)]">
              Retries reuse this exact key to demonstrate server-side idempotent deduplication (202
              replay).
            </p>
          </div>

          <div className="flex justify-end pt-2">
            <button
              type="submit"
              disabled={isSubmitting || !canSendMessages || isMessagingDisabledInRelease()}
              data-testid="send-message-btn"
              className="rounded-md bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50 shadow-xs"
              title={isMessagingDisabledInRelease() ? NOT_AVAILABLE_IN_RELEASE : undefined}
            >
              {isMessagingDisabledInRelease() ? (
                NOT_AVAILABLE_IN_RELEASE
              ) : (
                <>{isSubmitting ? 'Enqueuing Message…' : 'Send WhatsApp Message'}</>
              )}
            </button>
          </div>
        </form>
      </div>

      {/* Manual lookup card */}
      <div className="rounded-xl border border-[var(--color-border-subtle)] bg-[var(--color-surface)] p-4 shadow-xs">
        <form
          onSubmit={handleManualLookup}
          className="flex flex-wrap items-center justify-between gap-3"
        >
          <div className="flex-1 min-w-[240px]">
            <label
              htmlFor="manual-msg-id"
              className="block text-xs font-medium text-[var(--color-ink-muted)]"
            >
              Inspect Existing Message by UUID
            </label>
            <input
              id="manual-msg-id"
              type="text"
              value={manualMessageId}
              onChange={(e) => setManualMessageId(e.target.value)}
              placeholder="e.g. 01955b0a-7b3b-7411-9a4f-..."
              className="mt-1 w-full rounded-md border border-[var(--color-border-subtle)] bg-[var(--color-surface-raised)] px-3 py-1.5 text-xs text-[var(--color-ink)] font-mono"
            />
          </div>
          <button
            type="submit"
            className="mt-5 rounded-md border border-[var(--color-border-subtle)] px-3 py-1.5 text-xs text-[var(--color-ink)] hover:bg-[var(--color-surface-raised)]"
          >
            Load Message
          </button>
        </form>
      </div>
    </div>
  );
}
