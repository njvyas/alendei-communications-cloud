'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { isTerminalMessageStatus, type MessageStatus } from '@acc/contracts';
import { ApiError, messagesApi, type MessageDetailWithAttempts } from '@/lib/api-client';

export interface UseMessagePollingOptions {
  /** Active organization ID used to partition query cache keys across org switches. */
  organizationId?: string | null;
  /** Initial polling interval in milliseconds. Defaults to 1000 ms. */
  initialIntervalMs?: number;
  /** Maximum interval during transient-error backoff. Defaults to 10000 ms. */
  maxBackoffMs?: number;
  /** Rate-limit backoff delay in milliseconds. Defaults to 5000 ms. */
  rateLimitBackoffMs?: number;
  /** Polling timeout in milliseconds. Defaults to 60000 ms (60 seconds). */
  timeoutMs?: number;
  /** Whether polling is enabled by caller authorization. Defaults to true. */
  enabled?: boolean;
}

export interface UseMessagePollingResult {
  message: MessageDetailWithAttempts | null;
  isLoading: boolean;
  isPolling: boolean;
  isTerminal: boolean;
  isTimedOut: boolean;
  isRateLimited: boolean;
  error: Error | null;
  resetPolling: () => void;
  refetch: () => Promise<void>;
}

export const DEFAULT_INITIAL_INTERVAL_MS = 1000;
export const DEFAULT_MAX_BACKOFF_MS = 10000;
export const DEFAULT_RATE_LIMIT_BACKOFF_MS = 5000;
export const DEFAULT_TIMEOUT_MS = 60000;

/**
 * Calculates the next polling interval based on current lifecycle, error status,
 * and rate limiting.
 *
 * Contract Alignment with ACC `@acc/contracts`:
 * - ACC `MESSAGE_STATUSES`: `queued`, `routing`, `submitting`, `accepted`, `failed`, `outcome_unknown`.
 * - ACC `MESSAGE_TERMINAL_STATUSES`: `accepted`, `failed`, `outcome_unknown`.
 * - Non-terminal in-flight statuses: `queued`, `routing`, `submitting` (poll at 1s interval).
 * - `read` is an attribute (`readAt`), NOT a message submission status.
 * - `rejected` is an adapter outcome mapped to status `failed`, NOT an enum value in `MESSAGE_STATUSES`.
 * - Polling ceases immediately if status is terminal (`isTerminalMessageStatus`) or elapsed time >= timeout.
 */
export function calculatePollingInterval(params: {
  status?: MessageStatus;
  elapsedMs: number;
  consecutiveErrors: number;
  isRateLimited: boolean;
  initialIntervalMs?: number;
  maxBackoffMs?: number;
  rateLimitBackoffMs?: number;
  timeoutMs?: number;
}): number | false {
  const {
    status,
    elapsedMs,
    consecutiveErrors,
    isRateLimited,
    initialIntervalMs = DEFAULT_INITIAL_INTERVAL_MS,
    maxBackoffMs = DEFAULT_MAX_BACKOFF_MS,
    rateLimitBackoffMs = DEFAULT_RATE_LIMIT_BACKOFF_MS,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = params;

  // 1. Terminal state stops polling
  if (status && isTerminalMessageStatus(status)) {
    return false;
  }

  // 2. Timeout stops polling
  if (elapsedMs >= timeoutMs) {
    return false;
  }

  // 3. 429 Rate limit backoff
  if (isRateLimited) {
    return rateLimitBackoffMs;
  }

  // 4. Transient error backoff (exponential: 1s -> 2s -> 4s -> max)
  if (consecutiveErrors > 0) {
    const backoff = initialIntervalMs * Math.pow(2, Math.min(consecutiveErrors, 4));
    return Math.min(backoff, maxBackoffMs);
  }

  // 5. Normal active in-flight polling interval (1s)
  return initialIntervalMs;
}

/**
 * Hook to manage active message status polling with:
 * - 1-second default interval while in-flight
 * - Terminal state detection (accepted, failed, outcome_unknown)
 * - Timeout detection (default 60s)
 * - Transient-error exponential backoff
 * - 429 Rate-limit backoff
 * - Automatic unmount cleanup
 */
export function useMessagePolling(
  messageId: string | null,
  options: UseMessagePollingOptions = {},
): UseMessagePollingResult {
  const {
    organizationId,
    initialIntervalMs = DEFAULT_INITIAL_INTERVAL_MS,
    maxBackoffMs = DEFAULT_MAX_BACKOFF_MS,
    rateLimitBackoffMs = DEFAULT_RATE_LIMIT_BACKOFF_MS,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    enabled = true,
  } = options;

  const queryClient = useQueryClient();
  const startTimeRef = useRef<number>(Date.now());
  const consecutiveErrorsRef = useRef<number>(0);
  const isRateLimitedRef = useRef<boolean>(false);

  const [startTimeMs, setStartTimeMs] = useState<number>(() => startTimeRef.current);
  const [isRateLimited, setIsRateLimited] = useState(false);
  const [isTimedOut, setIsTimedOut] = useState(false);

  const queryEnabled = Boolean(enabled && messageId && organizationId !== null);

  // Reset timer and backoff state when messageId or organizationId changes
  useEffect(() => {
    const now = Date.now();
    startTimeRef.current = now;
    setStartTimeMs(now);
    consecutiveErrorsRef.current = 0;
    isRateLimitedRef.current = false;
    setIsRateLimited(false);
    setIsTimedOut(false);
  }, [messageId, organizationId]);

  const { data, isLoading, error, isFetching, refetch } = useQuery({
    queryKey: ['messages', 'detail', organizationId ?? null, messageId],
    queryFn: async ({ signal }) => {
      try {
        const res = await messagesApi.get(messageId!, signal);
        consecutiveErrorsRef.current = 0;
        isRateLimitedRef.current = false;
        setIsRateLimited(false);
        return res;
      } catch (err) {
        if (
          err instanceof ApiError &&
          (err.status === 429 || err.code === 'RATE_LIMIT_EXCEEDED' || err.code === 'RATE_LIMITED')
        ) {
          consecutiveErrorsRef.current = 0;
          isRateLimitedRef.current = true;
          setIsRateLimited(true);
        } else {
          isRateLimitedRef.current = false;
          setIsRateLimited(false);
          consecutiveErrorsRef.current += 1;
        }
        throw err;
      }
    },
    enabled: queryEnabled,
    // Disable QueryClient's built-in retry loop so calculatePollingInterval solely governs
    // 429 and transient exponential backoff without duplicate immediate retries.
    retry: false,
    refetchInterval: (query) => {
      if (!queryEnabled || isTimedOut) return false;

      const currentStatus = query.state.data?.data?.status;
      const elapsed = Date.now() - startTimeRef.current;

      return calculatePollingInterval({
        status: currentStatus,
        elapsedMs: elapsed,
        consecutiveErrors: consecutiveErrorsRef.current,
        isRateLimited: isRateLimitedRef.current,
        initialIntervalMs,
        maxBackoffMs,
        rateLimitBackoffMs,
        timeoutMs,
      });
    },
  });

  const message = data?.data ?? null;
  const isTerminal = Boolean(message && isTerminalMessageStatus(message.status));
  const isPolling = Boolean(queryEnabled && !isTerminal && !isTimedOut && isFetching);

  // Transition to timed-out state via an effect timer rather than mutating React state inside refetchInterval.
  useEffect(() => {
    if (!queryEnabled || isTerminal || isTimedOut) {
      return;
    }

    const remainingMs = Math.max(0, timeoutMs - (Date.now() - startTimeRef.current));
    const timer = setTimeout(() => {
      setIsTimedOut(true);
    }, remainingMs);

    return () => clearTimeout(timer);
  }, [queryEnabled, isTerminal, isTimedOut, timeoutMs, startTimeMs, messageId, organizationId]);

  const resetPolling = useCallback(() => {
    const now = Date.now();
    startTimeRef.current = now;
    setStartTimeMs(now);
    consecutiveErrorsRef.current = 0;
    isRateLimitedRef.current = false;
    setIsRateLimited(false);
    setIsTimedOut(false);
    if (messageId && organizationId !== null) {
      void queryClient.invalidateQueries({
        queryKey: ['messages', 'detail', organizationId ?? null, messageId],
      });
    }
  }, [messageId, organizationId, queryClient]);

  const handleRefetch = useCallback(async () => {
    await refetch();
  }, [refetch]);

  return {
    message,
    isLoading,
    isPolling,
    isTerminal,
    isTimedOut,
    isRateLimited,
    error: (error as Error) ?? null,
    resetPolling,
    refetch: handleRefetch,
  };
}
