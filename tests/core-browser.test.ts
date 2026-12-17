import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  BrowserManager,
  BrowserError,
  createBrowserTools,
  detectHumanIntervention,
  findBrowserExecutable,
} from '../src/plugins/core-browser.js'
import { cleanupDir, makeTempDir } from './helpers.js'

const cleanups: Array<() => Promise<void>> = []
const realBrowser = Boolean(findBrowserExecutable())

afterEach(async () => {
  while (cleanups.length > 0) {
    try {
      await cleanups.pop()!()
    } catch {
      // Best-effort test cleanup.
    }
  }
})

function html(body: string, title: string, extraHead = ''): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>${extraHead}</head><body>${body}</body></html>`
}

let server: http.Server
let baseUrl = ''

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    if (url.pathname === '/form') {
      res.end(html(`
        <h1>Contact Form</h1>
        <label for="name">Your name</label>
        <input id="name" name="name" type="text" placeholder="Your name">
        <label for="color">Favorite color</label>
        <select id="color" name="color">
          <option value="red">Red</option>
          <option value="blue">Blue</option>
        </select>
        <input id="keybox" name="keybox" placeholder="Press Enter here">
        <button id="go" onclick="update()">Say Hello</button>
        <div id="result">Waiting</div>
        <script>
          function update(){
            document.getElementById('result').textContent =
              'Hello ' + document.getElementById('name').value + ' ' + document.getElementById('color').value;
          }
          document.getElementById('keybox').addEventListener('keydown', function(e){
            if (e.key === 'Enter') document.getElementById('result').textContent = 'pressed Enter';
          });
          document.getElementById('color').addEventListener('change', update);
        </script>
      `, 'Omni Form'))
      return
    }
    if (url.pathname === '/scroll') {
      res.end(html(`
        <h1>Scroll Page</h1>
        <div style="height:2400px">Tall content marker</div>
        <div id="pos">scrollY=0</div>
        <script>window.addEventListener('scroll', () => { document.getElementById('pos').textContent = 'scrollY=' + Math.round(window.scrollY); });</script>
      `, 'Omni Scroll'))
      return
    }
    if (url.pathname === '/captcha') {
      res.end(html(`
        <h1>Human check</h1>
        <div class="g-recaptcha" data-sitekey="test"></div>
        <button id="human" onclick="document.getElementById('state').textContent='clicked'">I am human</button>
        <div id="state">ready</div>
      `, 'Human Check'))
      return
    }
    if (url.pathname === '/login') {
      res.end(html(`
        <h1>Account</h1>
        <form><input name="user" placeholder="Username"><input type="password" name="password" placeholder="Password"><button>Sign in</button></form>
      `, 'Account Access'))
      return
    }
    if (url.pathname === '/checkout') {
      res.end(html(`
        <h1>Order Summary</h1>
        <button id="pay" onclick="document.getElementById('state').textContent='paid'">Confirm payment</button>
        <div id="state">pending</div>
      `, 'Order Summary'))
      return
    }
    if (url.pathname === '/challenge-start') {
      res.end(html(`
        <h1>Before verification</h1>
        <form action="/verify-page"><button id="proceed">Proceed</button></form>
      `, 'Onboarding'))
      return
    }
    if (url.pathname === '/verify-page') {
      res.end(html(`
        <h1>Verification required</h1>
        <div class="g-recaptcha" data-sitekey="test"></div>
        <button id="verify">Verify now</button>
      `, 'Verification'))
      return
    }
    res.statusCode = 404
    res.end(html('<h1>Not found</h1>', 'Not Found'))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Server did not bind to a TCP port')
  baseUrl = `http://127.0.0.1:${address.port}`
})

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

async function newManager(overrides: Record<string, unknown> = {}) {
  const dir = await makeTempDir('omni-browser-')
  cleanups.push(() => cleanupDir(dir))
  const manager = new BrowserManager({
    dataDir: path.join(dir, '.dsh-omni'),
    sandboxDir: path.join(dir, 'sandbox'),
    headless: true,
    idleTimeoutMs: 60_000,
    ...overrides,
  })
  cleanups.push(() => manager.dispose())
  return { dir, manager }
}

function findElement(result: { elements: Array<{ ref: string; tag: string; label: string; type?: string }> }, predicate: (el: any) => boolean) {
  const found = result.elements.find(predicate)
  if (!found) throw new Error(`Element not found in ${JSON.stringify(result.elements)}`)
  return found
}

async function waitFor(condition: () => boolean, timeoutMs = 2500): Promise<void> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (condition()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('Timed out waiting for condition')
}

describe('human intervention detection rules', () => {
  it('detects CAPTCHA, payment, and login patterns without flagging normal pages', () => {
    const captcha = detectHumanIntervention({ url: 'https://example.test/form', title: 'Contact', html: '<div class="g-recaptcha"></div>' })
    expect(captcha?.kind).toBe('captcha')
    expect(captcha?.reason).toMatch(/CAPTCHA/i)

    expect(detectHumanIntervention({ url: 'https://example.test/x', title: 'Verify', html: '<div class="cf-turnstile"></div>' })?.kind).toBe('captcha')
    expect(detectHumanIntervention({ url: 'https://example.test/cart', title: 'Order', html: '<button>确认支付</button>' })?.kind).toBe('payment')
    expect(detectHumanIntervention({ url: 'https://example.test/login', title: 'Account', html: '<form></form>' })?.kind).toBe('login')
    expect(detectHumanIntervention({ url: 'https://example.test/account', title: 'Account', html: '<input type="password" name="p">' })?.kind).toBe('login')
    expect(detectHumanIntervention({ url: 'https://example.test/page', title: 'Docs', html: '<p>normal readable documentation</p>' })).toBeNull()
  })
})

describe.skipIf(!realBrowser)('BrowserManager with real local Chromium', () => {
  it('opens a local page, takes snapshots with stable refs, performs fill/select/press/click/wait and saves screenshots', async () => {
    const { dir, manager } = await newManager()
    const opened = await manager.openPage({ url: `${baseUrl}/form` })
    expect(opened.status).toBe('ok')
    expect(opened.httpStatus).toBe(200)
    expect(opened.title).toBe('Omni Form')
    expect(opened.url).toBe(`${baseUrl}/form`)
    expect(opened.pageId).toBe('p1')
    expect(opened.text).toContain('Contact Form')
    expect(opened.text).toContain('Waiting')
    const input = findElement(opened, (el) => el.tag === 'input' && el.label === 'Your name')
    const select = findElement(opened, (el) => el.tag === 'select' && el.label === 'Favorite color')
    const keybox = findElement(opened, (el) => el.tag === 'input' && el.label === 'Press Enter here')
    const button = findElement(opened, (el) => el.tag === 'button' && el.label === 'Say Hello')
    expect(input.ref).toMatch(/^e[1-9]\d*$/)
    expect(input.description).toContain(`[${input.ref}] input`)
    expect(button.description).toContain('Say Hello')

    const second = await manager.snapshot(opened.pageId)
    expect(findElement(second, (el) => el.tag === 'input' && el.label === 'Your name').ref).toBe(input.ref)
    expect(findElement(second, (el) => el.tag === 'button' && el.label === 'Say Hello').ref).toBe(button.ref)

    const filled = await manager.act({ pageId: opened.pageId, action: 'fill', ref: input.ref, value: 'Ada' })
    expect(filled.status).toBe('ok')
    expect(filled.executed).toBe(true)
    expect(filled.text).toContain('Waiting')

    const selected = await manager.act({ pageId: opened.pageId, action: 'select', ref: select.ref, value: 'blue' })
    expect(selected.status).toBe('ok')
    expect(selected.text).toContain('Hello Ada blue')

    const pressed = await manager.act({ pageId: opened.pageId, action: 'press', ref: keybox.ref, key: 'Enter' })
    expect(pressed.status).toBe('ok')
    expect(pressed.text).toContain('pressed Enter')

    // update() recalculates from the current values, so restore the text through the button too.
    await manager.act({ pageId: opened.pageId, action: 'fill', ref: input.ref, value: 'Ada' })
    const clicked = await manager.act({ pageId: opened.pageId, action: 'click', ref: button.ref })
    expect(clicked.status).toBe('ok')
    expect(clicked.text).toContain('Hello Ada blue')

    const waited = await manager.act({ pageId: opened.pageId, action: 'wait', ms: 30 })
    expect(waited.status).toBe('ok')
    expect(waited.executed).toBe(true)

    const shot = await manager.screenshot(opened.pageId)
    expect(shot.bytes).toBeGreaterThan(100)
    expect(shot.path.startsWith(path.join(dir, 'sandbox', 'screenshots'))).toBe(true)
    expect(fs.existsSync(shot.path)).toBe(true)
    const png = fs.readFileSync(shot.path)
    expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')

    const closed = await manager.close(opened.pageId)
    expect(closed).toMatchObject({ closed: true, pageId: 'p1', pagesClosed: 1, remainingPages: 0 })
    expect(manager.getState().open).toBe(false)
    await expect(manager.snapshot('p1')).rejects.toMatchObject({ code: 'PAGE_NOT_FOUND' })
  })

  it('supports scroll and wait actions on a tall page', async () => {
    const { manager } = await newManager()
    const opened = await manager.openPage({ url: `${baseUrl}/scroll` })
    expect(opened.status).toBe('ok')
    expect(opened.text).toContain('scrollY=0')
    const scrolled = await manager.act({ pageId: opened.pageId, action: 'scroll', deltaY: 700 })
    expect(scrolled.status).toBe('ok')
    expect(scrolled.text).toMatch(/scrollY=7\d\d/)
    const waited = await manager.act({ pageId: opened.pageId, action: 'wait', ms: 25 })
    expect(waited.status).toBe('ok')
    const full = await manager.screenshot(opened.pageId, true)
    expect(full.fullPage).toBe(true)
    expect(full.bytes).toBeGreaterThan(500)
    await manager.closeAll()
  })

  it('returns NEED_HUMAN for CAPTCHA, login, and payment pages and never executes actions on them', async () => {
    const { manager } = await newManager()
    const captcha = await manager.openPage({ url: `${baseUrl}/captcha` })
    expect(captcha.status).toBe('NEED_HUMAN')
    expect(captcha.humanKind).toBe('captcha')
    expect(captcha.needHumanReason).toMatch(/CAPTCHA/i)
    expect(captcha.httpStatus).toBe(200)
    const humanButton = findElement(captcha, (el) => el.tag === 'button' && el.label === 'I am human')
    const act = await manager.act({ pageId: captcha.pageId, action: 'click', ref: humanButton.ref })
    expect(act.status).toBe('NEED_HUMAN')
    expect(act.executed).toBe(false)
    expect(act.reason).toMatch(/CAPTCHA/i)
    const after = await manager.snapshot(captcha.pageId)
    expect(after.status).toBe('NEED_HUMAN')
    expect(after.text).toContain('ready')
    expect(after.text).not.toContain('clicked')

    const login = await manager.openPage({ url: `${baseUrl}/login` })
    expect(login.status).toBe('NEED_HUMAN')
    expect(login.humanKind).toBe('login')

    const checkout = await manager.openPage({ url: `${baseUrl}/checkout` })
    expect(checkout.status).toBe('NEED_HUMAN')
    expect(checkout.humanKind).toBe('payment')

    await manager.closeAll()
  })

  it('detects a human challenge that appears after an action and stops without bypassing it', async () => {
    const { manager } = await newManager()
    const opened = await manager.openPage({ url: `${baseUrl}/challenge-start` })
    expect(opened.status).toBe('ok')
    const proceed = findElement(opened, (el) => el.tag === 'button' && el.label === 'Proceed')
    const acted = await manager.act({ pageId: opened.pageId, action: 'click', ref: proceed.ref })
    expect(acted.status).toBe('NEED_HUMAN')
    expect(acted.executed).toBe(true)
    expect(acted.action).toBe('click')
    expect(acted.humanKind).toBe('captcha')
    expect(acted.currentUrl?.replace(/\?$/, '')).toBe(`${baseUrl}/verify-page`)
    expect(acted.text).toContain('Verification required')
    const state = manager.getState()
    expect(state.open).toBe(true)
    expect(state.pageCount).toBe(1)
    await manager.closeAll()
  })

  it('evicts the least-recently-used page when maxPages is reached', async () => {
    const { manager } = await newManager({ maxPages: 2 })
    const p1 = await manager.openPage({ url: `${baseUrl}/form?one=1` })
    const p2 = await manager.openPage({ url: `${baseUrl}/form?two=2` })
    await manager.snapshot(p1.pageId)
    const p3 = await manager.openPage({ url: `${baseUrl}/form?three=3` })
    const ids = manager.getState().pageIds
    expect(ids).toHaveLength(2)
    expect(ids).toContain(p1.pageId)
    expect(ids).toContain(p3.pageId)
    expect(ids).not.toContain(p2.pageId)
    await expect(manager.snapshot(p2.pageId)).rejects.toMatchObject({ code: 'PAGE_NOT_FOUND' })
    await expect(manager.snapshot(p1.pageId)).resolves.toMatchObject({ pageId: p1.pageId })
    await manager.closeAll()
  })

  it('auto-closes the shared browser after the idle timeout and can reopen on demand', async () => {
    const events: Array<{ type: string }> = []
    const { manager } = await newManager({ idleTimeoutMs: 400, onEvent: (event: any) => events.push(event) })
    const opened = await manager.openPage({ url: `${baseUrl}/form` })
    await new Promise((resolve) => setTimeout(resolve, 140))
    await manager.snapshot(opened.pageId)
    await new Promise((resolve) => setTimeout(resolve, 140))
    expect(manager.getState().open).toBe(true)
    await waitFor(() => !manager.getState().open)
    expect(manager.getState().pageCount).toBe(0)
    await waitFor(() => events.some((event) => event.type === 'idle-closed'))

    const reopened = await manager.openPage({ url: `${baseUrl}/form` })
    expect(reopened.status).toBe('ok')
    expect(reopened.pageId).not.toBe(opened.pageId)
    await manager.closeAll()
  })

  it('validates URLs, page ids, refs, actions and args, and reports launch/action errors', async () => {
    const { manager } = await newManager()
    await expect(manager.openPage({ url: 'not a url' })).rejects.toMatchObject({ code: 'INVALID_URL' })
    await expect(manager.openPage({ url: 'file:///etc/passwd' })).rejects.toMatchObject({ code: 'INVALID_URL' })
    await expect(manager.snapshot('p404')).rejects.toMatchObject({ code: 'PAGE_NOT_FOUND' })

    const opened = await manager.openPage({ url: `${baseUrl}/form` })
    await expect(manager.act({ pageId: opened.pageId, action: 'click', ref: 'bad; drop' })).rejects.toMatchObject({ code: 'INVALID_REF' })
    await expect(manager.act({ pageId: opened.pageId, action: 'click', ref: 'e999' })).rejects.toMatchObject({ code: 'INVALID_REF' })
    await expect(manager.act({ pageId: opened.pageId, action: 'hover' as any })).rejects.toMatchObject({ code: 'INVALID_ACTION' })
    await expect(manager.act({ pageId: opened.pageId, action: 'fill', ref: 'e1' })).rejects.toMatchObject({ code: 'INVALID_ARGS' })
    await expect(manager.act({ pageId: opened.pageId, action: 'press' })).rejects.toMatchObject({ code: 'INVALID_ARGS' })
    await manager.closeAll()

    const failingDriver = {
      launch: async () => {
        throw new Error('synthetic launch failure')
      },
    }
    const brokenDir = await makeTempDir('omni-browser-fail-')
    cleanups.push(() => cleanupDir(brokenDir))
    const broken = new BrowserManager({ dataDir: brokenDir, driver: failingDriver })
    cleanups.push(() => broken.dispose())
    await expect(broken.openPage({ url: `${baseUrl}/form` })).rejects.toMatchObject({ code: 'LAUNCH_FAILED' })
    await broken.dispose()
    await expect(broken.openPage({ url: `${baseUrl}/form` })).rejects.toMatchObject({ code: 'DISPOSED' })
  })
})

describe.skipIf(!realBrowser)('core-browser tools', () => {
  it('registers five tools and runs open/snapshot/act/screenshot/close with output spill', async () => {
    const { dir, manager } = await newManager()
    const tmpDir = path.join(dir, 'spill')
    const tools = createBrowserTools({ manager, spillOptions: { tmpDir, maxBytes: 10_000, maxLines: 200 } })
    expect(tools.map((tool) => tool.name)).toEqual([
      'browser_open',
      'browser_snapshot',
      'browser_act',
      'browser_screenshot',
      'browser_close',
    ])
    const ctx = { tool: { callId: 'call-1', name: 'test' }, agent: { session: { id: 's1' } } }
    const openTool = tools.find((tool) => tool.name === 'browser_open')!
    const snapshotTool = tools.find((tool) => tool.name === 'browser_snapshot')!
    const actTool = tools.find((tool) => tool.name === 'browser_act')!
    const screenshotTool = tools.find((tool) => tool.name === 'browser_screenshot')!
    const closeTool = tools.find((tool) => tool.name === 'browser_close')!

    const opened = await openTool.execute({ url: `${baseUrl}/form` }, ctx) as any
    expect(opened.status).toBe('ok')
    expect(opened.spilled).toBeUndefined()
    const input = opened.elements.find((el: any) => el.tag === 'input' && el.label === 'Your name')
    const button = opened.elements.find((el: any) => el.tag === 'button' && el.label === 'Say Hello')

    const snap = await snapshotTool.execute({ pageId: opened.pageId, maxChars: 400 }, ctx) as any
    expect(snap.pageId).toBe(opened.pageId)
    expect(snap.text.length).toBeLessThanOrEqual(400)

    await actTool.execute({ pageId: opened.pageId, action: 'fill', ref: input.ref, value: 'Ada' }, ctx)
    const clicked = await actTool.execute({ pageId: opened.pageId, action: 'click', ref: button.ref }, ctx) as any
    expect(clicked.text).toContain('Hello Ada red')

    const shot = await screenshotTool.execute({ pageId: opened.pageId }, ctx) as any
    expect(fs.existsSync(shot.path)).toBe(true)
    const closed = await closeTool.execute({ pageId: opened.pageId }, ctx) as any
    expect(closed.closed).toBe(true)

    // Force spill with a tiny threshold while keeping the same snapshot format.
    const tinyTools = createBrowserTools({ manager, spillOptions: { tmpDir, maxBytes: 300, maxLines: 200 } })
    const tinyOpen = tinyTools.find((tool) => tool.name === 'browser_open')!
    const spilled = await tinyOpen.execute({ url: `${baseUrl}/form` }, ctx) as any
    expect(spilled.spilled).toBe(true)
    expect(spilled.fullOutputPath).toBeTruthy()
    expect(fs.existsSync(spilled.fullOutputPath)).toBe(true)
    expect(fs.readFileSync(spilled.fullOutputPath, 'utf8')).toContain('"pageId"')
    await manager.closeAll()
  })

  it('returns structured NEED_HUMAN results through browser tools', async () => {
    const { manager } = await newManager()
    const tools = createBrowserTools({ manager })
    const openTool = tools.find((tool) => tool.name === 'browser_open')!
    const ctx = { tool: { callId: 'call-2' } }
    const result = await openTool.execute({ url: `${baseUrl}/captcha` }, ctx) as any
    expect(result.status).toBe('NEED_HUMAN')
    expect(result.needHumanReason).toMatch(/CAPTCHA/i)
    await manager.closeAll()
  })
})
