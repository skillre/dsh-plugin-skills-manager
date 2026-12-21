export class SkillsManagerError extends Error {
  readonly details: Record<string, unknown>
  constructor(public readonly code: string, message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'SkillsManagerError'
    this.details = details
  }
}
export function fail(code: string, message: string, details?: Record<string, unknown>): never { throw new SkillsManagerError(code, message, details) }
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) fail('cancelled', 'The operation was cancelled. Refresh the list before retrying a mutation.')
}
export function hasCode(error: unknown, code: string): boolean {
  return !!error && typeof error === 'object' && 'code' in error && error.code === code
}
