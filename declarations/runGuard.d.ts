export declare function isRunSkipped(error: unknown): boolean;
export declare class SkipCounter {
    private readonly counts;
    note(analysisId: string): boolean;
    take(analysisId: string): number;
    clear(analysisId: string): void;
}
export declare class HeldRuns<T> {
    private readonly byAnalysis;
    hold(analysisId: string, key: string, run: T): boolean;
    take(analysisId: string): T[];
    clear(analysisId: string): number;
    count(analysisId: string): number;
}
export declare function formatDuration(ms: number): string;
