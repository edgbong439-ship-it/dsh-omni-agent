import fs from 'node:fs/promises'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'
import {
  EgoBrowserError,
  EgoBrowserManager,
  applyEgoBrowser,
  findEgoExecutable,
} from '../src/plugins/core-ego-browser.js'
import { ToolArgumentError } from '../src/shared/tool.js'
import { cleanupDir, createMockContext, makeTempDir } from './helpers.js'

const tempDirs: string[] = []

async function makeWorkspace(): Promise<string> {
  const dir = await makeTempDir('omni-ego-')
  tempDirs.push(dir)
  return dir
}

const FAKE_CLI_SOURCE = `
import { pathToFileURL } from 'node:url'
const args = process.argv.slice(2)
if (args[0] === 'skill') {
  process.stdout.write('\\u001b[32m[ego-browser:skill] fake guide\\u001b[0m\\n')
  process.stdout.write('Use task.page("p1") and Chinese UTF-8: 中文指南\\n')
  process.stdout.write('[ego-browser:skill] end of guide v2.3.1\\n')
  process.exit(0)
}
if (args[0] === 'nodejs' && args[1] === '-e') {
  const code = args[2] ?? ''
  const match = code.match(/import\\((?:"([^"]+)"|'([^']+)')\\)/)
  if (!match) {
    process.stderr.write('Missing dynamic import target: ' + code + '\\n')
    process.exit(2)
  }
  const target = match[1] ?? match[2]
  await import(target)
  process.exit(0)
}
process.stderr.write('Unknown args: ' + JSON.stringify(args) + '\\n')
process.exit(1)
`

async function writeFakeCli(dir: string): Promise<string> {
  const cliPath = path.join(dir, 'fake-ego-cli.mjs')
  await fs.writeFile(cliPath, FAKE_CLI_SOURCE, 'utf8')
  return cliPath
}

const realEgoAvailable = (() => {
  const probe = spawnSync('ego-browser', ['--version'], { windowsHide: true, encoding: 'utf8' })
  return !probe.error && probe.status === 0
})()

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await cleanupDir(dir)
})

describe('EgoBrowserManager', () => {
  it('fetches skill guide cleanly with ANSI stripped', async () => {
    const dir = await makeWorkspace()
    const cli = await writeFakeCli(dir)
    const manager = new EgoBrowserManager({
      dataDir: path.join(dir, 'data'),
      executable: process.execPath,
      argsPrefix: [cli],
    })
    const res = await manager.getSkillGuide()
    expect(res.ok).toBe(true)
    expect(res.exitCode).toBe(0)
    expect(res.timedOut).toBe(false)
    expect(res.guide).toContain('[ego-browser:skill] fake guide')
    expect(res.guide).toContain('中文指南')
    expect(res.guide).toContain('[ego-browser:skill] end of guide')
    expect(res.guide).not.toContain('\u001b')
    await manager.dispose()
  })

  it('writes UTF-8 .mjs script preserving Chinese and quotes, executes it, and returns scriptPath', async () => {
    const dir = await makeWorkspace()
    const cli = await writeFakeCli(dir)
    const manager = new EgoBrowserManager({
      dataDir: path.join(dir, 'data'),
      executable: process.execPath,
      argsPrefix: [cli],
    })
    const script = `
const label = "中文\\"双引号\\"测试";
console.log("OUT:" + label);
console.error("ERR:警示信息");
`
    const res = await manager.runScript({ script, goalName: 'My Goal / 中文!' })
    expect(res.ok).toBe(true)
    expect(res.exitCode).toBe(0)
    expect(res.timedOut).toBe(false)
    expect(res.stdout).toContain('OUT:中文"双引号"测试')
    expect(res.stderr).toContain('ERR:警示信息')
    expect(path.basename(res.scriptPath)).toMatch(/^My-Goal-.*\.mjs$/)
    const persisted = await fs.readFile(res.scriptPath, 'utf8')
    expect(persisted).toBe(script)
    await manager.dispose()
  })

  it('spills oversized stdout to disk and preserves summary', async () => {
    const dir = await makeWorkspace()
    const cli = await writeFakeCli(dir)
    const manager = new EgoBrowserManager({
      dataDir: path.join(dir, 'data'),
      executable: process.execPath,
      argsPrefix: [cli],
      spillMaxBytes: 300,
      spillMaxLines: 10,
    })
    const res = await manager.runScript({
      script: 'for (let i = 0; i < 60; i++) console.log("line-" + i + "-" + "x".repeat(20));',
      goalName: 'spill-test',
    })
    expect(res.ok).toBe(true)
    expect(res.truncated).toBe(true)
    expect(res.spilledPath).toBeTruthy()
    expect(res.stdout).toContain('omitted')
    const full = await fs.readFile(res.spilledPath!, 'utf8')
    expect(full).toContain('line-0-')
    expect(full).toContain('line-59-')
    await manager.dispose()
  })

  it('kills timed-out script processes and reports timedOut=true', async () => {
    const dir = await makeWorkspace()
    const cli = await writeFakeCli(dir)
    const manager = new EgoBrowserManager({
      dataDir: path.join(dir, 'data'),
      executable: process.execPath,
      argsPrefix: [cli],
      defaultTimeoutMs: 1_000,
    })
    const res = await manager.runScript({
      script: 'console.log("before-sleep"); await new Promise((r) => setTimeout(r, 20000));',
      timeoutMs: 1_000,
    })
    expect(res.ok).toBe(false)
    expect(res.timedOut).toBe(true)
    expect(res.error).toBe('TIMEOUT')
    await manager.dispose()
  }, 15_000)

  it('returns EGO_NOT_FOUND when executable does not exist', async () => {
    const dir = await makeWorkspace()
    const manager = new EgoBrowserManager({
      dataDir: path.join(dir, 'data'),
      executable: path.join(dir, 'missing-ego-browser-binary'),
    })
    const skillRes = await manager.getSkillGuide()
    expect(skillRes.ok).toBe(false)
    expect(skillRes.error).toBe('EGO_NOT_FOUND')

    const runRes = await manager.runScript({ script: 'console.log(1)' })
    expect(runRes.ok).toBe(false)
    expect(runRes.error).toBe('EGO_NOT_FOUND')
    await manager.dispose()
  })

  it('rejects empty scripts and disposed managers', async () => {
    const dir = await makeWorkspace()
    const manager = new EgoBrowserManager({ dataDir: path.join(dir, 'data') })
    await expect(manager.runScript({ script: '   ' })).rejects.toThrow(EgoBrowserError)
    await manager.dispose()
    await manager.dispose()
    expect(manager.isDisposed).toBe(true)
    await expect(manager.getSkillGuide()).rejects.toThrow(EgoBrowserError)
    await expect(manager.runScript({ script: 'console.log(1)' })).rejects.toThrow(EgoBrowserError)
  })

  it('registers ego_skill and ego_run via Cordis adapter and validates arguments', async () => {
    const dir = await makeWorkspace()
    const cli = await writeFakeCli(dir)
    const ctx = createMockContext()
    const runtime: any = {
      config: {
        workspaceRoot: dir,
        dataDir: path.join(dir, 'data'),
        allowedRoots: [dir],
        maxToolOutputBytes: 8192,
        maxToolOutputLines: 200,
        features: { shell: true, fsPro: true, browser: false, egoBrowser: true, scheduler: true, skills: true, guardrails: true, orchestrator: true },
        shell: { defaultWaitMs: 8000, minWaitMs: 500, maxWaitMs: 30000, maxRingBufferLines: 2000, env: {}, persistDroppedOutput: false, extraSafePatterns: [] },
        browser: { headless: true, idleTimeoutMs: 600000, maxPages: 5 },
        egoBrowser: { executable: process.execPath, defaultTimeoutMs: 5000, maxTimeoutMs: 10000 },
        skills: {},
      },
      egoBrowserManager: new EgoBrowserManager({
        dataDir: path.join(dir, 'data'),
        executable: process.execPath,
        argsPrefix: [cli],
      }),
    }
    applyEgoBrowser(ctx, runtime)
    expect([...ctx.tools.registered.keys()].sort()).toEqual(['ego_run', 'ego_skill'])
    await expect(ctx.tools.registered.get('ego_run')!.execute({ script: '' })).rejects.toThrow(ToolArgumentError)
    const skillRes = await ctx.tools.registered.get('ego_skill')!.execute({}) as any
    expect(skillRes.ok).toBe(true)
    const runRes = await ctx.tools.registered.get('ego_run')!.execute({ script: 'console.log("TOOL_OK")' }) as any
    expect(runRes.ok).toBe(true)
    expect(runRes.stdout).toContain('TOOL_OK')
    await ctx.dispose()
    expect(runtime.egoBrowserManager.isDisposed).toBe(true)
  })

  it('probes installed ego-browser executable via explicit path, env, and PATH', async () => {
    const dir = await makeWorkspace()
    const binDir = path.join(dir, 'bin')
    await fs.mkdir(binDir, { recursive: true })
    const binName = process.platform === 'win32' ? 'ego-browser.exe' : 'ego-browser'
    const fakeBin = path.join(binDir, binName)
    await fs.writeFile(fakeBin, 'stub', { mode: 0o755 })

    expect(findEgoExecutable(fakeBin, {})).toBe(path.resolve(fakeBin))
    expect(findEgoExecutable(path.join(dir, 'missing-ego.exe'), {})).toBeUndefined()
    expect(findEgoExecutable(undefined, { OMNI_EGO_EXECUTABLE: fakeBin })).toBe(path.resolve(fakeBin))
    expect(findEgoExecutable(undefined, { PATH: binDir, PATHEXT: '.EXE;.CMD' })).toBe(path.resolve(fakeBin))
  })
})

describe.runIf(realEgoAvailable)('ego-browser real CLI smoke', () => {
  it('runs real `ego-browser skill` silently and receives the complete guide', async () => {
    const dir = await makeWorkspace()
    const manager = new EgoBrowserManager({ dataDir: path.join(dir, 'data') })
    const res = await manager.getSkillGuide(15_000)
    expect(res.ok).toBe(true)
    expect(res.guide).toContain('[ego-browser:skill] end of guide')
    await manager.dispose()
  }, 20_000)
})
