/**
 * Bookkeeping for the triggers that fire while a run of the same analysis is still in progress,
 * kept free of side effects so it can be checked on its own.
 *
 * The analysis module does not start a run that would overlap one in progress (in this process):
 * it throws AnalysisRunSkippedError and keeps a `skipped` report. That is not a failure — the
 * organ tells it apart, and what it does next depends on the trigger:
 *
 * - a time trigger (interval, CRON) fires again by itself: the skip is only counted, and said
 *   once — at the first skip, then in one line when the run that caused them ends;
 * - a COV trigger does not: the value changed, and will not change again to say so. The run is
 *   held, and starts when the run in progress is over.
 */

/** What makes an error a skipped run, whatever the module version that threw it. */
export function isRunSkipped(error: unknown): boolean {
  return !!error && typeof error === 'object' && (error as { skipped?: unknown }).skipped === true;
}

/**
 * Counts, per analysis, the triggers skipped since its last run ended. `note` tells whether this
 * skip is the first of the streak (the one worth a log line); `take` gives the count and starts over.
 */
export class SkipCounter {
  private readonly counts = new Map<string, number>();

  /** Counts one more skip. Returns true when it is the first since the last `take`. */
  public note(analysisId: string): boolean {
    const count = (this.counts.get(analysisId) ?? 0) + 1;
    this.counts.set(analysisId, count);
    return count === 1;
  }

  /** The skips counted since the last call, and back to zero. */
  public take(analysisId: string): number {
    const count = this.counts.get(analysisId) ?? 0;
    this.counts.delete(analysisId);
    return count;
  }

  public clear(analysisId: string): void {
    this.counts.delete(analysisId);
  }
}

/**
 * The COV runs held while a run of their analysis is in progress: one per work node and trigger.
 * A value that changes three times during a run is one run afterwards, with the last change's
 * metadata — the run reads the current value anyway.
 */
export class HeldRuns<T> {
  private readonly byAnalysis = new Map<string, Map<string, T>>();

  /** Holds a run (replacing the one held under the same key). Returns true when the key was not held yet. */
  public hold(analysisId: string, key: string, run: T): boolean {
    let held = this.byAnalysis.get(analysisId);
    if (!held) {
      held = new Map();
      this.byAnalysis.set(analysisId, held);
    }
    const isNew = !held.has(key);
    held.set(key, run);
    return isNew;
  }

  /** The runs held for an analysis, in the order they were first held — and none is held any more. */
  public take(analysisId: string): T[] {
    const held = this.byAnalysis.get(analysisId);
    if (!held) return [];
    this.byAnalysis.delete(analysisId);
    return [...held.values()];
  }

  /** Forgets the runs held for an analysis (it was removed, deactivated or changed). Returns how many. */
  public clear(analysisId: string): number {
    const count = this.byAnalysis.get(analysisId)?.size ?? 0;
    this.byAnalysis.delete(analysisId);
    return count;
  }

  public count(analysisId: string): number {
    return this.byAnalysis.get(analysisId)?.size ?? 0;
  }
}

/** « 850 ms », « 12.4 s », « 3 min 05 s »: a duration for a log line. */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes} min ${String(seconds).padStart(2, '0')} s`;
}
