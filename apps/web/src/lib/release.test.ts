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
