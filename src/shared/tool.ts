/**
 * Minimal structural bridge to DSH / Cordis. No runtime dependency on
 * `@deepseek-ai/*` packages is required; tools are plain JSON-Schema
 * `ToolDefinition` objects accepted by the native DSH tool registry.
 */

export type JsonSchema = Record<string, unknown>
export type ToolArgs = Record<string, unknown>
export interface ContentBlock { type: 'text'; text: string }
export interface ToolExecutionLike {
  callId?: string
  name?: string
  arguments?: unknown
  agent?: { id?: string; session?: { id?: string } }
  sessionId?: string
  signal?: AbortSignal
  [key: string]: unknown
}
export interface ToolDefinitionLike {
  name: string
  description: string
  parameters: JsonSchema
  output: {
    schema: JsonSchema
    render(args: unknown, value: unknown): ContentBlock[]
  }
  execute(args: unknown, exec?: ToolExecutionLike): Promise<unknown>
  isConcurrencySafe?(args: unknown): boolean
}
export interface ToolsServiceLike {
  register(tool: ToolDefinitionLike): (() => void) | void
  guard?(guard: (exec: Readonly<Record<string, any>>) => string | { reason: string } | undefined): (() => void) | void
  postExecute?(fn: (exec: any, result: any) => any): (() => void) | void
}
export interface ContextLike {
  get?(name: string, strict?: boolean): any
  inject?(names: string[], callback: (scope: any) => any): any
  effect?(execute: () => any, label?: string): any
  on?(event: string, listener: (...args: any[]) => any): any
  emit?(event: string, ...args: any[]): any
  provide?(name: string, value: any): any
  logger?(name: string): any
  tools?: ToolsServiceLike
  [key: string]: any
}

export class ToolArgumentError extends TypeError {
  constructor(message: string) { super(message); this.name = 'ToolArgumentError' }
}

function typeMatches(expected: string, value: unknown): boolean {
  switch (expected) {
    case 'object': return value !== null && typeof value === 'object' && !Array.isArray(value)
    case 'array': return Array.isArray(value)
    case 'string': return typeof value === 'string'
    case 'number': return typeof value === 'number' && Number.isFinite(value)
    case 'integer': return typeof value === 'number' && Number.isInteger(value)
    case 'boolean': return typeof value === 'boolean'
    case 'null': return value === null
    default: return true
  }
}

/** Small JSON-Schema subset validator used to reject malformed tool arguments early. */
export function validateSchema(schema: JsonSchema, value: unknown, path = 'args'): string[] {
  const errors: string[] = []
  const type = schema.type
  if (typeof type === 'string' && !typeMatches(type, value)) {
    errors.push(`${path} must be ${type}`)
    return errors
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((item) => Object.is(item, value))) {
    errors.push(`${path} must be one of ${JSON.stringify(schema.enum)}`)
  }
  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) errors.push(`${path} is too short`)
    if (typeof schema.pattern === 'string' && !(new RegExp(schema.pattern).test(value))) errors.push(`${path} does not match pattern`)
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) errors.push(`${path} must be >= ${schema.minimum}`)
    if (typeof schema.maximum === 'number' && value > schema.maximum) errors.push(`${path} must be <= ${schema.maximum}`)
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>
    const props = (schema.properties ?? {}) as Record<string, JsonSchema>
    const required = Array.isArray(schema.required) ? schema.required as string[] : []
    for (const key of required) {
      if (!(key in obj) || obj[key] === undefined) errors.push(`${path}.${key} is required`)
    }
    for (const [key, child] of Object.entries(props)) {
      if (obj[key] !== undefined) errors.push(...validateSchema(child, obj[key], `${path}.${key}`))
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(obj)) {
        if (!(key in props)) errors.push(`${path}.${key} is not allowed`)
      }
    }
  }
  if (Array.isArray(value) && schema.items && typeof schema.items === 'object') {
    value.forEach((item, index) => errors.push(...validateSchema(schema.items as JsonSchema, item, `${path}[${index}]`)))
  }
  return errors
}

export function objectSchema(properties: Record<string, JsonSchema>, required: string[] = [], additionalProperties = false): JsonSchema {
  return { type: 'object', properties, required, additionalProperties }
}

export function makeTool(options: {
  name: string
  description: string
  parameters: JsonSchema
  outputSchema?: JsonSchema
  execute: (args: any, exec?: ToolExecutionLike) => Promise<unknown> | unknown
  isConcurrencySafe?: (args: any) => boolean
}): ToolDefinitionLike {
  const outputSchema = options.outputSchema ?? { type: 'object', additionalProperties: true }
  const definition: ToolDefinitionLike = {
    name: options.name,
    description: options.description,
    parameters: options.parameters,
    output: {
      schema: outputSchema,
      render(_args: unknown, value: unknown): ContentBlock[] {
        const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
        return [{ type: 'text', text }]
      },
    },
    async execute(args: unknown, exec?: ToolExecutionLike): Promise<unknown> {
      const violations = validateSchema(options.parameters, args)
      if (violations.length > 0) throw new ToolArgumentError(`${options.name}: invalid arguments: ${violations.join('; ')}`)
      return await options.execute(args, exec)
    },
  }
  if (options.isConcurrencySafe) definition.isConcurrencySafe = options.isConcurrencySafe
  return definition
}

export function registerNow(ctx: ContextLike, tools: readonly ToolDefinitionLike[]): boolean {
  const registry: ToolsServiceLike | undefined = ctx.tools ?? (typeof ctx.get === 'function' ? ctx.get('tools') : undefined)
  if (!registry || typeof registry.register !== 'function') return false
  for (const tool of tools) registry.register(tool)
  return true
}

/**
 * Registers tools now when `ctx.tools` is active, otherwise waits for the
 * optional service through `ctx.inject`. Tool registration is effect-scoped in
 * DSH, so unloading the plugin removes every tool automatically.
 */
export function attachTools(
  ctx: ContextLike,
  factory: () => readonly ToolDefinitionLike[],
  sink?: ToolDefinitionLike[],
): void {
  const collect = () => {
    const tools = factory()
    if (sink) {
      for (const tool of tools) {
        if (!sink.some((existing) => existing.name === tool.name)) sink.push(tool)
      }
    }
    return tools
  }
  if (registerNow(ctx, collect())) return
  if (typeof ctx.inject === 'function') {
    ctx.inject(['tools'], (scope: ContextLike) => { registerNow(scope, collect()) })
  }
}

export function addCleanup(ctx: ContextLike, cleanup: () => void | Promise<void>, label = 'omni-agent cleanup'): void {
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => cleanup(), label)
  } else if (typeof ctx.on === 'function') {
    ctx.on('dispose', () => cleanup())
  }
}

export function serializeError(error: unknown): { error: string; message: string } {
  if (error instanceof Error) return { error: error.name, message: error.message }
  return { error: 'Error', message: String(error) }
}
