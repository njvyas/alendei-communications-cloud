import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { NOT_AVAILABLE_IN_RELEASE, isMessagingDisabledInRelease } from './release';

/**
 * Release 1 G-2 (CTO decision, 28-Nov-2026): the console marks sending, provider activation and
 * sending-related journey actions as unavailable when NEXT_PUBLIC_RELEASE_MESSAGING_DISABLED is
 * 'true'. The backend refusal (409 MESSAGING_NOT_AVAILABLE) is authoritative; this is the UI half.
 */
describe('Release 1 G-2: release messaging switch (console)', () => {
  const KEY = 'NEXT_PUBLIC_RELEASE_MESSAGING_DISABLED';
  const withValue = (value: string | undefined, run: () => void) => {
    const saved = process.env[KEY];
    if (value === undefined) delete process.env[KEY];
    else process.env[KEY] = value;
    try {
      run();
    } finally {
      if (saved === undefined) delete process.env[KEY];
      else process.env[KEY] = saved;
    }
  };

  it('is on only for the exact value "true"', () => {
    withValue('true', () => assert.equal(isMessagingDisabledInRelease(), true));
    for (const v of [undefined, '', 'false', 'TRUE', '1'])
      withValue(v, () => assert.equal(isMessagingDisabledInRelease(), false));
  });

  it('uses the release wording', () => {
    assert.equal(NOT_AVAILABLE_IN_RELEASE, 'Not available in this release');
  });

  // Review F-04 (G-1/G-2 independent review): exact guard conditions and per-control marking, so
  // an inverted condition, a missing label or a missing disabled condition is caught.
  it('the enabling-direction guards are exact (disable, drain, pause and archive stay available)', () => {
    const SRC = join(__dirname, '..');
    const read = (f: string) => readFileSync(join(SRC, f), 'utf8');
    assert.match(
      read('components/organizations/provider-assignment-dialogs.tsx'),
      /if \(!isDisable && isMessagingDisabledInRelease\(\)\) return;/,
    );
    assert.match(
      read('components/providers/provider-transition-dialog.tsx'),
      /if \(transition === 'enable' && isMessagingDisabledInRelease\(\)\) return;/,
    );
    assert.match(
      read('components/journeys/journey-detail-view.tsx'),
      /if \(\(action === 'activate' \|\| action === 'resume'\) && isMessagingDisabledInRelease\(\)\) return;/,
    );
    assert.match(
      read('components/campaigns/campaign-create-dialog.tsx'),
      /if \(scheduleMode === 'scheduled' && isMessagingDisabledInRelease\(\)\) \{/,
    );
  });

  it('each gated control is disabled and labelled by the switch', () => {
    const SRC = join(__dirname, '..');
    // [file, gated controls, NOT_AVAILABLE_IN_RELEASE uses]: each button carries the wording twice
    // (title + label), the campaign option once; plus the import. Exact, so a removed label fails.
    const cases: Array<[string, number, number]> = [
      ['components/messages/message-dispatch-dialog.tsx', 1, 3],
      ['components/whatsapp/whatsapp-send-panel.tsx', 1, 3],
      ['components/providers/provider-create-dialog.tsx', 1, 3],
      ['components/providers/provider-test-send-panel.tsx', 1, 3],
      ['components/providers/provider-transition-dialog.tsx', 1, 3],
      ['components/organizations/provider-assignment-dialogs.tsx', 3, 7],
      ['components/journeys/journey-detail-view.tsx', 3, 7],
      ['components/campaigns/campaign-create-dialog.tsx', 1, 2],
    ];
    for (const [file, controls, uses] of cases) {
      const text = readFileSync(join(SRC, file), 'utf8');
      const disabled = text.match(/disabled=\{[^}]*isMessagingDisabledInRelease\(\)/g) ?? [];
      assert.equal(disabled.length, controls, `${file}: disabled conditions`);
      const labels = text.match(/NOT_AVAILABLE_IN_RELEASE/g) ?? [];
      assert.equal(labels.length, uses, `${file}: NOT_AVAILABLE_IN_RELEASE uses`);
    }
    const detail = readFileSync(join(SRC, 'components/campaigns/campaign-detail-view.tsx'), 'utf8');
    assert.match(
      detail,
      /isMessagingDisabledInRelease\(\)\s*\?\s*NOT_AVAILABLE_IN_RELEASE\s*:\s*'Dispatch \(Backend Pending\)'/,
    );
  });

  it('every component that calls a guarded API checks the switch before the call', () => {
    const SRC = join(__dirname, '..');
    const cases: Array<[string, RegExp]> = [
      ['components/messages/message-dispatch-dialog.tsx', /messagesApi\.send\(/],
      ['components/whatsapp/whatsapp-send-panel.tsx', /messagesApi\.send\(/],
      ['components/providers/provider-create-dialog.tsx', /providersApi\.create\(/],
      ['components/providers/provider-test-send-panel.tsx', /providersApi\.testSend\(/],
      ['components/providers/provider-transition-dialog.tsx', /providersApi\.enable\(/],
      [
        'components/organizations/provider-assignment-dialogs.tsx',
        /providerAssignmentsApi\.create\(/,
      ],
      [
        'components/organizations/provider-assignment-dialogs.tsx',
        /providerAssignmentsApi\.update\(/,
      ],
      [
        'components/organizations/provider-assignment-dialogs.tsx',
        /providerAssignmentsApi\.enable\(/,
      ],
      ['components/journeys/journey-detail-view.tsx', /journeysApi\.enrolContacts\(/],
      ['components/journeys/journey-detail-view.tsx', /journeysApi\.activate\(/],
      ['components/journeys/journey-detail-view.tsx', /journeysApi\.resume\(/],
    ];
    for (const [file, call] of cases) {
      const text = readFileSync(join(SRC, file), 'utf8');
      const at = text.search(call);
      assert.ok(at > 0, `${file}: ${call} not found`);
      const handlerStart = text.lastIndexOf('const handle', at);
      const guard = text.indexOf('isMessagingDisabledInRelease()', handlerStart);
      assert.ok(
        guard > handlerStart && guard < at,
        `${file}: the handler calling ${call} must check isMessagingDisabledInRelease() first`,
      );
    }
  });
});
