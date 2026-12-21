import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseRequest } from './config.js';
import { MUTATING_ACTIONS } from './types.js';
import { STATE_DIR, assertNoSymlinkPath, bundleFingerprint, changeEntry, deleteEntryPermanent, fileSummary, gitBlobHash, installEntry, materializeSnapshot, ownValue, pathExists, purgeBackup, purgeBackups, readBytes, readPrefix, readState, renameEntry, restoreEntry, safeEntry, safeRelativePath, snapshotPath, withRootWrite } from './fs-store.js';
import { extractSkillBundle } from './archive.js';
import { extractZipBundle } from './zip.js';
import { GitHubSource, parseRef, parseRepository } from './github.js';
import { WellKnownSource, parseWellKnownBase } from './well-known.js';
import { errorMessage, fail, hasCode, SkillsManagerError, throwIfAborted } from './errors.js';
import { parseSkill } from './skill-metadata.js';
import { mapLimit } from './utils.js';
const PLAN_TTL_MS = 5 * 60 * 1000;
const PLAN_LIMIT = 4;
const BLOCKED_CODES = new Set(['limit', 'repository-limit', 'unsafe-source', 'unsupported-source']);
const entryId = (rootId, entry) => `${rootId}::${encodeURIComponent(entry)}`;
function checkKey(source, name, valid, writable) {
    return JSON.stringify([source?.kind, source?.repository, source?.ref, source?.skillPath, source?.treeHash, source?.digest, source?.sourceBaseUrl, source?.skillName, name, valid, writable]);
}
function originHint(entry) {
    const sourceType = typeof entry.sourceType === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(entry.sourceType) ? entry.sourceType : 'external';
    const raw = typeof entry.source === 'string' ? entry.source.trim() : '';
    const candidate = typeof entry.sourceUrl === 'string' ? entry.sourceUrl : typeof entry.sourceBaseUrl === 'string' ? entry.sourceBaseUrl : undefined;
    let url;
    if (candidate && candidate.length <= 2048) {
        try {
            const parsed = new URL(candidate);
            if (parsed.protocol === 'https:')
                url = parsed.href;
        }
        catch {
            url = undefined;
        }
    }
    const label = raw && raw.length <= 200 && !/[\u0000-\u001f\u007f]/.test(raw) ? raw : url ? new URL(url).host : 'external';
    return { sourceType, label, ...(url ? { url } : {}) };
}
async function projectRoot(cwd) {
    const initial = await realpath(cwd);
    let current = initial;
    for (;;) {
        if (await pathExists(join(current, '.git')))
            return current;
        const parent = dirname(current);
        if (parent === current)
            return initial;
        current = parent;
    }
}
export class SkillsManager {
    config;
    hooks;
    lifetime = new AbortController();
    active = new Set();
    checks = new Map();
    checkKeys = new Map();
    jobs = new Map();
    preparedUpdates = new Map();
    jobTasks = new Set();
    activeJobId;
    jobSeq = 0;
    mutationEpoch = 0;
    closed = false;
    source;
    wellKnown;
    constructor(config, hooks = {}, source, wellKnownSource) {
        this.config = config;
        this.hooks = hooks;
        this.source = source ?? new GitHubSource(config);
        this.wellKnown = wellKnownSource ?? new WellKnownSource(config);
    }
    execute(raw, callerSignal) {
        if (this.closed)
            return Promise.reject(new SkillsManagerError('unloaded', 'The skill-manager plugin has been unloaded.'));
        const request = parseRequest(raw);
        const timeout = AbortSignal.timeout(this.config.operationTimeoutMs);
        const signal = AbortSignal.any([this.lifetime.signal, timeout, ...(callerSignal ? [callerSignal] : [])]);
        const task = this.run(request, signal).catch(error => {
            if (hasCode(error, 'recovery-required'))
                throw error;
            if (timeout.aborted && !callerSignal?.aborted && !this.lifetime.signal.aborted)
                fail('timeout', 'Skill operation exceeded its configured deadline. Refresh local state before retrying a mutation.');
            if (signal.aborted && !(error instanceof SkillsManagerError && error.code === 'recovery-required'))
                fail('cancelled', 'Skill operation was cancelled. Refresh local state before retrying a mutation.');
            throw error;
        }).finally(() => { this.active.delete(task); });
        this.active.add(task);
        return task;
    }
    async dispose() {
        this.closed = true;
        this.lifetime.abort();
        await Promise.allSettled([...this.active]);
        await Promise.allSettled([...this.jobTasks]);
        this.checks.clear();
        this.checkKeys.clear();
        this.preparedUpdates.clear();
        this.source.clear();
        this.wellKnown.clear();
    }
    async roots(workspaceId) {
        const workspaces = this.hooks.workspaces?.() ?? [];
        const roots = [];
        const add = (id, source, path, writable) => {
            const absolute = resolve(path);
            const existing = roots.find(item => item.path === absolute);
            if (existing) {
                existing.writable &&= writable;
                return;
            }
            roots.push({ id, label: source, source, path: absolute, writable: writable && this.config.allowMutations });
        };
        let cwd;
        if (this.config.includeDefaultRoots) {
            add('user-agents', 'user-agents', join(this.config.agentsHome, 'skills'), true);
            add('user-dsh', 'user-dsh', join(this.config.dshHome, 'skills'), true);
            if (workspaceId) {
                const workspace = workspaces.find(item => item.id === workspaceId);
                if (!workspace)
                    fail('not-found', 'Select a registered DSH workspace before managing project skills.');
                cwd = await projectRoot(workspace.path);
                add(`project-agents-${workspaceId}`, 'project-agents', join(cwd, '.agents/skills'), true);
                add(`project-dsh-${workspaceId}`, 'project-dsh', join(cwd, '.dsh/skills'), true);
            }
        }
        else if (workspaceId)
            fail('read-only', 'Workspace skill roots are disabled in this configuration.');
        this.config.customSkillDirs.forEach((path, index) => add(`custom-${index}`, 'custom', path, false));
        this.config.readOnlySkillDirs.forEach((path, index) => add(`bundled-${index}`, 'bundled', path, false));
        for (const root of roots) {
            if (root.writable) {
                try {
                    await assertNoSymlinkPath(root.path);
                }
                catch {
                    root.writable = false;
                }
            }
        }
        return { roots, workspaces: workspaces.map(item => ({ id: item.id, title: item.title, path: item.path })), ...(cwd ? { cwd } : {}) };
    }
    async cliOrigins() {
        const empty = { provenance: Object.create(null), hints: Object.create(null) };
        const file = join(this.config.agentsHome, '.skill-lock.json');
        if (!(await pathExists(file)))
            return empty;
        await assertNoSymlinkPath(file);
        const raw = JSON.parse(Buffer.from(await readBytes(file, 2 * 1024 * 1024)).toString('utf8'));
        if (raw.version !== 3 || !raw.skills || typeof raw.skills !== 'object' || Array.isArray(raw.skills))
            return empty;
        for (const [name, item] of Object.entries(raw.skills).slice(0, this.config.maxSkills * 2)) {
            if (!item || typeof item !== 'object' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name))
                continue;
            const entry = item;
            const hint = originHint(entry);
            if (entry.sourceType === 'well-known') {
                try {
                    const base = parseWellKnownBase(typeof entry.sourceBaseUrl === 'string' ? entry.sourceBaseUrl : '');
                    if (typeof entry.wellKnownDigest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(entry.wellKnownDigest))
                        throw new Error('Unsupported well-known lock entry');
                    empty.provenance[name] = {
                        kind: 'well-known', repository: base.label, sourceBaseUrl: base.baseUrl, skillName: name, digest: entry.wellKnownDigest, imported: true,
                        ...(typeof entry.installedAt === 'string' ? { installedAt: entry.installedAt } : {}),
                        ...(typeof entry.updatedAt === 'string' ? { updatedAt: entry.updatedAt } : {}),
                    };
                }
                catch {
                    if (hint)
                        empty.hints[name] = hint;
                }
                continue;
            }
            if (entry.sourceType !== 'github') {
                if (hint)
                    empty.hints[name] = hint;
                continue;
            }
            if (typeof entry.source !== 'string' || typeof entry.skillPath !== 'string' || typeof entry.skillFolderHash !== 'string' || !/^[0-9a-f]{40}$/.test(entry.skillFolderHash)) {
                if (hint)
                    empty.hints[name] = hint;
                continue;
            }
            try {
                safeRelativePath(entry.skillPath);
                if (!entry.skillPath.endsWith('SKILL.md'))
                    throw new Error('Unsupported GitHub lock entry');
                empty.provenance[name] = {
                    kind: 'github', repository: parseRepository(entry.source), ref: parseRef(typeof entry.ref === 'string' ? entry.ref : undefined), skillPath: entry.skillPath,
                    commit: 'unknown', treeHash: entry.skillFolderHash, imported: true,
                    ...(typeof entry.installedAt === 'string' ? { installedAt: entry.installedAt } : {}),
                    ...(typeof entry.updatedAt === 'string' ? { updatedAt: entry.updatedAt } : {}),
                };
            }
            catch {
                if (hint)
                    empty.hints[name] = hint;
            }
        }
        return empty;
    }
    async local(root, entry, records, origins, signal) {
        safeEntry(entry);
        const entryPath = join(root.path, entry);
        const info = await lstat(entryPath);
        const linked = info.isSymbolicLink();
        let resolvedInfo = info;
        if (linked) {
            try {
                resolvedInfo = await stat(entryPath);
            }
            catch {
                return null;
            }
        }
        const directory = resolvedInfo.isDirectory();
        if (!directory && (!resolvedInfo.isFile() || !entry.endsWith('.md')))
            return null;
        const skillPath = directory ? join(entryPath, 'SKILL.md') : entryPath;
        if (!(await pathExists(skillPath)))
            return null;
        let metadata = { name: directory ? entry : entry.replace(/\.md$/, ''), description: '', modelInvocable: false, userInvocable: false };
        let issue;
        let valid = true;
        let writable = root.writable && !linked;
        try {
            metadata = parseSkill(Buffer.from(await readBytes(skillPath, this.config.maxFileBytes, signal)).toString('utf8'));
        }
        catch (error) {
            throwIfAborted(signal);
            valid = false;
            issue = errorMessage(error);
        }
        if (linked)
            issue = 'Externally linked skill: read-only. Use its original installer to manage the link.';
        if (writable) {
            try {
                await assertNoSymlinkPath(entryPath);
            }
            catch (error) {
                writable = false;
                issue = errorMessage(error);
            }
        }
        const imported = root.source === 'user-agents' && directory && entry === metadata.name;
        const source = ownValue(records, entry) ?? (imported ? ownValue(origins.provenance, metadata.name) : undefined);
        const origin = source ? undefined : imported ? ownValue(origins.hints, metadata.name) : undefined;
        const id = entryId(root.id, entry);
        const key = checkKey(source, metadata.name, valid, writable);
        const check = this.checkKeys.get(id) === key ? this.checks.get(id) : undefined;
        return { id, rootId: root.id, entry, path: skillPath, format: directory ? 'directory' : 'file', writable, valid, ...metadata, ...(issue ? { issue } : {}), ...(origin ? { origin } : {}), ...(source ? { source } : {}), ...(check ? { check } : {}) };
    }
    async catalog(workspaceId, signal) {
        const selected = await this.roots(workspaceId);
        const skills = [];
        const warnings = [];
        let truncated = false;
        let origins = { provenance: {}, hints: {} };
        try {
            origins = await this.cliOrigins();
        }
        catch (error) {
            warnings.push(`Skills CLI provenance is unavailable: ${errorMessage(error)}`);
        }
        for (const root of selected.roots) {
            throwIfAborted(signal);
            if (!(await pathExists(root.path)))
                continue;
            let records = {};
            try {
                records = (await readState(root)).records;
                if (await pathExists(join(root.path, '.skills-manager/journal.json'))) {
                    root.writable = false;
                    warnings.push(`${root.path}: unfinished transaction; preserve its journal and backups.`);
                }
            }
            catch (error) {
                root.writable = false;
                warnings.push(`${root.path}: ${errorMessage(error)}`);
            }
            let entries;
            try {
                entries = await readdir(root.path);
            }
            catch (error) {
                warnings.push(`${root.path}: ${errorMessage(error)}`);
                continue;
            }
            if (entries.length > this.config.maxSkills * 4) {
                truncated = true;
                entries = entries.slice(0, this.config.maxSkills * 4);
            }
            for (const entry of entries.sort()) {
                if (entry.startsWith('.'))
                    continue;
                if (skills.length >= this.config.maxSkills) {
                    truncated = true;
                    break;
                }
                try {
                    const skill = await this.local(root, entry, records, origins, signal);
                    if (skill)
                        skills.push(skill);
                }
                catch (error) {
                    throwIfAborted(signal);
                    warnings.push(`${join(root.path, entry)}: ${errorMessage(error)}`);
                }
            }
        }
        if (this.hooks.registryList) {
            try {
                const registry = await this.hooks.registryList(selected.cwd, signal);
                for (const item of registry) {
                    if (skills.length >= this.config.maxSkills) {
                        truncated = true;
                        break;
                    }
                    if (item.path && skills.some(skill => resolve(skill.path) === resolve(item.path)))
                        continue;
                    if (skills.some(skill => skill.id === entryId('runtime', item.name)))
                        continue;
                    skills.push({ id: entryId('runtime', item.name), rootId: 'runtime', entry: item.name, name: item.name, description: item.description, path: item.path ?? '', format: 'registry', writable: false, valid: true, modelInvocable: item.invocation.modelInvocable, userInvocable: item.invocation.userInvocable });
                }
                if (skills.some(skill => skill.rootId === 'runtime'))
                    selected.roots.push({ id: 'runtime', label: 'runtime', source: 'runtime', path: '', writable: false });
            }
            catch (error) {
                throwIfAborted(signal);
                warnings.push(`DSH read-only skill catalog: ${errorMessage(error)}`);
            }
        }
        return { roots: selected.roots, workspaces: selected.workspaces, skills: skills.sort((a, b) => a.name.localeCompare(b.name)), warnings: warnings.slice(0, 30), truncated, mutationsAllowed: this.config.allowMutations };
    }
    async find(id, workspaceId, signal) {
        const catalog = await this.catalog(workspaceId, signal);
        const skill = catalog.skills.find(item => item.id === id);
        const root = catalog.roots.find(item => item.id === skill?.rootId);
        if (!skill || !root)
            fail('not-found', 'This skill is no longer present in the selected roots. Refresh the list.');
        return { skill, root };
    }
    async detailState(id, workspaceId, signal) {
        const { skill, root } = await this.find(id, workspaceId, signal);
        if (skill.format === 'registry') {
            const selected = await this.roots(workspaceId);
            const loaded = await this.hooks.registryGet?.(skill.name, selected.cwd, signal);
            if (!loaded)
                fail('not-found', 'The read-only registry skill is no longer available.');
            return { detail: { skill, content: loaded.content.slice(0, this.config.maxFileBytes), files: [], fingerprint: '', locallyModified: null, totalBytes: Buffer.byteLength(loaded.content) } };
        }
        let content;
        try {
            content = Buffer.from(await readBytes(skill.path, this.config.maxFileBytes, signal)).toString('utf8');
        }
        catch (error) {
            throwIfAborted(signal);
            if (!hasCode(error, 'limit'))
                throw error;
            content = `${Buffer.from(await readPrefix(skill.path, this.config.maxFileBytes, signal)).toString('utf8')}\n…`;
        }
        let files = [];
        let totalBytes = Buffer.byteLength(content);
        let fingerprint = '';
        let locallyModified = null;
        let snapshot;
        try {
            snapshot = await snapshotPath(join(root.path, skill.entry), this.config, signal);
        }
        catch (error) {
            throwIfAborted(signal);
            // Read-only locations may be symlinked, bundled or intentionally opaque;
            // their content stays viewable even when the file inventory cannot be read.
            if (skill.writable)
                throw error;
        }
        if (snapshot) {
            files = fileSummary(snapshot);
            totalBytes = snapshot.totalBytes;
            if (skill.writable) {
                fingerprint = snapshot.fingerprint;
                const source = skill.source;
                locallyModified = source
                    ? source.fingerprint
                        ? snapshot.fingerprint !== source.fingerprint
                        : source.kind === 'well-known' || !source.treeHash ? null : snapshot.gitTreeHash !== source.treeHash
                    : null;
            }
        }
        return {
            detail: { skill, content, files, fingerprint, locallyModified, totalBytes },
            ...(snapshot ? { snapshot } : {}),
        };
    }
    async detail(id, workspaceId, signal) {
        return (await this.detailState(id, workspaceId, signal)).detail;
    }
    async check(workspaceId, id, signal) {
        const epoch = this.mutationEpoch;
        const catalog = await this.catalog(workspaceId, signal);
        const selected = id ? catalog.skills.filter(item => item.id === id) : catalog.skills;
        if (id && selected.length === 0)
            fail('not-found', 'The requested skill is not present.');
        const trees = new Map();
        this.wellKnown.clear();
        const checkedAt = new Date().toISOString();
        const results = await mapLimit(selected, this.config.checkConcurrency, async (skill) => {
            let result;
            if (!skill.writable)
                result = { id: skill.id, status: 'protected', checkedAt };
            else if (!skill.source || !skill.valid)
                result = { id: skill.id, status: 'untracked', checkedAt, message: 'No supported remote provenance is recorded; no update claim can be made.' };
            else {
                try {
                    const source = skill.source;
                    if (source.kind === 'well-known') {
                        if (!source.sourceBaseUrl || !source.skillName || !source.digest)
                            fail('untracked', 'This skill has incomplete well-known provenance; remove and reinstall it before checking updates.');
                        const latestDigest = await this.wellKnown.digest(source.sourceBaseUrl, source.skillName, signal);
                        if (!latestDigest)
                            fail('source-not-found', 'The skill source no longer lists this skill.');
                        const changed = latestDigest !== source.digest;
                        result = {
                            id: skill.id, status: changed ? 'update' : 'latest', checkedAt, latestDigest,
                            ...(changed ? { readiness: { state: 'unverified', reason: 'well-known-archive', message: 'The catalog digest changed; the archive contents are checked before an update can be applied.' } } : {}),
                        };
                    }
                    else {
                        if (!source.skillPath || !source.treeHash)
                            fail('untracked', 'This skill has incomplete GitHub provenance; reinstall it before checking updates.');
                        const key = `${source.repository}@${source.ref ?? 'HEAD'}`;
                        if (!trees.has(key))
                            trees.set(key, this.source.tree(source.repository, source.ref, signal));
                        const tree = await trees.get(key);
                        const latestTreeHash = this.source.folderHashFor(tree, source.skillPath);
                        const changed = latestTreeHash !== source.treeHash;
                        const readiness = changed
                            ? (this.source.readinessFor?.(tree, source.skillPath) ?? { state: 'unverified', reason: 'source-unverified', message: 'The update source does not expose a preflight validator.' })
                            : undefined;
                        result = {
                            id: skill.id, status: changed ? 'update' : 'latest', checkedAt, latestCommit: tree.commit, latestTreeHash,
                            ...(readiness ? { readiness } : {}),
                        };
                    }
                }
                catch (error) {
                    throwIfAborted(signal);
                    result = { id: skill.id, status: 'error', checkedAt, message: errorMessage(error) };
                }
            }
            if (epoch === this.mutationEpoch) {
                this.checks.set(skill.id, result);
                this.checkKeys.set(skill.id, checkKey(skill.source, skill.name, skill.valid, skill.writable));
            }
            return result;
        }, signal);
        if (epoch !== this.mutationEpoch)
            fail('stale', 'Skills changed while their sources were being checked. Run the update check again.');
        return results;
    }
    assertMutable(skill) {
        if (!this.config.allowMutations || (skill && !skill.writable))
            fail('read-only', 'This skill or configuration is read-only.');
    }
    async writableRoot(rootId, workspaceId) {
        const selected = await this.roots(workspaceId);
        const root = selected.roots.find(item => item.id === rootId);
        if (!root)
            fail('not-found', 'Select an available skill installation root.');
        if (!root.writable)
            fail('read-only', 'The selected skill root is read-only.');
        return root;
    }
    async run(request, signal) {
        throwIfAborted(signal);
        if (MUTATING_ACTIONS.has(request.action)) {
            this.assertMutable();
            this.mutationEpoch++;
        }
        switch (request.action) {
            case 'list': return this.catalog(request.workspaceId, signal);
            case 'detail': return this.detail(request.id, request.workspaceId, signal);
            case 'search': return this.source.search(request.query, request.limit ?? 24, signal);
            case 'inspect': return this.source.inspect(request.source, request.ref, signal);
            case 'preview': return this.source.preview(request.source, request.ref, request.commit, request.skillPath, signal);
            case 'check': return this.check(request.workspaceId, request.id, signal);
            case 'prepare-update': return this.prepareUpdate(request.id, request.expectedFingerprint, request.workspaceId, signal, request.commit);
            case 'backups': {
                const selected = await this.roots(request.workspaceId);
                const backups = [];
                for (const root of selected.roots) {
                    const state = await readState(root);
                    backups.push(...state.backups.map(backup => ({ ...backup, rootId: root.id })));
                }
                return backups.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, this.config.maxSkills);
            }
            case 'install': {
                const root = await this.writableRoot(request.rootId, request.workspaceId);
                const downloaded = await this.source.download(request.source, request.ref, request.commit, request.skillPath, signal);
                // The skill keeps the name its SKILL.md declares; only the directory may
                // differ when the caller resolved an install-name collision explicitly.
                const name = downloaded.skill.name;
                const entry = safeEntry(request.entry ?? name);
                const now = new Date().toISOString();
                const source = { kind: 'github', repository: downloaded.tree.repository, ref: downloaded.tree.ref, skillPath: downloaded.skill.skillPath, commit: downloaded.tree.commit, treeHash: downloaded.skill.treeHash, fingerprint: bundleFingerprint(downloaded.files), installedAt: now, updatedAt: now };
                await withRootWrite(root, store => installEntry(store, entry, downloaded.files, source, signal), signal);
                this.rememberLatest(entryId(root.id, entry), source, name);
                return { action: 'install', name, rootId: root.id, path: join(root.path, entry), ...(source.commit ? { commit: source.commit } : {}) };
            }
            case 'update': {
                const detail = await this.detail(request.id, request.workspaceId, signal);
                return this.applyUpdate(detail, request.expectedFingerprint, request.commit, request.overwriteModified ?? false, request.workspaceId, signal, undefined, request.planId);
            }
            case 'remove': {
                const { skill, root } = await this.find(request.id, request.workspaceId, signal);
                this.assertMutable(skill);
                if (request.permanent) {
                    await withRootWrite(root, store => deleteEntryPermanent(store, skill.entry, request.expectedFingerprint, this.config, signal), signal);
                    this.checks.delete(skill.id);
                    return { action: 'remove', name: skill.name, rootId: root.id, path: join(root.path, skill.entry) };
                }
                const backup = await withRootWrite(root, store => changeEntry(store, skill.entry, skill.name, 'remove', request.expectedFingerprint, this.config, skill.source, undefined, signal), signal);
                this.checks.delete(skill.id);
                return { action: 'remove', name: skill.name, rootId: root.id, path: join(root.path, skill.entry), backupId: backup.id };
            }
            case 'restore': {
                const root = await this.writableRoot(request.rootId, request.workspaceId);
                const backup = await withRootWrite(root, store => restoreEntry(store, request.backupId, signal), signal);
                this.checks.delete(entryId(root.id, backup.entry));
                return { action: 'restore', name: backup.name, rootId: root.id, path: join(root.path, backup.entry) };
            }
            case 'restore-to': return this.restoreTo(request.fromRootId, request.backupId, request.toRootId, request.entry, request.workspaceId, signal);
            case 'move': return this.moveSkill(request.id, request.rootId, request.entry, request.workspaceId, signal);
            case 'install-local': return this.installLocal(request.rootId, request.path, request.workspaceId, signal);
            case 'well-known-inspect': return this.wellKnownInspect(request.source, signal);
            case 'well-known-install': return this.wellKnownInstall(request.rootId, request.source, request.name, request.workspaceId, signal);
            case 'update-batch': return this.batchUpdate(request.ids, request.overwriteModified ?? false, request.workspaceId, signal);
            case 'update-start': return this.startJob('update', [request.id], request.expectedFingerprint, request.commit, request.overwriteModified ?? false, request.workspaceId, request.planId);
            case 'update-batch-start': return this.startJob('update-batch', request.ids, undefined, undefined, request.overwriteModified ?? false, request.workspaceId);
            case 'job-list': return this.listJobs();
            case 'job-get': return this.getJob(request.id);
            case 'job-cancel': return this.cancelJob(request.id);
            case 'diff': return this.diffSkill(request.id, request.workspaceId, signal);
            case 'purge-backup': {
                const root = await this.writableRoot(request.rootId, request.workspaceId);
                const backup = await withRootWrite(root, store => purgeBackup(store, request.backupId, signal), signal);
                return { removed: 1, freedBytes: backup.sizeBytes ?? 0 };
            }
            case 'purge-backups': {
                const root = await this.writableRoot(request.rootId, request.workspaceId);
                return withRootWrite(root, store => purgeBackups(store, request.keep ?? 0, signal), signal);
            }
        }
    }
    async downloadUpdateData(skill, detail, previous, commit, signal, progress) {
        progress?.('resolve', 0);
        if (previous.kind === 'well-known') {
            if (!previous.sourceBaseUrl || !previous.skillName || !previous.digest)
                fail('untracked', 'This skill has incomplete well-known provenance; remove and reinstall it before updating.');
            this.wellKnown.clear();
            const latestDigest = await this.wellKnown.digest(previous.sourceBaseUrl, previous.skillName, signal);
            progress?.('resolve', 1);
            if (!latestDigest)
                fail('source-not-found', 'The skill source no longer lists this skill; nothing was changed.');
            if (latestDigest === previous.digest && !detail.locallyModified)
                fail('no-update', 'This skill is already at the latest published revision.');
            const downloaded = await this.wellKnown.download(previous.sourceBaseUrl, previous.skillName, signal, (phase, ratio) => progress?.(phase, ratio));
            const now = new Date().toISOString();
            const source = {
                kind: 'well-known', repository: previous.repository, sourceBaseUrl: previous.sourceBaseUrl, skillName: previous.skillName,
                digest: downloaded.digest, fingerprint: bundleFingerprint(downloaded.files), ...(previous.installedAt ? { installedAt: previous.installedAt } : { installedAt: now }), updatedAt: now,
            };
            return { files: downloaded.files, source, name: downloaded.name };
        }
        if (!previous.skillPath || !previous.treeHash)
            fail('untracked', 'This skill has incomplete GitHub provenance; remove and reinstall it before updating.');
        const skillPath = previous.skillPath;
        const tree = await this.source.tree(previous.repository, previous.ref, signal, commit);
        progress?.('resolve', 1);
        const newTreeHash = this.source.folderHashFor(tree, skillPath);
        if (newTreeHash === previous.treeHash && !detail.locallyModified)
            fail('no-update', 'This skill is already at the selected revision.');
        const downloaded = await this.source.download(previous.repository, previous.ref, tree.commit, skillPath, signal, (phase, ratio) => progress?.(phase, ratio));
        if (downloaded.skill.name !== skill.name)
            fail('source-changed', 'The upstream skill was renamed. Inspect and install it separately instead of silently replacing this entry.');
        const now = new Date().toISOString();
        const source = {
            kind: 'github', repository: downloaded.tree.repository, ref: downloaded.tree.ref, skillPath, commit: downloaded.tree.commit,
            treeHash: downloaded.skill.treeHash, fingerprint: bundleFingerprint(downloaded.files), installedAt: previous.installedAt ?? now, updatedAt: now,
            ...(downloaded.tree.source ? { treeSource: downloaded.tree.source } : {}),
        };
        return { files: downloaded.files, source, name: downloaded.skill.name };
    }
    prunePreparedUpdates() {
        const now = Date.now();
        for (const [id, prepared] of this.preparedUpdates)
            if (prepared.expiresAt <= now)
                this.preparedUpdates.delete(id);
        while (this.preparedUpdates.size >= PLAN_LIMIT)
            this.preparedUpdates.delete(this.preparedUpdates.keys().next().value);
    }
    requirePreparedUpdate(planId, skillId, expectedFingerprint) {
        const prepared = this.preparedUpdates.get(planId);
        if (!prepared || prepared.expiresAt <= Date.now()) {
            if (prepared)
                this.preparedUpdates.delete(planId);
            fail('stale-plan', 'This update plan has expired or is no longer available. Prepare the update again before confirming.');
        }
        if (prepared.skillId !== skillId || prepared.expectedFingerprint !== expectedFingerprint)
            fail('stale-plan', 'This update plan belongs to a different local state. Prepare the update again.');
        return prepared;
    }
    diffFromFiles(local, remote) {
        const localMap = new Map(local.files.map(file => [file.path, file]));
        const remoteMap = new Map(remote.map(file => [file.path, { size: file.bytes.length, sha: gitBlobHash(file.bytes) }]));
        const paths = [...new Set([...localMap.keys(), ...remoteMap.keys()])].sort();
        const files = paths.map(path => {
            const current = localMap.get(path);
            const latest = remoteMap.get(path);
            const same = !!current && !!latest && current.sha === latest.sha;
            return {
                path,
                status: !current ? 'added' : !latest ? 'removed' : same ? 'unchanged' : 'changed',
                ...(current ? { localBytes: current.size } : {}),
                ...(latest ? { remoteBytes: latest.size } : {}),
            };
        });
        return {
            files,
            added: files.filter(file => file.status === 'added').length,
            removed: files.filter(file => file.status === 'removed').length,
            changed: files.filter(file => file.status === 'changed').length,
            unchanged: files.filter(file => file.status === 'unchanged').length,
            totalBytes: remote.reduce((sum, file) => sum + file.bytes.length, 0),
        };
    }
    async prepareUpdate(id, expectedFingerprint, workspaceId, signal, commit) {
        const { detail, snapshot } = await this.detailState(id, workspaceId, signal);
        const skill = detail.skill;
        if (detail.fingerprint !== expectedFingerprint)
            fail('stale', 'Local skill changed after the preview. Reopen it before updating.');
        if (!skill.source || skill.format !== 'directory' || !skill.writable)
            fail('untracked', 'This skill has no supported update source. Only writable provenance-tracked directory bundles can be updated.');
        if (!snapshot)
            fail('untracked', 'This skill has no readable local resource inventory.');
        const checkedAt = new Date().toISOString();
        let update;
        try {
            update = await this.downloadUpdateData(skill, detail, skill.source, commit, signal);
        }
        catch (error) {
            if (error instanceof SkillsManagerError && BLOCKED_CODES.has(error.code)) {
                const raw = error.details.violations;
                const violations = Array.isArray(raw) ? raw : undefined;
                const readiness = { state: 'blocked', message: error.message, ...(violations ? { violations } : {}) };
                return {
                    status: 'blocked', skillId: skill.id, name: skill.name, expectedFingerprint, checkedAt,
                    files: [], added: 0, removed: 0, changed: 0, unchanged: 0, totalBytes: 0,
                    locallyModified: detail.locallyModified, readiness, message: error.message,
                };
            }
            throw error;
        }
        const diff = this.diffFromFiles(snapshot, update.files);
        const planId = randomUUID();
        const expiresAt = Date.now() + PLAN_TTL_MS;
        this.prunePreparedUpdates();
        this.preparedUpdates.set(planId, {
            planId, skillId: skill.id, expectedFingerprint, files: update.files, source: update.source, name: update.name, expiresAt,
        });
        return {
            planId, status: 'ready', skillId: skill.id, name: skill.name, expectedFingerprint, checkedAt,
            expiresAt: new Date(expiresAt).toISOString(),
            ...(update.source.commit ? { commit: update.source.commit } : {}),
            ...(update.source.digest ? { digest: update.source.digest } : {}),
            ...diff,
            locallyModified: detail.locallyModified,
            readiness: { state: 'ready' },
        };
    }
    sameUpdateOrigin(current, previous) {
        if (!current || current.kind !== previous.kind || current.repository !== previous.repository)
            return false;
        if (previous.kind === 'well-known')
            return current.sourceBaseUrl === previous.sourceBaseUrl && current.skillName === previous.skillName && current.digest === previous.digest;
        return current.ref === previous.ref && current.skillPath === previous.skillPath && current.treeHash === previous.treeHash;
    }
    async applyUpdate(detail, expectedFingerprint, commit, overwriteModified, workspaceId, signal, progress, planId) {
        const skill = detail.skill;
        this.assertMutable(skill);
        if (detail.fingerprint !== expectedFingerprint)
            fail('stale', 'Local skill changed after the preview. Reopen it before updating.');
        if (!skill.source || skill.format !== 'directory')
            fail('untracked', 'This skill has no supported update source. Only provenance-tracked directory bundles can be updated.');
        if (detail.locallyModified && !overwriteModified)
            fail('local-modified', 'Local files differ from the recorded source. Explicitly choose backup-and-replacement to update them.');
        const previous = skill.source;
        let prepared;
        if (planId) {
            prepared = this.requirePreparedUpdate(planId, skill.id, expectedFingerprint);
            if (commit && prepared.source.kind === 'github' && prepared.source.commit !== commit)
                fail('stale-plan', 'This update plan targets a different revision. Prepare the update again.');
            progress?.('resolve', 1);
            progress?.('download', 1);
            progress?.('verify', 1);
        }
        else {
            const downloaded = await this.downloadUpdateData(skill, detail, previous, commit, signal, progress);
            prepared = { planId: '', skillId: skill.id, expectedFingerprint, files: downloaded.files, source: downloaded.source, name: downloaded.name, expiresAt: 0 };
        }
        if (prepared.name !== skill.name)
            fail('source-changed', 'The upstream skill was renamed. Inspect and install it separately instead of silently replacing this entry.');
        const root = await this.writableRoot(skill.rootId, workspaceId);
        const source = { ...prepared.source, updatedAt: new Date().toISOString() };
        progress?.('backup');
        const backup = await withRootWrite(root, async (store) => {
            const imported = root.source === 'user-agents' ? ownValue((await this.cliOrigins()).provenance, skill.name) : undefined;
            const current = ownValue(store.state.records, skill.entry) ?? imported;
            if (!this.sameUpdateOrigin(current, previous))
                fail('stale', 'Skill provenance changed while its update was downloading.');
            return changeEntry(store, skill.entry, skill.name, 'update', expectedFingerprint, this.config, previous, { files: prepared.files, source }, signal, stage => {
                if (stage === 'backup')
                    progress?.('backup');
                else if (stage === 'install')
                    progress?.('install');
            });
        }, signal);
        if (planId)
            this.preparedUpdates.delete(planId);
        if (source.kind === 'github')
            this.rememberLatest(skill.id, source, skill.name);
        else
            this.checks.delete(skill.id);
        return {
            action: 'update', name: skill.name, rootId: root.id, path: join(root.path, skill.entry), backupId: backup.id,
            ...(source.commit ? { commit: source.commit } : {}), ...(source.digest ? { digest: source.digest } : {}),
        };
    }
    rememberLatest(id, source, name) {
        this.checks.set(id, { id, status: 'latest', checkedAt: new Date().toISOString(), ...(source.digest ? { latestDigest: source.digest } : {}), ...(source.treeHash ? { latestTreeHash: source.treeHash } : {}) });
        this.checkKeys.set(id, checkKey(source, name, true, true));
    }
    async batchUpdate(ids, overwriteModified, workspaceId, signal) {
        const catalog = await this.catalog(workspaceId, signal);
        const items = [];
        const seen = new Set();
        for (const id of ids) {
            throwIfAborted(signal);
            if (seen.has(id))
                continue;
            seen.add(id);
            const skill = catalog.skills.find(item => item.id === id);
            if (!skill) {
                items.push({ id, name: id, status: 'failed', message: 'The requested skill is not present.' });
                continue;
            }
            if (!skill.source) {
                items.push({ id, name: skill.name, status: 'skipped', message: 'No supported update source is recorded.' });
                continue;
            }
            try {
                const detail = await this.detail(id, workspaceId, signal);
                if (detail.locallyModified && !overwriteModified) {
                    items.push({ id, name: skill.name, status: 'skipped', message: 'Local modifications were detected; select overwrite to replace them.' });
                    continue;
                }
                const result = await this.applyUpdate(detail, detail.fingerprint, undefined, overwriteModified, workspaceId, signal);
                items.push({ id, name: skill.name, status: 'updated', ...(result.backupId ? { backupId: result.backupId } : {}) });
            }
            catch (error) {
                if (hasCode(error, 'recovery-required'))
                    throw error;
                if (hasCode(error, 'no-update')) {
                    items.push({ id, name: skill.name, status: 'skipped', message: errorMessage(error) });
                    continue;
                }
                if (error instanceof SkillsManagerError && BLOCKED_CODES.has(error.code)) {
                    items.push({ id, name: skill.name, status: 'blocked', message: errorMessage(error) });
                    continue;
                }
                items.push({ id, name: skill.name, status: 'failed', message: errorMessage(error) });
            }
        }
        return {
            items,
            updated: items.filter(item => item.status === 'updated').length,
            skipped: items.filter(item => item.status === 'skipped').length,
            failed: items.filter(item => item.status === 'failed').length,
            blocked: items.filter(item => item.status === 'blocked').length,
        };
    }
    startJob(kind, ids, expectedFingerprint, commit, overwriteModified, workspaceId, planId) {
        if (this.activeJobId !== undefined)
            fail('busy', 'Another skill update job is still running. Wait for it to finish or stop its remaining skills first.');
        if (planId) {
            if (ids.length !== 1 || !expectedFingerprint)
                fail('invalid-source', 'A prepared update plan requires one skill and its expected local fingerprint.');
            const prepared = this.requirePreparedUpdate(planId, ids[0], expectedFingerprint);
            if (commit && prepared.source.kind === 'github' && prepared.source.commit !== commit)
                fail('stale-plan', 'This update plan targets a different revision. Prepare the update again.');
        }
        this.pruneJobs();
        const now = new Date().toISOString();
        const job = {
            id: `job-${Date.now().toString(36)}-${(++this.jobSeq).toString(36)}`,
            kind,
            status: 'running',
            createdAt: now,
            startedAt: now,
            ...(workspaceId ? { workspaceId } : {}),
            items: ids.map(id => this.jobItemFor(id)),
            total: ids.length,
            finished: 0,
            succeeded: 0,
            failed: 0,
            blocked: 0,
            skipped: 0,
            cancelled: 0,
            progress: 0,
        };
        this.jobs.set(job.id, job);
        this.activeJobId = job.id;
        const task = this.runJob(job, expectedFingerprint, commit, overwriteModified, planId).catch(() => { });
        this.jobTasks.add(task);
        void task.finally(() => { this.jobTasks.delete(task); });
        return { jobId: job.id };
    }
    jobItemFor(id) {
        const at = id.indexOf('::');
        const rootId = at > 0 ? id.slice(0, at) : '';
        let entry = at > 0 ? id.slice(at + 2) : id;
        try {
            entry = decodeURIComponent(entry);
        }
        catch { /* keep the raw identifier */ }
        return { id, rootId, entry, name: entry, status: 'pending', progress: 0 };
    }
    async runJob(job, expectedFingerprint, commit, overwriteModified, planId) {
        try {
            for (const item of job.items) {
                if (this.lifetime.signal.aborted) {
                    this.settleJobItem(job, item, 'cancelled', { message: 'The skill-manager plugin was unloaded before this skill was updated.' });
                    continue;
                }
                if (job.cancelRequested) {
                    this.settleJobItem(job, item, 'cancelled', { message: 'Stopped before this skill was started.' });
                    continue;
                }
                item.status = 'running';
                item.startedAt = new Date().toISOString();
                item.phase = 'queued';
                item.progress = 0;
                this.recomputeJob(job);
                const itemSignal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(this.config.operationTimeoutMs)]);
                try {
                    const detail = await this.detail(item.id, job.workspaceId, itemSignal);
                    item.name = detail.skill.name;
                    item.rootId = detail.skill.rootId;
                    item.entry = detail.skill.entry;
                    const expected = expectedFingerprint !== undefined ? expectedFingerprint : detail.fingerprint;
                    if (detail.locallyModified && !overwriteModified) {
                        this.settleJobItem(job, item, 'skipped', { message: 'Local modifications were detected; overwrite was not selected.' });
                        continue;
                    }
                    this.mutationEpoch++;
                    const result = await this.applyUpdate(detail, expected, commit, overwriteModified, job.workspaceId, itemSignal, (phase, ratio) => this.jobItemProgress(job, item, phase, ratio), planId);
                    this.settleJobItem(job, item, 'updated', { progress: 100, ...(result.backupId ? { backupId: result.backupId } : {}), ...(result.commit ? { commit: result.commit } : {}) });
                }
                catch (error) {
                    if (hasCode(error, 'recovery-required')) {
                        this.settleJobItem(job, item, 'failed', { error: errorMessage(error) });
                        for (const rest of job.items) {
                            if (rest.status === 'pending')
                                this.settleJobItem(job, rest, 'cancelled', { message: 'Stopped after a recovery-required failure.' });
                        }
                        break;
                    }
                    if (hasCode(error, 'cancelled'))
                        this.settleJobItem(job, item, 'cancelled', { message: errorMessage(error) });
                    else if (hasCode(error, 'no-update'))
                        this.settleJobItem(job, item, 'skipped', { message: errorMessage(error) });
                    else if (error instanceof SkillsManagerError && BLOCKED_CODES.has(error.code))
                        this.settleJobItem(job, item, 'blocked', { error: errorMessage(error), message: errorMessage(error) });
                    else
                        this.settleJobItem(job, item, 'failed', { error: errorMessage(error) });
                }
            }
        }
        finally {
            job.status = job.cancelled > 0 ? 'cancelled' : job.failed > 0 ? 'failed' : job.blocked > 0 ? 'blocked' : 'completed';
            job.finishedAt = new Date().toISOString();
            this.activeJobId = undefined;
            this.recomputeJob(job);
            this.pruneJobs();
        }
    }
    settleJobItem(job, item, status, extra = {}) {
        item.status = status;
        item.finishedAt = new Date().toISOString();
        if (extra.message !== undefined)
            item.message = extra.message;
        if (extra.error !== undefined)
            item.error = extra.error;
        if (extra.backupId !== undefined)
            item.backupId = extra.backupId;
        if (extra.commit !== undefined)
            item.commit = extra.commit;
        if (extra.progress !== undefined)
            item.progress = extra.progress;
        if (status === 'updated') {
            item.progress = 100;
            item.phase = 'done';
        }
        job.finished += 1;
        if (status === 'updated')
            job.succeeded += 1;
        else if (status === 'failed')
            job.failed += 1;
        else if (status === 'blocked')
            job.blocked += 1;
        else if (status === 'skipped')
            job.skipped += 1;
        else if (status === 'cancelled')
            job.cancelled += 1;
        this.recomputeJob(job);
    }
    jobItemProgress(job, item, phase, ratio) {
        const value = ratio === undefined ? 0 : Math.max(0, Math.min(1, ratio));
        const percent = phase === 'resolve' ? 5 + value * 5 : phase === 'download' ? 10 + value * 60 : phase === 'verify' ? 70 + value * 10 : phase === 'backup' ? 82 : 92;
        item.phase = phase;
        item.progress = Math.max(item.progress, Math.min(99, Math.round(percent)));
        this.recomputeJob(job);
    }
    recomputeJob(job) {
        const current = job.items.find(item => item.status === 'running');
        job.progress = job.total === 0 ? 0 : Math.max(0, Math.min(100, Math.round(((job.finished + (current ? current.progress / 100 : 0)) / job.total) * 100)));
    }
    listJobs() {
        return [...this.jobs.values()].map(job => structuredClone(job)).sort((a, b) => {
            if (a.status === 'running' && b.status !== 'running')
                return -1;
            if (b.status === 'running' && a.status !== 'running')
                return 1;
            return b.createdAt.localeCompare(a.createdAt);
        });
    }
    getJob(id) {
        const job = this.jobs.get(id);
        if (!job)
            fail('not-found', 'The update job is no longer available. The Host may have restarted; run Check updates and start it again.');
        return structuredClone(job);
    }
    cancelJob(id) {
        const job = this.jobs.get(id);
        if (!job)
            fail('not-found', 'The update job is no longer available. The Host may have restarted; run Check updates and start it again.');
        if (job.status === 'running')
            job.cancelRequested = true;
        return structuredClone(job);
    }
    pruneJobs() {
        while (this.jobs.size > 20) {
            const removable = [...this.jobs.values()].filter(job => job.id !== this.activeJobId).sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
            if (!removable)
                return;
            this.jobs.delete(removable.id);
        }
    }
    async diffSkill(id, workspaceId, signal) {
        const { detail, snapshot } = await this.detailState(id, workspaceId, signal);
        const skill = detail.skill;
        if (!skill.source || skill.format !== 'directory')
            fail('untracked', 'Only provenance-tracked directory bundles can be compared.');
        let plan;
        try {
            plan = await this.prepareUpdate(id, detail.fingerprint, workspaceId, signal);
        }
        catch (error) {
            if (!hasCode(error, 'no-update') || !snapshot)
                throw error;
            const files = snapshot.files.map(file => ({ path: file.path, status: 'unchanged', localBytes: file.size, remoteBytes: file.size }));
            return { id: skill.id, name: skill.name, files, added: 0, removed: 0, changed: 0, unchanged: files.length, totalBytes: snapshot.totalBytes };
        }
        if (plan.status !== 'ready') {
            const readiness = plan.readiness;
            const violations = readiness.state === 'blocked' && readiness.violations ? readiness.violations : [];
            throw new SkillsManagerError('limit', plan.message ?? 'The update cannot be prepared with the current limits.', { violations });
        }
        return {
            id: skill.id, name: skill.name, files: plan.files,
            added: plan.added, removed: plan.removed, changed: plan.changed, unchanged: plan.unchanged, totalBytes: plan.totalBytes,
        };
    }
    async moveSkill(id, targetRootId, entry, workspaceId, signal) {
        const { skill, root } = await this.find(id, workspaceId, signal);
        this.assertMutable(skill);
        if (skill.format === 'registry')
            fail('untracked', 'Registry-only skills cannot be moved.');
        const targetRoot = await this.writableRoot(targetRootId, workspaceId);
        const desired = safeEntry(entry ?? skill.entry);
        const detail = await this.detail(id, workspaceId, signal);
        if (root.id === targetRoot.id) {
            if (desired === skill.entry)
                fail('no-change', 'Choose a different entry name or a different target location.');
            await withRootWrite(root, store => renameEntry(store, skill.entry, desired, detail.fingerprint, this.config, signal), signal);
            this.checks.delete(skill.id);
            return { action: 'move', name: skill.name, rootId: root.id, path: join(root.path, desired) };
        }
        if (await pathExists(join(targetRoot.path, desired)))
            fail('already-exists', 'An entry with that name already exists in the target location.');
        const snapshot = await snapshotPath(join(root.path, skill.entry), this.config, signal);
        const files = await materializeSnapshot(join(root.path, skill.entry), snapshot, signal);
        await withRootWrite(targetRoot, store => installEntry(store, desired, files, skill.source, signal), signal);
        let backup;
        try {
            backup = await withRootWrite(root, store => changeEntry(store, skill.entry, skill.name, 'remove', detail.fingerprint, this.config, skill.source, undefined, signal), signal);
        }
        catch (error) {
            try {
                await withRootWrite(targetRoot, async (store) => {
                    const current = await snapshotPath(join(targetRoot.path, desired), this.config, signal);
                    await deleteEntryPermanent(store, desired, current.fingerprint, this.config, signal);
                }, signal);
            }
            catch {
                fail('recovery-required', 'Move partially applied: the target copy exists and source removal failed. Review both locations before retrying.');
            }
            throw error;
        }
        this.checks.delete(skill.id);
        return { action: 'move', name: skill.name, rootId: targetRoot.id, path: join(targetRoot.path, desired), backupId: backup.id };
    }
    async installLocal(rootId, path, workspaceId, signal) {
        const root = await this.writableRoot(rootId, workspaceId);
        if (!isAbsolute(path) || path.includes('\0'))
            fail('invalid-source', 'Provide an absolute path to a local skill archive.');
        const bytes = await readBytes(path, this.config.maxBundleBytes, signal);
        const limits = { maxBytes: this.config.maxBundleBytes, maxFiles: this.config.maxBundleFiles, maxFileBytes: this.config.maxFileBytes };
        let files;
        if (/\.(?:tar\.gz|tgz)$/i.test(path))
            files = extractSkillBundle(bytes, limits, signal);
        else if (/\.zip$/i.test(path))
            files = extractZipBundle(bytes, limits, signal);
        else
            fail('invalid-source', 'Local installation accepts only .tar.gz/.tgz or .zip skill archives.');
        const skillFile = files.find(file => file.path === 'SKILL.md');
        if (!skillFile)
            fail('invalid-source', 'Archive does not contain SKILL.md at its root.');
        const metadata = parseSkill(new TextDecoder().decode(skillFile.bytes));
        const name = safeEntry(metadata.name);
        await withRootWrite(root, store => installEntry(store, name, files, undefined, signal), signal);
        this.checks.delete(entryId(root.id, name));
        return { action: 'install-local', name, rootId: root.id, path: join(root.path, name) };
    }
    async wellKnownInspect(source, signal) {
        const base = parseWellKnownBase(source);
        const catalog = await this.wellKnown.catalog(base.baseUrl, signal);
        return { baseUrl: base.baseUrl, label: base.label, skills: catalog.entries, warnings: catalog.warnings };
    }
    async wellKnownInstall(rootId, source, name, workspaceId, signal) {
        const root = await this.writableRoot(rootId, workspaceId);
        const base = parseWellKnownBase(source);
        this.wellKnown.clear();
        const downloaded = await this.wellKnown.download(base.baseUrl, name, signal);
        const now = new Date().toISOString();
        const provenance = { kind: 'well-known', repository: base.label, sourceBaseUrl: base.baseUrl, skillName: downloaded.name, digest: downloaded.digest, fingerprint: bundleFingerprint(downloaded.files), installedAt: now, updatedAt: now };
        const entry = safeEntry(downloaded.name);
        await withRootWrite(root, store => installEntry(store, entry, downloaded.files, provenance, signal), signal);
        this.checks.delete(entryId(root.id, entry));
        return { action: 'well-known-install', name: entry, rootId: root.id, path: join(root.path, entry), digest: downloaded.digest };
    }
    async restoreTo(fromRootId, backupId, toRootId, entry, workspaceId, signal) {
        const roots = await this.roots(workspaceId);
        const from = roots.roots.find(item => item.id === fromRootId);
        const to = roots.roots.find(item => item.id === toRootId);
        if (!from)
            fail('not-found', 'Select the skill location that owns the backup.');
        if (!to)
            fail('not-found', 'Select an available target skill location.');
        if (!to.writable)
            fail('read-only', 'The target skill location is read-only.');
        const state = await readState(from);
        const backup = state.backups.find(item => item.id === backupId);
        if (!backup)
            fail('not-found', 'This backup does not exist in the selected skill location.');
        const content = join(from.path, STATE_DIR, 'backups', backup.id, 'content');
        await assertNoSymlinkPath(content);
        const snapshot = await snapshotPath(content, this.config, signal);
        const files = await materializeSnapshot(content, snapshot, signal);
        const desired = safeEntry(entry ?? backup.entry);
        await withRootWrite(to, store => installEntry(store, desired, files, backup.source, signal), signal);
        this.checks.delete(entryId(to.id, desired));
        let warning;
        if (from.writable) {
            try {
                await withRootWrite(from, store => purgeBackup(store, backup.id, signal), signal);
            }
            catch (error) {
                warning = `Restored to the target location, but the original backup could not be removed: ${errorMessage(error)}`;
            }
        }
        else
            warning = 'Restored to the target location; the original location is read-only, so its backup was kept.';
        return { action: 'restore-to', name: backup.name, rootId: to.id, path: join(to.path, desired), backupId: backup.id, ...(warning ? { warning } : {}) };
    }
}
