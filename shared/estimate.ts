// Estimated completion of a campaign (no I/O). It replays what the consumer's
// dispatcher does each UTC day (workers/consumer `dispatchWithinBudget`): the
// warmup day advances with `progressWarmup`, the day's budget is the smaller of
// the warmup cap and the account quota, and campaigns are served oldest first.
// Everything here is an estimate: pauses, retries and subscriber changes move it.

import { appliedDailyCap, progressWarmup, type WarmupConfig, type WarmupState } from './warmup';

export const ESTIMATE_MAX_DAYS = 60;
/** Daily budget held back for notification emails, which are not counted in `sends`. */
export const NOTIFICATION_RESERVE = 20;

export interface EstimateInput {
  now: Date;
  /** Recipients of this campaign. */
  recipients: number;
  /** Emails still to send for campaigns served before this one. */
  ahead: number;
  warmup: WarmupState;
  cfg: WarmupConfig;
  /** Account daily quota (per day). */
  accountCap: number;
  /** Emails sent since UTC midnight, and claimed by batches not yet sent. */
  sentToday: number;
  inFlight: number;
  /** Dispatching is paused until this time (ms), when set. */
  pausedUntilMs?: number | null;
  /** Budget held back per day (see NOTIFICATION_RESERVE). */
  reserve?: number;
}

export interface EstimateDay {
  /** UTC date, YYYY-MM-DD. */
  date: string;
  /** Emails of this campaign and the ones ahead of it sent that day. */
  emails: number;
  /** The day's sending budget. */
  cap: number;
}

export interface Estimate {
  /** UTC date the campaign is expected to finish; null when beyond the horizon. */
  completionDate: string | null;
  /** True when the whole campaign fits in today's remaining budget. */
  today: boolean;
  days: EstimateDay[];
  /** Total emails that must go out before the campaign is complete. */
  total: number;
  remainingToday: number;
  capToday: number;
  warmupDay: number | null;
}

function utcDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function dayStartMs(now: Date): number {
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
}

export function estimateCompletion(input: EstimateInput): Estimate {
  const { cfg, accountCap } = input;
  const reserve = Math.max(0, input.reserve ?? 0);
  const total = Math.max(0, Math.floor(input.ahead)) + Math.max(0, Math.floor(input.recipients));
  let remaining = total;
  let state: WarmupState = { ...input.warmup };
  const days: EstimateDay[] = [];
  let remainingToday = 0;
  let capToday = 0;
  let completionDate: string | null = null;
  let today = false;

  const dayZero = dayStartMs(input.now);
  for (let d = 0; d <= ESTIMATE_MAX_DAYS && remaining > 0; d++) {
    const at = d === 0 ? input.now : new Date(dayZero + d * 86_400_000);
    const prog = progressWarmup(state, remaining, at, cfg);
    if (prog.changed) state = { ...state, day: prog.day, dayStartedAt: prog.dayStartedAt };
    const cap = Math.max(0, Math.min(appliedDailyCap(state.day, cfg), accountCap) - reserve);
    let budget = d === 0 ? Math.max(0, cap - input.sentToday - input.inFlight) : cap;
    // A pause that outlasts today (daily limit reached) leaves no budget today.
    if (d === 0 && input.pausedUntilMs && input.pausedUntilMs >= dayZero + 86_400_000) budget = 0;
    if (d === 0) {
      remainingToday = budget;
      capToday = cap;
    }
    const sent = Math.min(budget, remaining);
    remaining -= sent;
    days.push({ date: utcDate(at.getTime()), emails: sent, cap });
    if (remaining <= 0) {
      completionDate = utcDate(at.getTime());
      today = d === 0;
    }
  }
  if (total === 0) {
    completionDate = utcDate(input.now.getTime());
    today = true;
  }
  return {
    completionDate,
    today,
    days: days.filter((day) => day.emails > 0),
    total,
    remainingToday,
    capToday,
    warmupDay: state.day,
  };
}
