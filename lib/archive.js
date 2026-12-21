import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { createGunzip, gunzipSync } from 'node:zlib';
import { fail, SkillsManagerError, throwIfAborted } from './errors.js';
import { formatLimitViolations, limitErrorCode, LIMIT_MAXIMA, violationDetails } from './limits.js';
import { safeRelativePath } from './fs-store.js';
const BLOCK = 512;
const decoder = new TextDecoder();
function field(block, start, length) {
    const slice = block.subarray(start, start + length);
    const end = slice.indexOf(0);
    return (end < 0 ? slice : slice.subarray(0, end)).toString('utf8');
}
function octal(block, start, length, label) {
    const raw = block.subarray(start, start + length).toString('utf8').replace(/\0.*$/, '').trim();
    if (!raw)
        return 0;
    if (!/^[0-7]+$/.test(raw))
        fail('invalid-source', `Archive has an invalid ${label} field.`);
    return Number.parseInt(raw, 8);
}
function checksum(block) {
    const declared = octal(block, 148, 8, 'checksum');
    let total = 0;
    for (let index = 0; index < BLOCK; index++)
        total += index >= 148 && index < 156 ? 32 : block[index];
    if (declared !== total)
        fail('invalid-source', 'Archive header checksum does not match its contents.');
}
function paxPath(data) {
    let offset = 0;
    let path;
    while (offset < data.length) {
        const space = data.indexOf(0x20, offset);
        if (space < 0)
            break;
        const length = Number.parseInt(data.subarray(offset, space).toString('utf8'), 10);
        if (!Number.isFinite(length) || length <= 0 || offset + length > data.length)
            fail('invalid-source', 'Archive has a malformed extended header.');
        const record = data.subarray(space + 1, offset + length - 1).toString('utf8');
        const equals = record.indexOf('=');
        if (equals > 0) {
            const key = record.slice(0, equals);
            const value = record.slice(equals + 1);
            if (key === 'path')
                path = value;
            if (key === 'linkpath' && value)
                fail('unsafe-source', 'Archive extended headers must not declare links.');
        }
        offset += length;
    }
    return path;
}
function normalize(path) {
    const value = path.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
    if (!value)
        fail('unsafe-source', 'Archive contains an empty resource path.');
    return safeRelativePath(value);
}
/**
 * Strictly parse a gzip-compressed tar archive in memory. Only regular files
 * and directories are accepted; links, devices and unknown entry types fail
 * closed. The returned bundle is normalized so SKILL.md sits at its root.
 */
export function extractSkillBundle(bytes, limits, signal) {
    throwIfAborted(signal);
    let tar;
    try {
        tar = gunzipSync(Buffer.from(bytes), { maxOutputLength: limits.maxBytes + 1 });
    }
    catch (error) {
        if (error instanceof RangeError || error.code === 'ERR_BUFFER_TOO_LARGE') {
            limitFailure([{ code: 'skill-bundle-too-large', scope: 'skill', limitBytes: limits.maxBytes, setting: 'maxBundleBytes', maxAllowed: LIMIT_MAXIMA.maxBundleBytes }]);
        }
        fail('invalid-source', 'The source archive is not a valid gzip-compressed tar file.');
    }
    if (tar.length > limits.maxBytes)
        limitFailure([{ code: 'skill-bundle-too-large', scope: 'skill', limitBytes: limits.maxBytes, setting: 'maxBundleBytes', maxAllowed: LIMIT_MAXIMA.maxBundleBytes }]);
    const files = [];
    const seen = new Map();
    let offset = 0;
    let entries = 0;
    let totalBytes = 0;
    let longName;
    let extendedPath;
    let ended = false;
    while (offset + BLOCK <= tar.length) {
        throwIfAborted(signal);
        const header = tar.subarray(offset, offset + BLOCK);
        if (header.every(byte => byte === 0)) {
            ended = true;
            break;
        }
        checksum(header);
        const type = String.fromCharCode(header[156] ?? 0);
        const size = octal(header, 124, 12, 'size');
        if ((header[124] ?? 0) & 0x80)
            fail('invalid-source', 'Archive uses an unsupported base-256 size field.');
        if (size > limits.maxFileBytes && type !== 'x' && type !== 'g' && type !== 'L' && type !== 'K') {
            limitFailure([{ code: 'skill-file-too-large', scope: 'skill', path: field(header, 0, 100), actualBytes: size, limitBytes: limits.maxFileBytes, setting: 'maxFileBytes', maxAllowed: LIMIT_MAXIMA.maxFileBytes }]);
        }
        const dataStart = offset + BLOCK;
        const dataEnd = dataStart + size;
        if (dataEnd > tar.length)
            fail('invalid-source', 'Archive entry is truncated.');
        const data = tar.subarray(dataStart, dataEnd);
        offset = dataStart + Math.ceil(size / BLOCK) * BLOCK;
        if (++entries > limits.maxFiles * 4 + 8)
            fail('limit', 'Archive contains too many entries.');
        if (type === 'L') {
            longName = decoder.decode(data).replace(/\0+$/, '');
            continue;
        }
        if (type === 'K')
            fail('unsafe-source', 'Archive long-link entries are not supported.');
        if (type === 'x') {
            extendedPath = paxPath(data) ?? extendedPath;
            continue;
        }
        if (type === 'g')
            continue;
        if (type !== '0' && type !== '\0' && type !== '5')
            fail('unsafe-source', 'Archive contains links, devices or other unsupported entry types.');
        const shortName = field(header, 0, 100);
        const prefix = field(header, 345, 155);
        const overridden = extendedPath ?? longName;
        extendedPath = undefined;
        longName = undefined;
        const directory = type === '5';
        const raw = overridden ?? (prefix ? `${prefix}/${shortName}` : shortName);
        const rootEntry = directory && /^(?:\.\/+)?$/.test(raw);
        if (rootEntry)
            continue;
        const path = normalize(raw);
        const folded = path.normalize('NFC').toLowerCase();
        const previous = seen.get(folded);
        if (previous && (previous.path !== path || previous.directory !== directory))
            fail('unsafe-source', 'Archive contains duplicate or normalization-colliding resource paths.');
        if (previous)
            fail('unsafe-source', 'Archive contains a duplicate resource path.');
        seen.set(folded, { path, directory });
        if (directory)
            continue;
        totalBytes += size;
        if (totalBytes > limits.maxBytes)
            limitFailure([{ code: 'skill-bundle-too-large', scope: 'skill', actualBytes: totalBytes, limitBytes: limits.maxBytes, setting: 'maxBundleBytes', maxAllowed: LIMIT_MAXIMA.maxBundleBytes }]);
        if (files.length >= limits.maxFiles)
            limitFailure([{ code: 'skill-too-many-files', scope: 'skill', actualCount: files.length + 1, limitCount: limits.maxFiles, setting: 'maxBundleFiles', maxAllowed: LIMIT_MAXIMA.maxBundleFiles }]);
        const mode = octal(header, 100, 8, 'mode');
        files.push({ path, bytes: Buffer.from(data), executable: (mode & 0o111) !== 0 });
    }
    if (!ended)
        fail('invalid-source', 'Archive is truncated and has no end-of-archive marker.');
    return finalizeBundle(files, limits);
}
function repositoryPath(raw) {
    const value = raw.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
    if (!value)
        return undefined;
    if (value.startsWith('/') || /[\x00-\x1f\x7f]/.test(value))
        fail('unsafe-source', 'Repository archive has an unsafe resource path.');
    const segments = value.split('/');
    if (segments.some(segment => !segment || segment === '.' || segment === '..'))
        fail('unsafe-source', 'Repository archive has path traversal segments.');
    return value;
}
function limitFailure(violations) {
    fail(limitErrorCode(violations), formatLimitViolations(violations), violationDetails(violations));
}
function paxFields(data) {
    let offset = 0;
    let path;
    let linkpath;
    while (offset < data.length) {
        const space = data.indexOf(0x20, offset);
        if (space < 0)
            break;
        const length = Number.parseInt(data.subarray(offset, space).toString('ascii'), 10);
        if (!Number.isFinite(length) || length <= 0 || offset + length > data.length)
            fail('invalid-source', 'Repository archive has a malformed PAX header.');
        const end = offset + length;
        const record = data.subarray(space + 1, end > offset && data[end - 1] === 0x0a ? end - 1 : end).toString('utf8');
        const equals = record.indexOf('=');
        if (equals > 0) {
            const key = record.slice(0, equals);
            const value = record.slice(equals + 1);
            if (key === 'path')
                path = value;
            else if (key === 'linkpath')
                linkpath = value;
        }
        offset = end;
    }
    return { ...(path !== undefined ? { path } : {}), ...(linkpath !== undefined ? { linkpath } : {}) };
}
async function* decompressRepositoryGzip(input, maxExpandedBytes, signal) {
    throwIfAborted(signal);
    const chunks = input instanceof Uint8Array
        ? (async function* () { yield input; })()
        : input;
    const source = Readable.from(chunks, { objectMode: false });
    const gunzip = createGunzip();
    source.on('error', error => gunzip.destroy(error instanceof Error ? error : new Error(String(error))));
    let expanded = 0;
    try {
        for await (const raw of source.pipe(gunzip)) {
            throwIfAborted(signal);
            const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
            expanded += chunk.length;
            if (expanded > maxExpandedBytes) {
                const violation = { code: 'repository-too-large', scope: 'repository', actualBytes: expanded, limitBytes: maxExpandedBytes, setting: 'maxRepositoryExpandedBytes', maxAllowed: LIMIT_MAXIMA.maxRepositoryExpandedBytes };
                limitFailure([violation]);
            }
            yield chunk;
        }
    }
    catch (error) {
        if (error instanceof SkillsManagerError)
            throw error;
        throwIfAborted(signal);
        fail('invalid-source', 'Repository archive is not a valid gzip-compressed tar file.');
    }
    finally {
        source.destroy();
        gunzip.destroy();
    }
}
class ByteReader {
    source;
    iterator;
    buffered = Buffer.alloc(0);
    ended = false;
    constructor(source) {
        this.source = source;
        this.iterator = source[Symbol.asyncIterator]();
    }
    async pull() {
        if (this.ended)
            return false;
        const next = await this.iterator.next();
        if (next.done) {
            this.ended = true;
            return false;
        }
        const value = Buffer.from(next.value);
        this.buffered = this.buffered.length ? Buffer.concat([this.buffered, value]) : value;
        return true;
    }
    async readExactlyOrNull(size) {
        while (this.buffered.length < size) {
            if (!await this.pull())
                return null;
        }
        const result = Buffer.from(this.buffered.subarray(0, size));
        this.buffered = this.buffered.subarray(size);
        return result;
    }
    async readExactly(size) {
        const result = await this.readExactlyOrNull(size);
        if (!result)
            fail('invalid-source', 'Repository archive is truncated.');
        return result;
    }
    async readChunk(max) {
        while (this.buffered.length === 0) {
            if (!await this.pull())
                return null;
        }
        const length = Math.min(max, this.buffered.length);
        const result = Buffer.from(this.buffered.subarray(0, length));
        this.buffered = this.buffered.subarray(length);
        return result;
    }
    async skip(size) {
        let remaining = size;
        while (remaining > 0) {
            while (this.buffered.length === 0) {
                if (!await this.pull())
                    fail('invalid-source', 'Repository archive is truncated.');
            }
            const take = Math.min(remaining, this.buffered.length);
            this.buffered = this.buffered.subarray(take);
            remaining -= take;
        }
    }
    async close() {
        if (!this.ended) {
            this.ended = true;
            await this.iterator.return?.().catch(() => { });
        }
    }
}
function archivePath(raw, type, state) {
    if (raw === undefined)
        fail('invalid-source', 'Repository archive entry has no path.');
    const rawPath = repositoryPath(raw);
    if (!rawPath)
        return undefined;
    const slash = rawPath.indexOf('/');
    if (slash < 0) {
        if (type === '5') {
            if (state.top === undefined)
                state.top = rawPath;
            else if (state.top !== rawPath)
                fail('invalid-source', 'Repository archive entries did not share one top-level directory.');
            return undefined;
        }
        fail('invalid-source', 'Repository archive entries did not share one top-level directory.');
    }
    const top = rawPath.slice(0, slash);
    if (state.top === undefined)
        state.top = top;
    else if (state.top !== top)
        fail('invalid-source', 'Repository archive entries did not share one top-level directory.');
    const relative = rawPath.slice(slash + 1);
    return relative || undefined;
}
/**
 * Stream a GitHub-style commit tarball into an exact repository manifest.
 * Content is hashed while it is read; only paths requested by `collect` are
 * retained. This preserves large regular files and symlinks for Git tree
 * reconstruction so selection can happen before skill limits are applied.
 */
export async function scanRepositoryArchive(input, limits, signal, collect) {
    throwIfAborted(signal);
    const reader = new ByteReader(decompressRepositoryGzip(input, limits.maxExpandedBytes, signal));
    const entries = [];
    const files = new Map();
    const seen = new Set();
    const state = {};
    let longName;
    let longLink;
    let paxPathValue;
    let paxLinkValue;
    let ended = false;
    try {
        for (;;) {
            throwIfAborted(signal);
            const header = await reader.readExactlyOrNull(BLOCK);
            if (!header)
                break;
            if (header.every(byte => byte === 0)) {
                ended = true;
                break;
            }
            checksum(header);
            const type = String.fromCharCode(header[156] ?? 0);
            const size = octal(header, 124, 12, 'size');
            if (!Number.isSafeInteger(size))
                fail('invalid-source', 'Repository archive entry size is not supported.');
            if ((header[124] ?? 0) & 0x80)
                fail('invalid-source', 'Repository archive uses an unsupported base-256 size field.');
            const padding = (BLOCK - (size % BLOCK)) % BLOCK;
            if (type === 'L' || type === 'K' || type === 'x' || type === 'g') {
                if (size > 4 * 1024 * 1024)
                    fail('invalid-source', 'Repository archive metadata header is too large.');
                const data = await reader.readExactly(size);
                await reader.skip(padding);
                if (type === 'L')
                    longName = decoder.decode(data).replace(/\0+$/, '');
                else if (type === 'K')
                    longLink = decoder.decode(data).replace(/\0+$/, '');
                else if (type === 'x') {
                    const fields = paxFields(data);
                    if (fields.path !== undefined)
                        paxPathValue = fields.path;
                    if (fields.linkpath !== undefined)
                        paxLinkValue = fields.linkpath;
                }
                continue;
            }
            const shortName = field(header, 0, 100);
            const prefix = field(header, 345, 155);
            const raw = paxPathValue ?? longName ?? (prefix ? `${prefix}/${shortName}` : shortName);
            const linkOverride = paxLinkValue ?? longLink;
            paxPathValue = undefined;
            paxLinkValue = undefined;
            longName = undefined;
            longLink = undefined;
            if (type === '5') {
                archivePath(raw, type, state);
                await reader.skip(size + padding);
                continue;
            }
            if (type === '0' || type === '\0') {
                const path = archivePath(raw, type, state);
                if (!path)
                    fail('invalid-source', 'Repository archive contains a file without a relative path.');
                const executable = (octal(header, 100, 8, 'mode') & 0o111) !== 0;
                const mode = executable ? '100755' : '100644';
                if (entries.length >= limits.maxEntries) {
                    limitFailure([{ code: 'repository-too-many-entries', scope: 'repository', actualCount: entries.length + 1, limitCount: limits.maxEntries, setting: 'maxRepositoryEntries' }]);
                }
                const folded = path.normalize('NFC');
                if (seen.has(folded))
                    fail('unsafe-source', 'Repository archive contains duplicate resource paths.');
                seen.add(folded);
                const entry = { path, size, mode, sha: '' };
                const keep = collect?.(entry) === true;
                const chunks = [];
                const hash = createHash('sha1').update(`blob ${size}\0`);
                let remaining = size;
                while (remaining > 0) {
                    throwIfAborted(signal);
                    const chunk = await reader.readChunk(Math.min(65536, remaining));
                    if (!chunk)
                        fail('invalid-source', 'Repository archive entry is truncated.');
                    hash.update(chunk);
                    if (keep)
                        chunks.push(chunk);
                    remaining -= chunk.length;
                }
                await reader.skip(padding);
                const sha = hash.digest('hex');
                entry.sha = sha;
                entries.push(entry);
                if (keep)
                    files.set(path, Buffer.concat(chunks, size));
                continue;
            }
            if (type === '2') {
                const path = archivePath(raw, type, state);
                if (!path)
                    fail('invalid-source', 'Repository archive contains a symlink without a relative path.');
                let data = Buffer.alloc(0);
                if (size > 0)
                    data = await reader.readExactly(size);
                await reader.skip(padding);
                const target = linkOverride || field(header, 157, 100) || data.toString('utf8');
                if (!target)
                    fail('invalid-source', 'Repository archive contains a symlink without a target.');
                const bytes = Buffer.from(target, 'utf8');
                const sha = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
                if (entries.length >= limits.maxEntries) {
                    limitFailure([{ code: 'repository-too-many-entries', scope: 'repository', actualCount: entries.length + 1, limitCount: limits.maxEntries, setting: 'maxRepositoryEntries' }]);
                }
                const folded = path.normalize('NFC');
                if (seen.has(folded))
                    fail('unsafe-source', 'Repository archive contains duplicate resource paths.');
                seen.add(folded);
                entries.push({ path, size: bytes.length, mode: '120000', sha });
                continue;
            }
            fail('unsupported-source', `Repository archive contains an unsupported entry type (${JSON.stringify(type)}) at ${JSON.stringify(raw)}; the tree cannot be reconstructed safely.`);
        }
    }
    finally {
        await reader.close().catch(() => { });
    }
    if (!ended)
        fail('invalid-source', 'Repository archive is truncated and has no end-of-archive marker.');
    if (!state.top || entries.length === 0)
        fail('invalid-source', 'Repository archive contains no skill files.');
    return { entries, files };
}
export function scanRepositoryArchiveBytes(bytes, limits, signal, collect) {
    return scanRepositoryArchive(bytes, limits, signal, collect);
}
/** Normalize an extracted archive to a skill bundle rooted at SKILL.md. */
export function finalizeBundle(files, limits) {
    if (files.length === 0)
        fail('invalid-source', 'Archive contains no skill files.');
    if (files.length > limits.maxFiles)
        limitFailure([{ code: 'skill-too-many-files', scope: 'skill', actualCount: files.length, limitCount: limits.maxFiles, setting: 'maxBundleFiles', maxAllowed: LIMIT_MAXIMA.maxBundleFiles }]);
    const large = files.find(file => file.bytes.length > limits.maxFileBytes);
    if (large)
        limitFailure([{ code: 'skill-file-too-large', scope: 'skill', path: large.path, actualBytes: large.bytes.length, limitBytes: limits.maxFileBytes, setting: 'maxFileBytes', maxAllowed: LIMIT_MAXIMA.maxFileBytes }]);
    const total = files.reduce((sum, file) => sum + file.bytes.length, 0);
    if (total > limits.maxBytes)
        limitFailure([{ code: 'skill-bundle-too-large', scope: 'skill', actualBytes: total, limitBytes: limits.maxBytes, setting: 'maxBundleBytes', maxAllowed: LIMIT_MAXIMA.maxBundleBytes }]);
    const root = files.find(file => file.path === 'SKILL.md');
    if (root)
        return files;
    const wrapper = files.every(file => file.path.split('/').length >= 2) ? files[0].path.split('/')[0] : undefined;
    if (!wrapper || !files.some(file => file.path === `${wrapper}/SKILL.md`))
        fail('invalid-source', 'Archive does not contain SKILL.md at its root.');
    if (!files.every(file => file.path.startsWith(`${wrapper}/`)))
        fail('invalid-source', 'Archive mixes files from multiple roots.');
    const stripped = files.map(file => ({ ...file, path: file.path.slice(wrapper.length + 1) }));
    if (!stripped.some(file => file.path === 'SKILL.md'))
        fail('invalid-source', 'Archive does not contain SKILL.md at its root.');
    return stripped;
}
