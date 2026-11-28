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
 * `release-messaging.architecture.spec.ts`.
 */
export const RELEASE_MESSAGING_GUARDED = 'acc:release-messaging-guarded';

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
      throw new AppException({
        status: HttpStatus.CONFLICT,
        code: ERROR_CODES.MESSAGING_NOT_AVAILABLE,
        message: 'Message sending and outbound automation are not available in this release.',
      });
    }
    return next.handle();
  }
}
