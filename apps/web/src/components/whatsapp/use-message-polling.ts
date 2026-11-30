'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { isTerminalMessageStatus, type MessageStatus } from '@acc/contracts';
import { ApiError, messagesApi, type MessageDetailWithAttempts } from '@/lib/api-client';

export interface UseMessagePollingOptions {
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
    initialIntervalMs = DEFAULT_INITIAL_INTERVAL_MS,
    maxBackoffMs = DEFAULT_MAX_BACKOFF_MS,
    rateLimitBackoffMs = DEFAULT_RATE_LIMIT_BACKOFF_MS,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    enabled = true,
  } = options;

  const queryClient = useQueryClient();
  const startTimeRef = useRef<number>(Date.now());
  const [consecutiveErrors, setConsecutiveErrors] = useState(0);
  const [isRateLimited, setIsRateLimited] = useState(false);
  const [isTimedOut, setIsTimedOut] = useState(false);

  // Reset timer and backoff state when messageId changes
  useEffect(() => {
    startTimeRef.current = Date.now();
    setConsecutiveErrors(0);
    setIsRateLimited(false);
    setIsTimedOut(false);
  }, [messageId]);

  const { data, isLoading, error, isFetching, refetch } = useQuery({
    queryKey: ['messages', 'detail', messageId],
    queryFn: async ({ signal }) => {
      try {
        const res = await messagesApi.get(messageId!, signal);
        setConsecutiveErrors(0);
        setIsRateLimited(false);
        return res;
      } catch (err) {
        if (err instanceof ApiError && (err.status === 429 || err.code === 'RATE_LIMITED')) {
          setIsRateLimited(true);
        } else {
          setConsecutiveErrors((prev) => prev + 1);
        }
        throw err;
      }
    },
    enabled: Boolean(enabled && messageId),
    refetchInterval: (query) => {
      if (!messageId || !enabled) return false;

      const currentStatus = query.state.data?.data?.status;
      const elapsed = Date.now() - startTimeRef.current;

      const interval = calculatePollingInterval({
        status: currentStatus,
        elapsedMs: elapsed,
        consecutiveErrors,
        isRateLimited,
        initialIntervalMs,
        maxBackoffMs,
        rateLimitBackoffMs,
        timeoutMs,
      });

      if (interval === false) {
        if (elapsed >= timeoutMs && (!currentStatus || !isTerminalMessageStatus(currentStatus))) {
          setIsTimedOut(true);
        }
        return false;
      }

      return interval;
    },
  });

  const message = data?.data ?? null;
  const isTerminal = Boolean(message && isTerminalMessageStatus(message.status));
  const isPolling = Boolean(messageId && enabled && !isTerminal && !isTimedOut && isFetching);

  const resetPolling = useCallback(() => {
    startTimeRef.current = Date.now();
    setConsecutiveErrors(0);
    setIsRateLimited(false);
    setIsTimedOut(false);
    if (messageId) {
      queryClient.invalidateQueries({ queryKey: ['messages', 'detail', messageId] });
    }
  }, [messageId, queryClient]);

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
