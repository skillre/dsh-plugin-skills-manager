export type LimitScope = 'skill' | 'repository'

export type LimitSetting =
  | 'maxFileBytes'
  | 'maxBundleBytes'
  | 'maxBundleFiles'
  | 'maxRepositoryArchiveBytes'
  | 'maxRepositoryExpandedBytes'
  | 'maxRepositoryEntries'

export type LimitViolationCode =
  | 'skill-file-too-large'
  | 'skill-bundle-too-large'
  | 'skill-too-many-files'
  | 'repository-too-large'
  | 'repository-too-many-entries'
  | 'unsupported-entry'

export interface LimitViolation {
  code: LimitViolationCode
  scope: LimitScope
  message?: string
  path?: string
  actualBytes?: number
  limitBytes?: number
  actualCount?: number
  limitCount?: number
  setting?: LimitSetting
  maxAllowed?: number
}

export const LIMIT_DEFAULTS = {
  maxFileBytes: 10 * 1024 * 1024,
  maxBundleBytes: 100 * 1024 * 1024,
  maxBundleFiles: 20000,
  maxRepositoryEntries: 30000,
  maxRepositoryArchiveBytes: 256 * 1024 * 1024,
  maxRepositoryExpandedBytes: 512 * 1024 * 1024,
} as const

export const LIMIT_MAXIMA = {
  maxFileBytes: 100 * 1024 * 1024,
  maxBundleBytes: 100 * 1024 * 1024,
  maxBundleFiles: 50000,
  maxRepositoryEntries: 100000,
  maxRepositoryArchiveBytes: 1024 * 1024 * 1024,
  maxRepositoryExpandedBytes: 2 * 1024 * 1024 * 1024,
} as const

function messageFor(violation: LimitViolation): string {
  if (violation.message) return violation.message
  const path = violation.path ? ` "${violation.path}"` : ''
  const setting = violation.setting ? ` (${violation.setting}=${violation.limitBytes ?? violation.limitCount})` : ''
  switch (violation.code) {
    case 'skill-file-too-large':
      return `Skill resource${path} exceeds the configured file-size limit (maxFileBytes=${violation.limitBytes}): ${violation.actualBytes} bytes > ${violation.limitBytes} bytes.${violation.maxAllowed ? ` Raise maxFileBytes up to ${violation.maxAllowed} if you trust this source.` : ' Raise maxFileBytes in the plugin configuration if you trust this source.'}`
    case 'skill-bundle-too-large':
      return `Selected skill exceeds the configured total-size limit (maxBundleBytes=${violation.limitBytes}): ${violation.actualBytes} bytes > ${violation.limitBytes} bytes.${violation.maxAllowed ? ` Raise maxBundleBytes up to ${violation.maxAllowed} if you trust this source.` : ''}`
    case 'skill-too-many-files':
      return `Skill bundle contains more files than the configured file-count limit (maxBundleFiles=${violation.limitCount}): ${violation.actualCount} files > ${violation.limitCount}.${violation.maxAllowed ? ` Raise maxBundleFiles up to ${violation.maxAllowed} if you trust this source.` : ''}`
    case 'repository-too-large':
      return `Repository archive exceeds the configured repository transport limit${setting}: ${violation.actualBytes} bytes > ${violation.limitBytes} bytes. This is a repository-wide limit; choose a smaller repository or adjust ${violation.setting ?? 'the repository transport setting'}.`
    case 'repository-too-many-entries':
      return `Repository contains more resources than the configured repository limit${setting}: ${violation.actualCount} > ${violation.limitCount}. Choose a smaller skills repository.`
    case 'unsupported-entry':
      return `Repository archive contains an entry that cannot be reconstructed safely${path}: ${violation.message ?? 'unsupported Git entry type'}. No files were changed.`
  }
}

export function formatLimitViolation(violation: LimitViolation): string {
  return messageFor(violation)
}

export function formatLimitViolations(violations: readonly LimitViolation[]): string {
  const shown = violations.slice(0, 3).map(formatLimitViolation)
  if (violations.length > shown.length) shown.push(`...and ${violations.length - shown.length} more limit violation(s).`)
  return shown.join(' ')
}

export function limitErrorCode(violations: readonly LimitViolation[]): 'limit' | 'repository-limit' {
  return violations.length > 0 && violations.every(violation => violation.scope === 'repository') ? 'repository-limit' : 'limit'
}

export function violationDetails(violations: readonly LimitViolation[]): { violations: LimitViolation[] } {
  return { violations: [...violations] }
}
