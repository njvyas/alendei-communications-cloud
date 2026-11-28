/**
 * Release 1 (CTO decision G-2, 28-Nov-2026): the console's view of `RELEASE_MESSAGING_DISABLED`.
 *
 * `NEXT_PUBLIC_RELEASE_MESSAGING_DISABLED` is compiled into the bundle (`deploy/web.Dockerfile`,
 * default `true` for release images). When it is `'true'`, sending, provider activation and
 * sending-related journey actions are shown as unavailable and their handlers return before any
 * API call. This only supplements the backend: the API refuses the same routes with
 * 409 `MESSAGING_NOT_AVAILABLE` whatever the console does.
 */
export const NOT_AVAILABLE_IN_RELEASE = 'Not available in this release';

export function isMessagingDisabledInRelease(): boolean {
  return process.env.NEXT_PUBLIC_RELEASE_MESSAGING_DISABLED === 'true';
}
