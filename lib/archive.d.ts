import type { BundleFile } from './fs-store.js';
export interface ArchiveLimits {
    maxBytes: number;
    maxFiles: number;
    maxFileBytes: number;
}
/**
 * Strictly parse a gzip-compressed tar archive in memory. Only regular files
 * and directories are accepted; links, devices and unknown entry types fail
 * closed. The returned bundle is normalized so SKILL.md sits at its root.
 */
export declare function extractSkillBundle(bytes: Uint8Array, limits: ArchiveLimits, signal?: AbortSignal): BundleFile[];
export type RepositoryEntryMode = '100644' | '100755' | '120000';
export interface RepositoryArchiveEntry {
    path: string;
    size: number;
    mode: RepositoryEntryMode;
    sha: string;
}
export interface RepositoryArchiveScan {
    entries: RepositoryArchiveEntry[];
    files: Map<string, Uint8Array>;
}
export interface RepositoryScanLimits {
    maxEntries: number;
    maxExpandedBytes: number;
}
/**
 * Stream a GitHub-style commit tarball into an exact repository manifest.
 * Content is hashed while it is read; only paths requested by `collect` are
 * retained. This preserves large regular files and symlinks for Git tree
 * reconstruction so selection can happen before skill limits are applied.
 */
export declare function scanRepositoryArchive(input: Uint8Array | AsyncIterable<Uint8Array>, limits: RepositoryScanLimits, signal?: AbortSignal, collect?: (entry: Readonly<RepositoryArchiveEntry>) => boolean): Promise<RepositoryArchiveScan>;
export declare function scanRepositoryArchiveBytes(bytes: Uint8Array, limits: RepositoryScanLimits, signal?: AbortSignal, collect?: (entry: Readonly<RepositoryArchiveEntry>) => boolean): Promise<RepositoryArchiveScan>;
/** Normalize an extracted archive to a skill bundle rooted at SKILL.md. */
export declare function finalizeBundle(files: BundleFile[], limits: ArchiveLimits): BundleFile[];
