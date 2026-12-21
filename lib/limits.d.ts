export type LimitScope = 'skill' | 'repository';
export type LimitSetting = 'maxFileBytes' | 'maxBundleBytes' | 'maxBundleFiles' | 'maxRepositoryArchiveBytes' | 'maxRepositoryExpandedBytes' | 'maxRepositoryEntries';
export type LimitViolationCode = 'skill-file-too-large' | 'skill-bundle-too-large' | 'skill-too-many-files' | 'repository-too-large' | 'repository-too-many-entries' | 'unsupported-entry';
export interface LimitViolation {
    code: LimitViolationCode;
    scope: LimitScope;
    message?: string;
    path?: string;
    actualBytes?: number;
    limitBytes?: number;
    actualCount?: number;
    limitCount?: number;
    setting?: LimitSetting;
    maxAllowed?: number;
}
export declare const LIMIT_DEFAULTS: {
    readonly maxFileBytes: number;
    readonly maxBundleBytes: number;
    readonly maxBundleFiles: 20000;
    readonly maxRepositoryEntries: 30000;
    readonly maxRepositoryArchiveBytes: number;
    readonly maxRepositoryExpandedBytes: number;
};
export declare const LIMIT_MAXIMA: {
    readonly maxFileBytes: number;
    readonly maxBundleBytes: number;
    readonly maxBundleFiles: 50000;
    readonly maxRepositoryEntries: 100000;
    readonly maxRepositoryArchiveBytes: number;
    readonly maxRepositoryExpandedBytes: number;
};
export declare function formatLimitViolation(violation: LimitViolation): string;
export declare function formatLimitViolations(violations: readonly LimitViolation[]): string;
export declare function limitErrorCode(violations: readonly LimitViolation[]): 'limit' | 'repository-limit';
export declare function violationDetails(violations: readonly LimitViolation[]): {
    violations: LimitViolation[];
};
