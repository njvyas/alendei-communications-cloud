/**
 * Imported first by `release-messaging-disabled.int-spec.ts` (Release 1, CTO decision G-1).
 * Configuration is validated once, when the application module is loaded, so the flag must be set
 * before anything imports it. `setup-env.ts` already sets `DISPATCH_WORKER_ENABLED=false`, which the
 * flag requires (`releaseMessagingProblems`); every other suite runs with the flag off.
 */
process.env.RELEASE_MESSAGING_DISABLED = 'true';
