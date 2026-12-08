import { BudgetExceededError } from "./errors.js";

export interface BudgetOptions {
  /** IANA time zone for the day boundary, e.g. "Europe/Berlin". Default "UTC". */
  timeZone?: string;
  /** Cap for all callers together, per day. Omit for no global cap. */
  globalDailyCap?: number;
  /** Per-caller caps, per day. */
  callerDailyCaps?: Record<string, number>;
  /** Cap for callers not listed in `callerDailyCaps`. Omit for none. */
  defaultCallerDailyCap?: number;
}

export interface Reservation {
  readonly id: number;
  readonly caller: string;
  readonly amount: number;
  readonly day: string;
}

export interface BudgetLine {
  spent: number;
  reserved: number;
  cap: number | undefined;
}

export interface BudgetSnapshot {
  day: string;
  global: BudgetLine;
  callers: Record<string, BudgetLine>;
}

/** "YYYY-MM-DD" of `ts` in `timeZone`. */
export function dayKey(ts: number, timeZone = "UTC"): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(ts);
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/**
 * Daily spend per caller and in total. Cost is reserved before a call from an estimate and
 * reconciled to the real cost afterwards, so parallel calls cannot all slip under the cap at once.
 * Everything resets when the day changes in the configured time zone.
 */
export class BudgetLedger {
  readonly timeZone: string;
  private opts: BudgetOptions;
  private day: string | undefined;
  private spent = new Map<string, number>();
  private reserved = new Map<string, number>();
  private totalSpent = 0;
  private totalReserved = 0;
  private open = new Map<number, Reservation>();
  private seq = 0;

  constructor(opts: BudgetOptions = {}, private onRollover: (from: string, to: string) => void = () => {}) {
    this.opts = { ...opts, callerDailyCaps: { ...opts.callerDailyCaps } };
    this.timeZone = opts.timeZone ?? "UTC";
    dayKey(0, this.timeZone); // throws RangeError early on a bad zone
  }

  capFor(caller: string): number | undefined {
    return this.opts.callerDailyCaps?.[caller] ?? this.opts.defaultCallerDailyCap;
  }

  get globalCap(): number | undefined {
    return this.opts.globalDailyCap;
  }

  setCallerCap(caller: string, cap: number | undefined): void {
    if (cap === undefined) delete this.opts.callerDailyCaps![caller];
    else this.opts.callerDailyCaps![caller] = cap;
  }

  setGlobalCap(cap: number | undefined): void {
    this.opts.globalDailyCap = cap;
  }

  /** Bring the ledger to the day of `now`, wiping yesterday. */
  roll(now: number): string {
    const d = dayKey(now, this.timeZone);
    if (this.day !== d) {
      const from = this.day;
      this.day = d;
      this.spent.clear();
      this.reserved.clear();
      this.totalSpent = 0;
      this.totalReserved = 0;
      this.open.clear();
      if (from !== undefined) this.onRollover(from, d);
    }
    return d;
  }

  /** Would `amount` fit right now? Returns the error it would throw, or undefined. */
  check(caller: string, amount: number, now: number): BudgetExceededError | undefined {
    this.roll(now);
    const cap = this.capFor(caller);
    const used = (this.spent.get(caller) ?? 0) + (this.reserved.get(caller) ?? 0);
    if (cap !== undefined && used + amount > cap + 1e-12) return new BudgetExceededError("caller", caller, cap, used, amount);
    const g = this.opts.globalDailyCap;
    const gUsed = this.totalSpent + this.totalReserved;
    if (g !== undefined && gUsed + amount > g + 1e-12) return new BudgetExceededError("global", caller, g, gUsed, amount);
    return undefined;
  }

  /** Reserve `amount` or throw BudgetExceededError. */
  reserve(caller: string, amount: number, now: number): Reservation {
    const err = this.check(caller, amount, now);
    if (err) throw err;
    const r: Reservation = { id: ++this.seq, caller, amount, day: this.day! };
    this.open.set(r.id, r);
    this.reserved.set(caller, (this.reserved.get(caller) ?? 0) + amount);
    this.totalReserved += amount;
    return r;
  }

  private drop(r: Reservation): boolean {
    if (!this.open.delete(r.id)) return false;
    // clamp float dust so an idle ledger reads exactly 0 reserved
    const left = (this.reserved.get(r.caller) ?? 0) - r.amount;
    this.reserved.set(r.caller, Math.abs(left) < 1e-12 ? 0 : left);
    this.totalReserved = Math.abs(this.totalReserved - r.amount) < 1e-12 ? 0 : this.totalReserved - r.amount;
    return true;
  }

  /**
   * Replace the reservation with the real cost. Returns how much the real cost went over the estimate.
   * A reservation from a day that has already rolled over is simply forgotten.
   */
  commit(r: Reservation, actual: number, now: number): number {
    this.roll(now);
    if (!this.drop(r)) return 0;
    this.spent.set(r.caller, (this.spent.get(r.caller) ?? 0) + actual);
    this.totalSpent += actual;
    return Math.max(0, actual - r.amount);
  }

  /** Give a reservation back without spending (the call failed before costing anything). */
  release(r: Reservation): void {
    this.drop(r);
  }

  snapshot(now: number): BudgetSnapshot {
    const day = this.roll(now);
    const names = new Set([...Object.keys(this.opts.callerDailyCaps!), ...this.spent.keys(), ...this.reserved.keys()]);
    const callers: Record<string, BudgetLine> = {};
    for (const c of [...names].sort()) {
      callers[c] = { spent: this.spent.get(c) ?? 0, reserved: this.reserved.get(c) ?? 0, cap: this.capFor(c) };
    }
    return { day, global: { spent: this.totalSpent, reserved: this.totalReserved, cap: this.opts.globalDailyCap }, callers };
  }
}
