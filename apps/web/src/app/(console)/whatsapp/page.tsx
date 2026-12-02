'use client';

import { useState } from 'react';
import { ApiError } from '@/lib/api-client';
import { useCanReadMessages, useCanSendMessages, useSession } from '@/lib/session-store';
import { WhatsAppSendPanel } from '@/components/whatsapp/whatsapp-send-panel';
import { AttemptHistoryCard } from '@/components/whatsapp/attempt-history-card';
import { useMessagePolling } from '@/components/whatsapp/use-message-polling';

export default function WhatsAppPage() {
  const canReadMessages = useCanReadMessages();
  const canSendMessages = useCanSendMessages();
  const selectedOrganizationId = useSession((state) => state.selectedOrganizationId);

  const [activeMessageId, setActiveMessageId] = useState<string | null>(null);

  // Clear active message tracking whenever the selected organization changes so stale
  // cached data or cross-tenant IDs from the previous organization are never rendered or polled.
  const [prevOrganizationId, setPrevOrganizationId] = useState(selectedOrganizationId);
  const organizationChanged = selectedOrganizationId !== prevOrganizationId;
  if (organizationChanged) {
    setPrevOrganizationId(selectedOrganizationId);
    setActiveMessageId(null);
  }
  const effectiveMessageId = organizationChanged ? null : activeMessageId;

  // Task A.3: Resilient message polling with 1s interval, timeout, backoff, and 429 handling
  const { message, isLoading, isPolling, isTimedOut, isRateLimited, error, resetPolling, refetch } =
    useMessagePolling(effectiveMessageId, {
      organizationId: selectedOrganizationId,
      enabled: Boolean(canReadMessages && effectiveMessageId && selectedOrganizationId),
      initialIntervalMs: 1000,
      timeoutMs: 60000,
    });

  if (!canReadMessages && !canSendMessages) {
    return (
      <div className="rounded-xl border border-[var(--color-border-subtle)] bg-[var(--color-surface)] p-8 text-center shadow-xs">
        <h2 className="text-base font-semibold text-[var(--color-ink)]">Access Forbidden</h2>
        <p className="mt-2 text-xs text-[var(--color-ink-muted)]">
          You do not have permission to access WhatsApp messaging. This section requires{' '}
          <code className="text-xs">messages.read</code> or{' '}
          <code className="text-xs">messages.send</code> for the active organization.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div>
        <h1 className="text-xl font-bold tracking-tight text-[var(--color-ink)]">
          WhatsApp Management Console
        </h1>
        <p className="text-xs text-[var(--color-ink-muted)]">
          Outbound WhatsApp dispatch simulator, provider settlement timeline, and failure fallback
          monitoring
        </p>
      </div>

      {/* Settlement Monitor (visible if an active message is tracked) */}
      {effectiveMessageId && (
        <div className="space-y-4">
          {/* Rate-limit advisory banner */}
          {isRateLimited && (
            <div
              className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-400 flex items-center justify-between"
              role="status"
            >
              <span>
                Rate limiting encountered (HTTP 429). Polling interval slowed to protect server
                capacity.
              </span>
              <button
                type="button"
                onClick={() => refetch()}
                className="font-medium underline hover:text-amber-300 ml-2 text-[11px]"
              >
                Retry Now
              </button>
            </div>
          )}

          {/* Polling timeout notice */}
          {isTimedOut && (
            <div
              className="rounded-lg border border-sky-500/30 bg-sky-500/10 p-3 text-xs text-sky-400 flex items-center justify-between"
              role="status"
            >
              <span>
                Polling paused after 60 seconds. The message is still processing in the background.
              </span>
              <button
                type="button"
                onClick={resetPolling}
                className="font-medium underline hover:text-sky-300 ml-2 text-[11px]"
              >
                Resume Polling
              </button>
            </div>
          )}

          {error ? (
            <div
              className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-4 text-xs text-rose-400"
              role="alert"
            >
              {error instanceof ApiError
                ? `Failed to load message (${error.code}): ${error.message}`
                : 'Failed to retrieve message status.'}
            </div>
          ) : isLoading ? (
            <div
              role="status"
              className="rounded-xl border border-[var(--color-border-subtle)] bg-[var(--color-surface)] p-8 text-center text-xs text-[var(--color-ink-muted)] shadow-xs"
            >
              Fetching message status and dispatch timeline…
            </div>
          ) : message ? (
            <AttemptHistoryCard message={message} isPolling={isPolling} />
          ) : null}
        </div>
      )}

      {/* Send Test Panel */}
      <WhatsAppSendPanel
        onMessageDispatched={(id) => setActiveMessageId(id)}
        activeMessageId={effectiveMessageId}
      />
    </div>
  );
}
