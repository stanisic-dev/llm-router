/** What kind of failure an error is. Decides retry, breaker and fallback behaviour. */
export type ErrorKind = "rate_limit" | "server" | "timeout" | "client" | "aborted" | "unknown";

export class RouterError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = new.target.name;
    this.code = code;
  }
}

/** Throw this from an adapter to say exactly what went wrong. Plain errors with a `status` work too. */
export class ProviderError extends RouterError {
  readonly kind: ErrorKind;
  readonly status?: number;
  readonly retryAfterMs?: number;
  constructor(kind: ErrorKind, message: string, opts: { status?: number; retryAfterMs?: number } = {}) {
    super("provider_error", message);
    this.kind = kind;
    this.status = opts.status;
    this.retryAfterMs = opts.retryAfterMs;
  }
}

export class TimeoutError extends RouterError {
  readonly provider: string;
  readonly timeoutMs: number;
  constructor(provider: string, timeoutMs: number) {
    super("timeout", `${provider} did not answer within ${timeoutMs} ms`);
    this.provider = provider;
    this.timeoutMs = timeoutMs;
  }
}

export class NoRouteError extends RouterError {
  constructor(task: string) {
    super("no_route", `no route for task "${task}"`);
  }
}

export type BudgetScope = "caller" | "global";

export class BudgetExceededError extends RouterError {
  readonly scope: BudgetScope;
  readonly caller: string;
  readonly cap: number;
  readonly spent: number;
  readonly needed: number;
  constructor(scope: BudgetScope, caller: string, cap: number, spent: number, needed: number) {
    super(
      "budget_exceeded",
      `${scope === "global" ? "global" : `caller "${caller}"`} daily budget exceeded: ` +
        `${spent.toFixed(4)} of ${cap.toFixed(4)} used, ${needed.toFixed(4)} needed`,
    );
    this.scope = scope;
    this.caller = caller;
    this.cap = cap;
    this.spent = spent;
    this.needed = needed;
  }
}

export interface AttemptFailure {
  candidate: string;
  kind: ErrorKind | "breaker_open" | "over_budget";
  message: string;
}

export class AllCandidatesFailedError extends RouterError {
  readonly task: string;
  readonly failures: AttemptFailure[];
  constructor(task: string, failures: AttemptFailure[]) {
    super(
      "all_failed",
      `every candidate for "${task}" failed: ` + failures.map((f) => `${f.candidate} (${f.kind})`).join(", "),
    );
    this.task = task;
    this.failures = failures;
  }
}

export class AbortedError extends RouterError {
  constructor(reason?: unknown) {
    super("aborted", reason instanceof Error ? reason.message : "request aborted");
  }
}

/** Map anything an adapter throws to an ErrorKind. */
export function classifyError(err: unknown): ErrorKind {
  if (err instanceof ProviderError) return err.kind;
  if (err instanceof TimeoutError) return "timeout";
  if (err instanceof AbortedError) return "aborted";
  const status = (err as { status?: unknown } | null)?.status;
  if (typeof status === "number") {
    if (status === 429) return "rate_limit";
    if (status === 408) return "timeout";
    if (status >= 500) return "server";
    if (status >= 400) return "client";
  }
  return "unknown";
}

/** Retrying makes sense only when the same call could succeed a moment later. */
export const isRetryable = (kind: ErrorKind): boolean => kind === "rate_limit" || kind === "server" || kind === "timeout";

/** Failures that say something about the provider's health (client errors say something about the request). */
export const countsAgainstBreaker = (kind: ErrorKind): boolean => isRetryable(kind) || kind === "unknown";
