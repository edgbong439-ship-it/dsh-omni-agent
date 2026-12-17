import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ContextLike, ToolDefinitionLike, ToolsServiceLike } from '../src/shared/tool.js'

export interface MockTools extends ToolsServiceLike {
  registered: Map<string, ToolDefinitionLike>
  guards: Array<(exec: Readonly<Record<string, any>>) => string | { reason: string } | undefined>
  registerCalls: number
  guardCalls: number
  guard(tool: any): () => void
  register(tool: ToolDefinitionLike): () => void
}

export function createMockTools(): MockTools {
  const registered = new Map<string, ToolDefinitionLike>()
  const guards: MockTools['guards'] = []
  const tools: MockTools = {
    registered,
    guards,
    registerCalls: 0,
    guardCalls: 0,
    register(tool: ToolDefinitionLike) {
      tools.registerCalls++
      if (registered.has(tool.name)) throw new Error(`tool already registered: ${tool.name}`)
      registered.set(tool.name, tool)
      return () => { registered.delete(tool.name) }
    },
    guard(fn: any) {
      tools.guardCalls++
      guards.push(fn)
      return () => {
        const index = guards.indexOf(fn)
        if (index >= 0) guards.splice(index, 1)
      }
    },
    postExecute() { return () => {} },
  }
  return tools
}

export interface MockContext extends ContextLike {
  tools: MockTools
  emitted: Array<{ event: string; args: any[] }>
  disposers: Array<() => any>
  dispose(): Promise<void>
  services: Map<string, any>
}

export function createMockContext(overrides: Record<string, any> = {}): MockContext {
  const tools = overrides.tools ?? createMockTools()
  const services = new Map<string, any>([['tools', tools]])
  const ctx: MockContext = {
    tools,
    services,
    emitted: [],
    disposers: [],
    get(name: string) { return services.get(name) },
    provide(name: string, value: any) { services.set(name, value); return () => { services.delete(name) } },
    emit(event: string, ...args: any[]) { ctx.emitted.push({ event, args }) },
    on() { return () => {} },
    inject(_names: string[], callback: (scope: any) => any) { return callback(ctx) },
    effect(execute: () => any) {
      const result = execute()
      if (typeof result === 'function') ctx.disposers.push(result)
      return result
    },
    async dispose() {
      while (ctx.disposers.length > 0) {
        const disposer = ctx.disposers.pop()!
        await disposer()
      }
    },
  }
  Object.assign(ctx, overrides)
  ctx.tools = overrides.tools ?? tools
  ctx.services.set('tools', ctx.tools)
  return ctx
}

export async function makeTempDir(prefix = 'omni-test-'): Promise<string> {
  return await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix))
}

export async function cleanupDir(dir: string): Promise<void> {
  await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {})
}

export async function waitFor(predicate: () => boolean, timeoutMs = 5000, intervalMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`)
}
