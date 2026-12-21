import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolveConfig } from '../src/config.js'
import { SkillsManagerError } from '../src/errors.js'
import { GitHubSource } from '../src/github.js'
import type { Fetcher } from '../src/github.js'
import { bundleFingerprint, gitBlobHash, gitTreeHash, gitTreeHashFromEntries, pathExists, snapshotPath } from '../src/fs-store.js'
import type { BundleFile } from '../src/fs-store.js'
import { createExecuteRoute, EXECUTE_PATH } from '../src/transport.js'
import { ENDPOINT } from '../src/types.js'
import type { Backup, BatchUpdateResult, Catalog, MutationResult, RepositoryInfo, SkillDetail, StartJobResult, UpdateCheck, UpdateJob, UpdatePlan } from '../src/types.js'
import { fixture, refAdvertisement, skillText, tarGz, versionFiles, writeBundle } from './helpers.js'

const signal = () => new AbortController().signal
type Variant = { files: BundleFile[]; treeHash: string; rootHash: string; nodes: { path: string; mode: string; type: string; sha: string; size?: number }[] }

function addVariantBlob(variant: Variant, path: string, bytes: Uint8Array): void {
  variant.files.push({ path, bytes, executable: false })
  variant.treeHash = gitTreeHash(variant.files)
  variant.rootHash = gitTreeHash(variant.files.map(file => ({ ...file, path: `demo/${file.path}` })))
  variant.nodes = [
    { path: 'demo', mode: '040000', type: 'tree', sha: variant.treeHash },
    ...variant.files.map(file => ({ path: `demo/${file.path}`, mode: file.executable ? '100755' : '100644', type: 'blob', sha: gitBlobHash(file.bytes), size: file.bytes.length })),
  ]
}

async function install(f: Awaited<ReturnType<typeof fixture>>): Promise<MutationResult> {
  const repo = await f.manager.execute({ action: 'inspect', source: 'test/skills' }) as RepositoryInfo
  return await f.manager.execute({ action: 'install', rootId: 'user-agents', source: repo.repository, ref: repo.ref, commit: repo.commit, skillPath: 'demo/SKILL.md' }) as MutationResult
}

async function waitForJob(manager: Awaited<ReturnType<typeof fixture>>['manager'], jobId: string): Promise<UpdateJob> {
  const deadline = Date.now() + 10_000
  for (;;) {
    const job = await manager.execute({ action: 'job-get', id: jobId }) as UpdateJob
    if (job.status !== 'running') return job
    if (Date.now() > deadline) throw new Error(`Job did not finish: ${JSON.stringify(job)}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

describe('bounded skill updates and plans', () => {
  it('blocks an oversized GitHub update before mutation and reports the exact file and setting', async () => {
    const f = await fixture({ maxFileBytes: 1024 * 1024 })
    try {
      const installed = await install(f)
      addVariantBlob(f.remote.variants[1] as unknown as Variant, 'assets/big.bin', new Uint8Array(1024 * 1024 + 1))
      f.remote.setLatest(2)
      const skill = (await f.manager.execute({ action: 'list' }) as Catalog).skills[0]!
      const checks = await f.manager.execute({ action: 'check', id: skill.id }) as UpdateCheck[]
      expect(checks[0]?.status).toBe('update')
      expect(checks[0]?.readiness).toMatchObject({ state: 'blocked' })
      const blocked = checks[0]!.readiness!
      expect(blocked.state).toBe('blocked')
      if (blocked.state === 'blocked') {
        expect(blocked.violations?.[0]).toMatchObject({ code: 'skill-file-too-large', path: 'assets/big.bin', actualBytes: 1024 * 1024 + 1, setting: 'maxFileBytes' })
        expect(blocked.message).toContain('assets/big.bin')
        expect(blocked.message).toContain('maxFileBytes=1048576')
      }

      const detail = await f.manager.execute({ action: 'detail', id: skill.id }) as SkillDetail
      const plan = await f.manager.execute({ action: 'prepare-update', id: skill.id, expectedFingerprint: detail.fingerprint }) as UpdatePlan
      expect(plan).toMatchObject({ status: 'blocked', skillId: skill.id })
      expect(plan.planId).toBeUndefined()
      expect(plan.files).toEqual([])
      expect(plan.message).toContain('assets/big.bin')
      expect(plan.readiness.state).toBe('blocked')

      const directError = await f.manager.execute({ action: 'update', id: skill.id, expectedFingerprint: detail.fingerprint }).catch(error => error)
      expect(directError).toBeInstanceOf(SkillsManagerError)
      expect(directError).toMatchObject({ code: 'limit' })
      expect(directError.details.violations[0]).toMatchObject({ path: 'assets/big.bin', setting: 'maxFileBytes' })

      const batch = await f.manager.execute({ action: 'update-batch', ids: [skill.id] }) as BatchUpdateResult
      expect(batch).toMatchObject({ updated: 0, skipped: 0, failed: 0, blocked: 1 })
      expect(await readFile(join(installed.path, 'SKILL.md'), 'utf8')).toBe(skillText('one'))
      expect(await pathExists(join(installed.path, 'assets', 'big.bin'))).toBe(false)
      expect(await f.manager.execute({ action: 'backups' })).toEqual([])
    } finally { await f.cleanup() }
  })

  it('prepares an oversized-but-allowed update, applies it through the plan, then rejects replayed plans', async () => {
    const f = await fixture({ maxFileBytes: 2 * 1024 * 1024 })
    try {
      const installed = await install(f)
      const big = new Uint8Array(1024 * 1024 + 1)
      addVariantBlob(f.remote.variants[1] as unknown as Variant, 'assets/big.bin', big)
      f.remote.setLatest(2)
      const skill = (await f.manager.execute({ action: 'list' }) as Catalog).skills[0]!
      const checks = await f.manager.execute({ action: 'check', id: skill.id }) as UpdateCheck[]
      expect(checks[0]?.readiness).toEqual({ state: 'ready' })
      const detail = await f.manager.execute({ action: 'detail', id: skill.id }) as SkillDetail
      const plan = await f.manager.execute({ action: 'prepare-update', id: skill.id, expectedFingerprint: detail.fingerprint, commit: checks[0]!.latestCommit }) as UpdatePlan
      expect(plan).toMatchObject({ status: 'ready', skillId: skill.id, added: 1, removed: 0, readiness: { state: 'ready' } })
      expect(plan.planId).toBeTruthy()
      expect(plan.files.find(file => file.path === 'assets/big.bin')).toMatchObject({ status: 'added', remoteBytes: big.length })

      const started = await f.manager.execute({ action: 'update-start', id: skill.id, expectedFingerprint: detail.fingerprint, planId: plan.planId, commit: checks[0]!.latestCommit }) as StartJobResult
      const finished = await waitForJob(f.manager, started.jobId)
      expect(finished.status).toBe('completed')
      expect(finished.items[0]).toMatchObject({ status: 'updated' })
      expect((await readFile(join(installed.path, 'assets', 'big.bin'))).length).toBe(big.length)

      const after = await f.manager.execute({ action: 'detail', id: skill.id }) as SkillDetail
      await expect(f.manager.execute({ action: 'update-start', id: skill.id, expectedFingerprint: after.fingerprint, planId: plan.planId })).rejects.toMatchObject({ code: 'stale-plan' })
    } finally { await f.cleanup() }
  })

  it('reconstructs large files and symlinks identically in archive fallback and keeps unrelated skills usable', async () => {
    const demoFiles = versionFiles('one')
    const big = new Uint8Array(2 * 1024 * 1024 + 1)
    const bigBytes = Buffer.from(big)
    const linkTarget = Buffer.from('SKILL.md')
    const symFiles: BundleFile[] = [
      { path: 'SKILL.md', bytes: new TextEncoder().encode(skillText('one', 'sym')), executable: false },
      { path: 'link', bytes: linkTarget, executable: false },
    ]
    const tinyFiles: BundleFile[] = [
      { path: 'SKILL.md', bytes: new TextEncoder().encode(skillText('one', 'tiny')), executable: false },
      ...Array.from({ length: 65 }, (_, index) => ({
        path: `note-${String(index).padStart(2, '0')}.txt`,
        bytes: new TextEncoder().encode(`tiny ${index}`),
        executable: false,
      })),
    ]
    const treeEntries = [
      ...demoFiles.map(file => ({ path: `demo/${file.path}`, sha: gitBlobHash(file.bytes), mode: file.executable ? '100755' : '100644' })),
      { path: 'demo/assets/big.bin', sha: gitBlobHash(bigBytes), mode: '100644' },
      { path: 'sym/SKILL.md', sha: gitBlobHash(symFiles[0]!.bytes), mode: '100644' },
      { path: 'sym/link', sha: gitBlobHash(linkTarget), mode: '120000' },
      ...tinyFiles.map(file => ({ path: `tiny/${file.path}`, sha: gitBlobHash(file.bytes), mode: '100644' })),
    ]
    const rootHash = gitTreeHashFromEntries(treeEntries)
    const demoHash = gitTreeHashFromEntries(treeEntries.filter(entry => entry.path.startsWith('demo/')).map(entry => ({ ...entry, path: entry.path.slice(5) })))
    const symHash = gitTreeHashFromEntries(treeEntries.filter(entry => entry.path.startsWith('sym/')).map(entry => ({ ...entry, path: entry.path.slice(4) })))
    const tinyHash = gitTreeHashFromEntries(treeEntries.filter(entry => entry.path.startsWith('tiny/')).map(entry => ({ ...entry, path: entry.path.slice(5) })))
    const commit = 'c'.repeat(40)
    const archive = tarGz([
      ...demoFiles.map(file => ({ path: `test-large-${commit}/demo/${file.path}`, bytes: file.bytes, executable: file.executable })),
      { path: `test-large-${commit}/demo/assets/big.bin`, bytes: big },
      ...symFiles.map((file, index) => index === 1
        ? { path: `test-large-${commit}/sym/link`, type: 'symlink' as const, linkname: 'SKILL.md' }
        : { path: `test-large-${commit}/sym/${file.path}`, bytes: file.bytes }),
      ...tinyFiles.map(file => ({ path: `test-large-${commit}/tiny/${file.path}`, bytes: file.bytes })),
    ])
    const fetcher: Fetcher = async (input) => {
      const url = new URL(input)
      if (url.hostname === 'api.github.com') return new Response('limited', { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 600) } })
      if (url.hostname === 'github.com') return new Response(new Uint8Array(refAdvertisement({ 'refs/heads/main': commit })), { headers: { 'content-type': 'application/x-git-upload-pack-advertisement' } })
      if (url.hostname === 'codeload.github.com') return new Response(new Uint8Array(archive), { headers: { 'content-type': 'application/gzip' } })
      if (url.hostname === 'raw.githubusercontent.com') {
        const file = tinyFiles.find(item => url.pathname.endsWith(`/tiny/${item.path}`))
        if (file) return new Response(file.bytes.slice().buffer)
      }
      throw new Error(`Unexpected request: ${input}`)
    }
    const config = resolveConfig({ maxFileBytes: 1024 * 1024 })
    const source = new GitHubSource(config, fetcher)
    const tree = await source.tree('test/large', 'main', signal())
    expect(tree.source).toBe('archive')
    expect(tree.commit).toBe(commit)
    expect(tree.rootHash).toBe(rootHash)
    expect(tree.tree.find(node => node.path === 'demo' && node.type === 'tree')?.sha).toBe(demoHash)
    expect(tree.tree.find(node => node.path === 'sym' && node.type === 'tree')?.sha).toBe(symHash)
    expect(tree.tree.find(node => node.path === 'tiny' && node.type === 'tree')?.sha).toBe(tinyHash)
    expect(tree.tree.find(node => node.path === 'demo/assets/big.bin')).toMatchObject({ mode: '100644', size: big.length, sha: gitBlobHash(bigBytes) })
    expect(tree.tree.find(node => node.path === 'sym/link')).toMatchObject({ mode: '120000', size: linkTarget.length, sha: gitBlobHash(linkTarget) })
    expect(source.readinessFor(tree, 'demo/SKILL.md')).toMatchObject({ state: 'blocked' })
    expect(source.readinessFor(tree, 'sym/SKILL.md')).toMatchObject({ state: 'blocked' })
    expect(source.readinessFor(tree, 'tiny/SKILL.md')).toEqual({ state: 'ready' })
    const downloaded = await source.download('test/large', 'main', commit, 'tiny/SKILL.md', signal())
    expect(downloaded.files).toHaveLength(66)
    expect(downloaded.files.map(file => file.path)).toEqual(['SKILL.md', ...Array.from({ length: 65 }, (_, index) => `note-${String(index).padStart(2, '0')}.txt`)])
    expect(downloaded.skill.treeHash).toBe(tinyHash)
  })

  it('prepares and applies a well-known update through the validated plan flow', async () => {
    const f = await fixture({ maxFileBytes: 2 * 1024 * 1024 })
    try {
      const installed = await f.manager.execute({ action: 'well-known-install', rootId: 'user-agents', source: 'https://skills.example.test/base', name: 'demo' }) as MutationResult
      const variant = f.wellKnownRemote.variants[1]!
      const big = new Uint8Array(1024 * 1024 + 1)
      variant.files.push({ path: 'assets/big.bin', bytes: big, executable: false })
      variant.tar = tarGz(variant.files.map(file => ({ path: file.path, bytes: file.bytes, executable: file.executable })))
      variant.digest = `sha256:${createHash('sha256').update(variant.tar).digest('hex')}`
      f.wellKnownRemote.setLatest(2)
      const skill = (await f.manager.execute({ action: 'list' }) as Catalog).skills[0]!
      const checks = await f.manager.execute({ action: 'check', id: skill.id }) as UpdateCheck[]
      expect(checks[0]).toMatchObject({ status: 'update', readiness: { state: 'unverified' } })
      const detail = await f.manager.execute({ action: 'detail', id: skill.id }) as SkillDetail
      const plan = await f.manager.execute({ action: 'prepare-update', id: skill.id, expectedFingerprint: detail.fingerprint }) as UpdatePlan
      expect(plan).toMatchObject({ status: 'ready', added: 1, readiness: { state: 'ready' } })
      const started = await f.manager.execute({ action: 'update-start', id: skill.id, expectedFingerprint: detail.fingerprint, planId: plan.planId }) as StartJobResult
      const finished = await waitForJob(f.manager, started.jobId)
      expect(finished.status).toBe('completed')
      expect((await readFile(join(installed.path, 'assets', 'big.bin'))).length).toBe(big.length)
    } finally { await f.cleanup() }
  })

  it('marks well-known updates unverified at check time and blocks oversized archives during preparation', async () => {
    const f = await fixture({ maxFileBytes: 1024 * 1024 })
    try {
      const installed = await f.manager.execute({ action: 'well-known-install', rootId: 'user-agents', source: 'https://skills.example.test/base', name: 'demo' }) as MutationResult
      const variant = f.wellKnownRemote.variants[1]!
      variant.files.push({ path: 'assets/big.bin', bytes: new Uint8Array(1024 * 1024 + 1), executable: false })
      variant.tar = tarGz(variant.files.map(file => ({ path: file.path, bytes: file.bytes, executable: file.executable })))
      variant.digest = `sha256:${createHash('sha256').update(variant.tar).digest('hex')}`
      f.wellKnownRemote.setLatest(2)
      const skill = (await f.manager.execute({ action: 'list' }) as Catalog).skills[0]!
      const checks = await f.manager.execute({ action: 'check', id: skill.id }) as UpdateCheck[]
      expect(checks[0]).toMatchObject({ status: 'update', readiness: { state: 'unverified', reason: 'well-known-archive' } })
      const detail = await f.manager.execute({ action: 'detail', id: skill.id }) as SkillDetail
      const plan = await f.manager.execute({ action: 'prepare-update', id: skill.id, expectedFingerprint: detail.fingerprint }) as UpdatePlan
      expect(plan).toMatchObject({ status: 'blocked' })
      expect(plan.message).toContain('assets/big.bin')
      expect(plan.message).toContain('maxFileBytes=1048576')
      expect(await readFile(join(installed.path, 'SKILL.md'), 'utf8')).toBe(skillText('one'))
      expect(await f.manager.execute({ action: 'backups' })).toEqual([])
    } finally { await f.cleanup() }
  })

  it('manages and updates a locally large skill without reading its resource bytes into memory', async () => {
    const f = await fixture({ maxFileBytes: 1024 * 1024, maxBundleBytes: 8 * 1024 * 1024 })
    try {
      const installed = await install(f)
      const big = new Uint8Array(2 * 1024 * 1024)
      await mkdir(join(installed.path, 'assets'), { recursive: true })
      await writeFile(join(installed.path, 'assets', 'big.bin'), big)
      const detail = await f.manager.execute({ action: 'detail', id: 'user-agents::demo' }) as SkillDetail
      expect(detail.files.find(file => file.path === 'assets/big.bin')?.bytes).toBe(big.length)
      expect(detail.locallyModified).toBe(true)

      const expectedFiles: BundleFile[] = [...versionFiles('one'), { path: 'assets/big.bin', bytes: big, executable: false }]
      const snapshot = await snapshotPath(installed.path, f.config, signal())
      expect(snapshot.fingerprint).toBe(bundleFingerprint(expectedFiles))
      expect(snapshot.gitTreeHash).toBe(gitTreeHash(expectedFiles))

      f.remote.setLatest(2)
      const plan = await f.manager.execute({ action: 'prepare-update', id: 'user-agents::demo', expectedFingerprint: detail.fingerprint }) as UpdatePlan
      expect(plan).toMatchObject({ status: 'ready', locallyModified: true })
      const started = await f.manager.execute({ action: 'update-start', id: 'user-agents::demo', expectedFingerprint: detail.fingerprint, planId: plan.planId, overwriteModified: true }) as StartJobResult
      const finished = await waitForJob(f.manager, started.jobId)
      expect(finished.status).toBe('completed')
      expect(await readFile(join(installed.path, 'SKILL.md'), 'utf8')).toBe(skillText('two'))
      expect(await pathExists(join(installed.path, 'assets', 'big.bin'))).toBe(false)
      const backups = await f.manager.execute({ action: 'backups' }) as Backup[]
      expect(backups).toHaveLength(1)
      expect((await readFile(join(f.skillRoot, '.skills-manager', 'backups', backups[0]!.id, 'content', 'assets', 'big.bin'))).length).toBe(big.length)
    } finally { await f.cleanup() }
  })

  it('validates related limits and carries structured violations through the RPC envelope', async () => {
    expect(resolveConfig({}).maxFileBytes).toBe(10 * 1024 * 1024)
    expect(() => resolveConfig({ maxFileBytes: 2 * 1024 * 1024, maxBundleBytes: 1024 * 1024 })).toThrow(/cannot exceed maxBundleBytes/)
    expect(() => resolveConfig({ maxRepositoryArchiveBytes: 2 * 1024 * 1024, maxRepositoryExpandedBytes: 1024 * 1024 })).toThrow(/cannot exceed maxRepositoryExpandedBytes/)
    const route = createExecuteRoute({ execute: async () => { throw new SkillsManagerError('limit', 'blocked', { violations: [{ code: 'skill-file-too-large', scope: 'skill', path: 'assets/big.bin' }] }) } })
    const request = new Request(`http://127.0.0.1${EXECUTE_PATH}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'r1', method: ENDPOINT, payload: { action: 'list' } }),
    })
    const envelope = await route.fetch(request).then(response => response.json()) as { result: { ok: boolean; error: { code: string; details: { violations: { path: string }[] } } } }
    expect(envelope.result.ok).toBe(false)
    expect(envelope.result.error.code).toBe('skills-manager/limit')
    expect(envelope.result.error.details.violations[0]?.path).toBe('assets/big.bin')
  })
})
