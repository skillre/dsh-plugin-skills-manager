import { Inject } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import * as plugin from '../src/index.js'
import type { Catalog } from '../src/types.js'
import type { SkillsManager } from '../src/manager.js'
import { writeBundle } from './helpers.js'

describe('@skillre/dsh-plugin-skills-manager', () => {
  it('exports the native Cordis function-plugin contract and real service metadata', () => {
    expect(plugin.name).toBe('skillre-skills-manager')
    expect(plugin.apply).toBeTypeOf('function')
    expect('default' in plugin).toBe(false)
    // Native Cordis object-form injection is a service/intercept map, NOT the
    // historical {required, optional} dialect. Prevent a silent pending mount.
    expect(Inject.resolve(plugin.inject)).toEqual({ connection: null })
  })

  it('resolves workspace paths through each default environment', async () => {
    const base = await realpath(tmpdir())
    const root = await mkdtemp(join(base, 'dsh-skills-manager-workspace-'))
    const projectA = join(root, 'project-a')
    const projectB = join(root, 'project-b')
    const provided = new Map<string, unknown>()
    const ctx = {
      get(key: string) {
        if (key === 'connection') return { fetch: { register: () => () => {} } }
        if (key === 'workspaceRegistry') return {
          list: () => [
            { id: 'ws-a', title: 'Project A', defaultEnvironmentId: 'env-a' },
            { id: 'ws-b', title: 'Project B', defaultEnvironmentId: 'env-b' },
          ],
          environments: {
            mainDirectory(id: string): string {
              if (id === 'env-a') return projectA
              if (id === 'env-b') return projectB
              throw new Error(`unexpected environment ${id}`)
            },
          },
        }
        return undefined
      },
      provide(key: string, value: unknown) { provided.set(key, value) },
      effect(callback: () => unknown) { callback(); return () => {} },
      inject(_services: string[], callback: (scope: unknown) => void) { callback(ctx) },
      fiber: {},
    } as unknown as Context
    const manager = (() => {
      plugin.apply(ctx, {
        dshHome: join(root, 'dsh'),
        agentsHome: join(root, 'agents'),
        includeDefaultRoots: true,
        enableAgentTool: false,
      })
      return provided.get('skillreSkillsManager') as SkillsManager
    })()
    try {
      await mkdir(join(projectA, '.git'), { recursive: true })
      await mkdir(join(projectB, '.git'), { recursive: true })
      await writeBundle(join(projectA, '.agents/skills/demo'))
      await writeBundle(join(projectB, '.dsh/skills/demo'))

      const globalCatalog = await manager.execute({ action: 'list' }) as Catalog
      expect(globalCatalog.workspaces).toEqual([
        { id: 'ws-a', title: 'Project A', path: projectA },
        { id: 'ws-b', title: 'Project B', path: projectB },
      ])

      const catalogA = await manager.execute({ action: 'list', workspaceId: 'ws-a' }) as Catalog
      expect(catalogA.workspaces).toEqual(globalCatalog.workspaces)
      expect(catalogA.roots).toContainEqual({
        id: 'project-agents-ws-a',
        label: 'project-agents',
        source: 'project-agents',
        path: join(projectA, '.agents/skills'),
        writable: true,
      })
      expect(catalogA.skills.find(skill => skill.name === 'demo')?.rootId).toBe('project-agents-ws-a')

      const catalogB = await manager.execute({ action: 'list', workspaceId: 'ws-b' }) as Catalog
      expect(catalogB.roots).toContainEqual({
        id: 'project-dsh-ws-b',
        label: 'project-dsh',
        source: 'project-dsh',
        path: join(projectB, '.dsh/skills'),
        writable: true,
      })
      expect(catalogB.skills.find(skill => skill.name === 'demo')?.rootId).toBe('project-dsh-ws-b')
    } finally {
      await manager.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })
})
