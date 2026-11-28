/**
 * Release 1 G-1 (Gemini F-03): the operator command line refuses `resume` like the API does.
 * Kept under src/cli: only CLI code may import CLI modules (dev-fixture.sec-spec).
 */
import { assertAutomationResumeAllowed } from './automation-control';

describe('Release 1 G-1: the automation-control command line refuses resume (Gemini F-03)', () => {
  const refused = (
    env: Record<string, string | undefined>,
    command: 'resume' | 'pause' | 'revoke' | 'status' = 'resume',
  ) => {
    try {
      assertAutomationResumeAllowed(command, env as NodeJS.ProcessEnv);
      return false;
    } catch {
      return true;
    }
  };
  it.each([
    [{ APP_ENV: 'staging', RELEASE_MESSAGING_DISABLED: 'true' }, true],
    [{ APP_ENV: 'staging' }, true],
    [{ APP_ENV: 'staging', RELEASE_MESSAGING_DISABLED: '' }, true],
    [{ APP_ENV: 'production' }, true],
    [{ APP_ENV: 'staging', RELEASE_MESSAGING_DISABLED: 'false' }, false],
    [{ APP_ENV: 'development' }, false],
    [{ APP_ENV: 'development', RELEASE_MESSAGING_DISABLED: 'true' }, true],
  ])('resume with %j: refused=%s', (env, expected) => {
    expect(refused(env)).toBe(expected);
  });
  it.each(['pause', 'revoke', 'status'] as const)(
    '%s is never refused by the release rule',
    (command) => {
      expect(refused({ APP_ENV: 'staging', RELEASE_MESSAGING_DISABLED: 'true' }, command)).toBe(
        false,
      );
    },
  );
});
