/**
 * Minimal structural bridge to DSH / Cordis. No runtime dependency on
 * `@deepseek-ai/*` packages is required; tools are plain JSON-Schema
 * `ToolDefinition` objects accepted by the native DSH tool registry.
 */
export class ToolArgumentError extends TypeError {
    constructor(message) { super(message); this.name = 'ToolArgumentError'; }
}
function typeMatches(expected, value) {
    switch (expected) {
        case 'object': return value !== null && typeof value === 'object' && !Array.isArray(value);
        case 'array': return Array.isArray(value);
        case 'string': return typeof value === 'string';
        case 'number': return typeof value === 'number' && Number.isFinite(value);
        case 'integer': return typeof value === 'number' && Number.isInteger(value);
        case 'boolean': return typeof value === 'boolean';
        case 'null': return value === null;
        default: return true;
    }
}
/** Small JSON-Schema subset validator used to reject malformed tool arguments early. */
export function validateSchema(schema, value, path = 'args') {
    const errors = [];
    const type = schema.type;
    if (typeof type === 'string' && !typeMatches(type, value)) {
        errors.push(`${path} must be ${type}`);
        return errors;
    }
    if (Array.isArray(schema.enum) && !schema.enum.some((item) => Object.is(item, value))) {
        errors.push(`${path} must be one of ${JSON.stringify(schema.enum)}`);
    }
    if (typeof value === 'string') {
        if (typeof schema.minLength === 'number' && value.length < schema.minLength)
            errors.push(`${path} is too short`);
        if (typeof schema.pattern === 'string' && !(new RegExp(schema.pattern).test(value)))
            errors.push(`${path} does not match pattern`);
    }
    if (typeof value === 'number') {
        if (typeof schema.minimum === 'number' && value < schema.minimum)
            errors.push(`${path} must be >= ${schema.minimum}`);
        if (typeof schema.maximum === 'number' && value > schema.maximum)
            errors.push(`${path} must be <= ${schema.maximum}`);
    }
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        const obj = value;
        const props = (schema.properties ?? {});
        const required = Array.isArray(schema.required) ? schema.required : [];
        for (const key of required) {
            if (!(key in obj) || obj[key] === undefined)
                errors.push(`${path}.${key} is required`);
        }
        for (const [key, child] of Object.entries(props)) {
            if (obj[key] !== undefined)
                errors.push(...validateSchema(child, obj[key], `${path}.${key}`));
        }
        if (schema.additionalProperties === false) {
            for (const key of Object.keys(obj)) {
                if (!(key in props))
                    errors.push(`${path}.${key} is not allowed`);
            }
        }
    }
    if (Array.isArray(value) && schema.items && typeof schema.items === 'object') {
        value.forEach((item, index) => errors.push(...validateSchema(schema.items, item, `${path}[${index}]`)));
    }
    return errors;
}
export function objectSchema(properties, required = [], additionalProperties = false) {
    return { type: 'object', properties, required, additionalProperties };
}
export function makeTool(options) {
    const outputSchema = options.outputSchema ?? { type: 'object', additionalProperties: true };
    const definition = {
        name: options.name,
        description: options.description,
        parameters: options.parameters,
        output: {
            schema: outputSchema,
            render(_args, value) {
                const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
                return [{ type: 'text', text }];
            },
        },
        async execute(args, exec) {
            const violations = validateSchema(options.parameters, args);
            if (violations.length > 0)
                throw new ToolArgumentError(`${options.name}: invalid arguments: ${violations.join('; ')}`);
            return await options.execute(args, exec);
        },
    };
    if (options.isConcurrencySafe)
        definition.isConcurrencySafe = options.isConcurrencySafe;
    return definition;
}
export function registerNow(ctx, tools) {
    const registry = ctx.tools ?? (typeof ctx.get === 'function' ? ctx.get('tools') : undefined);
    if (!registry || typeof registry.register !== 'function')
        return false;
    for (const tool of tools)
        registry.register(tool);
    return true;
}
/**
 * Registers tools now when `ctx.tools` is active, otherwise waits for the
 * optional service through `ctx.inject`. Tool registration is effect-scoped in
 * DSH, so unloading the plugin removes every tool automatically.
 */
export function attachTools(ctx, factory, sink) {
    const collect = () => {
        const tools = factory();
        if (sink) {
            for (const tool of tools) {
                if (!sink.some((existing) => existing.name === tool.name))
                    sink.push(tool);
            }
        }
        return tools;
    };
    if (registerNow(ctx, collect()))
        return;
    if (typeof ctx.inject === 'function') {
        ctx.inject(['tools'], (scope) => { registerNow(scope, collect()); });
    }
}
export function addCleanup(ctx, cleanup, label = 'omni-agent cleanup') {
    if (typeof ctx.effect === 'function') {
        ctx.effect(() => () => cleanup(), label);
    }
    else if (typeof ctx.on === 'function') {
        ctx.on('dispose', () => cleanup());
    }
}
export function serializeError(error) {
    if (error instanceof Error)
        return { error: error.name, message: error.message };
    return { error: 'Error', message: String(error) };
}
//# sourceMappingURL=tool.js.map