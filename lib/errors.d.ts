export declare class SkillsManagerError extends Error {
    readonly code: string;
    readonly details: Record<string, unknown>;
    constructor(code: string, message: string, details?: Record<string, unknown>);
}
export declare function fail(code: string, message: string, details?: Record<string, unknown>): never;
export declare function errorMessage(error: unknown): string;
export declare function throwIfAborted(signal?: AbortSignal): void;
export declare function hasCode(error: unknown, code: string): boolean;
