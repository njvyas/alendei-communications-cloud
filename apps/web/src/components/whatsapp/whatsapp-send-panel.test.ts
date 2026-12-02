import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClientProvider } from '@tanstack/react-query';

import WhatsAppPage from '@/app/(console)/whatsapp/page';
import { WhatsAppSendPanel } from './whatsapp-send-panel';
import { createAppQueryClient } from '@/lib/query-client';
import { canReadContacts, canReadMessages, canSendMessages, useSession } from '@/lib/session-store';

(globalThis as unknown as { React: typeof React }).React = React;

const ORG_A = '01955b0a-7b3b-7411-9a4f-9e67d4f91111';
const WS_1 = '01955b0a-7b3b-7411-9a4f-9e67d4f92222';

function seedSession(permissions: readonly string[]) {
  useSession.getState().setSession({
    accessToken: 'test-token',
    user: {
      userId: 'user-1',
      actorType: 'user',
      authMethod: 'session',
      sessionId: 'sess-1',
      authenticatedAt: '2026-12-01T00:00:00.000Z',
      tenant: {
        orgId: ORG_A,
        workspaceId: WS_1,
        resellerId: null,
        isPlatformAdmin: false,
      },
      authorizedOrganizationIds: [ORG_A],
      roles: [],
      permissions: [],
    },
    authorization: {
      actorType: 'user',
      userId: 'user-1',
      apiKeyId: null,
      grants: permissions.length
        ? [
            {
              roleId: 'role-1',
              roleKey: 'custom',
              scopeType: 'organization',
              scopeId: ORG_A,
              orgId: ORG_A,
              permissions: [...permissions],
            },
          ]
        : [],
      organizationIds: [ORG_A],
      isPlatformAdmin: false,
    },
    selectedOrgId: ORG_A,
  });
}

function renderWithQuery(element: React.ReactElement): string {
  const client = createAppQueryClient();
  try {
    return renderToStaticMarkup(React.createElement(QueryClientProvider, { client }, element));
  } finally {
    client.clear();
  }
}

describe('WhatsAppPage & WhatsAppSendPanel Component Contracts (F1, G-2)', () => {
  const savedReleaseFlag = process.env.NEXT_PUBLIC_RELEASE_MESSAGING_DISABLED;

  beforeEach(() => {
    delete process.env.NEXT_PUBLIC_RELEASE_MESSAGING_DISABLED;
  });

  afterEach(() => {
    useSession.getState().clearSession();
    if (savedReleaseFlag === undefined) {
      delete process.env.NEXT_PUBLIC_RELEASE_MESSAGING_DISABLED;
    } else {
      process.env.NEXT_PUBLIC_RELEASE_MESSAGING_DISABLED = savedReleaseFlag;
    }
  });

  it('1. WhatsAppPage fails closed to Access Forbidden on unauthenticated/initial snapshot', () => {
    const html = renderWithQuery(React.createElement(WhatsAppPage));
    assert.ok(html.includes('Access Forbidden'));
    assert.ok(!html.includes('Dispatch WhatsApp Test Message'));
  });

  it('2. F1: session permission helpers strictly separate contacts.read from messages.send/read', () => {
    seedSession(['messages.send', 'messages.read']);
    assert.equal(canSendMessages(), true);
    assert.equal(canReadMessages(), true);
    assert.equal(canReadContacts(), false);

    seedSession(['messages.send', 'messages.read', 'contacts.read']);
    assert.equal(canReadContacts(), true);
  });

  it('3. WhatsAppSendPanel renders composer controls, contact picker container, and fails closed without contacts.read on initial snapshot', () => {
    const html = renderWithQuery(
      React.createElement(WhatsAppSendPanel, { onMessageDispatched: () => {} }),
    );
    assert.ok(html.includes('Dispatch WhatsApp Test Message'));
    assert.ok(html.includes('Pick from Workspace Contacts'));
    assert.ok(html.includes('Requires contacts.read permission'));
    assert.ok(html.includes('Approved Template Message'));
    assert.ok(html.includes('Custom Payload / Text'));
    assert.ok(html.includes('Inspect Existing Message by UUID'));
  });

  it('4. G-2: WhatsAppSendPanel enforces release disablement label and disabled attribute', () => {
    process.env.NEXT_PUBLIC_RELEASE_MESSAGING_DISABLED = 'true';
    const disabledHtml = renderWithQuery(
      React.createElement(WhatsAppSendPanel, { onMessageDispatched: () => {} }),
    );
    assert.ok(disabledHtml.includes('Not available in this release'));
    assert.ok(!disabledHtml.includes('Send WhatsApp Message'));

    process.env.NEXT_PUBLIC_RELEASE_MESSAGING_DISABLED = 'false';
    const enabledHtml = renderWithQuery(
      React.createElement(WhatsAppSendPanel, { onMessageDispatched: () => {} }),
    );
    assert.ok(enabledHtml.includes('Send WhatsApp Message'));
  });
});
