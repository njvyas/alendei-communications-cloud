import os from 'node:os';
import path from 'node:path';
import { defineConfig, devices } from '@playwright/test';

/**
 * Week 1 WhatsApp real-browser behavioral validation (F1–F4, templates, G-2).
 *
 * Follows the `e2e/u10` self-contained esbuild + Playwright request-routing pattern so
 * production React hooks and components (`WhatsAppPage`, `WhatsAppSendPanel`,
 * `useMessagePolling`, `useSession`, `QueryClientProvider`) are exercised in real
 * Chromium without a Next.js server, backend API, database, or outbound network egress.
 *
 * Run from apps/web:
 *   npx playwright test -c e2e/whatsapp-week1/playwright.whatsapp.config.ts
 */
export default defineConfig({
  testDir: '.',
  testMatch: /.*\.spec\.ts$/,
  timeout: 30_000,
  expect: { timeout: 5_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  outputDir: process.env.WA_W1_PW_OUTPUT_DIR ?? path.join(os.tmpdir(), 'acc-wa-w1-playwright'),
  use: {
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
    headless: true,
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
