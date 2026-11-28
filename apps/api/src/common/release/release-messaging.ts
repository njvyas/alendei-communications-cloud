import {
  HttpStatus,
  Injectable,
  SetMetadata,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ERROR_CODES } from '@acc/contracts';
import type { Observable } from 'rxjs';

import { AppException } from '../errors/app.exception';
import { AppConfigService } from '../../config/app-config.service';

/**
 * Release 1 (CTO decision G-1, 28-Nov-2026): the routes that can send a message, activate a
 * provider for sending, or start outbound automation execution. The exact set is pinned by
 * `release-messaging.spec.ts`.
 */
export const RELEASE_MESSAGING_GUARDED = 'acc:release-messaging-guarded';

/** The one Release 1 refusal: 409 `MESSAGING_NOT_AVAILABLE`, not retryable. */
export function messagingNotAvailable(): AppException {
  return new AppException({
    status: HttpStatus.CONFLICT,
    code: ERROR_CODES.MESSAGING_NOT_AVAILABLE,
    message: 'Message sending and outbound automation are not available in this release.',
  });
}

/**
 * For the paths inside a service that reach the same outbound state as a guarded route through an
 * unguarded one (a campaign created or updated into `scheduled`; an active journey's version
 * promoted on publish). Throws the same refusal as the interceptor while the flag is on.
 */
export function assertMessagingAvailable(config: AppConfigService): void {
  if (config.release.messagingDisabled) throw messagingNotAvailable();
}

/** Marks a route as refused while `RELEASE_MESSAGING_DISABLED` is on. */
export const ReleaseMessagingGuarded = () => SetMetadata(RELEASE_MESSAGING_GUARDED, true);

/**
 * The central enforcement point (global interceptor, `app.module.ts`). Interceptors run after
 * every guard, so an unauthenticated caller still gets 401; and before pipes and the handler, so a
 * refused request is not validated, claims no idempotency key and writes nothing. It adds a
 * refusal only: every existing check (flags, permissions, RLS) stays in force behind it.
 */
@Injectable()
export class ReleaseMessagingInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly config: AppConfigService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (
      this.config.release.messagingDisabled &&
      this.reflector.get<boolean>(RELEASE_MESSAGING_GUARDED, context.getHandler()) === true
    ) {
      throw messagingNotAvailable();
    }
    return next.handle();
  }
}
