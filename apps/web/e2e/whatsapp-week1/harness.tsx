/**
 * Week 1 WhatsApp real-browser harness.
 *
 * Mounts production `WhatsAppPage`, `useMessagePolling`, `ToastContainer`,
 * `useSession`, and `createAppQueryClient()` outside Next.js so real React
 * rendering, TanStack Query polling/caching, org switching, and async race
 * handling can be verified in Chromium against routed fake API responses.
 */
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClientProvider } from '@tanstack/react-query';

import WhatsAppPage from '../../src/app/(console)/whatsapp/page';
import { useMessagePolling } from '../../src/components/whatsapp/use-message-polling';
import { ToastContainer } from '../../src/components/ui/toast';
import { createAppQueryClient } from '../../src/lib/query-client';
import { useSession } from '../../src/lib/session-store';

export const ORG_A = '01955b0a-7b3b-7411-9a4f-9e67d4f91111';
export const ORG_B = '01955b0a-7b3b-7411-9a4f-9e67d4f99999';
export const WS_A1 = '01955b0a-7b3b-7411-9a4f-9e67d4f92222';
export const WS_A2 = '01955b0a-7b3b-7411-9a4f-9e67d4f92223';

function seedSession(permissions: readonly string[], selectedOrgId: string = ORG_A) {
  useSession.getState().setSession({
    accessToken: 'wa-w1-test-token',
    user: {
      userId: 'user-wa-1',
      actorType: 'user',
      authMethod: 'session',
      sessionId: 'sess-wa-1',
      authenticatedAt: '2026-12-01T00:00:00.000Z',
      tenant: {
        orgId: selectedOrgId,
        workspaceId: WS_A1,
        resellerId: null,
        isPlatformAdmin: false,
      },
      authorizedOrganizationIds: [ORG_A, ORG_B],
      roles: [],
      permissions: [],
    },
    authorization: {
      actorType: 'user',
      userId: 'user-wa-1',
      apiKeyId: null,
      grants: [
        {
          roleId: 'role-a',
          roleKey: 'org_admin',
          scopeType: 'organization',
          scopeId: ORG_A,
          orgId: ORG_A,
          permissions: [...permissions],
        },
        {
          roleId: 'role-b',
          roleKey: 'org_admin',
          scopeType: 'organization',
          scopeId: ORG_B,
          orgId: ORG_B,
          permissions: [...permissions],
        },
      ],
      organizationIds: [ORG_A, ORG_B],
      isPlatformAdmin: false,
    },
    selectedOrgId,
  });
}

function PollingTimeoutProbe({
  messageId,
  timeoutMs,
}: {
  readonly messageId: string;
  readonly timeoutMs: number;
}) {
  const selectedOrganizationId = useSession((s) => s.selectedOrganizationId);
  const { message, isPolling, isTimedOut, isRateLimited, error, resetPolling, refetch } =
    useMessagePolling(messageId, {
      organizationId: selectedOrganizationId,
      enabled: Boolean(messageId),
      initialIntervalMs: 120,
      rateLimitBackoffMs: 250,
      maxBackoffMs: 400,
      timeoutMs,
    });

  return (
    <section data-testid="timeout-probe">
      <div data-testid="probe-status">{message?.status ?? 'none'}</div>
      <div data-testid="probe-polling">{String(isPolling)}</div>
      <div data-testid="probe-timed-out">{String(isTimedOut)}</div>
      <div data-testid="probe-rate-limited">{String(isRateLimited)}</div>
      <div data-testid="probe-error">{error?.message ?? ''}</div>
      <button type="button" data-testid="probe-resume" onClick={resetPolling}>
        Resume Probe Polling
      </button>
      <button type="button" data-testid="probe-refetch" onClick={() => void refetch()}>
        Refetch Probe
      </button>
    </section>
  );
}

function Harness() {
  const [probeMessageId, setProbeMessageId] = useState<string | null>(null);
  const [probeTimeoutMs, setProbeTimeoutMs] = useState(350);

  (
    window as unknown as {
      __waHarness: {
        seedPermissions: (perms: string[], orgId?: string) => void;
        switchOrg: (orgId: string) => void;
        mountTimeoutProbe: (msgId: string | null, timeoutMs?: number) => void;
      };
    }
  ).__waHarness = {
    seedPermissions: (perms, orgId = ORG_A) => seedSession(perms, orgId),
    switchOrg: (orgId) => useSession.getState().selectOrganization(orgId),
    mountTimeoutProbe: (msgId, timeout = 350) => {
      setProbeTimeoutMs(timeout);
      setProbeMessageId(msgId);
    },
  };

  return (
    <main>
      <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
        <button
          type="button"
          data-testid="switch-org-a"
          onClick={() => useSession.getState().selectOrganization(ORG_A)}
        >
          Switch Org A
        </button>
        <button
          type="button"
          data-testid="switch-org-b"
          onClick={() => useSession.getState().selectOrganization(ORG_B)}
        >
          Switch Org B
        </button>
      </div>
      {probeMessageId ? (
        <PollingTimeoutProbe messageId={probeMessageId} timeoutMs={probeTimeoutMs} />
      ) : (
        <WhatsAppPage />
      )}
      <ToastContainer />
    </main>
  );
}

// Default initial session before mount
seedSession(['messages.read', 'messages.send', 'templates.read', 'contacts.read'], ORG_A);

const root = document.getElementById('root');
if (root) {
  createRoot(root).render(
    <QueryClientProvider client={createAppQueryClient()}>
      <Harness />
    </QueryClientProvider>,
  );
}
