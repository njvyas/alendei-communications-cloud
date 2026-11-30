import {
  ArgumentsHost,
  Catch,
  HttpException,
  HttpStatus,
  Logger,
  Optional,
  type ExceptionFilter,
} from '@nestjs/common';
import type { Request, Response } from 'express';

import { ERROR_CODES, isRetryableErrorCode, type ApiErrorResponse } from '@acc/contracts';

import { RequestContext } from '../context/request-context';
import { AppException } from '../errors/app.exception';
import { safeErrorFacts } from '../errors/safe-error-facts';
import { MetricsService } from '../../observability/metrics.service';
import {
  INGRESS_REFUSED_MESSAGE,
  INGRESS_UNIFORM_NOT_FOUND_MESSAGE,
  ingressTemplate,
} from '../../webhooks/ingress-path';

interface NormalizedError {
  status: number;
  code: string;
  message: string;
  retryable: boolean;
  details?: Record<string, unknown>;
  logContext?: Record<string, unknown>;
}

const STATUS_CODE_FALLBACKS: Readonly<Record<number, string>> = {
  [HttpStatus.BAD_REQUEST]: ERROR_CODES.VALIDATION_FAILED,
  [HttpStatus.UNAUTHORIZED]: ERROR_CODES.AUTH_CREDENTIAL_REQUIRED,
  [HttpStatus.FORBIDDEN]: ERROR_CODES.AUTHZ_PERMISSION_DENIED,
  [HttpStatus.NOT_FOUND]: ERROR_CODES.RESOURCE_NOT_FOUND,
  [HttpStatus.CONFLICT]: ERROR_CODES.RESOURCE_CONFLICT,
  [HttpStatus.TOO_MANY_REQUESTS]: ERROR_CODES.RATE_LIMIT_EXCEEDED,
  [HttpStatus.SERVICE_UNAVAILABLE]: ERROR_CODES.SERVICE_UNAVAILABLE,
};

/**
 * Turns every thrown value into the one error envelope the API contract defines
 * (`API.md` §7).
 *
 * Internal failure detail never reaches the client: an unexpected error is
 * reported as `INTERNAL_ERROR` with the correlation id, and the actual exception
 * is logged server-side under that same id. `details` is only ever populated
 * from deliberately-constructed structured validation output, never from an
 * exception's internal state.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  /**
   * Optional so the filter can still be constructed on its own (as the test
   * harness does); the application's `APP_FILTER` instance always receives it.
   */
  constructor(@Optional() private readonly metrics?: MetricsService) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const response = http.getResponse<Response>();
    const request = http.getRequest<Request>();
    const correlationId = RequestContext.correlationId();

    // Webhook log-redaction remediation G-5/G-6: on any ingress-like URL (either form, or any
    // encoded, doubled-slash or extra-segment variant of a `/webhooks` path) the route is logged
    // as a fixed template, a framework exception's message (Nest's 404 is "Cannot POST <path>")
    // is replaced by a fixed one, and a 5xx line carries the error's class name and code only —
    // never its message or stack, which can quote request input.
    const ingressRoute = ingressTemplate(request.originalUrl ?? request.url);
    const normalized =
      ingressRoute === null
        ? this.normalize(exception)
        : this.forIngress(this.normalize(exception), exception);
    this.countOrganizationStatusRefusal(normalized);

    const body: ApiErrorResponse = {
      error: {
        code: normalized.code,
        message: normalized.message,
        correlationId,
        retryable: normalized.retryable,
        ...(normalized.details ? { details: normalized.details } : {}),
      },
    };

    const logPayload = {
      correlationId,
      code: normalized.code,
      status: normalized.status,
      method: request.method,
      route: ingressRoute ?? request.route?.path ?? request.path,
      ...normalized.logContext,
    };

    if (normalized.status >= HttpStatus.INTERNAL_SERVER_ERROR && ingressRoute !== null) {
      this.logger.error({ ...logPayload, ...safeErrorFacts(exception) });
    } else if (normalized.status >= HttpStatus.INTERNAL_SERVER_ERROR) {
      this.logger.error(logPayload, exception instanceof Error ? exception.stack : undefined);
    } else {
      this.logger.warn(logPayload);
    }

    response.status(normalized.status).json(body);
  }

  /**
   * ROADMAP §4d: refusals caused by organization status are counted here, at
   * the one point every refused request leaves the API, so each refused request
   * is counted exactly once whichever layer refused it. The places that raise
   * such a refusal (selection and API-key binding, ADR-012 F-4; the F-5 guard,
   * the in-transaction `assertOrganizationActive` check and the organization
   * service) name the refused status in `logContext.refusedOrganizationStatus`;
   * an error without it — including a lifecycle conflict on an active
   * organization — is not counted. `operation` is `access` for the F-4 `403`s
   * and `mutation` for the F-5 `409`.
   *
   * The status is read from the error rather than written here as literals:
   * the committed OpenAPI plugin metadata (Phase 1C.3) orders enum values by
   * TypeScript's literal-type creation order, which new literals in this
   * early-loaded file would change.
   */
  private countOrganizationStatusRefusal(error: NormalizedError): void {
    const status = error.logContext?.['refusedOrganizationStatus'];
    if (!this.metrics || typeof status !== 'string') return;
    this.metrics.organizationStatusRefusals.inc({
      status,
      operation: error.code === ERROR_CODES.ORGANIZATION_LIFECYCLE_CONFLICT ? 'mutation' : 'access',
    });
  }

  /**
   * On the ingress, only an `AppException` — built deliberately, with a fixed, path-free message —
   * keeps its message and details. A framework `HttpException` (Nest's route-not-found 404 echoes
   * the request path; a parser error can quote the body) gets a fixed message and no details.
   */
  private forIngress(normalized: NormalizedError, exception: unknown): NormalizedError {
    if (exception instanceof AppException || !(exception instanceof HttpException)) {
      return normalized;
    }
    const { details: _details, ...rest } = normalized;
    return {
      ...rest,
      message:
        normalized.status === HttpStatus.NOT_FOUND
          ? INGRESS_UNIFORM_NOT_FOUND_MESSAGE
          : INGRESS_REFUSED_MESSAGE,
    };
  }

  private normalize(exception: unknown): NormalizedError {
    if (exception instanceof AppException) {
      return {
        status: exception.getStatus(),
        code: exception.code,
        message: exception.message,
        retryable: exception.retryable,
        ...(exception.details ? { details: exception.details } : {}),
        ...(exception.logContext ? { logContext: exception.logContext } : {}),
      };
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const payload = exception.getResponse();
      const code = STATUS_CODE_FALLBACKS[status] ?? ERROR_CODES.INTERNAL_ERROR;
      return {
        status,
        code,
        message: this.messageFrom(payload, exception.message),
        retryable: isRetryableErrorCode(code),
        ...(this.detailsFrom(payload) ? { details: this.detailsFrom(payload)! } : {}),
      };
    }

    return {
      status: HttpStatus.INTERNAL_SERVER_ERROR,
      code: ERROR_CODES.INTERNAL_ERROR,
      // Deliberately generic: an unexpected failure discloses nothing about
      // internal structure to the caller.
      message: 'An unexpected error occurred',
      retryable: false,
    };
  }

  private messageFrom(payload: string | object, fallback: string): string {
    if (typeof payload === 'string') return payload;
    if (payload && typeof payload === 'object' && 'message' in payload) {
      const message = (payload as { message: unknown }).message;
      if (typeof message === 'string') return message;
      if (Array.isArray(message)) return 'Request validation failed';
    }
    return fallback;
  }

  /**
   * Structured issues from a `HttpException` Nest built itself.
   *
   * `AppException` already carries `details` and never reaches here. This is the
   * fallback for a framework-raised `BadRequestException`, whose payload is an
   * array of prose strings — there is no field or rule to recover from it, so
   * each becomes an issue attributed to the request as a whole rather than
   * inventing a field name that would mislead a form.
   */
  private detailsFrom(payload: string | object): Record<string, unknown> | undefined {
    if (payload && typeof payload === 'object' && 'message' in payload) {
      const message = (payload as { message: unknown }).message;
      if (Array.isArray(message)) {
        const issues = message
          .filter((entry): entry is string => typeof entry === 'string')
          .map((text) => ({ field: '', rule: 'VALIDATION_FAILED', message: text }));
        return issues.length > 0 ? { issues } : undefined;
      }
    }
    return undefined;
  }
}
