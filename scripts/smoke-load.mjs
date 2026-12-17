#!/usr/bin/env node
/**
 * Built-artifact load smoke test against the real installed DSH runtime:
 * real Cordis Context + real ToolsService + real native tool registry +
 * our built lib/index.js. Run after `npm run build` via `npm run smoke`.
 */
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

function resolveDshInstallRoot() {
  if (process.env.DSH_INSTALL_ROOT?.trim()) {
    return path.resolve(process.env.DSH_INSTALL_ROOT.trim())
  }
  const candidates = []
  if (process.platform === 'win32') {
    if (process.env.LOCALAPPDATA) {
      candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'deepseek-harness', 'resources', 'app', 'dsh'))
    }
    if (process.env.ProgramFiles) {
      candidates.push(path.join(process.env.ProgramFiles, 'deepseek-harness', 'resources', 'app', 'dsh'))
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/DeepSeek Harness.app/Contents/Resources/app/dsh')
  } else {
    candidates.push('/usr/lib/deepseek-harness/resources/app/dsh', '/opt/deepseek-harness/resources/app/dsh')
  }
  return candidates.find((dir) => fsSync.existsSync(path.join(dir, 'node_modules/@deepseek-ai/cordis/lib/index.js'))) ?? ''
}

const explicitRoot = Boolean(process.env.DSH_INSTALL_ROOT?.trim())
const DSH_ROOT = resolveDshInstallRoot()
const builtEntry = path.resolve('lib/index.js')

if (!fsSync.existsSync(builtEntry)) {
  console.error(`[smoke] missing built plugin: ${builtEntry}`)
  process.exit(1)
}

const plugin = await import(pathToFileURL(builtEntry).href)
if (plugin.default !== undefined) throw new Error('built plugin must not have a default export')
if (!Array.isArray(plugin.inject) || !plugin.inject.includes('tools')) throw new Error('built plugin lost inject metadata')

const cordisEntry = DSH_ROOT ? path.join(DSH_ROOT, 'node_modules/@deepseek-ai/cordis/lib/index.js') : ''
const dshToolsEntry = DSH_ROOT ? path.join(DSH_ROOT, 'node_modules/@deepseek-ai/dsh-tools/lib/index.js') : ''
const nativeRegistryEntry = DSH_ROOT ? path.join(DSH_ROOT, 'node_modules/@deepseek-ai/dsh-tool-registry-native/lib/index.js') : ''

const missing = [['cordis', cordisEntry], ['dsh-tools', dshToolsEntry], ['native registry', nativeRegistryEntry]]
  .filter(([, file]) => !file || !fsSync.existsSync(file))
if (missing.length > 0) {
  if (explicitRoot) {
    for (const [label, file] of missing) console.error(`[smoke] missing ${label}: ${file}`)
    process.exit(1)
  }
  console.log('[smoke] SKIP: DSH installation not found (set DSH_INSTALL_ROOT to run live Cordis load smoke).')
  process.exit(0)
}

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'omni-dsh-smoke-'))
const { Context } = await import(pathToFileURL(cordisEntry).href)
const dshTools = await import(pathToFileURL(dshToolsEntry).href)
const nativeRegistry = await import(pathToFileURL(nativeRegistryEntry).href)

const root = new Context()
try {
  root.provide('systemPrompt', { tools: () => () => {}, section: () => () => {} })
  await root.plugin(dshTools.default)
  await root.plugin(nativeRegistry)

  const fiber = root.plugin(plugin, {
    workspaceRoot: tmp,
    dataDir: path.join(tmp, 'omni-data'),
    features: { browser: false, egoBrowser: true },
  })
  await fiber

  const names = root.tools.getAll().map((tool) => tool.name).sort()
  const expected = [
    'agent_send_message', 'apply_edits', 'cancel_schedule', 'ego_run', 'ego_skill',
    'list_schedules', 'manage_task', 'memory_log', 'memory_query', 'pull_messages',
    'quick_outline', 'read_media_info', 'run_parallel_tasks', 'run_silent_command',
    'schedule_task', 'search_web', 'skill_list', 'skill_read', 'worktree_cleanup',
    'worktree_create',
  ].sort()
  if (JSON.stringify(names) !== JSON.stringify(expected)) {
    throw new Error(`unexpected tool set: ${JSON.stringify(names)}`)
  }

  const runtime = root.get('omniAgent')
  if (!runtime || runtime.isDisposed) throw new Error('omniAgent service missing after load')

  const logged = await root.tools.get('memory_log').execute({ type: 'note', summary: 'built smoke' }, {})
  if (logged.event.summary !== 'built smoke') throw new Error('memory_log execution failed')
  const shell = await root.tools.get('run_silent_command').execute({ command: 'echo BUILT_SMOKE_OK', cwd: tmp }, {})
  if (shell.status !== 'exited' || shell.exitCode !== 0 || !String(shell.output).includes('BUILT_SMOKE_OK')) {
    throw new Error(`run_silent_command execution failed: ${JSON.stringify(shell)}`)
  }

  await fiber.dispose()
  if (!runtime.isDisposed) throw new Error('runtime was not disposed on fiber unload')
  if (root.get('omniAgent') !== undefined) throw new Error('omniAgent service remained after unload')
  if (root.tools.getAll().some((tool) => tool.name === 'run_silent_command')) {
    throw new Error('tools remained registered after unload')
  }

  console.log(`[smoke] OK: real Cordis + ToolsService loaded ${names.length} tools, executed memory_log + run_silent_command, and unregistered on unload.`)
} finally {
  await root.fiber.dispose().catch(() => {})
  await fs.rm(tmp, { recursive: true, force: true }).catch(() => {})
}
