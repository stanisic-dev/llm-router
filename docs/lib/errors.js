export class RouterError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.name = new.target.name;
        this.code = code;
    }
}
/** Throw this from an adapter to say exactly what went wrong. Plain errors with a `status` work too. */
export class ProviderError extends RouterError {
    kind;
    status;
    retryAfterMs;
    constructor(kind, message, opts = {}) {
        super("provider_error", message);
        this.kind = kind;
        this.status = opts.status;
        this.retryAfterMs = opts.retryAfterMs;
    }
}
export class TimeoutError extends RouterError {
    provider;
    timeoutMs;
    constructor(provider, timeoutMs) {
        super("timeout", `${provider} did not answer within ${timeoutMs} ms`);
        this.provider = provider;
        this.timeoutMs = timeoutMs;
    }
}
export class NoRouteError extends RouterError {
    constructor(task) {
        super("no_route", `no route for task "${task}"`);
    }
}
export class BudgetExceededError extends RouterError {
    scope;
    caller;
    cap;
    spent;
    needed;
    constructor(scope, caller, cap, spent, needed) {
        super("budget_exceeded", `${scope === "global" ? "global" : `caller "${caller}"`} daily budget exceeded: ` +
            `${spent.toFixed(4)} of ${cap.toFixed(4)} used, ${needed.toFixed(4)} needed`);
        this.scope = scope;
        this.caller = caller;
        this.cap = cap;
        this.spent = spent;
        this.needed = needed;
    }
}
export class AllCandidatesFailedError extends RouterError {
    task;
    failures;
    constructor(task, failures) {
        super("all_failed", `every candidate for "${task}" failed: ` + failures.map((f) => `${f.candidate} (${f.kind})`).join(", "));
        this.task = task;
        this.failures = failures;
    }
}
export class AbortedError extends RouterError {
    constructor(reason) {
        super("aborted", reason instanceof Error ? reason.message : "request aborted");
    }
}
/** Map anything an adapter throws to an ErrorKind. */
export function classifyError(err) {
    if (err instanceof ProviderError)
        return err.kind;
    if (err instanceof TimeoutError)
        return "timeout";
    if (err instanceof AbortedError)
        return "aborted";
    const status = err?.status;
    if (typeof status === "number") {
        if (status === 429)
            return "rate_limit";
        if (status === 408)
            return "timeout";
        if (status >= 500)
            return "server";
        if (status >= 400)
            return "client";
    }
    return "unknown";
}
/** Retrying makes sense only when the same call could succeed a moment later. */
export const isRetryable = (kind) => kind === "rate_limit" || kind === "server" || kind === "timeout";
/** Failures that say something about the provider's health (client errors say something about the request). */
export const countsAgainstBreaker = (kind) => isRetryable(kind) || kind === "unknown";
