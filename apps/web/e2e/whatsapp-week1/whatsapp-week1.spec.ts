import path from 'node:path';
import { build } from 'esbuild';
import { expect, test, type Page } from '@playwright/test';

const APP_ORIGIN = 'http://localhost:3999';
const API_BASE = 'http://localhost:3998/api/v1';
const WEB_ROOT = path.resolve(__dirname, '../..');

const ORG_A = '01955b0a-7b3b-7411-9a4f-9e67d4f91111';
const ORG_B = '01955b0a-7b3b-7411-9a4f-9e67d4f99999';
const WS_A1 = '01955b0a-7b3b-7411-9a4f-9e67d4f92222';
const WS_A2 = '01955b0a-7b3b-7411-9a4f-9e67d4f92223';
const WS_B1 = '01955b0a-7b3b-7411-9a4f-9e67d4f92224';
const WA_CHANNEL_ID = '01955b0a-7b3b-7411-9a4f-9e67d4f9c001';

let bundleEnabled = '';
let bundleReleaseLocked = '';

async function buildHarnessBundle(messagingDisabled: 'true' | 'false'): Promise<string> {
  const result = await build({
    entryPoints: [path.join(__dirname, 'harness.tsx')],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: 'es2020',
    jsx: 'automatic',
    tsconfig: path.join(WEB_ROOT, 'tsconfig.json'),
    define: {
      'process.env.NODE_ENV': '"production"',
      'process.env.NEXT_PUBLIC_API_BASE_URL': JSON.stringify(API_BASE),
      'process.env.NEXT_PUBLIC_RELEASE_MESSAGING_DISABLED': JSON.stringify(messagingDisabled),
    },
    banner: { js: 'var process = { env: {} };' },
    logLevel: 'silent',
  });
  return result.outputFiles[0]!.text;
}

test.beforeAll(async () => {
  bundleEnabled = await buildHarnessBundle('false');
  bundleReleaseLocked = await buildHarnessBundle('true');
});

const HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>WhatsApp Week 1 Harness</title></head>
<body><div id="root"></div><script src="/harness.js"></script></body></html>`;

interface MockState {
  contactsErrorStatus: number | null;
  contactsRequests: string[];
  messageRequests: Array<{ url: string; org: string | null }>;
  identityGateA: Promise<void> | null;
  releaseIdentityGateA: (() => void) | null;
  messageResponses: Array<{
    status: number;
    body: Record<string, unknown>;
  }>;
}

async function setupHarness(
  page: Page,
  options: { releaseLocked?: boolean } = {},
): Promise<{ state: MockState; consoleErrors: string[] }> {
  const state: MockState = {
    contactsErrorStatus: null,
    contactsRequests: [],
    messageRequests: [],
    identityGateA: null,
    releaseIdentityGateA: null,
    messageResponses: [],
  };
  const consoleErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const text = msg.text();
      if (!text.startsWith('Failed to load resource:')) {
        consoleErrors.push(text);
      }
    }
  });
  page.on('pageerror', (err) => consoleErrors.push(err.message));

  const bundle = options.releaseLocked ? bundleReleaseLocked : bundleEnabled;

  await page.route(`${APP_ORIGIN}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/harness.js') {
      return route.fulfill({ status: 200, contentType: 'application/javascript', body: bundle });
    }
    if (url.pathname === '/favicon.ico') {
      return route.fulfill({ status: 204, body: '' });
    }
    return route.fulfill({ status: 200, contentType: 'text/html', body: HTML });
  });

  await page.route(`${API_BASE}/**`, async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const orgHeader = req.headers()['x-acc-organization'] ?? null;

    if (url.pathname === '/api/v1/workspaces') {
      const data =
        orgHeader === ORG_B
          ? [{ id: WS_B1, orgId: ORG_B, name: 'Org B Default', slug: 'b1', status: 'active' }]
          : [
              { id: WS_A1, orgId: ORG_A, name: 'Org A Primary', slug: 'a1', status: 'active' },
              { id: WS_A2, orgId: ORG_A, name: 'Org A Secondary', slug: 'a2', status: 'active' },
            ];
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ data, page: { nextCursor: null, hasMore: false, limit: 50 } }),
      });
    }

    if (url.pathname === '/api/v1/channels') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          data: [
            { id: WA_CHANNEL_ID, code: 'whatsapp', displayName: 'WhatsApp', status: 'active' },
          ],
          page: { nextCursor: null, hasMore: false, limit: 50 },
        }),
      });
    }

    if (url.pathname === '/api/v1/templates') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          data: [
            {
              id: 'tpl-1',
              orgId: orgHeader ?? ORG_A,
              channelId: WA_CHANNEL_ID,
              name: 'order_confirm',
              body: 'Hello {{1}}, order {{2}} is confirmed.',
              variables: ['1', '2'],
              approvalStatus: 'approved',
              createdAt: '2026-12-01T00:00:00.000Z',
              updatedAt: '2026-12-01T00:00:00.000Z',
            },
          ],
          page: { nextCursor: null, hasMore: false, limit: 50 },
        }),
      });
    }

    if (url.pathname.endsWith('/contacts')) {
      state.contactsRequests.push(req.url());
      if (state.contactsErrorStatus) {
        return route.fulfill({
          status: state.contactsErrorStatus,
          contentType: 'application/json',
          body: JSON.stringify({
            error: {
              code: 'INTERNAL_ERROR',
              message: 'Contact store unavailable',
              correlationId: 'corr-c-err',
              retryable: false,
            },
          }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          data: [
            {
              id: 'contact-valid',
              workspaceId: WS_A1,
              firstName: 'Alice',
              lastName: 'Valid',
              metadata: {},
              createdAt: '2026-12-01T00:00:00.000Z',
              updatedAt: '2026-12-01T00:00:00.000Z',
            },
            {
              id: 'contact-email-only',
              workspaceId: WS_A1,
              firstName: 'Bob',
              lastName: 'EmailOnly',
              metadata: {},
              createdAt: '2026-12-01T00:00:00.000Z',
              updatedAt: '2026-12-01T00:00:00.000Z',
            },
            {
              id: 'contact-second',
              workspaceId: WS_A1,
              firstName: 'Carol',
              lastName: 'Second',
              metadata: {},
              createdAt: '2026-12-01T00:00:00.000Z',
              updatedAt: '2026-12-01T00:00:00.000Z',
            },
          ],
          page: { nextCursor: null, hasMore: false, limit: 50 },
        }),
      });
    }

    if (url.pathname === '/api/v1/contacts/contact-valid/identities') {
      if (state.identityGateA) await state.identityGateA;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          data: [
            {
              id: 'id-v-1',
              workspaceId: WS_A1,
              contactId: 'contact-valid',
              channelId: WA_CHANNEL_ID,
              rawAddress: '+12025550111',
              normalizedAddress: '+12025550111',
              isPrimary: true,
              status: 'active',
              createdAt: '2026-12-01T00:00:00.000Z',
              updatedAt: '2026-12-01T00:00:00.000Z',
            },
          ],
        }),
      });
    }

    if (url.pathname === '/api/v1/contacts/contact-email-only/identities') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          data: [
            {
              id: 'id-e-1',
              workspaceId: WS_A1,
              contactId: 'contact-email-only',
              channelId: WA_CHANNEL_ID,
              rawAddress: '+12025550999',
              normalizedAddress: '+12025550999',
              isPrimary: true,
              status: 'inactive',
              createdAt: '2026-12-01T00:00:00.000Z',
              updatedAt: '2026-12-01T00:00:00.000Z',
            },
            {
              id: 'id-e-2',
              workspaceId: WS_A1,
              contactId: 'contact-email-only',
              channelId: 'email-ch',
              rawAddress: 'bob@example.com',
              normalizedAddress: 'bob@example.com',
              isPrimary: true,
              status: 'active',
              createdAt: '2026-12-01T00:00:00.000Z',
              updatedAt: '2026-12-01T00:00:00.000Z',
            },
          ],
        }),
      });
    }

    if (url.pathname === '/api/v1/contacts/contact-second/identities') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          data: [
            {
              id: 'id-c-1',
              workspaceId: WS_A1,
              contactId: 'contact-second',
              channelId: WA_CHANNEL_ID,
              rawAddress: '+447911123456',
              normalizedAddress: '+447911123456',
              isPrimary: true,
              status: 'active',
              createdAt: '2026-12-01T00:00:00.000Z',
              updatedAt: '2026-12-01T00:00:00.000Z',
            },
          ],
        }),
      });
    }

    if (url.pathname.startsWith('/api/v1/messages/')) {
      state.messageRequests.push({ url: req.url(), org: orgHeader });
      const msgId = url.pathname.split('/').pop()!;
      const next = state.messageResponses.shift();
      if (next) {
        return route.fulfill({
          status: next.status,
          contentType: 'application/json',
          body: JSON.stringify(next.body),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          data: {
            id: msgId,
            orgId: orgHeader ?? ORG_A,
            workspaceId: WS_A1,
            contactId: 'contact-valid',
            channelId: WA_CHANNEL_ID,
            templateId: 'tpl-1',
            status: 'accepted',
            recipientAddress: '+1 •••• 0111',
            payload: { text: 'Hello' },
            failureReason: null,
            createdAt: '2026-12-01T00:00:00.000Z',
            completedAt: '2026-12-01T00:00:01.000Z',
            attempts: [],
          },
        }),
      });
    }

    return route.fulfill({
      status: 404,
      contentType: 'application/json',
      body: JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Not found' } }),
    });
  });

  await page.goto(APP_ORIGIN);
  return { state, consoleErrors };
}

test.describe('Week 1 WhatsApp real-browser behavioral suite (F1–F4, templates, G-2)', () => {
  test('1. F1: contact picker uses sort=-createdAt, respects contacts.read, and renders error state instead of empty workspace', async ({
    page,
  }) => {
    const { state, consoleErrors } = await setupHarness(page);

    await expect(page.getByRole('button', { name: 'Search Contacts…' })).toBeVisible();
    await expect.poll(() => state.contactsRequests.length).toBeGreaterThan(0);
    expect(state.contactsRequests[0]).toContain('sort=-createdAt');
    expect(state.contactsRequests[0]).not.toContain('created_at');

    // Simulate API failure on retry
    state.contactsErrorStatus = 500;
    await page.getByRole('button', { name: 'Search Contacts…' }).click();
    await expect(page.getByText('Alice Valid')).toBeVisible();

    // Re-trigger via workspace switch while dropdown remains open so query fails with 500
    await page.locator('#send-workspace').selectOption(WS_A2);
    await expect(page.getByTestId('contacts-fetch-error')).toBeVisible();
    await expect(page.getByText('No contacts in workspace.')).toHaveCount(0);

    // Without contacts.read permission, no contacts query fires
    const beforeCount = state.contactsRequests.length;
    await page.evaluate(() => {
      (
        window as unknown as { __waHarness: { seedPermissions: (p: string[]) => void } }
      ).__waHarness.seedPermissions(['messages.read', 'messages.send']);
    });
    await expect(page.getByTestId('contacts-permission-notice')).toBeVisible();
    expect(state.contactsRequests.length).toBe(beforeCount);
    expect(consoleErrors).toEqual([]);
  });

  test('2. F3: identity resolution skips inactive/email identities and guards against async selection races', async ({
    page,
  }) => {
    const { state, consoleErrors } = await setupHarness(page);

    // Contact with only inactive WA + active email must not overwrite recipient
    await page.getByRole('button', { name: 'Search Contacts…' }).click();
    await page.getByRole('button', { name: /Bob EmailOnly/ }).click();
    await expect(page.getByText('No Phone Identity')).toBeVisible();
    await expect(page.locator('#send-recipient')).toHaveValue('+12025550199');

    // Async race: delay Contact A, click Contact B before Contact A resolves
    state.identityGateA = new Promise<void>((resolve) => {
      state.releaseIdentityGateA = resolve;
    });

    await page.getByRole('button', { name: 'Search Contacts…' }).click();
    await page.getByRole('button', { name: /Alice Valid/ }).click();

    await page.getByRole('button', { name: 'Search Contacts…' }).click();
    await page.getByRole('button', { name: /Carol Second/ }).click();
    await expect(page.locator('#send-recipient')).toHaveValue('+447911123456');

    // Release delayed Contact A response — must NOT overwrite Carol's number
    state.releaseIdentityGateA?.();
    await page.waitForTimeout(100);
    await expect(page.locator('#send-recipient')).toHaveValue('+447911123456');
    expect(consoleErrors).toEqual([]);
  });

  test('3. F2: switching organization clears activeMessageId and prevents stale cached data or cross-org polling', async ({
    page,
  }) => {
    const { state, consoleErrors } = await setupHarness(page);

    await page.locator('#manual-msg-id').fill('msg-org-a-1');
    await page.getByRole('button', { name: 'Load Message' }).click();
    await expect(page.getByTestId('attempt-history-card')).toBeVisible();
    await expect(page.getByText('ID: msg-org-a-1')).toBeVisible();

    const requestsBeforeSwitch = state.messageRequests.length;
    await page.getByTestId('switch-org-b').click();

    await expect(page.getByTestId('attempt-history-card')).toHaveCount(0);
    await expect(page.getByText('ID: msg-org-a-1')).toHaveCount(0);
    await page.waitForTimeout(100);
    // Zero cross-org requests fired for msg-org-a-1 under ORG_B
    const postSwitchForMsgA = state.messageRequests
      .slice(requestsBeforeSwitch)
      .filter((r) => r.org === ORG_B && r.url.includes('msg-org-a-1'));
    expect(postSwitchForMsgA).toHaveLength(0);
    expect(consoleErrors).toEqual([]);
  });

  test('4. F4: polling handles 429 RATE_LIMIT_EXCEEDED without duplicate retries, settles on terminal state, and times out/resumes via effect timer', async ({
    page,
  }) => {
    const { state, consoleErrors } = await setupHarness(page);

    // Queue: 1) queued -> 2) 429 RATE_LIMIT_EXCEEDED -> 3) accepted
    const baseMsg = {
      id: 'msg-poll-1',
      orgId: ORG_A,
      workspaceId: WS_A1,
      contactId: 'contact-valid',
      channelId: WA_CHANNEL_ID,
      templateId: 'tpl-1',
      recipientAddress: '+1 •••• 0111',
      payload: { text: 'Hello' },
      failureReason: null,
      createdAt: '2026-12-01T00:00:00.000Z',
      completedAt: null,
      attempts: [],
    };
    state.messageResponses.push(
      { status: 200, body: { data: { ...baseMsg, status: 'queued' } } },
      {
        status: 429,
        body: {
          error: {
            code: 'RATE_LIMIT_EXCEEDED',
            message: 'Too many requests',
            correlationId: 'corr-429',
            retryable: true,
          },
        },
      },
      {
        status: 200,
        body: { data: { ...baseMsg, status: 'accepted', completedAt: '2026-12-01T00:00:02.000Z' } },
      },
    );

    await page.locator('#manual-msg-id').fill('msg-poll-1');
    await page.getByRole('button', { name: 'Load Message' }).click();

    await expect(page.getByText(/Rate limiting encountered/)).toBeVisible({ timeout: 5000 });
    // Retry Now triggers single refetch -> accepted -> terminal
    await page.getByRole('button', { name: 'Retry Now' }).click();
    await expect(page.getByTestId('message-status-badge')).toHaveText('PROVIDER_ACCEPTED');
    // Confirm polling stopped after accepted (no extra calls after settling)
    const countAtTerminal = state.messageRequests.length;
    await page.waitForTimeout(1300);
    expect(state.messageRequests.length).toBe(countAtTerminal);

    // Mount timeout probe with short timeoutMs (300ms) to verify effect timer timeout + manual resume
    state.messageResponses.length = 0;
    for (let i = 0; i < 10; i++) {
      state.messageResponses.push({
        status: 200,
        body: { data: { ...baseMsg, id: 'msg-timeout-1', status: 'submitting' } },
      });
    }
    await page.evaluate(() => {
      (
        window as unknown as {
          __waHarness: { mountTimeoutProbe: (id: string, timeoutMs: number) => void };
        }
      ).__waHarness.mountTimeoutProbe('msg-timeout-1', 300);
    });

    await expect(page.getByTestId('probe-timed-out')).toHaveText('true', { timeout: 3000 });
    const countAtTimeout = state.messageRequests.length;
    await page.waitForTimeout(300);
    expect(state.messageRequests.length).toBe(countAtTimeout);

    // Next response settles on manual resume
    state.messageResponses.length = 0;
    state.messageResponses.push({
      status: 200,
      body: {
        data: {
          ...baseMsg,
          id: 'msg-timeout-1',
          status: 'accepted',
          completedAt: '2026-12-01T00:00:05.000Z',
        },
      },
    });
    await page.getByTestId('probe-resume').click();
    await expect(page.getByTestId('probe-timed-out')).toHaveText('false');
    await expect(page.getByTestId('probe-status')).toHaveText('accepted');

    // Assert zero React state-during-render or runtime console errors
    expect(consoleErrors).toEqual([]);
  });

  test('5. Templates & G-2: live parameter preview renders and G-2 disables submit button when locked', async ({
    page,
  }) => {
    const { consoleErrors } = await setupHarness(page, { releaseLocked: true });

    await expect(page.locator('#var-1')).toBeVisible();
    await expect(page.locator('#var-2')).toBeVisible();
    await page.locator('#var-1').fill('Alice');
    await page.locator('#var-2').fill('#98765');

    await expect(page.getByText('Hello Alice, order #98765 is confirmed.')).toBeVisible();
    const submitBtn = page.getByTestId('send-message-btn');
    await expect(submitBtn).toBeDisabled();
    await expect(submitBtn).toHaveText('Not available in this release');
    expect(consoleErrors).toEqual([]);
  });
});
