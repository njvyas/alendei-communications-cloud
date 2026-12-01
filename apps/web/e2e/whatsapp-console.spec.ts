import { expect, test, type Page } from '@playwright/test';
import { loginViaUi, TEST_CREDENTIALS } from './helpers/auth';

async function loginAsPersona(
  page: Page,
  email: string,
  password = TEST_CREDENTIALS.a1Admin.password,
) {
  await loginViaUi(page, email, password);
  const enterBtn = page.getByRole('button', { name: 'Enter Console' });
  if (await enterBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
    await enterBtn.click();
  }
}

test.describe('Phase 3.5 — WhatsApp Management Console (Gate E.5)', () => {
  test.describe.configure({ mode: 'serial' });

  // ---------------------------------------------------------------------------
  // E2E-WA-01: Direct route access control for zero-organization user
  // ---------------------------------------------------------------------------
  test('E2E-WA-01: Direct navigation to WhatsApp console routes enforces No Organization Access for zero-org user', async ({
    page,
  }) => {
    // Authenticated persona holding zero authorized organizations
    await loginAsPersona(page, TEST_CREDENTIALS.zeroOrg.email, TEST_CREDENTIALS.zeroOrg.password);

    // 1. Direct navigate to /templates
    await page.goto('/templates');
    await expect(page.getByRole('heading', { name: 'No Organization Access' })).toBeVisible();

    // 2. Direct navigate to /contacts
    await page.goto('/contacts');
    await expect(page.getByRole('heading', { name: 'No Organization Access' })).toBeVisible();

    // 3. Direct navigate to /whatsapp
    await page.goto('/whatsapp');
    await expect(page.getByRole('heading', { name: 'No Organization Access' })).toBeVisible();
  });

  // ---------------------------------------------------------------------------
  // E2E-WA-02: Tenant administrator navigates and views Templates section
  // ---------------------------------------------------------------------------
  test('E2E-WA-02: Tenant admin can view templates table and filter controls', async ({ page }) => {
    await loginAsPersona(page, TEST_CREDENTIALS.a1Admin.email, TEST_CREDENTIALS.a1Admin.password);

    // 1. Navigate to Templates via sidebar
    await page.getByRole('link', { name: 'Templates' }).click();
    await page.waitForURL((url) => url.pathname.startsWith('/templates'));
    await expect(page.getByRole('heading', { name: 'Message Templates' })).toBeVisible();

    // 2. Filter dropdown is available
    const filterSelect = page.locator('#filter-status');
    await expect(filterSelect).toBeVisible();

    // 3. Create Template button is visible for tenant manager
    await expect(page.getByTestId('create-template-btn')).toBeVisible();
  });

  // ---------------------------------------------------------------------------
  // E2E-WA-03: Create template and execute simulated internal approval
  // ---------------------------------------------------------------------------
  test('E2E-WA-03: Create template and execute simulated approval transition', async ({ page }) => {
    await loginAsPersona(page, TEST_CREDENTIALS.a1Admin.email, TEST_CREDENTIALS.a1Admin.password);

    await page.getByRole('link', { name: 'Templates' }).click();
    await page.waitForURL((url) => url.pathname.startsWith('/templates'));

    // 1. Open create dialog
    await page.getByTestId('create-template-btn').click();
    await expect(page.getByRole('heading', { name: 'Create WhatsApp Template' })).toBeVisible();

    // 2. Fill form
    const templateName = `e2e_tpl_${Date.now()}`;
    await page.locator('#template-name').fill(templateName);
    await page.locator('#template-body').fill('Hello {{1}}, your order {{2}} has been confirmed.');

    // 3. Submit creation
    await page.getByRole('dialog').getByRole('button', { name: 'Create Template' }).click();

    // 4. Verify template row appears in table
    const table = page.getByTestId('templates-table');
    await expect(table.getByText(templateName)).toBeVisible({ timeout: 5000 });

    // 5. Simulate approval transitions: draft -> pending -> approved
    const row = table.locator('tr', { hasText: templateName });
    await row.getByRole('button', { name: 'Approval', exact: true }).click();

    await expect(page.getByRole('heading', { name: 'Simulate Template Approval' })).toBeVisible();
    await page.locator('#target-status').selectOption('pending');
    await page.getByRole('dialog').getByRole('button', { name: 'Apply State Change' }).click();

    // Verify row badge changes to Pending
    await expect(row.getByTestId('template-status-badge')).toContainText('Pending', {
      timeout: 5000,
    });

    // Now transition from pending -> approved
    await row.getByRole('button', { name: 'Approval', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Simulate Template Approval' })).toBeVisible();
    await page.locator('#target-status').selectOption('approved');
    await page.getByRole('dialog').getByRole('button', { name: 'Apply State Change' }).click();

    // 6. Verify row badge changes to Approved
    await expect(row.getByTestId('template-status-badge')).toContainText('Approved', {
      timeout: 5000,
    });
  });

  // ---------------------------------------------------------------------------
  // E2E-WA-04: Contact management and consent event recording
  // ---------------------------------------------------------------------------
  test('E2E-WA-04: Create contact with phone identity and record consent event', async ({
    page,
  }) => {
    await loginAsPersona(page, TEST_CREDENTIALS.a1Admin.email, TEST_CREDENTIALS.a1Admin.password);

    await page.getByRole('link', { name: 'Contacts' }).click();
    await page.waitForURL((url) => url.pathname.startsWith('/contacts'));
    await expect(page.getByRole('heading', { name: 'Contacts & Consent' })).toBeVisible();

    // 1. Open create contact modal
    const createBtn = page.getByTestId('create-contact-btn');
    await expect(createBtn).toBeVisible({ timeout: 5000 });
    await createBtn.click();
    await expect(page.getByRole('heading', { name: 'Create Workspace Contact' })).toBeVisible();

    const uniquePhone = `+1202555${Math.floor(1000 + Math.random() * 9000)}`;
    await page.locator('#contact-first-name').fill('Alice');
    await page.locator('#contact-last-name').fill('Tester');
    await page.locator('#contact-phone').fill(uniquePhone);
    await page.getByRole('dialog').getByRole('button', { name: 'Create Contact' }).click();

    // 2. Verify contact row appears
    const table = page.getByTestId('contacts-table');
    const contactRow = table.locator('tr', { hasText: 'Alice Tester' });
    await expect(contactRow).toBeVisible({ timeout: 5000 });

    // 3. Open consent dialog
    await contactRow.getByRole('button', { name: 'Consent', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Record Consent Event' })).toBeVisible();

    // 4. Record consent event
    await page.getByRole('dialog').getByRole('button', { name: 'Record Consent' }).click();
    await expect(page.getByRole('heading', { name: 'Record Consent Event' })).not.toBeVisible({
      timeout: 5000,
    });
  });

  // ---------------------------------------------------------------------------
  // E2E-WA-05: WhatsApp Send-Test Console under Release 1 G-1 / G-2 lock
  // ---------------------------------------------------------------------------
  test('E2E-WA-05: Enforces G-1/G-2 messaging lock on console and POST /api/v1/messages', async ({
    page,
  }) => {
    const apiBase = process.env.NEXT_PUBLIC_API_BASE_URL || 'http://localhost:3001/api/v1';
    const dispatchedRequests: string[] = [];
    page.on('request', (req) => {
      if (req.method() === 'POST' && new URL(req.url()).pathname.endsWith('/messages')) {
        dispatchedRequests.push(req.url());
      }
    });

    await loginAsPersona(page, TEST_CREDENTIALS.a1Admin.email, TEST_CREDENTIALS.a1Admin.password);

    await page.getByRole('link', { name: 'WhatsApp' }).click();
    await page.waitForURL((url) => url.pathname.startsWith('/whatsapp'));
    await expect(page.getByRole('heading', { name: 'WhatsApp Management Console' })).toBeVisible();

    // Verify composer controls and template/contact pickers render cleanly
    await expect(page.getByText('Idempotency Key:')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Search Contacts…' })).toBeVisible();
    await expect(page.locator('#send-template')).toBeVisible({ timeout: 5000 });

    // G-2 UI lock: send action remains disabled with the release-unavailable explanation
    const sendBtn = page.getByTestId('send-message-btn');
    await expect(sendBtn).toBeVisible();
    await expect(sendBtn).toBeDisabled();
    await expect(sendBtn).toHaveText('Not available in this release');
    await expect(sendBtn).toHaveAttribute('title', 'Not available in this release');

    // Switch to Custom Payload / Text and confirm send remains disabled with no dispatch card
    await page.getByRole('button', { name: 'Custom Payload / Text' }).click();
    await page.locator('#send-recipient').fill('+12025550199');
    await expect(sendBtn).toBeDisabled();
    await expect(page.getByTestId('attempt-history-card')).toHaveCount(0);
    expect(dispatchedRequests).toEqual([]);

    // G-1 API lock: POST /api/v1/messages returns 409 MESSAGING_NOT_AVAILABLE and writes nothing
    const loginRes = await page.request.post(`${apiBase}/auth/login`, {
      data: {
        email: TEST_CREDENTIALS.a1Admin.email,
        password: TEST_CREDENTIALS.a1Admin.password,
      },
    });
    expect(loginRes.status()).toBe(200);
    const loginBody = (await loginRes.json()) as { data: { accessToken: string } };
    const token = loginBody.data.accessToken;

    const meRes = await page.request.get(`${apiBase}/auth/me`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(meRes.status()).toBe(200);
    const meBody = (await meRes.json()) as { data: { authorizedOrganizationIds: string[] } };
    const orgId = meBody.data.authorizedOrganizationIds[0]!;

    const workspacesRes = await page.request.get(`${apiBase}/workspaces?limit=50`, {
      headers: { Authorization: `Bearer ${token}`, 'X-Acc-Organization': orgId },
    });
    expect(workspacesRes.status()).toBe(200);
    const workspacesBody = (await workspacesRes.json()) as { data: Array<{ id: string }> };
    const workspaceId = workspacesBody.data[0]!.id;

    const sendRes = await page.request.post(`${apiBase}/messages`, {
      headers: { Authorization: `Bearer ${token}`, 'X-Acc-Organization': orgId },
      data: {
        workspaceId,
        channel: 'whatsapp',
        recipient: '+12025550199',
        idempotencyKey: crypto.randomUUID(),
        content: { type: 'text', text: 'G-1 lock verification' },
      },
    });
    expect(sendRes.status()).toBe(409);
    const sendBody = (await sendRes.json()) as { error?: { code?: string } };
    expect(sendBody.error?.code).toBe('MESSAGING_NOT_AVAILABLE');

    const messagesRes = await page.request.get(`${apiBase}/messages?limit=10`, {
      headers: { Authorization: `Bearer ${token}`, 'X-Acc-Organization': orgId },
    });
    expect(messagesRes.status()).toBe(200);
    const messagesBody = (await messagesRes.json()) as { data: unknown[] };
    expect(messagesBody.data).toEqual([]);
  });

  // ---------------------------------------------------------------------------
  // E2E-WA-06: Direct route access control for tenant user lacking permissions
  // ---------------------------------------------------------------------------
  test('E2E-WA-06: Direct navigation to WhatsApp console routes enforces Access Forbidden for unauthorized tenant user', async ({
    page,
  }) => {
    // teamReader has tenant context (Org A1) but only holds read_only at team scope
    // (no templates.*, contacts.*, or messages.* permissions)
    await loginAsPersona(
      page,
      TEST_CREDENTIALS.teamReader.email,
      TEST_CREDENTIALS.teamReader.password,
    );

    // 1. Direct navigate to /templates
    await page.goto('/templates');
    await expect(page.getByRole('heading', { name: 'Access Forbidden' })).toBeVisible();

    // 2. Direct navigate to /contacts
    await page.goto('/contacts');
    await expect(page.getByRole('heading', { name: 'Access Forbidden' })).toBeVisible();

    // 3. Direct navigate to /whatsapp
    await page.goto('/whatsapp');
    await expect(page.getByRole('heading', { name: 'Access Forbidden' })).toBeVisible();
  });
});
