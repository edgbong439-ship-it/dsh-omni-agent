import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  MemoryStore,
  SkillsError,
  SkillsManager,
  createSkillsTools,
  detectSearchProvider,
  parseDuckDuckGoHtml,
  parseSkillFrontMatter,
} from '../src/plugins/core-skills.js'

const tempDirs: string[] = []
async function tempDir(prefix = 'omni-skills-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function write(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, content, 'utf8')
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop() as string
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

describe('SKILL.md frontmatter parsing', () => {
  it('parses plain, quoted, folded and literal scalar values', () => {
    expect(parseSkillFrontMatter('---\nname: alpha\ndescription: Simple skill\n---\nBody\n')).toEqual({ name: 'alpha', description: 'Simple skill' })
    expect(parseSkillFrontMatter('---\nname: "quoted-name"\ndescription: \'It\'\'s quoted: yes\'\n---\n')).toEqual({ name: 'quoted-name', description: "It's quoted: yes" })
    expect(parseSkillFrontMatter('---\nname: folded\ndescription: >-\n  first line\n  second line\n\n  next paragraph\nother:\n  nested: true\n---\n')).toEqual({
      name: 'folded',
      description: 'first line second line next paragraph',
    })
    expect(parseSkillFrontMatter('---\nname: literal\ndescription: |\n  line one\n  line two\n---\n').description).toBe('line one line two')
  })

  it('handles BOM/CRLF, missing frontmatter, missing closing fence, comments and plain continuations', () => {
    expect(parseSkillFrontMatter('\uFEFF---\r\nname: crlf\r\ndescription: works\r\n---\r\nbody')).toEqual({ name: 'crlf', description: 'works' })
    expect(parseSkillFrontMatter('# no frontmatter\n')).toEqual({})
    expect(parseSkillFrontMatter('---\nname: unclosed\ndescription: x\n')).toEqual({})
    expect(parseSkillFrontMatter('---\nname: csharp\ndescription: C# and .NET guide # trailing comment\n---\n')).toEqual({ name: 'csharp', description: 'C# and .NET guide' })
    expect(parseSkillFrontMatter('---\ndescription: plain first\n  continued here\nname: multi\n---\n')).toEqual({ description: 'plain first continued here', name: 'multi' })
  })
})

describe('SkillsManager skills catalog', () => {
  it('scans configured dirs lazily, parses only frontmatter, and applies precedence for duplicate names', async () => {
    const root = await tempDir()
    const workspace = path.join(root, 'ws')
    const dirA = path.join(root, 'skills-a')
    const dirB = path.join(root, 'skills-b')
    await write(path.join(dirA, 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: Alpha from A\n---\n# Alpha body\nSECRET_BODY_TEXT\n')
    await write(path.join(dirA, 'fallback', 'SKILL.md'), '# Heading only\nNo frontmatter here\n')
    await write(path.join(dirA, 'no-skill', 'README.md'), 'ignore me\n')
    await write(path.join(dirA, 'bad-name', 'SKILL.md'), '---\nname: ../evil\ndescription: should be skipped\n---\n')
    await write(path.join(dirB, 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: Alpha from B\n---\nB body\n')
    await write(path.join(dirB, 'beta', 'SKILL.md'), '---\nname: beta\ndescription: >-\n  Beta folded\n  description\n---\nBeta body\n')
    const missing = path.join(root, 'does-not-exist')

    const manager = new SkillsManager({ workspaceRoot: workspace, skillsDirs: [dirA, dirB, missing] })
    const list = await manager.listSkills()
    expect(list.map((skill) => skill.name)).toEqual(['alpha', 'fallback', 'beta'])
    expect(list.find((skill) => skill.name === 'alpha')).toMatchObject({ description: 'Alpha from A', dir: path.join(dirA, 'alpha') })
    expect(list.find((skill) => skill.name === 'fallback')).toMatchObject({ description: '' })
    expect(list.find((skill) => skill.name === 'beta')?.description).toBe('Beta folded description')
    expect(JSON.stringify(list)).not.toContain('SECRET_BODY_TEXT')
    expect(list.some((skill) => skill.name.includes('..'))).toBe(false)
  })

  it('reads full skill content plus recursive attachment/script list, skipping metadata dirs', async () => {
    const root = await tempDir()
    const dir = path.join(root, 'skills')
    const skillDir = path.join(dir, 'deploy')
    await write(path.join(skillDir, 'SKILL.md'), '---\nname: deploy\ndescription: Deploy helper\n---\n# Deploy\nUse scripts/deploy.sh\n')
    await write(path.join(skillDir, 'scripts', 'deploy.sh'), '#!/bin/sh\necho deploy\n')
    await write(path.join(skillDir, 'scripts', 'lib', 'util.js'), 'export const x = 1\n')
    await write(path.join(skillDir, 'node_modules', 'pkg', 'index.js'), 'ignored\n')
    const manager = new SkillsManager({ workspaceRoot: root, skillsDirs: [dir] })
    const detail = await manager.readSkill('deploy')
    expect(detail).toMatchObject({ name: 'deploy', description: 'Deploy helper', dir: skillDir })
    expect(detail.content).toContain('Use scripts/deploy.sh')
    expect(detail.scripts).toEqual(['scripts/deploy.sh', 'scripts/lib/util.js'])
  })

  it('rejects unsafe or missing skill names', async () => {
    const root = await tempDir()
    const manager = new SkillsManager({ workspaceRoot: root, skillsDirs: [path.join(root, 'skills')] })
    for (const bad of ['../x', 'a/b', 'a\\b', '.hidden', 'two..dots', '', 'name\nline']) {
      await expect(manager.readSkill(bad), bad).rejects.toMatchObject({ code: 'INVALID_NAME' })
    }
    await expect(manager.readSkill('missing')).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })
})

describe('web search', () => {
  it('detects providers by environment precedence', () => {
    expect(detectSearchProvider({})).toBe('duckduckgo')
    expect(detectSearchProvider({ TAVILY_API_KEY: 't', SERPER_API_KEY: 's', BRAVE_API_KEY: 'b' })).toBe('tavily')
    expect(detectSearchProvider({ SERPER_API_KEY: 's', BRAVE_API_KEY: 'b' })).toBe('serper')
    expect(detectSearchProvider({ BRAVE_API_KEY: 'b' })).toBe('brave')
  })

  it('calls Tavily with query/domain/maxResults and filters to the requested domain', async () => {
    const root = await tempDir()
    const calls: Array<{ url: string; init?: RequestInit }> = []
    const fetchImpl = (async (input: any, init?: any) => {
      calls.push({ url: String(input), init })
      return new Response(JSON.stringify({
        results: [
          { title: 'One', url: 'https://docs.example.com/one', content: 'first' },
          { title: 'Off', url: 'https://other.test/x', content: 'off domain' },
          { title: 'Two', url: 'https://docs.example.com/two', content: 'second' },
          { title: 'Three', url: 'https://docs.example.com/three', content: 'third' },
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch
    const manager = new SkillsManager({ workspaceRoot: root, skillsDirs: [], env: { TAVILY_API_KEY: 'tv-key' }, fetchImpl })
    const result = await manager.searchWeb('deploy guide', { domain: 'example.com', maxResults: 2 })
    expect(result.provider).toBe('tavily')
    expect(result.results).toEqual([
      { title: 'One', url: 'https://docs.example.com/one', snippet: 'first' },
      { title: 'Two', url: 'https://docs.example.com/two', snippet: 'second' },
    ])
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('https://api.tavily.com/search')
    expect((calls[0].init?.headers as Record<string, string>)['content-type']).toBe('application/json')
    const body = JSON.parse(String(calls[0].init?.body))
    expect(body).toMatchObject({ api_key: 'tv-key', query: 'deploy guide site:example.com', max_results: 2, include_domains: ['example.com'] })
  })

  it('calls Serper and Brave with their native request formats', async () => {
    const root = await tempDir()
    const serperCalls: Array<{ url: string; init?: RequestInit }> = []
    const serperFetch = (async (input: any, init?: any) => {
      serperCalls.push({ url: String(input), init })
      return new Response(JSON.stringify({ organic: [{ title: 'S1', link: 'https://serper.test/a', snippet: 'snip' }] }), { status: 200 })
    }) as typeof fetch
    const serper = new SkillsManager({ workspaceRoot: root, env: { SERPER_API_KEY: 'ser-key' }, fetchImpl: serperFetch })
    const sres = await serper.searchWeb('hello', { maxResults: 3 })
    expect(sres).toEqual({ provider: 'serper', query: 'hello', results: [{ title: 'S1', url: 'https://serper.test/a', snippet: 'snip' }] })
    expect(serperCalls[0].url).toBe('https://google.serper.dev/search')
    expect((serperCalls[0].init?.headers as Record<string, string>)['X-API-KEY']).toBe('ser-key')
    expect(JSON.parse(String(serperCalls[0].init?.body))).toEqual({ q: 'hello', num: 3 })

    const braveCalls: Array<{ url: string; init?: RequestInit }> = []
    const braveFetch = (async (input: any, init?: any) => {
      braveCalls.push({ url: String(input), init })
      return new Response(JSON.stringify({ web: { results: [{ title: 'B1', url: 'https://brave.test/b', description: 'bsnip' }] } }), { status: 200 })
    }) as typeof fetch
    const brave = new SkillsManager({ workspaceRoot: root, env: { BRAVE_API_KEY: 'br-key' }, fetchImpl: braveFetch })
    const bres = await brave.searchWeb('world', { maxResults: 2 })
    expect(bres).toEqual({ provider: 'brave', query: 'world', results: [{ title: 'B1', url: 'https://brave.test/b', snippet: 'bsnip' }] })
    expect(braveCalls[0].url).toBe('https://api.search.brave.com/res/v1/web/search?q=world&count=2')
    expect((braveCalls[0].init?.headers as Record<string, string>)['X-Subscription-Token']).toBe('br-key')
  })

  it('parses DuckDuckGo redirect links, entities, snippets, dedupe and falls back to Lite', async () => {
    const html = `
      <div class="result"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.example.com%2Fa%3Fx%3D1%26y%3D2">Docs &amp; Guide</a>
      <a class="result__snippet" href="x">Learn <b>more</b> &amp; more</a></div>
      <div class="result"><a class="result__a" href="https://other.test/b">Other</a><span class="result__snippet">nope</span></div>
      <div class="result"><a class="result__a" href="https://docs.example.com/a?x=1&y=2">Duplicate</a><div class="result__snippet">dup</div></div>
    `
    const parsed = parseDuckDuckGoHtml(html, 5)
    expect(parsed).toEqual([
      { title: 'Docs & Guide', url: 'https://docs.example.com/a?x=1&y=2', snippet: 'Learn more & more' },
      { title: 'Other', url: 'https://other.test/b', snippet: 'nope' },
    ])
    expect(parseDuckDuckGoHtml(html, 1)).toHaveLength(1)

    const root = await tempDir()
    const urls: string[] = []
    let call = 0
    const fetchImpl = (async (input: any) => {
      urls.push(String(input))
      call += 1
      if (call === 1) return new Response('blocked', { status: 503 })
      return new Response(`<table><tr><td><a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.example.com%2Flite" class="result-link">Lite &amp; Result</a></td></tr><tr><td class="result-snippet">Lite snippet &lt;ok&gt;</td></tr></table>`, { status: 200 })
    }) as typeof fetch
    const manager = new SkillsManager({ workspaceRoot: root, env: {}, fetchImpl })
    const result = await manager.searchWeb('lite query', { domain: 'example.com' })
    expect(result.provider).toBe('duckduckgo')
    expect(result.results).toEqual([{ title: 'Lite & Result', url: 'https://docs.example.com/lite', snippet: 'Lite snippet <ok>' }])
    expect(urls[0]).toBe('https://html.duckduckgo.com/html/?q=lite%20query%20site%3Aexample.com')
    expect(urls[1]).toBe(`https://lite.duckduckgo.com/lite/?q=lite%20query%20site%3Aexample.com`)
  })

  it('returns clear structured errors and validates arguments', async () => {
    const root = await tempDir()
    const failingFetch = (async () => new Response('nope', { status: 500 })) as typeof fetch
    const manager = new SkillsManager({ workspaceRoot: root, env: {}, fetchImpl: failingFetch })
    await expect(manager.searchWeb('')).rejects.toMatchObject({ code: 'INVALID_ARGS' })
    await expect(manager.searchWeb('x', { maxResults: 0 })).rejects.toMatchObject({ code: 'INVALID_ARGS' })
    await expect(manager.searchWeb('x', { domain: 'https://bad/path' })).rejects.toMatchObject({ code: 'INVALID_ARGS' })
    await expect(manager.searchWeb('query')).rejects.toMatchObject({ code: 'SEARCH_FAILED' })
    await expect(manager.searchWeb('query')).rejects.toThrow(/TAVILY_API_KEY/)
    const keyed = new SkillsManager({ workspaceRoot: root, env: { SERPER_API_KEY: 'k' }, fetchImpl: failingFetch })
    await expect(keyed.searchWeb('query')).rejects.toThrow(/serper search failed.*HTTP 500/i)
  })
})

describe('project memory', () => {
  it('appends JSONL, generates summary.md, closes fixed issues and filters superseded events', async () => {
    const root = await tempDir()
    let tick = 0
    const store = new MemoryStore({ workspaceRoot: root, now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)) })
    const issue = await store.log({ id: 'issue-1', type: 'issue', summary: 'Login flow drops cookies', location: 'src/auth.ts', outcome: 'failed' })
    expect(issue.event).toMatchObject({ id: 'issue-1', type: 'issue', location: 'src/auth.ts', outcome: 'failed' })
    const lines = (await fs.readFile(path.join(root, '.agent-mem', 'events.jsonl'), 'utf8')).trim().split('\n')
    expect(lines).toHaveLength(1)

    await store.log({ id: 'decision-old', type: 'decision', summary: 'Use localStorage for tokens' })
    await store.log({ id: 'decision-new', type: 'decision', summary: 'Use httpOnly cookies for tokens', supersedes: 'decision-old' })
    await store.log({ id: 'attempt-1', type: 'attempt', summary: 'Tried SameSite=Lax', issueId: 'issue-1', outcome: 'partial' })
    await store.log({ id: 'fix-1', type: 'fix', summary: 'Set SameSite=None and Secure', issueId: 'issue-1', outcome: 'worked' })

    const summary = await fs.readFile(path.join(root, '.agent-mem', 'summary.md'), 'utf8')
    expect(summary).toContain('# Agent Memory Summary')
    expect(summary).toContain('Events: 5 total, 4 effective, 1 superseded')
    expect(summary).toContain('## Open Issues\n- (none)')
    expect(summary).toContain('## Resolved Issues')
    expect(summary).toContain('[issue-1] Login flow drops cookies')
    expect(summary).toContain('fixed by fix-1')
    expect(summary).not.toContain('Use localStorage for tokens')
    expect(summary).toContain('Use httpOnly cookies for tokens')
    expect(summary).toContain('Set SameSite=None and Secure')

    const queryAll = await store.query()
    expect(queryAll.total).toBe(4)
    expect(queryAll.events.map((event) => event.id)).toEqual(['fix-1', 'attempt-1', 'decision-new', 'issue-1'])
    expect(queryAll.summary).toBe(summary)
    const decisions = await store.query({ keyword: 'tokens', type: 'decision' })
    expect(decisions.events.map((event) => event.id)).toEqual(['decision-new'])
    const limited = await store.query({ limit: 1 })
    expect(limited.events.map((event) => event.id)).toEqual(['fix-1'])
    expect(limited.total).toBe(4)
  })

  it('validates inputs, handles duplicate ids and tolerates corrupt JSONL lines', async () => {
    const root = await tempDir()
    const store = new MemoryStore({ workspaceRoot: root })
    await expect(store.log({ type: 'bogus' as any, summary: 'x' })).rejects.toMatchObject({ code: 'INVALID_ARGS' })
    await expect(store.log({ type: 'note', summary: '   ' })).rejects.toMatchObject({ code: 'INVALID_ARGS' })
    await expect(store.log({ type: 'note', summary: 'x', outcome: 'nope' as any })).rejects.toMatchObject({ code: 'INVALID_ARGS' })
    await expect(store.log({ type: 'note', summary: 'x', location: '' })).rejects.toMatchObject({ code: 'INVALID_ARGS' })
    await store.log({ id: 'dup', type: 'note', summary: 'first' })
    await expect(store.log({ id: 'dup', type: 'note', summary: 'second' })).rejects.toMatchObject({ code: 'DUPLICATE_ID' })
    await expect(store.query({ type: 'bad' as any })).rejects.toMatchObject({ code: 'INVALID_ARGS' })
    await expect(store.query({ limit: 0 })).rejects.toMatchObject({ code: 'INVALID_ARGS' })

    await fs.appendFile(path.join(root, '.agent-mem', 'events.jsonl'), '{broken json line\n')
    await store.log({ id: 'after-corrupt', type: 'note', summary: 'still works' })
    const events = await store.readEvents()
    expect(events.map((event) => event.id)).toEqual(['dup', 'after-corrupt'])
    const query = await store.query({ keyword: 'still works' })
    expect(query.events.map((event) => event.id)).toEqual(['after-corrupt'])
  })

  it('serializes concurrent writes without losing events', async () => {
    const root = await tempDir()
    const store = new MemoryStore({ workspaceRoot: root })
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => store.log({ type: 'note', summary: `concurrent note ${i}` })))
    expect(new Set(results.map((result) => result.event.id)).size).toBe(6)
    const events = await store.readEvents()
    expect(events).toHaveLength(6)
    const summary = await fs.readFile(path.join(root, '.agent-mem', 'summary.md'), 'utf8')
    expect(summary).toContain('Events: 6 total, 6 effective, 0 superseded')
    for (let i = 0; i < 6; i++) expect(summary).toContain(`concurrent note ${i}`)
  })
})

describe('skills and memory tools', () => {
  it('registers all five tools and round-trips skills, search, memory log and query', async () => {
    const root = await tempDir()
    const dir = path.join(root, 'skills')
    await write(path.join(dir, 'demo', 'SKILL.md'), '---\nname: demo\ndescription: Demo skill\n---\n# Demo\n')
    await write(path.join(dir, 'demo', 'run.js'), 'console.log(1)\n')
    const fetchImpl = (async () => new Response(JSON.stringify({ web: { results: [{ title: 'T', url: 'https://example.com/x', description: 'D' }] } }), { status: 200 })) as typeof fetch
    const skills = new SkillsManager({ workspaceRoot: root, skillsDirs: [dir], env: { BRAVE_API_KEY: 'k' }, fetchImpl })
    const memory = new MemoryStore({ workspaceRoot: root })
    const tools = createSkillsTools(skills, memory)
    expect(tools.map((tool) => tool.name)).toEqual(['skill_list', 'skill_read', 'search_web', 'memory_log', 'memory_query'])
    const [listTool, readTool, searchTool, logTool, queryTool] = tools as any[]

    expect((await listTool.execute({})).skills).toEqual([{ name: 'demo', description: 'Demo skill', dir: path.join(dir, 'demo') }])
    const detail = await readTool.execute({ name: 'demo' })
    expect(detail.scripts).toEqual(['run.js'])
    expect(detail.content).toContain('# Demo')
    await expect(readTool.execute({})).rejects.toThrow(/invalid arguments/)
    await expect(readTool.execute({ name: 'nope' })).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(await searchTool.execute({ query: 'hello', maxResults: 1 })).toMatchObject({ provider: 'brave', results: [{ title: 'T' }] })
    await expect(searchTool.execute({ query: '' })).rejects.toThrow(/invalid arguments/)

    const logged = await logTool.execute({ type: 'issue', summary: 'Tool issue', location: 'x.ts' })
    expect(logged.event.type).toBe('issue')
    const logged2 = await logTool.execute({ type: 'fix', summary: 'Tool fix', issueId: logged.event.id, outcome: 'worked' })
    expect(logged2.event.issueId).toBe(logged.event.id)
    const queried = await queryTool.execute({ keyword: 'Tool' })
    expect(queried.events.map((event: any) => event.type)).toEqual(['fix', 'issue'])
    expect(queried.summary).toContain('## Resolved Issues')
    await expect(logTool.execute({ type: 'note', summary: 'x', extra: 1 })).rejects.toThrow(/invalid arguments/)
  })
})
