import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  EditError,
  applyEdits,
  createFsProTools,
  outlineContent,
  parseImageDimensions,
  readMediaInfo,
  type FsProToolDeps,
} from '../src/plugins/core-fs-pro.js'
import { DshAdapter } from '../src/shared/dsh-adapter.js'
import { EventBus } from '../src/shared/event-bus.js'
import { cleanupDir, createMockContext, makeTempDir } from './helpers.js'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

async function setup() {
  const dir = await makeTempDir('omni-fspro-')
  cleanups.push(() => cleanupDir(dir))
  const workspace = path.join(dir, 'workspace')
  await fs.promises.mkdir(workspace, { recursive: true })
  const canonicalWorkspace = fs.realpathSync.native(workspace)
  const write = async (rel: string, content: string | Buffer) => {
    const target = path.join(canonicalWorkspace, rel)
    await fs.promises.mkdir(path.dirname(target), { recursive: true })
    await fs.promises.writeFile(target, content)
    return target
  }
  const read = async (rel: string) => await fs.promises.readFile(path.join(canonicalWorkspace, rel), 'utf8')
  const opts = { workspaceRoot: canonicalWorkspace, allowedRoots: [canonicalWorkspace] }
  return { dir, workspace: canonicalWorkspace, write, read, opts }
}

describe('apply_edits', () => {
  it('creates files, requires overwrite for existing files, and applies hunks', async () => {
    const { workspace, read, opts } = await setup()
    const created = await applyEdits([{ path: 'src/new.ts', createContent: 'export const a = 1\n' }], opts)
    expect(created.dryRun).toBe(false)
    expect(created.appliedFiles).toEqual([path.join(workspace, 'src', 'new.ts')])
    expect(await read('src/new.ts')).toBe('export const a = 1\n')

    await expect(applyEdits([{ path: 'src/new.ts', createContent: 'x' }], opts)).rejects.toMatchObject({ code: 'FILE_EXISTS' })
    expect(await read('src/new.ts')).toBe('export const a = 1\n')

    const replaced = await applyEdits([{ path: 'src/new.ts', createContent: 'replaced\n', overwrite: true }], opts)
    expect(replaced.diffSummary[0].bytesAfter).toBe(Buffer.byteLength('replaced\n'))
    expect(await read('src/new.ts')).toBe('replaced\n')

    const hunks = await applyEdits([{
      path: 'src/new.ts',
      hunks: [
        { target: 'replaced', replace: 'first' },
        { target: 'first', replace: 'second' },
      ],
    }], opts)
    expect(await read('src/new.ts')).toBe('second\n')
    expect(hunks.diffSummary[0].hunksApplied).toBe(2)
    expect(hunks.diffSummary[0].replacements).toBe(2)
  })

  it('supports dryRun without touching disk', async () => {
    const { workspace, write, read, opts } = await setup()
    await write('a.txt', 'hello world')
    const result = await applyEdits([{
      path: 'a.txt', hunks: [{ target: 'world', replace: 'omni' }],
    }, { path: 'b.txt', createContent: 'new file' }], { ...opts, dryRun: true })
    expect(result.dryRun).toBe(true)
    expect(result.appliedFiles).toEqual([])
    expect(result.wouldApplyFiles).toEqual([path.join(workspace, 'a.txt'), path.join(workspace, 'b.txt')])
    expect(await read('a.txt')).toBe('hello world')
    expect(fs.existsSync(path.join(workspace, 'b.txt'))).toBe(false)
  })

  it('rejects missing and ambiguous hunks without partial writes', async () => {
    const { workspace, write, read, opts } = await setup()
    await write('a.txt', 'x x')

    const ambiguous = applyEdits([{ path: 'a.txt', hunks: [{ target: 'x', replace: 'y' }] }], opts)
    await expect(ambiguous).rejects.toBeInstanceOf(EditError)
    await expect(ambiguous).rejects.toMatchObject({ code: 'HUNK_AMBIGUOUS', details: { occurrences: 2 } })

    const all = await applyEdits([{ path: 'a.txt', hunks: [{ target: 'x', replace: 'y', replaceAll: true }] }], opts)
    expect(await read('a.txt')).toBe('y y')
    expect(all.diffSummary[0].replacements).toBe(2)

    await expect(applyEdits([{ path: 'a.txt', hunks: [{ target: 'missing', replace: 'z' }] }], opts))
      .rejects.toMatchObject({ code: 'HUNK_NOT_FOUND' })

    // Batch validation happens entirely before any write.
    const fail = applyEdits([
      { path: 'created.txt', createContent: 'should not exist' },
      { path: 'a.txt', hunks: [{ target: 'not-there', replace: 'z' }] },
    ], opts)
    await expect(fail).rejects.toMatchObject({ code: 'HUNK_NOT_FOUND' })
    expect(fs.existsSync(path.join(workspace, 'created.txt'))).toBe(false)
    expect(await read('a.txt')).toBe('y y')
  })

  it('rejects hunks for missing files and conflicting edit shapes', async () => {
    const { write, opts } = await setup()
    await write('a.txt', 'abc')
    await expect(applyEdits([{ path: 'missing.txt', hunks: [{ target: 'a', replace: 'b' }] }], opts))
      .rejects.toMatchObject({ code: 'FILE_NOT_FOUND' })
    await expect(applyEdits([{ path: 'a.txt', createContent: 'x', hunks: [{ target: 'a', replace: 'b' }] }], opts))
      .rejects.toMatchObject({ code: 'INVALID_EDIT' })
    await expect(applyEdits([{ path: 'a.txt' }], opts)).rejects.toMatchObject({ code: 'INVALID_EDIT' })
    await expect(applyEdits([], opts)).rejects.toMatchObject({ code: 'NO_EDITS' })
  })

  it('rolls back already committed files when a later commit fails', async () => {
    const { workspace, write, read, opts } = await setup()
    await write('a.txt', 'before-a')
    await write('b.txt', 'before-b')
    let calls = 0
    await expect(applyEdits([
      { path: 'a.txt', createContent: 'after-a', overwrite: true },
      { path: 'b.txt', createContent: 'after-b', overwrite: true },
      { path: 'new.txt', createContent: 'after-new' },
    ], {
      ...opts,
      onAfterCommitFile: () => {
        calls++
        if (calls === 2) throw new Error('simulated failure')
      },
    })).rejects.toMatchObject({ code: 'APPLY_FAILED', details: { rollbackOk: true } })
    expect(await read('a.txt')).toBe('before-a')
    expect(await read('b.txt')).toBe('before-b')
    expect(fs.existsSync(path.join(workspace, 'new.txt'))).toBe(false)
    const leftovers = (await fs.promises.readdir(workspace)).filter((name) => name.startsWith('.omni-'))
    expect(leftovers).toEqual([])
  })

  it('enforces allowed roots and blocks sensitive credential/system paths', async () => {
    const { dir, workspace, opts } = await setup()
    await expect(applyEdits([{ path: '../escape.txt', createContent: 'nope' }], opts)).rejects.toThrow(/escapes|outside|allowed/i)
    await expect(applyEdits([{ path: path.join(dir, 'outside.txt'), createContent: 'nope' }], opts)).rejects.toThrow(/escapes|outside|allowed/i)
    await expect(applyEdits([{ path: '.ssh/id_rsa', createContent: 'nope' }], opts)).rejects.toThrow(/sensitive|blocked|allowed/i)
    await expect(applyEdits([{ path: '.git/config', createContent: 'nope' }], opts)).rejects.toThrow(/sensitive|blocked|allowed/i)
    const env = await applyEdits([{ path: '.env', createContent: 'SAFE=1' }], opts)
    expect(env.appliedFiles[0]).toBe(path.join(workspace, '.env'))
  })
})

describe('outlineContent', () => {
  it('outlines TypeScript classes, methods, functions, arrows and interfaces with line ranges', () => {
    const ts = [
      'export interface User { id: string }',
      '',
      'export class Service {',
      '  private ready = false',
      '',
      '  async load(id: string): Promise<string> {',
      '    if (id) {',
      '      return id',
      '    }',
      "    return 'none'",
      '  }',
      '',
      '  stop(): void {}',
      '}',
      '',
      'export function helper(x: number): number {',
      '  return x + 1',
      '}',
      '',
      'const arrow = (y: number) => {',
      '  return y * 2',
      '}',
    ].join('\n')
    const symbols = outlineContent(ts, 'service.ts')
    expect(symbols).toEqual([
      { name: 'User', kind: 'interface', startLine: 1, endLine: 1 },
      { name: 'Service', kind: 'class', startLine: 3, endLine: 14 },
      { name: 'load', kind: 'method', startLine: 6, endLine: 11 },
      { name: 'stop', kind: 'method', startLine: 13, endLine: 13 },
      { name: 'helper', kind: 'function', startLine: 16, endLine: 18 },
      { name: 'arrow', kind: 'function', startLine: 20, endLine: 22 },
    ])
  })

  it('handles comments and strings containing braces', () => {
    const source = [
      '// class Fake {',
      '/* function fake() { */',
      'function real() {',
      '  const s = "}"',
      '  return s',
      '}',
    ].join('\n')
    expect(outlineContent(source, 'x.js')).toEqual([{ name: 'real', kind: 'function', startLine: 3, endLine: 6 }])
  })

  it('outlines Python classes, methods and functions by indentation', () => {
    const py = [
      'class Greeter:',
      '    def greet(self, name):',
      '        return "hi " + name',
      '',
      '    def bye(self):',
      '        return "bye"',
      '',
      'def top(a):',
      '    return a',
      '',
      'async def async_top():',
      '    return 1',
    ].join('\n')
    expect(outlineContent(py, 'greeter.py')).toEqual([
      { name: 'Greeter', kind: 'class', startLine: 1, endLine: 6 },
      { name: 'greet', kind: 'method', startLine: 2, endLine: 3 },
      { name: 'bye', kind: 'method', startLine: 5, endLine: 6 },
      { name: 'top', kind: 'function', startLine: 8, endLine: 9 },
      { name: 'async_top', kind: 'function', startLine: 11, endLine: 12 },
    ])
  })

  it('outlines Go structs, methods and functions', () => {
    const go = [
      'package main',
      'type Server struct {',
      '  Addr string',
      '}',
      'func (s *Server) Start() {',
      '  println("start")',
      '}',
      'func main() {',
      '  println("hi")',
      '}',
    ].join('\n')
    expect(outlineContent(go, 'main.go')).toEqual([
      { name: 'Server', kind: 'class', startLine: 2, endLine: 4 },
      { name: 'Start', kind: 'method', startLine: 5, endLine: 7 },
      { name: 'main', kind: 'function', startLine: 8, endLine: 10 },
    ])
  })

  it('outlines Java classes and methods', () => {
    const java = [
      'public class Demo {',
      '  public Demo() {',
      '  }',
      '  public int add(int a, int b) {',
      '    return a + b;',
      '  }',
      '}',
    ].join('\n')
    expect(outlineContent(java, 'Demo.java')).toEqual([
      { name: 'Demo', kind: 'class', startLine: 1, endLine: 7 },
      { name: 'Demo', kind: 'method', startLine: 2, endLine: 3 },
      { name: 'add', kind: 'method', startLine: 4, endLine: 6 },
    ])
  })

  it('outlines Markdown headings with nested ranges', () => {
    const md = [
      '# Title',
      'intro',
      '## Section A',
      'text',
      '### Sub',
      'x',
      '## Section B',
      'end',
    ].join('\n')
    expect(outlineContent(md, 'README.md')).toEqual([
      { name: 'Title', kind: 'heading', startLine: 1, endLine: 8 },
      { name: 'Section A', kind: 'heading', startLine: 3, endLine: 6 },
      { name: 'Sub', kind: 'heading', startLine: 5, endLine: 6 },
      { name: 'Section B', kind: 'heading', startLine: 7, endLine: 8 },
    ])
  })

  it('outlines JSON top-level keys only', () => {
    const json = ['{', '  "name": "demo",', '  "nested": {', '    "a": 1', '  },', '  "count": 2', '}'].join('\n')
    expect(outlineContent(json, 'data.json')).toEqual([
      { name: 'name', kind: 'property', startLine: 2, endLine: 2 },
      { name: 'nested', kind: 'property', startLine: 3, endLine: 5 },
      { name: 'count', kind: 'property', startLine: 6, endLine: 7 },
    ])
    expect(outlineContent('{not json', 'bad.json')).toEqual([])
  })
})

// ---- media fixtures -------------------------------------------------------

function buildPdf(pageTexts: string[]): Buffer {
  const objects: string[] = []
  const fontNum = 3 + pageTexts.length * 2
  const kids = pageTexts.map((_, i) => `${3 + i * 2} 0 R`).join(' ')
  objects[1] = '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n'
  objects[2] = `2 0 obj\n<< /Type /Pages /Kids [${kids}] /Count ${pageTexts.length} >>\nendobj\n`
  pageTexts.forEach((text, i) => {
    const pageNum = 3 + i * 2
    const contentNum = pageNum + 1
    objects[pageNum] = `${pageNum} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contentNum} 0 R /Resources << /Font << /F1 ${fontNum} 0 R >> >> >>\nendobj\n`
    const escaped = text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')
    const stream = `BT /F1 14 Tf 72 720 Td (${escaped}) Tj ET`
    objects[contentNum] = `${contentNum} 0 obj\n<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream\nendobj\n`
  })
  objects[fontNum] = `${fontNum} 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n`
  let pdf = '%PDF-1.4\n'
  const offsets: number[] = []
  for (let n = 1; n < objects.length; n++) {
    offsets[n] = Buffer.byteLength(pdf)
    pdf += objects[n]
  }
  const xrefOffset = Buffer.byteLength(pdf)
  pdf += `xref\n0 ${objects.length}\n0000000000 65535 f \n`
  for (let n = 1; n < objects.length; n++) pdf += `${String(offsets[n]).padStart(10, '0')} 00000 n \n`
  pdf += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  return Buffer.from(pdf, 'utf8')
}

function pngBuffer(width: number, height: number, extra = 0): Buffer {
  const buf = Buffer.alloc(33 + extra)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0)
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12, 'ascii')
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  buf[24] = 8
  buf[25] = 6
  return buf
}

function jpegBuffer(width: number, height: number): Buffer {
  return Buffer.from([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x04, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x11, 0x08, (height >> 8) & 0xff, height & 0xff, (width >> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    0xff, 0xd9,
  ])
}

function webpBuffer(width: number, height: number): Buffer {
  const buf = Buffer.alloc(30)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(22, 4)
  buf.write('WEBP', 8, 'ascii')
  buf.write('VP8X', 12, 'ascii')
  buf.writeUInt32LE(10, 16)
  buf[20] = 0
  const w = width - 1
  const h = height - 1
  buf[24] = w & 0xff
  buf[25] = (w >> 8) & 0xff
  buf[26] = (w >> 16) & 0xff
  buf[27] = h & 0xff
  buf[28] = (h >> 8) & 0xff
  buf[29] = (h >> 16) & 0xff
  return buf
}

describe('read_media_info', () => {
  it('parses image dimensions and previews', async () => {
    const { workspace, write, opts } = await setup()
    await write('pic.png', pngBuffer(640, 480))
    await write('photo.jpg', jpegBuffer(800, 600))
    await write('anim.webp', webpBuffer(320, 200))
    await write('icon.gif', Buffer.from('GIF89a\x10\x00\x20\x00', 'binary'))

    const png = await readMediaInfo('pic.png', opts)
    expect(png).toMatchObject({ type: 'image', format: 'png', width: 640, height: 480, sizeBytes: 33 })
    expect((png as any).previewBase64).toBeUndefined()
    const withPreview = await readMediaInfo('pic.png', { ...opts, includePreview: true })
    expect((withPreview as any).previewBase64).toMatch(/^data:image\/png;base64,/)
    expect(await readMediaInfo('photo.jpg', opts)).toMatchObject({ format: 'jpeg', width: 800, height: 600 })
    expect(await readMediaInfo('anim.webp', opts)).toMatchObject({ format: 'webp', width: 320, height: 200 })
    expect(await readMediaInfo('icon.gif', opts)).toMatchObject({ format: 'gif', width: 16, height: 32 })
    expect(parseImageDimensions(Buffer.from('not an image'))).toBeNull()
  })

  it('extracts PDF pages, ranges, totals and truncates with a full-text spill', async () => {
    const { workspace, write, opts } = await setup()
    await write('doc.pdf', buildPdf(['Alpha Page One', 'Beta Page Two', 'Gamma Page Three']))
    const all = await readMediaInfo('doc.pdf', opts) as any
    expect(all.type).toBe('pdf')
    expect(all.totalPages).toBe(3)
    expect(all.pagesReturned).toBe(3)
    expect(all.text).toContain('Alpha Page One')
    expect(all.text).toContain('Beta Page Two')
    expect(all.text).toContain('Gamma Page Three')
    expect(all.truncated).toBe(false)

    const onlySecond = await readMediaInfo('doc.pdf', { ...opts, pageStart: 2, pageEnd: 2 }) as any
    expect(onlySecond.pagesReturned).toBe(1)
    expect(onlySecond.text).toContain('Beta Page Two')
    expect(onlySecond.text).not.toContain('Alpha')
    expect(onlySecond.text).not.toContain('Gamma')

    const longText = 'Long '.repeat(100)
    await write('long.pdf', buildPdf([longText, 'Second page short']))
    const limited = await readMediaInfo('long.pdf', { ...opts, maxChars: 100 }) as any
    expect(limited.truncated).toBe(true)
    expect(limited.text).toContain('PDF text truncated at 100 chars')
    expect(limited.fullTextPath).toMatch(/\.txt$/)
    expect(limited.text.length).toBeLessThan(300)
    const full = await fs.promises.readFile(limited.fullTextPath, 'utf8')
    expect(full.length).toBeGreaterThan(400)
    expect(full).toContain('Second page short')
  })

  it('rejects unsupported media and paths outside allowed roots', async () => {
    const { dir, write, opts } = await setup()
    await write('note.txt', 'plain')
    await expect(readMediaInfo('note.txt', opts)).rejects.toThrow(/UNSUPPORTED_MEDIA_TYPE/)
    await expect(readMediaInfo(path.join(dir, 'outside.png'), opts)).rejects.toThrow(/escapes|outside|allowed/i)
    await write('bad.png', Buffer.from('corrupt'))
    await expect(readMediaInfo('bad.png', opts)).rejects.toThrow(/Unsupported or corrupt image/)
  })
})

describe('fs-pro tools', () => {
  function depsFrom(workspace: string, overrides: Partial<FsProToolDeps> = {}): FsProToolDeps {
    return {
      workspaceRoot: workspace,
      allowedRoots: [workspace],
      spillDir: path.join(path.dirname(workspace), 'spill'),
      maxToolOutputBytes: 8192,
      maxToolOutputLines: 200,
      ...overrides,
    }
  }

  it('quick_outline returns files and spills oversized outlines', async () => {
    const { workspace, write } = await setup()
    await write('src/a.ts', 'export function alpha() {\n  return 1\n}\n')
    const tools = createFsProTools(depsFrom(workspace))
    expect(tools.map((t) => t.name)).toEqual(['apply_edits', 'quick_outline', 'read_media_info'])
    const outlineTool = tools[1]
    const small = await outlineTool.execute({ paths: ['src/a.ts'] }, {}) as any
    expect(small.spilled).toBe(false)
    expect(small.files[0].symbols).toEqual([{ name: 'alpha', kind: 'function', startLine: 1, endLine: 3 }])

    const tiny = createFsProTools(depsFrom(workspace, { maxToolOutputBytes: 50, maxToolOutputLines: 2 }))[1]
    const big = await tiny.execute({ paths: ['src/a.ts'] }, {}) as any
    expect(big.spilled).toBe(true)
    expect(big.fileCount).toBe(1)
    expect(big.output).toContain('output truncated')
    expect(fs.existsSync(big.spilledPath)).toBe(true)
    await expect(outlineTool.execute({ paths: [] }, {})).rejects.toThrow(/paths/)
  })

  it('read_media_info tool handles images, PDFs and schema validation', async () => {
    const { workspace, write } = await setup()
    await write('pic.png', pngBuffer(10, 20))
    await write('doc.pdf', buildPdf(['Tool Page']))
    const mediaTool = createFsProTools(depsFrom(workspace))[2]
    const img = await mediaTool.execute({ path: 'pic.png' }, {}) as any
    expect(img).toMatchObject({ spilled: false, type: 'image', width: 10, height: 20 })
    const pdf = await mediaTool.execute({ path: 'doc.pdf', pageStart: 1, pageEnd: 1 }, {}) as any
    expect(pdf.type).toBe('pdf')
    expect(pdf.text).toContain('Tool Page')
    await expect(mediaTool.execute({}, {})).rejects.toThrow(/path/)
    await expect(mediaTool.execute({ path: 'doc.pdf', pageStart: 0 }, {})).rejects.toThrow(/pageStart/)
  })

  it('apply_edits tool runs dryRun and real edits', async () => {
    const { workspace, read } = await setup()
    const tool = createFsProTools(depsFrom(workspace))[0]
    const dry = await tool.execute({ edits: [{ path: 'a.txt', createContent: 'hello' }], dryRun: true }, {}) as any
    expect(dry.dryRun).toBe(true)
    expect(fs.existsSync(path.join(workspace, 'a.txt'))).toBe(false)
    await tool.execute({ edits: [{ path: 'a.txt', createContent: 'hello' }] }, {})
    expect(await read('a.txt')).toBe('hello')
  })

  it('follows dynamic resolveRoots for active DSH session directories while blocking escapes', async () => {
    const { workspace: baseRoot } = await setup()
    const sessionDir = await makeTempDir('omni-fs-session-')
    cleanups.push(() => cleanupDir(sessionDir))
    const ctx = createMockContext()
    const sessionObj = { id: 'sess-fs' }
    ctx.provide('workingDirectory', { get: () => sessionDir })
    const adapter = new DshAdapter(ctx, new EventBus())
    const deps: FsProToolDeps = {
      ...depsFrom(baseRoot),
      resolveRoots: (exec) => adapter.resolveToolRoots(exec, baseRoot, [baseRoot]),
    }
    const [editTool, outlineTool] = createFsProTools(deps)
    await editTool.execute(
      { edits: [{ path: 'mod.ts', createContent: 'export function fromSession() { return 1 }\n' }] },
      { agent: { session: sessionObj } },
    )
    const outlined = await outlineTool.execute(
      { paths: ['mod.ts'] },
      { agent: { session: sessionObj } },
    ) as any
    expect(outlined.files[0].symbols.some((s: any) => s.name === 'fromSession')).toBe(true)
    await expect(editTool.execute(
      { edits: [{ path: '../escaped.txt', createContent: 'nope' }] },
      { agent: { session: sessionObj } },
    )).rejects.toThrow()
  })
})
