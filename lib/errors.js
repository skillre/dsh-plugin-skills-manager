export class SkillsManagerError extends Error {
    code;
    details;
    constructor(code, message, details = {}) {
        super(message);
        this.code = code;
        this.name = 'SkillsManagerError';
        this.details = details;
    }
}
export function fail(code, message, details) { throw new SkillsManagerError(code, message, details); }
export function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
export function throwIfAborted(signal) {
    if (signal?.aborted)
        fail('cancelled', 'The operation was cancelled. Refresh the list before retrying a mutation.');
}
export function hasCode(error, code) {
    return !!error && typeof error === 'object' && 'code' in error && error.code === code;
}
