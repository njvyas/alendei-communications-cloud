# ACC Product Reality Audit & Development Roadmap Alignment

**Document Reference:** `docs/PRODUCT_REALITY_AUDIT_AND_ROADMAP.md`  
**Date:** 30 November 2026 (Revised per CTO Direction)  
**Auditor:** Antigravity (Independent Release 1 QA Reviewer & Product Auditor)  
**Baseline Inspected:** `develop` / `r1-rc2` at `c64fcffebec25d2ec9edf22a55024f2045a1b29e`  
**Status:** **AUTHORITATIVE PRODUCT ROADMAP & EXECUTION PLAN (CTO REVISED)**

---

## 1. Executive Summary & CTO Guardrails

Release 1 candidate `r1-rc2` has formally completed QA acceptance and deployment verification. During this milestone, an important architectural-to-product disconnect was diagnosed:

> **The Product Disconnect:** ACC has accumulated extensive, high-quality backend engineering (PostgreSQL RLS, immutable financial ledgers, transactional dispatch queues, campaign materialization, SMPP protocol engines, and DLT schemas), but **large portions of this functionality have zero corresponding customer-visible frontend modules**.

The most glaring example is **Phase 7 Billing**: 11 database migrations (`0050` through `0060`), full double-entry ledger partitioning, rating engines, and account provisioning exist in code, but **not a single billing screen, wallet widget, recharge modal, or invoice viewer exists in the web console**.

Similarly:
- **SMS:** An SMPP v3.4 client session engine, PDU submit plan, and DLT validator exist in backend branches, but there is no SMS page, composer, or DLT registration UI.
- **Dashboard:** The main `/` Overview screen serves a static placeholder card stating *"Phase 1 & 2 Foundation & Infrastructure"*.
- **Outbound Sending:** In Release 1, all sending buttons are replaced with *"Not available in this release"*.

### CTO Direction & Mandatory Operational Guardrails
Per CTO instruction (30-Nov-2026), the following guardrails govern all subsequent development:
1. **Release 1 Freeze:** Release 1 `r1-rc2` remains frozen and QA accepted as deployed on `acc-qa`. No candidate changes, redeployments, or modifications are permitted.
2. **G-1 Guard Integrity:** No global removal or weakening of G-1 messaging restrictions is authorized.
3. **No Live Messaging Authorization:** `qa-org-a2` (and all other tenants) are NOT authorized for live messaging at this stage. No live traffic may be transmitted.
4. **Week 1 Scope Classification:** WhatsApp Week 1 is classified as **Customer Experience + Meta Sandbox Integration**, NOT live production go-live.
5. **Pilot Authorization Architecture:** A pilot-specific messaging authorization mechanism may be designed and tested, but **must remain disabled by default** (`PILOT_MESSAGING_ENABLED=false`) and cannot be activated without separate CTO authorization and an independent security review.
6. **Credential Security Lifecycle:** Meta credentials must use the approved secure credential lifecycle (`SecretsPort` / KMS). Under no circumstances may credentials be committed to source code, Git, test fixtures, or evidence logs.
7. **Preserve SMS Recovery Branch:** The existing SMS recovery work on branch `feat/sms-r1-recovery` must be preserved intact and not discarded or overwritten.
8. **Billing Week 3 Pre-Conditions:** Billing Week 3 remains strictly conditional on closure of existing billing remediation blockers, especially **SEC-02** and the enforcement/concurrency requirements.
9. **Cadence as Target:** The one-week delivery cadence is an operational target, not a compromise on engineering, security, or QA acceptance gates.

---

## 2. Phase 1: ACC Product Inventory & Maturity Mapping

### Capability Maturity Classification Scale
- **A: Not Started** — Concept named; no architecture, schema, or code.
- **B: Designed** — Architectural decision record (ADR) or spec exists; no production code.
- **C: Backend Implemented** — Schemas, services, or APIs merged; no user interface.
- **D: Frontend Implemented** — UI screens/components built, but lacking live backend integration.
- **E: Integrated & Functionally Testable** — End-to-end flow connects UI to backend in test/simulator.
- **F: QA Accepted** — Formally verified on staging under defined operational limits.
- **G: Commercially Ready** — Live provider connected, billing enforced, hardened for real customers.

---

### Module-by-Module Audit Inventory

| # | Product Module | Backend / API Status | DB / Migration Status | Frontend Components | Navigation Visibility | Current User Workflow | Maturity State | Target Next State |
|---|---|---|---|---|---|---|:---:|:---:|
| **1** | **IAM & Tenancy** | Complete (`/auth`, `/users`, `/organizations`, `/workspaces`, `/teams`) | Migrations `0000`–`0017`, `0025`–`0030` | `/login`, `/organizations`, `/workspaces`, `/teams`, `/users`, `/roles` | Fully visible under Administration | Login, user invitation, org switching, workspace CRUD, RBAC assignment | **F: QA Accepted** | **G** (Add MFA/SSO) |
| **2** | **Dashboard / Overview** | No summary or aggregation API exists | No summary views | `/` (`OverviewPage`) | Top sidebar item (`/`) | Static text card only; zero dynamic data or metrics | **C: Backend / Stub** | **E** (Metrics, Wallets, Quick Send) |
| **3** | **Contacts & Segments** | Complete CRUD, search, CSV import/export, activity timeline | Migrations `0058`, `0061` | `/contacts`, `/contacts/[id]`, Search, Contact drawer | Visible under Audience | List, view, and create contacts; view timeline. Segments lack dedicated UI | **E: Testable** | **F** (Segments UI, CSV wizard) |
| **4** | **Provider Management** | Registry, health circuits, tenant assignments, capability checks | Migrations `0018`–`0024`, `0032`, `0036` | `/providers`, `/providers/[id]`, Assignment modal | Visible under Infrastructure | View providers, assign to orgs. Test send & enable disabled in R1 | **E: Testable** | **F** (Real credential onboarding) |
| **5** | **Messaging Core** | Transactional queue, claim locking, outbox, delivery webhooks | Migrations `0031`, `0033`, `0034`, `0042`–`0049` | `/messages`, Message list, Message detail modal | Visible under Operations | View message history and attempt timeline. Sending disabled in R1 | **F: QA Accepted** (R1 restricted) | **G** (Lifting R1 disablement) |
| **6** | **SMS Channel** | DLT metadata validator, GSM-7/UCS-2 segmenter, SMPP engine on branch | Schema seeded; no credential table | No `/sms` page; no DLT editor; no segment counter | Absent from navigation | Zero SMS workflows available in UI | **C: Backend (SMPP on branch)** | **E** (SMS Composer & SMPP UI) |
| **7** | **WhatsApp Channel** | Meta Cloud API simulator, template matching, webhook receipt | Schema seeded; pre-approved fixtures | `/whatsapp`, Send test panel, attempt settlement card | Visible under Operations | Fill template form; send button disabled in R1 ("Not available in this release") | **E: Testable** (Simulator) | **E** (Meta Sandbox Adapter & UX) |
| **8** | **RCS Channel** | Card/carousel validator, suggestion chip schemas, simulator | Schema seeded | No `/rcs` page; no card builder | Absent from navigation | Zero RCS workflows in UI | **C: Backend (Simulator)** | **D** (Rich Card Composer) |
| **9** | **Email Channel** | Seeded catalogue code only; no SMTP/SES adapter | Seeded row only | None | Absent from navigation | Zero | **A: Not Started** | **B** (SES Adapter & HTML editor) |
| **10** | **Voice Channel** | Seeded catalogue code only; no SIP/IVR engine | Seeded row only | None | Absent from navigation | Zero | **A: Not Started** | **A** (Deferred) |
| **11** | **Campaigns** | Draft CRUD, audience resolution, scheduler poller, throttling | Migrations `0052`, `0068`, `0069`, `0070` | `/campaigns`, `/campaigns/[id]`, Create modal | Visible under Operations | Author draft campaigns; scheduling and dispatch disabled in R1 | **E: Testable** (Authoring) | **F** (Scheduler unblocking) |
| **12** | **Journeys** | Graph nodes/edges, execution state machine, enrollment API | Migrations `0062`–`0067` | `/journeys`, `/journeys/[id]`, Visual graph viewer | Visible under Operations | Create draft journey, inspect graph; activation disabled in R1 | **D: Frontend Partial** | **E** (Execution runner integration) |
| **13** | **Usage Analytics** | Aggregate volume query by outcome, channel, day | Aggregated from `messages` | `/usage`, `MessageUsageReport` | Visible under Operations | Filter message counts by channel/day. No financial spend data | **E: Testable** (Volume only) | **F** (Billing spend integration) |
| **14** | **Billing & Wallets** | Ledger, rating engine, wallets, credit accounts, read APIs | Migrations `0050`, `0051`, `0053`–`0057`, `0059`, `0060` | **None** (No `/billing` page, no wallet widgets) | **Completely Absent** | **Zero UI workflows** (Customer cannot view balance or recharge) | **C: Backend Implemented** | **E** (Billing Console & Wallet UI) |
| **15** | **Audit & Security** | Tamper-evident audit logging, session rotation, RLS invariants | Migrations `0001`, `0002`, `0013`–`0015` | `/audit-logs`, Audit log table, detail drawer | Visible under Administration | Search and inspect audit trails across all administrative actions | **F: QA Accepted** | **G** |
| **16** | **Settings & Admin** | Custom domains, API keys, suppressions, support cockpit | Migrations `0009`, `0038`–`0040` | `/domains`, `/api-keys`, `/suppressions`, `/support` | Visible under Settings / Support | Manage API keys, lift suppressions, verify domains, inspect support | **E: Testable** | **F** |

---

## 3. Phase 2: Customer-Visible Product Gap Audit

### The Customer Perspective: A Walkthrough of What Fails
When an end-user or tenant administrator logs into ACC at `https://172.16.16.72/`:

1. **Dashboard Empty State:** The user lands on `/`. Instead of an operational dashboard with message delivery charts, wallet balance, active campaigns, or quick actions, they see a static developer card referencing *"Phase 1 & 2 Foundation"*.
2. **The "Ghost" Billing System:**
   - The user cannot see how much credit they have.
   - The user cannot see how much a WhatsApp message or SMS costs.
   - The user cannot recharge funds, view invoices, or download a financial statement.
   - The backend has 11 migrations and hundreds of tests calculating per-attempt pricing and double-entry ledger reservations, but none of it is visible.
3. **The "Read-Only" Traps:**
   - Navigate to `/whatsapp`: The user can fill out recipient numbers and select templates, but the primary button is disabled and reads `"Not available in this release"`.
   - Navigate to `/campaigns`: The user can build a campaign, but selecting "Schedule for Future Time" displays `"(Not available in this release)"`, and the dispatch button is disabled.
   - Navigate to `/journeys`: The user can see a diagram of nodes, but clicking "Activate" or "Enrol" is blocked.
   - Navigate to `/providers`: The operator can view simulator providers, but clicking "Execute Test Send" is disabled with `"Not available in this release"`.
4. **Missing Communication Channels in UI:**
   - **SMS:** There is no way to send an SMS, upload DLT templates, or preview multi-part segment costs.
   - **RCS, Email, Voice:** Completely absent from the interface.

---

## 4. Phase 3: Channel Readiness Assessment

### Channel Comparison Across 16 Production Dimensions

| Dimension | WhatsApp | SMS | RCS | Email | Voice |
|---|:---:|:---:|:---:|:---:|:---:|
| **1. Adapter / Infrastructure** | Simulator ready; Meta Sandbox adapter designed | SMPP v3.4 ready on branch (`feat/sms-r1-recovery`) | Simulator schema ready; MaaP unstarted | None | None |
| **2. Credentials & Config** | Phone ID, Token, WABA ID | SMPP host, port, system_id, password, bind type | Bot ID, Service Account Key | SMTP/SES creds | SIP trunk |
| **3. Provider Onboarding UI** | None (DB fixture only) | None | None | None | None |
| **4. Backend API Support** | Complete (`/messages`, WhatsApp types) | Complete (DLT validation, segment calc) | Schemas & validation complete | Catalogue code only | Catalogue code only |
| **5. Frontend Module** | `/whatsapp` exists | None | None | None | None |
| **6. User Send Workflow** | 80% (blocked by R1 guard) | 0% | 0% | 0% | 0% |
| **7. Template Authoring** | Pre-approved template selector | DLT metadata validator (API only; no UI) | Rich Card / Carousel schemas | None | None |
| **8. Sending / Receiving** | Sending in simulator; receiving via webhook | Submit_sm & DLR on SMPP branch | Simulator only | None | None |
| **9. Delivery Tracking** | Full attempt timeline & status | DLR text parser on branch | Simulator delivery | None | None |
| **10. Ingress Webhooks** | Phase 5.0 HMAC webhook ingress ready | Signed HTTP receipt & SMPP DLR | Simulator only | None | None |
| **11. Usage & Billing** | Integrated into volume usage & rating engine | Integrated into segment rating | Fixed message rate | None | None |
| **12. Safety & Security** | E.164 normalization, consent check, rate limit | DLT template ID pattern matching | URL safety check, domain validation | None | None |
| **13. Conformance Tests** | Complete (`whatsapp-console.spec.ts`) | Complete (`smpp-am1.spec.ts` on branch) | Schema unit tests | None | None |
| **14. Sandbox Readiness** | **100% Ready (Simulator) / Next: Meta Sandbox** | **90% Ready (Fake SMSC on branch)** | **70% Ready (Simulator)** | **0%** | **0%** |
| **15. QA Acceptance** | **Accepted under R1 Disabled** | **Unmerged / Not QA Accepted** | **Not QA Accepted** | **Unstarted** | **Unstarted** |
| **16. Production Readiness** | Needs Meta Cloud API adapter & real creds | Needs SMPP host connectivity & cred store | Needs Google RBM partner access | Needs SES setup | Needs Telco SIP |

### Channel Readiness Ranking & Critical Path
1. **WhatsApp (Rank 1 — Immediate Next Delivery):** Focus: Customer Experience refinement + Meta Cloud API Sandbox integration. No live messaging; test against Meta developer test accounts.
2. **SMS (Rank 2 — Week 2):** Preserve branch `feat/sms-r1-recovery`. Connect SMPP adapter to provider registry, implement secure credential store, and build `/sms` frontend composer with DLT template binding.
3. **RCS (Rank 3 — Follow-on):** RCS Rich Card UI composer; Google RBM partner API adapter; SMS automatic fallback chain.
4. **Email (Rank 4):** Transactional email via Amazon SES.
5. **Voice (Rank 5):** Long-term roadmap.

---

## 5. Phase 4: Restructured Development Roadmap (Weekly Cadence)

### Shared Product Foundations (Built Once, Reused Across Channels)
To maintain the ~1 channel/week target cadence without duplicate code, the following shared UI foundations will be standardized:
1. **Universal Message Composer Component:** Standard layout with recipient selector (individual, tag, segment), channel switch, template picker, variable filler, and live character/cost estimator.
2. **Unified Delivery Status Timeline:** Standardized attempt stepper (Queued -> Dispatched -> Submitted -> Delivered -> Read / Failed) used across WhatsApp, SMS, RCS, and Email.
3. **Provider Credential Onboarding Framework:** Secure configuration dialogs mapping directly to encrypted credentials in the database (`SecretsPort`).
4. **Prepaid Wallet Badge:** Real-time balance display in the header shell across all console pages.

---

### Weekly Delivery Schedule

```mermaid
flowchart TD
    W1["Week 1: WhatsApp Customer Experience + Meta Sandbox Integration"] --> W2["Week 2: SMS Channel Delivery (SMPP + DLT UI)"]
    W2 --> W3["Week 3: Billing Customer Experience & Wallet Pilot (Conditional)"]
    W3 --> W4["Week 4: Campaigns Bulk Execution Engine"]
    W4 --> W5["Week 5: RCS Interactive Messaging & SMS Fallback"]
    W5 --> W6["Week 6: Email Transactional Channel"]
    W6 --> W7["Week 7: Journeys Workflow Automation"]
```

#### Week 1: WhatsApp Customer Experience + Meta Sandbox Integration (IMMEDIATE)
- **Scope Classification:** Customer Experience + Meta Sandbox Integration (NOT live production go-live).
- **Customer Outcome:** Tenant can compose WhatsApp messages using a live contact search picker, preview template variables in real-time with character counting, and test against the Meta Developer Sandbox (or simulator) under controlled authorization.
- **Frontend Work:**
  - Enhance `/whatsapp` with interactive recipient contact lookup against `/contacts`.
  - Add live template variable previewer and validation feedback.
  - Implement real-time dispatch progress polling (1s poll while in-flight -> settlement card).
  - Prepare UI to reflect sandbox dispatch state when pilot-authorized.
- **Backend Work:**
  - Implement `MetaCloudApiSandboxAdapter` implementing `GuardedProviderAdapter` (register `meta_whatsapp_sandbox` in `PROVIDER_ADAPTER_KEYS`).
  - Wire inbound Meta webhook verification (`hub.verify_token` and HMAC-SHA256 signature).
  - Design a pilot-specific messaging authorization mechanism (strictly disabled by default: `PILOT_MESSAGING_ENABLED=false`).
- **Dependencies:** Meta Developer Account test credentials for Sandbox (`META_SANDBOX_PHONE_NUMBER_ID`, `META_SANDBOX_WABA_ID`, `META_SANDBOX_TOKEN`).
- **QA Gate:** Verified against Meta Developer Sandbox test numbers; zero live customer traffic sent; default G-1 guard remains fail-closed.

#### Week 2: SMS Channel Delivery (SMPP + DLT UI)
- **Customer Outcome:** Tenant can compose single or multi-part SMS messages bound to approved DLT templates with live segment cost preview.
- **Frontend Work:**
  - Build `/sms` page with SMS message composer.
  - Real-time GSM-7 vs. Unicode detection and multi-part segment counter (160 / 153 chars).
  - DLT Entity ID and Template ID selector with variable placeholder inputs.
  - Add "SMS" to Navigation Sidebar under Operations.
- **Backend Work:**
  - Integrate and register `smpp.adapter.ts` from preserved branch `feat/sms-r1-recovery`.
  - Add SMPP credential storage table and migration using `SecretsPort`.
  - Connect SMPP outbound submission to `DispatchWorker`.
- **Dependencies:** Access to SMSC simulator / staging gateway (Fake SMSC included in branch).
- **QA Gate:** Multi-part SMS sent to Fake SMSC, segmented accurately, DLT header validated, DLR receipt processed.

#### Week 3: Billing Customer Experience & Wallet Pilot (STRICTLY CONDITIONAL)
- **Condition for Commencement:** **All existing Phase 7 billing remediation blockers must be closed**, including SEC-02 (OpenAPI session enforcement), ledger fact ordering, concurrency reservation locks (`SELECT ... FOR UPDATE`), and dual-control write-off governance.
- **Customer Outcome:** Tenant can view prepaid wallet balance in header, view transaction ledger history, see per-channel usage charges, and platform admin can manually recharge wallets.
- **Frontend Work:**
  - Build `/billing` page with 3 tabs: Overview (Balance & Credit Limit), Ledger History (Cursor-paginated transactions), and Usage Charges (Daily spend breakdown).
  - Add "Billing" to Navigation Sidebar.
  - Add live Wallet Balance pill badge in the application header.
  - Build "Recharge Wallet" modal for platform admins (`POST /billing/operations/recharge`).
- **Backend Work:**
  - Connect existing Phase 7 read APIs (`/billing/account`, `/billing/ledger`, `/billing/usage`) to web client.
  - Implement low-balance alert trigger threshold.
- **Dependencies:** Closure of SEC-02 and Phase 7 remediation blockers.
- **QA Gate:** Tenant balance verified in UI, recharge credited via admin modal, send debits ledger, balance updates on UI.

#### Week 4: Campaigns Bulk Execution Engine
- **Customer Outcome:** Tenant can schedule and launch bulk WhatsApp and SMS campaigns to customer segments, tracking real-time delivery progress bars.
- **Frontend Work:**
  - Unblock "Schedule for Future Time" in `CampaignCreateDialog`.
  - Enable "Dispatch Campaign" button on `/campaigns/[id]`.
  - Add live Campaign Progress card (Total recipients, Sent %, Delivered %, Failed %).
- **Backend Work:**
  - Enable `CAMPAIGN_DISPATCH_ENABLED=true` in release configuration under pilot scope.
  - Verify audience materialization worker (`campaign_recipients`).
  - Enforce wallet balance check before campaign dispatch.
- **QA Gate:** 1,000-contact campaign dispatched, rate-limited at 20 msgs/sec, zero duplicate deliveries.

#### Week 5: RCS Interactive Messaging & Fallback
- **Customer Outcome:** Tenant can send rich interactive cards (with images, suggestion chips, and URL actions) with automated SMS fallback if RCS is undelivered.
- **Frontend Work:**
  - Build `/rcs` visual card composer with live smartphone preview.
  - Add action buttons builder (Open URL, Dial Phone).
- **Backend Work:**
  - Integrate Google RBM partner API adapter.
  - Wire cross-channel fallback (RCS failure -> SMS dispatch).
- **QA Gate:** RCS card delivered; simulated device timeout triggers automatic SMS fallback within 60 seconds.

#### Week 6: Email Transactional Channel
- **Customer Outcome:** Tenant can send transactional emails with HTML content and attachments, tracking delivery and bounce rates.
- **Frontend Work:**
  - Build `/email` page with rich text / HTML editor and subject/sender configuration.
- **Backend Work:**
  - Implement Amazon SES / SMTP adapter.
  - Add email bounce/complaint webhook processor.
- **QA Gate:** Email dispatched, DKIM/SPF verified, open/click tracked via webhook.

#### Week 7: Journeys Workflow Engine & Automation
- **Customer Outcome:** Tenant can activate visual customer journeys triggered by API events or contact tag additions.
- **Frontend Work:**
  - Unblock "Activate" and "Resume" on `/journeys/[id]`.
  - Add interactive node configuration drawers.
- **Backend Work:**
  - Enable `JOURNEY_RUNNER_ENABLED=true`.
  - Wire event intake backlog processor to journey runner queue.
- **QA Gate:** Journey trigger enrolled, delay node waited, send node attributed and delivered.

---

## 6. Phase 5: Billing Product Track & Remediation Blockers

### Prerequisite Remediation Blockers (Must Be Closed Before Week 3 UI)
1. **SEC-02 Security Boundaries:** Billing routes (`/api/v1/organizations/:id/billing/*`) must strictly require authenticated user sessions with `billing.read` or `billing.manage` permissions; API keys must receive `403` fail-closed.
2. **Concurrency & Reservation Safety:** Ensure `funds_reservations` in `POST /messages` strictly executes `SELECT ... FOR UPDATE` on `wallets` to eliminate double-spend risks during concurrent burst dispatches.
3. **Ledger Fact Ordering:** Fix `phase7-6c` deterministic fact sequencing so ledger balance aggregations always reflect chronological settlement events.
4. **Reconciliation Job Automation:** Schedule `billing:reconcile` (Phase 7-7a) to execute every 24 hours as a background cron job to report ledger-to-wallet variance.
5. **Dual-Control Governance:** Enforce dual-controlled operator write-off and adjustment flows per Policy U.

### Bounded Pilot Scope vs. Full Commercial Billing

```
┌────────────────────────────────────────────────────────┐
│             PILOT BILLING SCOPE (Week 3)               │
│ - Prepaid Wallet balance widget in header              │
│ - /billing page (Account Overview, Ledger History)     │
│ - Daily channel spend breakdown (/billing/usage)       │
│ - Manual operator recharge modal with audit reference  │
│ - Low-balance banner (< 100 credits)                   │
└───────────────────────────┬────────────────────────────┘
                            │
┌───────────────────────────▼────────────────────────────┐
│          COMMERCIAL BILLING SCOPE (Post-Pilot)         │
│ - Payment Gateway integration (Razorpay / Stripe)      │
│ - Auto-recharge threshold rules                        │
│ - GST invoice generation (PDF download)                │
│ - Multi-currency support & custom tax rules            │
│ - Automated night-time reconciliation job scheduler    │
└────────────────────────────────────────────────────────┘
```

---

## 7. Phase 6: Standardized Release Acceptance Checklist (Definition of Done)

Every channel and product module must pass all 12 acceptance gates before signoff:

```markdown
### Product Module Acceptance Gate (Definition of Done)

- [ ] 1. Backend & API Completeness: All endpoints implemented, input DTOs validated, OpenAPI schema updated.
- [ ] 2. Frontend & Navigation: Dedicated console page exists, discoverable in sidebar navigation, responsive.
- [ ] 3. End-to-End User Workflow: Logged-in customer can complete the primary task without manual API calls.
- [ ] 4. Multi-Tenant Isolation & RLS: Verified zero cross-tenant leakage; RLS policies enforced on all tables.
- [ ] 5. Five-Scope RBAC Gating: Permissions enforced on API and UI (unauthorized actions hidden or disabled).
- [ ] 6. Zero Dead Action Elements: No buttons that log to console, trigger 404/500, or fail silently.
- [ ] 7. Error & Validation Feedback: User-friendly error toast/alert displayed for every failure category.
- [ ] 8. State Resilience: Skeleton loaders for pending queries; clean, actionable empty states.
- [ ] 9. Automated Test Coverage: Unit tests, API integration tests, and Playwright browser E2E specs passing.
- [ ] 10. QA Staging Verification: Deployed on QA host with C12 disk policy and zero unapplied migration drift.
- [ ] 11. Security & PII Protection: Recipient phone/email masked; zero credentials or plaintext tokens in logs.
- [ ] 12. Runbook & Handoff Documentation: Operational guide, environment variables, and rollback steps documented.
```

---

## 8. Phase 7: Claude Immediate Execution Handoff (Week 1)

### Assignment: Week 1 — WhatsApp Customer Experience & Meta Sandbox Integration
Claude is tasked with completing the **WhatsApp Console Usability & Meta Sandbox Integration**.

### Task Breakdown & Classification

#### Group A: Immediate Start (No External Blockers, No Security Review Required)
- **Task A.1 (Contact Lookup Picker):** Enhance `apps/web/src/components/whatsapp/whatsapp-send-panel.tsx` by adding a searchable contact dropdown querying `GET /api/v1/workspaces/:wid/contacts` to auto-populate the recipient E.164 phone field.
- **Task A.2 (Template Variable Filler & Live Preview):** In `WhatsAppSendPanel`, render dynamic input fields for each detected variable (`{{1}}`, `{{2}}`, etc.) with real-time text replacement preview and character counter.
- **Task A.3 (Real-Time In-Flight Polling):** Update `apps/web/src/app/(console)/whatsapp/page.tsx` and `apps/web/src/components/whatsapp/use-message-polling.ts` to poll `GET /api/v1/messages/:id` every 1s while status is non-terminal (`queued`, `routing`, `submitting`), smoothly transitioning to `AttemptHistoryCard` upon submission-terminal settlement (`accepted`, `failed`, `outcome_unknown`).
- **Task A.4 (Meta Cloud API Payload Serializer Unit Tests):** Create `apps/api/src/messages/whatsapp/meta-payload.serializer.ts` with comprehensive unit tests (`meta-payload.serializer.spec.ts`) for template messages and freeform text per Meta Graph API v21.0 specification.

#### Group B: Security Design Review Required (Pre-Implementation Architectural Gates)
- **Task B.1 (Pilot Authorization Mechanism Design):**
  - Author the security design proposal for a tenant capability (`PILOT_MESSAGING_ENABLED`) that permits messaging for authorized pilot tenants while keeping G-1 in force globally.
  - **Invariant:** Must default to `false`. Requires separate CTO approval and independent review before merge.
- **Task B.2 (Secure Credential Storage Schema):**
  - Design the credential model using `SecretsPort` / KMS for Meta Cloud API access tokens and WABA IDs.
  - **Invariant:** Zero plaintext tokens or keys in Git, database seeds, or test fixtures.

#### Group C: Requires Meta Sandbox Test Credentials (External Dependency)
- **Task C.1 (Meta Sandbox Integration Suite):**
  - Wire `MetaCloudApiSandboxAdapter` to execute live HTTP test sends against Meta's Graph API Sandbox endpoint (`https://graph.facebook.com/v21.0/...`).
  - **Prerequisite:** Operator provisions `META_SANDBOX_PHONE_NUMBER_ID`, `META_SANDBOX_WABA_ID`, `META_SANDBOX_TOKEN` into the local developer test environment.

---

### Measurable Acceptance Criteria for Week 1

To achieve formal sign-off for Week 1 (WhatsApp Customer Experience + Meta Sandbox Integration), the implementation must satisfy all four acceptance gates:

#### Gate 1: Console Usability & Customer Experience
- [x] **Contact Picker Dropdown:** `WhatsAppSendPanel` integrates a searchable contact lookup querying `GET /api/v1/workspaces/:wid/contacts` (`sort=-createdAt`, gated by `contacts.read`). Selecting an active phone identity auto-populates the recipient E.164 phone number.
- [x] **Dynamic Variable Form & Live Preview:** When an approved template with parameters (`{{1}}`, `{{2}}`, etc.) is selected, corresponding input fields dynamically generate. A real-time preview card renders the interpolated message body with character counter.
- [x] **In-Flight Dispatch Polling:** After dispatch initiation, the console polls `GET /api/v1/messages/:id` every 1,000 ms while the message is in non-terminal state (`queued`, `routing`, `submitting`), cleanly transitioning to `AttemptHistoryCard` upon reaching a submission-terminal state (`accepted`, `failed`, `outcome_unknown`), with 429/exponential backoff and 60s timeout pause/resume.
- [x] **State Resilience & Empty States:** Handles empty contact list, contact-fetch errors, empty template list, missing WhatsApp channel, and API network dropouts gracefully with contextual error banners and zero unhandled console exceptions.

#### Gate 2: Meta Cloud API Sandbox Adapter & Serialization
- [ ] **Adapter Contract Implementation (Task C.1 — Deferred):** `MetaCloudApiSandboxAdapter` implements `GuardedProviderAdapter` and is registered under `PROVIDER_ADAPTER_KEYS = ['simulator', 'meta_whatsapp_sandbox']`. *(Pending CTO authorization & sandbox credentials; `PROVIDER_ADAPTER_KEYS` remains `['simulator']`.)*
- [x] **Payload Serialization (Task A.4):** `apps/api/src/messages/whatsapp/meta-payload.serializer.ts` formats Meta Graph API v21.0 JSON payloads for template messages (header, body, button parameters, named parameters) and freeform text messages.
- [x] **Response & Error Mapping (Task A.4):** Pure helper functions map Meta Graph API response (`messages[0].id`) to `providerMessageId` (`wamid`) and map Meta HTTP error codes (190, 131030, 132000, 130429, 131000, etc.) into ACC's `ProviderFailure` taxonomy. *(Not yet wired into a live adapter.)*
- [ ] **Inbound Webhook Verification (Task C.1 — Deferred):** Webhook ingress verifies Meta's `hub.verify_token` GET challenge and validates inbound POST payload signatures using HMAC-SHA256 against the configured app secret.

#### Gate 3: Security Invariants & Disablement Integrity
- [x] **Global Disablement Default:** `RELEASE_MESSAGING_DISABLED=true` remains enforced across all 14 `@ReleaseMessagingGuarded()` handlers returning `409 MESSAGING_NOT_AVAILABLE` before validation or database writes.
- [ ] **Fail-Closed Pilot Gate (Task B.1 — Design Proposed in ADR-019):** `PILOT_MESSAGING_ENABLED=false` implementation deferred pending independent security architecture review and explicit CTO authorization.
- [x] **Zero Live Traffic Invariant:** Zero messages transmitted to live customer phone numbers; zero outbound Meta network calls exist in code.
- [ ] **Credential Security Lifecycle (Task B.2 — Design Proposed in ADR-020):** Zero credentials, access tokens, app secrets, or WABA IDs exist in Git, migrations, fixtures, or logs; runtime `SecretsPort` wiring for Meta credentials deferred to C.1.

#### Gate 4: Test Coverage & Verification Evidence
- [x] **Serializer Unit Test Suite:** `apps/api/src/messages/whatsapp/meta-payload.serializer.spec.ts` passing (covering E.164 normalization, text/template/named/media/button validation, response parsing, and error classification).
- [x] **Frontend Hook & Component Tests:** `apps/web/src/components/whatsapp/use-message-polling.test.ts`, `whatsapp-templates.test.ts`, and `whatsapp-send-panel.test.ts` passing.
- [x] **Isolated Browser Behavioral Suite:** `apps/web/e2e/whatsapp-week1/` (esbuild + Playwright Chromium against mocked API routes, zero backend egress) verifying contact picker, org-switch isolation, identity resolution race guards, and live polling lifecycle.
- [ ] **Full-Stack Live E2E Conformance:** Live-stack Playwright suite (`apps/web/e2e/whatsapp-console.spec.ts`) covering template creation + contact picker + dispatch against a running API/DB when G-1 pilot/sandbox testing is authorized.
- [x] **Zero Migration Drift:** Zero database migrations applied during Week 1.

---

## 9. Phase 8: Authoritative Risk Register & Strategic Dependencies

### Strategic Cross-Module Dependencies

| Dependency ID | Prerequisite Milestone | Consuming Module | Description & Critical Path Alignment |
|---|---|---|---|
| **DEP-01** | Meta Developer Account | Week 1: WhatsApp | Access to Meta Developer Console to create sandbox test app, test phone number, and access token. |
| **DEP-02** | Independent Security Review | Week 1: Pilot Gate | Mandatory independent security review of the `PILOT_MESSAGING_ENABLED` tenant authorization architecture before any pilot sending code is merged. |
| **DEP-03** | `feat/sms-r1-recovery` Preservation | Week 2: SMS Delivery | Preserved branch `feat/sms-r1-recovery` containing SMPP v3.4 client session engine, PDU submit plan, and Fake SMSC test harness. Must NOT be rebased or overwritten. |
| **DEP-04** | SMSC Simulator / Host Gateway | Week 2: SMS Delivery | Network access to Fake SMSC or test SMPP gateway for PDU session bind and DLR reception testing. |
| **DEP-05** | SEC-02 Security Remediation | Week 3: Billing Pilot | Complete closure and independent security verification of SEC-02 (enforcing user session authentication and blocking API keys on `/billing/*`). |
| **DEP-06** | Concurrency Lock Architecture | Week 3: Billing Pilot | Verification of `SELECT ... FOR UPDATE` row locks on `wallets` table during message funds reservation to eliminate double-spend race conditions. |
| **DEP-07** | C12 Host Disk Storage Policy | All Deployments | Maintenance of >= 10 GB free root space and staging on `/mnt/data/acc/` on QA host `172.16.16.72`. |

---

### Authoritative Risk Register

| Risk ID | Category | Risk Description | Prob. | Impact | Severity | Preventive Mitigation | Contingency & Recovery Plan | Owner |
|---|---|---|:---:|:---:|:---:|---|---|:---:|
| **RSK-01** | **Safety & Security** | Inadvertent transmission of live messages to real recipients prior to commercial release. | Low | Critical | **S1** | G-1 `RELEASE_MESSAGING_DISABLED=true` remains default; pilot authorization defaults to `PILOT_MESSAGING_ENABLED=false` and requires explicit CTO approval. Test numbers restricted to Meta sandbox whitelist. | Immediate kill-switch via `RELEASE_MESSAGING_DISABLED=true`; database outbox worker process termination; carrier/provider token revocation. | CTO / QA Lead |
| **RSK-02** | **Security & Compliance** | Exposure of Meta API tokens, app secrets, or SMPP credentials in source code, Git commits, or QA logs. | Low | Critical | **S1** | All secrets injected via environment variables through `SecretsPort`; strict Gitleaks pre-commit hooks; redact tokens in nestjs-pino logger. | Immediate token revocation via Meta Developer Console; git history purge if committed; security incident disclosure. | Security Lead / Claude |
| **RSK-03** | **Architecture & Continuity** | Overwriting, accidental deletion, or divergence of the preserved `feat/sms-r1-recovery` branch. | Low | High | **S2** | Branch protected on origin; local branch tracked and backed up. Week 2 work will branch from the frozen recovery commit. | Restore from preserved git commit ref `c64fcffebec25d2ec9edf22a55024f2045a1b29e` or local clone backups. | Lead Engineer |
| **RSK-04** | **Financial Integrity** | Double-spend or wallet balance corruption under high concurrency during burst message dispatch. | Med | Critical | **S1** | Mandatory requirement that Week 3 Billing commence ONLY after concurrency reservation locks (`SELECT ... FOR UPDATE`) are formally proven and audited. | Isolate billing to read-only mode; run nightly reconciliation job (`billing:reconcile`) to flag balance variances. | Billing Lead / Auditor |
| **RSK-05** | **Infrastructure & QA** | Disk exhaustion on QA host root filesystem (`/`) during Docker builds, causing test failures or service outage. | Med | High | **S2** | Strict adherence to C12 Disk Policy: candidate images staged exclusively on `/mnt/data`; automated pre-deployment disk checks; retain >= 10 GB headroom. | Execute approved surgical image cleanup (reclaiming ~8.6 GB); fail-safe container prune of stopped build containers. | QA Engineer |
| **RSK-06** | **Third-Party Service** | Meta Graph API sandbox token expiration (24h temporary tokens) or unexpected API rate limits blocking QA. | High | Med | **S3** | Implement developer runbook for generating 60-day System User tokens; implement exponential backoff on HTTP 429 responses. | Fall back to local Meta Cloud API simulator for continuous automated regression testing. | Claude / Integrations |
| **RSK-07** | **Data Integrity** | Unintended database schema migration drift between candidate releases. | Low | Critical | **S1** | Automated migration verification (`0 migrations applied`) mandatory on every deployment before container startup. | Roll back to verified pre-deployment PostgreSQL backup snapshot under `/mnt/data/acc/backups/`. | Database Lead |
| **RSK-08** | **Project Delivery** | Scope creep expanding pilot channel implementations into full commercial billing/gateway features, delaying weekly cadence. | High | Med | **S3** | Enforce strict boundaries between Bounded Pilot Scope and Commercial Scope (Phase 5 matrix). One-week cadence is an operational target, not a compromise on engineering gates. | Defer commercial features (Razorpay, Stripe, GST PDF invoicing) to post-pilot roadmap. | Product Manager |
