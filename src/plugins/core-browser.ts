import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { spillIfNeeded, type SpillOptions } from '../shared/output-spill.js'
import { makeTool, type ToolDefinitionLike } from '../shared/tool.js'

export type BrowserAction = 'click' | 'fill' | 'press' | 'select' | 'scroll' | 'wait'
export type BrowserWaitUntil = 'load' | 'domcontentloaded' | 'networkidle'

export class BrowserError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'BrowserError'
    this.code = code
  }
}

export interface BrowserPageLike {
  goto(url: string, options?: { timeout?: number; waitUntil?: BrowserWaitUntil }): Promise<{ status(): number | null } | null>
  title(): Promise<string>
  url(): string
  content(): Promise<string>
  evaluate<R, A = undefined>(fn: (arg: A) => R | Promise<R>, arg?: A): Promise<R>
  screenshot(options: { path: string; fullPage: boolean; type?: 'png' }): Promise<Buffer | void>
  click(selector: string, options?: { timeout?: number }): Promise<void>
  fill(selector: string, value: string, options?: { timeout?: number }): Promise<void>
  press(selector: string, key: string, options?: { timeout?: number }): Promise<void>
  keyboardPress?(key: string): Promise<void>
  selectOption(selector: string, value: string, options?: { timeout?: number }): Promise<unknown>
  bringToFront?(): Promise<void>
  close(): Promise<void>
}

export interface BrowserSessionLike {
  newPage(): Promise<BrowserPageLike>
  close(): Promise<void>
}

export interface BrowserLaunchOptions {
  headless: boolean
  executablePath?: string
  downloadsPath?: string
}

export interface BrowserDriver {
  launch(options: BrowserLaunchOptions): Promise<BrowserSessionLike>
}

export interface BrowserManagerOptions {
  dataDir?: string
  sandboxDir?: string
  headless?: boolean
  idleTimeoutMs?: number
  maxPages?: number
  navigationTimeoutMs?: number
  actionTimeoutMs?: number
  snapshotMaxChars?: number
  executablePath?: string
  driver?: BrowserDriver
  onEvent?: (event: { type: string; [key: string]: unknown }) => void
}

export interface SnapshotElement {
  ref: string
  tag: string
  role: string
  label: string
  description: string
}

export interface HumanDetection {
  kind: 'captcha' | 'payment' | 'login'
  reason: string
}

export interface BrowserSnapshot {
  pageId: string
  url: string
  title: string
  text: string
  elements: SnapshotElement[]
  needHumanReason?: string
  humanKind?: HumanDetection['kind']
}

export interface BrowserOpenResult extends BrowserSnapshot {
  status: 'ok' | 'NEED_HUMAN'
  httpStatus: number
}

export interface BrowserActResult extends Partial<BrowserSnapshot> {
  status: 'ok' | 'NEED_HUMAN'
  pageId: string
  executed: boolean
  action?: BrowserAction
  currentUrl?: string
  reason?: string
  humanKind?: HumanDetection['kind']
}

export interface BrowserScreenshotResult {
  pageId: string
  path: string
  bytes: number
  fullPage: boolean
  url: string
}

export interface BrowserState {
  open: boolean
  pageCount: number
  pageIds: string[]
  sandboxDir: string
  idleTimeoutMs: number
}

interface ResolvedBrowserOptions {
  dataDir: string
  sandboxDir: string
  headless: boolean
  idleTimeoutMs: number
  maxPages: number
  navigationTimeoutMs: number
  actionTimeoutMs: number
  snapshotMaxChars: number
  executablePath?: string
  driver: BrowserDriver
  onEvent?: (event: { type: string; [key: string]: unknown }) => void
}

interface PageState {
  id: string
  page: BrowserPageLike
  lastUsed: number
}

const DEFAULT_IDLE_MS = 10 * 60 * 1000
const DEFAULT_NAVIGATION_TIMEOUT_MS = 20_000
const DEFAULT_ACTION_TIMEOUT_MS = 10_000
const DEFAULT_SNAPSHOT_MAX_CHARS = 6_000
const REF_PATTERN = /^e[1-9]\d*$/

function resolveOptions(options: BrowserManagerOptions): ResolvedBrowserOptions {
  const dataDir = path.resolve(options.dataDir ?? path.join(process.cwd(), '.dsh-omni'))
  const sandboxDir = path.resolve(options.sandboxDir ?? path.join(dataDir, 'browser_sandbox'))
  const idle = options.idleTimeoutMs
  const maxPages = options.maxPages
  const maxChars = options.snapshotMaxChars
  return {
    dataDir,
    sandboxDir,
    headless: options.headless ?? true,
    idleTimeoutMs: typeof idle === 'number' && Number.isFinite(idle) && idle > 0 ? Math.max(20, Math.floor(idle)) : DEFAULT_IDLE_MS,
    maxPages: typeof maxPages === 'number' && Number.isFinite(maxPages) ? Math.max(1, Math.floor(maxPages)) : 5,
    navigationTimeoutMs: options.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS,
    actionTimeoutMs: options.actionTimeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS,
    snapshotMaxChars: typeof maxChars === 'number' && Number.isFinite(maxChars) ? Math.max(200, Math.min(30_000, Math.floor(maxChars))) : DEFAULT_SNAPSHOT_MAX_CHARS,
    executablePath: options.executablePath,
    driver: options.driver ?? new PlaywrightBrowserDriver(options.executablePath),
    onEvent: options.onEvent,
  }
}

export function findBrowserExecutable(explicitPath?: string): string | undefined {
  const candidates: string[] = []
  if (explicitPath) candidates.push(explicitPath)
  for (const key of ['OMNI_BROWSER_EXECUTABLE', 'PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH', 'CHROME_PATH']) {
    const value = process.env[key]
    if (value) candidates.push(value)
  }
  if (process.platform === 'win32') {
    const programFiles = process.env.PROGRAMFILES ?? 'C:\\Program Files'
    const programFilesX86 = process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)'
    const localAppData = process.env.LOCALAPPDATA ?? ''
    candidates.push(
      `${programFiles}\\Google\\Chrome\\Application\\chrome.exe`,
      `${programFilesX86}\\Google\\Chrome\\Application\\chrome.exe`,
      `${programFilesX86}\\Microsoft\\Edge\\Application\\msedge.exe`,
      `${programFiles}\\Microsoft\\Edge\\Application\\msedge.exe`,
    )
    if (localAppData) {
      candidates.push(
        `${localAppData}\\Google\\Chrome\\Application\\chrome.exe`,
        `${localAppData}\\Microsoft\\Edge\\Application\\msedge.exe`,
        `${localAppData}\\Chromium\\Application\\chrome.exe`,
        `${localAppData}\\ms-playwright\\chromium-1259\\chrome-win64\\chrome.exe`,
      )
    }
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    )
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge',
      '/snap/bin/chromium',
    )
  }
  for (const candidate of candidates) {
    try {
      if (candidate && fs.statSync(candidate).isFile()) return candidate
    } catch {
      // Try next candidate.
    }
  }
  return undefined
}

/** Real Playwright driver: headless local Chromium with a fresh isolated context. */
export class PlaywrightBrowserDriver implements BrowserDriver {
  constructor(private readonly configuredExecutable?: string) {}

  async launch(options: BrowserLaunchOptions): Promise<BrowserSessionLike> {
    const executablePath = findBrowserExecutable(this.configuredExecutable ?? options.executablePath)
    if (!executablePath) {
      throw new BrowserError('BROWSER_NOT_FOUND', 'No Chrome/Chromium/Edge executable found. Set OMNI_BROWSER_EXECUTABLE or browser.executablePath.')
    }
    let playwright: any
    try {
      playwright = await import('playwright-core')
    } catch (error: any) {
      throw new BrowserError('DRIVER_MISSING', `playwright-core could not be loaded: ${error?.message ?? String(error)}`)
    }
    let browser: any
    try {
      browser = await playwright.chromium.launch({
        headless: options.headless,
        executablePath,
        args: ['--disable-background-networking', '--disable-component-update', '--no-first-run'],
      })
    } catch (error: any) {
      throw new BrowserError('LAUNCH_FAILED', `Browser launch failed: ${error?.message ?? String(error)}`)
    }
    let context: any
    try {
      context = await browser.newContext({ acceptDownloads: true, viewport: { width: 1280, height: 800 } })
    } catch (error: any) {
      await browser.close().catch(() => undefined)
      throw new BrowserError('LAUNCH_FAILED', `Browser context creation failed: ${error?.message ?? String(error)}`)
    }
    const downloadsPath = options.downloadsPath
    return {
      async newPage(): Promise<BrowserPageLike> {
        const page = await context.newPage()
        if (downloadsPath) {
          page.on('download', async (download: any) => {
            try {
              await fsp.mkdir(downloadsPath, { recursive: true })
              const base = String(download.suggestedFilename?.() ?? `download-${Date.now()}`)
                .replace(/[^A-Za-z0-9._-]/g, '_')
                .slice(0, 120) || `download-${Date.now()}`
              await download.saveAs(path.join(downloadsPath, `${Date.now()}-${base}`))
            } catch {
              // Download persistence is best-effort; page behavior stays intact.
            }
          })
        }
        return {
          async goto(url, opts) {
            const response = await page.goto(url, { timeout: opts?.timeout, waitUntil: opts?.waitUntil })
            return response ? { status: () => response.status() } : null
          },
          title: () => page.title(),
          url: () => page.url(),
          content: () => page.content(),
          evaluate: (fn, arg) => page.evaluate(fn, arg),
          async screenshot(opts) {
            return await page.screenshot({ path: opts.path, fullPage: opts.fullPage, type: opts.type ?? 'png' })
          },
          click: (selector, opts) => page.click(selector, opts),
          fill: (selector, value, opts) => page.fill(selector, value, opts),
          press: (selector, key, opts) => page.press(selector, key, opts),
          keyboardPress: (key) => page.keyboard.press(key),
          selectOption: (selector, value, opts) => page.selectOption(selector, value, opts),
          bringToFront: () => page.bringToFront(),
          close: () => page.close(),
        }
      },
      async close() {
        await context.close().catch(() => undefined)
        await browser.close().catch(() => undefined)
      },
    }
  }
}

export function detectHumanIntervention(input: { url: string; title: string; html: string; text?: string }): HumanDetection | null {
  const url = input.url ?? ''
  const title = input.title ?? ''
  const html = input.html ?? ''

  if (/(?:g-recaptcha|h-captcha|cf-turnstile|recaptcha|hcaptcha|turnstile|captcha|geetest|验证码|人机验证|滑块验证|安全验证)/i.test(`${url}\n${title}\n${html}`)) {
    return { kind: 'captcha', reason: 'CAPTCHA or human-verification challenge detected; human action is required' }
  }

  const paymentMarker = /(\bcheckout\b|\bpayment\b|confirm[-_ ]?payment|pay[-_ ]?now|收银台|确认支付|立即支付|去支付|付款)/i
  const visiblePayment = html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
  if (paymentMarker.test(url) || paymentMarker.test(title) || paymentMarker.test(visiblePayment)) {
    return { kind: 'payment', reason: 'Payment or checkout confirmation detected; human approval is required' }
  }

  if (/(?:\/login\b|\/signin\b|\/sign-in\b|\/auth\/login\b)/i.test(url) || /(登录|sign\s*in|log\s*in)/i.test(title)) {
    return { kind: 'login', reason: 'Login page detected; human credentials are required' }
  }
  if (/<input\b[^>]*\btype\s*=\s*["']?password\b/i.test(html)) {
    return { kind: 'login', reason: 'Password field detected; human credentials are required' }
  }
  return null
}

export class BrowserManager {
  readonly options: ResolvedBrowserOptions
  private session: BrowserSessionLike | null = null
  private launching: Promise<BrowserSessionLike> | null = null
  private pages = new Map<string, PageState>()
  private nextPageNumber = 1
  private nextScreenshotNumber = 1
  private lastActivity = 0
  private idleTimer: NodeJS.Timeout | null = null
  private activeOps = 0
  private disposed = false

  constructor(options: BrowserManagerOptions = {}) {
    this.options = resolveOptions(options)
  }

  private assertUsable(): void {
    if (this.disposed) throw new BrowserError('DISPOSED', 'Browser manager has been disposed')
  }

  private async ensureDirs(): Promise<void> {
    await Promise.all([
      fsp.mkdir(this.options.sandboxDir, { recursive: true }),
      fsp.mkdir(path.join(this.options.sandboxDir, 'screenshots'), { recursive: true }),
      fsp.mkdir(path.join(this.options.sandboxDir, 'uploads'), { recursive: true }),
      fsp.mkdir(path.join(this.options.sandboxDir, 'downloads'), { recursive: true }),
    ])
  }

  private async ensureSession(): Promise<BrowserSessionLike> {
    if (this.session) return this.session
    if (this.launching) return await this.launching
    await this.ensureDirs()
    this.launching = (async () => {
      const executablePath = findBrowserExecutable(this.options.executablePath)
      if (!executablePath) {
        throw new BrowserError('BROWSER_NOT_FOUND', 'No Chrome/Chromium/Edge executable found. Set OMNI_BROWSER_EXECUTABLE or browser.executablePath.')
      }
      try {
        const session = await this.options.driver.launch({
          headless: this.options.headless,
          executablePath,
          downloadsPath: path.join(this.options.sandboxDir, 'downloads'),
        })
        this.session = session
        return session
      } catch (error: any) {
        if (error instanceof BrowserError) throw error
        throw new BrowserError('LAUNCH_FAILED', `Browser launch failed: ${error?.message ?? String(error)}`)
      } finally {
        this.launching = null
      }
    })()
    return await this.launching
  }

  private touch(): void {
    this.lastActivity = Date.now()
    if (this.activeOps > 0 || !this.session) return
    this.armIdleTimer()
  }

  private armIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = null
    if (!this.session || this.disposed) return
    const elapsed = this.lastActivity === 0 ? 0 : Date.now() - this.lastActivity
    const delay = Math.max(1, this.options.idleTimeoutMs - elapsed)
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      if (this.activeOps > 0) {
        this.armIdleTimer()
        return
      }
      void this.closeForIdle()
    }, delay)
    this.idleTimer.unref?.()
  }

  private async closeForIdle(): Promise<void> {
    try {
      const closed = await this.closeAll()
      this.options.onEvent?.({ type: 'idle-closed', pagesClosed: closed.pagesClosed })
    } catch {
      // Idle cleanup is best-effort and must not create unhandled rejections.
    }
  }

  private beginOp(): void {
    this.activeOps++
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private endOp(): void {
    this.activeOps = Math.max(0, this.activeOps - 1)
    this.touch()
  }

  private async withOp<T>(fn: () => Promise<T>): Promise<T> {
    this.assertUsable()
    this.beginOp()
    try {
      return await fn()
    } finally {
      this.endOp()
    }
  }

  private getPageState(pageId: string): PageState {
    const state = this.pages.get(pageId)
    if (!state) throw new BrowserError('PAGE_NOT_FOUND', `Page ${pageId} does not exist or was closed`)
    return state
  }

  private async buildSnapshot(state: PageState, maxCharsInput?: number): Promise<BrowserSnapshot> {
    const page = state.page
    const maxChars = typeof maxCharsInput === 'number' && Number.isFinite(maxCharsInput)
      ? Math.max(200, Math.min(30_000, Math.floor(maxCharsInput)))
      : this.options.snapshotMaxChars
    const [title, url, html] = await Promise.all([page.title(), Promise.resolve(page.url()), page.content()])
    const raw = await page.evaluate(collectPageSnapshot)
    const detection = detectHumanIntervention({ url, title, html, text: raw.text })

    const elements: SnapshotElement[] = []
    for (const item of raw.elements.slice(0, 60)) {
      const ref = String(item.ref)
      const tag = String(item.tag || 'element').toLowerCase()
      const type = item.type ? String(item.type).toLowerCase() : ''
      const role = tag === 'input' && type ? `input:${type}` : (item.role ? String(item.role) : tag)
      const label = String(item.label ?? '').replace(/\s+/g, ' ').trim().slice(0, 100)
      const typePart = tag === 'input' && type ? `[type="${type}"]` : ''
      const labelPart = label ? ` "${label.replace(/"/g, '\\"')}"` : ''
      const disabledPart = item.disabled ? ' (disabled)' : ''
      elements.push({ ref, tag, role, label, description: `[${ref}] ${tag}${typePart}${labelPart}${disabledPart}` })
    }

    const baseLine = `URL: ${url}\nTitle: ${title}`
    const humanLine = detection ? `\nHuman check: ${detection.reason}` : ''
    const elementsTitle = '\nInteractive elements:\n'
    const textTitle = '\nPage text:\n'
    const fixedLen = baseLine.length + humanLine.length + elementsTitle.length + textTitle.length + 2
    const elementsBudget = Math.max(120, Math.floor(maxChars * 0.55))
    const elementLines: string[] = []
    let elementsLen = 0
    let omitted = 0
    for (let i = 0; i < elements.length; i++) {
      const line = elements[i].description.slice(0, 180)
      const addition = (elementLines.length > 0 ? 1 : 0) + line.length
      if (elementsLen + addition > elementsBudget || elementLines.length >= 40) {
        omitted = elements.length - i
        break
      }
      elementLines.push(line)
      elementsLen += addition
    }
    if (omitted > 0) {
      elementLines.push(`... ${omitted} more interactive elements`)
      elementsLen += `... ${omitted} more interactive elements`.length + 1
    }
    if (elementLines.length === 0) {
      elementLines.push('(none)')
      elementsLen += 6
    }
    const head = `${baseLine}${humanLine}${elementsTitle}${elementLines.join('\n')}${textTitle}`
    const textBudget = Math.max(0, maxChars - head.length - 1)
    let text = raw.text
    if (text.length > textBudget) text = textBudget > 1 ? `${text.slice(0, textBudget - 1)}…` : ''
    return {
      pageId: state.id,
      url,
      title,
      text,
      elements,
      ...(detection ? { needHumanReason: detection.reason, humanKind: detection.kind } : {}),
    }
  }

  private async detectOnPage(state: PageState): Promise<HumanDetection | null> {
    const page = state.page
    const [title, html] = await Promise.all([page.title(), page.content()])
    return detectHumanIntervention({ url: page.url(), title, html })
  }

  async openPage(input: { url: string; waitUntil?: BrowserWaitUntil; timeoutMs?: number }): Promise<BrowserOpenResult> {
    let parsed: URL
    try {
      parsed = new URL(input.url)
    } catch {
      throw new BrowserError('INVALID_URL', `Invalid URL: ${input.url}`)
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new BrowserError('INVALID_URL', `Only http:// and https:// URLs are allowed, got ${parsed.protocol}`)
    }
    return await this.withOp(async () => {
      const session = await this.ensureSession()
      const currentCount = this.pages.size
      if (currentCount >= this.options.maxPages) {
        const lru = [...this.pages.values()].sort((a, b) => a.lastUsed - b.lastUsed)[0]
        if (lru) await this.closePageInternal(lru.id, true)
      }
      let page: BrowserPageLike
      try {
        page = await session.newPage()
      } catch (error: any) {
        throw new BrowserError('NEW_PAGE_FAILED', `Could not open a browser page: ${error?.message ?? String(error)}`)
      }
      const pageId = `p${this.nextPageNumber++}`
      const state: PageState = { id: pageId, page, lastUsed: Date.now() }
      let httpStatus = 0
      try {
        const response = await page.goto(parsed.href, {
          timeout: input.timeoutMs ?? this.options.navigationTimeoutMs,
          waitUntil: input.waitUntil ?? 'load',
        })
        httpStatus = response?.status() ?? 0
      } catch (error: any) {
        await page.close().catch(() => undefined)
        throw new BrowserError('NAVIGATION_FAILED', `Navigation to ${parsed.href} failed: ${error?.message ?? String(error)}`)
      }
      state.lastUsed = Date.now()
      this.pages.set(pageId, state)
      const snap = await this.buildSnapshot(state)
      state.lastUsed = Date.now()
      return {
        ...snap,
        status: snap.needHumanReason ? 'NEED_HUMAN' : 'ok',
        httpStatus,
      }
    })
  }

  async snapshot(pageId: string, maxChars?: number): Promise<BrowserSnapshot & { status: 'ok' | 'NEED_HUMAN' }> {
    return await this.withOp(async () => {
      const state = this.getPageState(pageId)
      const snap = await this.buildSnapshot(state, maxChars)
      state.lastUsed = Date.now()
      return { ...snap, status: snap.needHumanReason ? 'NEED_HUMAN' : 'ok' }
    })
  }

  private async performAction(state: PageState, input: { action: BrowserAction; ref?: string; value?: string; key?: string; deltaY?: number; ms?: number }): Promise<void> {
    const { page } = state
    const timeout = this.options.actionTimeoutMs
    const requireRef = (): string => {
      const ref = input.ref
      if (!ref) throw new BrowserError('INVALID_ARGS', `Action ${input.action} requires ref`)
      if (!REF_PATTERN.test(ref)) throw new BrowserError('INVALID_REF', `Invalid element ref: ${ref}`)
      return `[data-dsh-ref="${ref}"]`
    }
    const ensureRefExists = async (selector: string): Promise<void> => {
      const exists = await page.evaluate((sel: string) => Boolean(document.querySelector(sel)), selector)
      if (!exists) throw new BrowserError('INVALID_REF', `Element ${input.ref} is not present in the latest page state; take a fresh snapshot`)
    }
    await page.bringToFront?.().catch(() => undefined)
    switch (input.action) {
      case 'click': {
        const selector = requireRef()
        await ensureRefExists(selector)
        await page.click(selector, { timeout })
        break
      }
      case 'fill': {
        const selector = requireRef()
        await ensureRefExists(selector)
        if (typeof input.value !== 'string') throw new BrowserError('INVALID_ARGS', 'fill requires a string value')
        await page.fill(selector, input.value, { timeout })
        break
      }
      case 'press': {
        if (!input.key || typeof input.key !== 'string') throw new BrowserError('INVALID_ARGS', 'press requires key')
        if (input.ref) {
          const selector = requireRef()
          await ensureRefExists(selector)
          await page.press(selector, input.key, { timeout })
        } else if (page.keyboardPress) {
          await page.keyboardPress(input.key)
        } else {
          await page.press('body', input.key, { timeout })
        }
        break
      }
      case 'select': {
        const selector = requireRef()
        await ensureRefExists(selector)
        if (input.value === undefined) throw new BrowserError('INVALID_ARGS', 'select requires value')
        await page.selectOption(selector, String(input.value), { timeout })
        break
      }
      case 'scroll': {
        const deltaY = typeof input.deltaY === 'number' && Number.isFinite(input.deltaY) ? input.deltaY : 600
        await page.evaluate((dy: number) => new Promise<void>((resolve) => {
          window.scrollBy(0, dy)
          // Let the browser apply the scroll and dispatch its scroll event
          // before the post-action snapshot reads updated page text.
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        }), Math.max(-20_000, Math.min(20_000, deltaY)))
        break
      }
      case 'wait': {
        const ms = typeof input.ms === 'number' && Number.isFinite(input.ms) ? Math.max(0, Math.min(30_000, Math.floor(input.ms))) : 500
        await new Promise((resolve) => setTimeout(resolve, ms))
        break
      }
      default:
        throw new BrowserError('INVALID_ACTION', `Unsupported browser action: ${String((input as any).action)}`)
    }
  }

  async act(input: {
    pageId: string
    action: BrowserAction
    ref?: string
    value?: string
    key?: string
    deltaY?: number
    ms?: number
    maxChars?: number
  }): Promise<BrowserActResult> {
    const allowed: BrowserAction[] = ['click', 'fill', 'press', 'select', 'scroll', 'wait']
    if (!allowed.includes(input.action)) throw new BrowserError('INVALID_ACTION', `Unsupported browser action: ${String(input.action)}`)
    return await this.withOp(async () => {
      const state = this.getPageState(input.pageId)
      // Pre-action human check: never execute an action on a CAPTCHA/payment/login page.
      const before = await this.detectOnPage(state)
      if (before) {
        state.lastUsed = Date.now()
        this.options.onEvent?.({ type: 'human-required', pageId: state.id, kind: before.kind, stage: 'before-action' })
        return {
          status: 'NEED_HUMAN',
          pageId: state.id,
          executed: false,
          currentUrl: state.page.url(),
          reason: before.reason,
          humanKind: before.kind,
        }
      }
      try {
        await this.performAction(state, input)
      } catch (error: any) {
        if (error instanceof BrowserError) throw error
        throw new BrowserError('ACTION_FAILED', `Action ${input.action} failed: ${error?.message ?? String(error)}`)
      }
      state.lastUsed = Date.now()
      const snap = await this.buildSnapshot(state, input.maxChars)
      state.lastUsed = Date.now()
      if (snap.needHumanReason) {
        const kind = (snap.humanKind ?? 'captcha') as HumanDetection['kind']
        this.options.onEvent?.({ type: 'human-required', pageId: state.id, kind, stage: 'after-action' })
        return {
          ...snap,
          status: 'NEED_HUMAN',
          executed: true,
          action: input.action,
          currentUrl: snap.url,
          reason: snap.needHumanReason,
        }
      }
      return {
        ...snap,
        status: 'ok',
        executed: true,
        action: input.action,
        currentUrl: snap.url,
      }
    })
  }

  async screenshot(pageId: string, fullPage = false): Promise<BrowserScreenshotResult> {
    return await this.withOp(async () => {
      const state = this.getPageState(pageId)
      const shotDir = path.join(this.options.sandboxDir, 'screenshots')
      await fsp.mkdir(shotDir, { recursive: true })
      const safeId = pageId.replace(/[^A-Za-z0-9_-]/g, '_')
      const filename = `screenshot-${Date.now()}-${safeId}-${this.nextScreenshotNumber++}.png`
      const filePath = path.join(shotDir, filename)
      try {
        const data = await state.page.screenshot({ path: filePath, fullPage, type: 'png' })
        if (data && Buffer.isBuffer(data) && !fs.existsSync(filePath)) await fsp.writeFile(filePath, data)
      } catch (error: any) {
        throw new BrowserError('SCREENSHOT_FAILED', `Screenshot failed: ${error?.message ?? String(error)}`)
      }
      const stat = await fsp.stat(filePath)
      state.lastUsed = Date.now()
      return { pageId: state.id, path: filePath, bytes: stat.size, fullPage, url: state.page.url() }
    })
  }

  private async closePageInternal(pageId: string, keepSession = false): Promise<boolean> {
    const state = this.pages.get(pageId)
    if (!state) return false
    this.pages.delete(pageId)
    await state.page.close().catch(() => undefined)
    if (this.pages.size === 0 && this.session && !keepSession) {
      const session = this.session
      this.session = null
      await session.close().catch(() => undefined)
      if (this.idleTimer) {
        clearTimeout(this.idleTimer)
        this.idleTimer = null
      }
    }
    return true
  }

  async close(pageId?: string): Promise<{ closed: boolean; pageId?: string; pagesClosed: number; remainingPages: number }> {
    if (this.disposed) return { closed: false, pagesClosed: 0, remainingPages: 0 }
    return await this.withOp(async () => {
      if (pageId) {
        const existed = this.pages.has(pageId)
        if (existed) await this.closePageInternal(pageId)
        return { closed: existed, pageId, pagesClosed: existed ? 1 : 0, remainingPages: this.pages.size }
      }
      return await this.closeAllUnsafe()
    })
  }

  private async closeAllUnsafe(): Promise<{ closed: boolean; pagesClosed: number; remainingPages: number }> {
    const count = this.pages.size
    const ids = [...this.pages.keys()]
    for (const id of ids) {
      const state = this.pages.get(id)
      this.pages.delete(id)
      await state?.page.close().catch(() => undefined)
    }
    const session = this.session
    this.session = null
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    if (session) await session.close().catch(() => undefined)
    return { closed: true, pagesClosed: count, remainingPages: 0 }
  }

  async closeAll(): Promise<{ closed: boolean; pagesClosed: number; remainingPages: number }> {
    if (!this.session && this.pages.size === 0) return { closed: false, pagesClosed: 0, remainingPages: 0 }
    return await this.withOp(async () => await this.closeAllUnsafe())
  }

  getState(): BrowserState {
    return {
      open: Boolean(this.session),
      pageCount: this.pages.size,
      pageIds: [...this.pages.keys()],
      sandboxDir: this.options.sandboxDir,
      idleTimeoutMs: this.options.idleTimeoutMs,
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    const session = this.session
    this.session = null
    const states = [...this.pages.values()]
    this.pages.clear()
    for (const state of states) await state.page.close().catch(() => undefined)
    if (session) await session.close().catch(() => undefined)
  }
}

/**
 * This function is serialized into the page by Playwright. It must stay
 * self-contained (no references to module scope).
 */
function collectPageSnapshot(): { text: string; elements: Array<{ ref: string; tag: string; type: string; role: string; label: string; disabled: boolean }> } {
  const win = window as any
  if (!win.__dshOmniRefSeq) win.__dshOmniRefSeq = 1
  const normalize = (value: string | null | undefined): string => String(value ?? '').replace(/\s+/g, ' ').trim()
  const isVisible = (el: Element): boolean => {
    const htmlEl = el as HTMLElement
    if (htmlEl.hidden) return false
    const style = window.getComputedStyle(el)
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false
    const rect = htmlEl.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return false
    return true
  }
  const labelFor = (el: Element): string => {
    const htmlEl = el as HTMLInputElement
    const tag = el.tagName.toLowerCase()
    const aria = normalize(el.getAttribute('aria-label'))
    if (aria) return aria
    if (tag === 'input') {
      const type = (htmlEl.type || 'text').toLowerCase()
      if (['submit', 'button', 'reset'].includes(type)) return normalize(htmlEl.value) || type
      if (type === 'hidden') return ''
      const placeholder = normalize(htmlEl.getAttribute('placeholder'))
      if (placeholder) return placeholder
      const id = el.getAttribute('id')
      if (id) {
        const label = document.querySelector(`label[for="${CSS.escape(id)}"]`)
        if (label && normalize(label.textContent)) return normalize(label.textContent)
      }
      const parentLabel = el.closest('label')
      if (parentLabel && normalize(parentLabel.textContent)) return normalize(parentLabel.textContent)
      return normalize(el.getAttribute('name')) || normalize(el.getAttribute('title')) || type
    }
    if (tag === 'select' || tag === 'textarea') {
      const id = el.getAttribute('id')
      if (id) {
        const label = document.querySelector(`label[for="${CSS.escape(id)}"]`)
        if (label && normalize(label.textContent)) return normalize(label.textContent)
      }
      const parentLabel = el.closest('label')
      if (parentLabel && normalize(parentLabel.textContent)) return normalize(parentLabel.textContent)
      return normalize(el.getAttribute('placeholder')) || normalize(el.getAttribute('name')) || normalize(el.getAttribute('aria-label'))
    }
    const text = normalize((el as HTMLElement).innerText || el.textContent)
    if (text) return text
    return normalize(el.getAttribute('title') || el.getAttribute('aria-label') || el.getAttribute('href') || el.getAttribute('name'))
  }
  const selector = 'a,button,input,select,textarea,summary,[role="button"],[role="link"],[contenteditable="true"]'
  const nodes = Array.from(document.querySelectorAll(selector))
  const elements: Array<{ ref: string; tag: string; type: string; role: string; label: string; disabled: boolean }> = []
  for (const el of nodes) {
    if (!isVisible(el)) continue
    const htmlEl = el as HTMLInputElement
    if (el.tagName.toLowerCase() === 'input' && (htmlEl.type || '').toLowerCase() === 'hidden') continue
    let ref = el.getAttribute('data-dsh-ref')
    if (!ref || !/^e[1-9]\d*$/.test(ref)) {
      ref = `e${win.__dshOmniRefSeq++}`
      el.setAttribute('data-dsh-ref', ref)
    }
    const tag = el.tagName.toLowerCase()
    const type = tag === 'input' ? (htmlEl.type || 'text').toLowerCase() : ''
    const role = normalize(el.getAttribute('role')) || (tag === 'input' && type ? `input:${type}` : tag)
    elements.push({
      ref,
      tag,
      type,
      role,
      label: labelFor(el).slice(0, 100),
      disabled: Boolean((htmlEl as any).disabled || el.getAttribute('aria-disabled') === 'true'),
    })
    if (elements.length >= 60) break
  }
  const bodyText = (document.body && (document.body.innerText || document.body.textContent)) || ''
  const text = bodyText
    .replace(/\r/g, '')
    .split('\n')
    .map((line) => line.replace(/[ \t\u00a0]+/g, ' ').trim())
    .filter((line, index, arr) => line !== '' || (index > 0 && arr[index - 1] !== ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return { text, elements }
}

export interface BrowserToolDeps {
  manager: BrowserManager
  spillOptions?: SpillOptions
}

function wrapResultWithSpill<T extends Record<string, unknown>>(result: T, spillOptions?: SpillOptions): Promise<T & { spilled?: boolean; fullOutputPath?: string }> {
  return (async () => {
    const raw = JSON.stringify(result)
    const spill = await spillIfNeeded(raw, spillOptions)
    if (!spill.spilled) return result
    const elements = Array.isArray((result as any).elements) ? (result as any).elements.slice(0, 12) : undefined
    return {
      ...result,
      ...(elements ? { elements } : {}),
      ...(typeof (result as any).text === 'string' ? { text: spill.summary } : { summary: spill.summary }),
      spilled: true,
      fullOutputPath: spill.fullOutputPath,
    } as T & { spilled?: boolean; fullOutputPath?: string }
  })()
}

export function createBrowserTools(deps: BrowserToolDeps): ToolDefinitionLike[] {
  const { manager } = deps

  const browserOpen = makeTool({
    name: 'browser_open',
    description: 'Open an http/https URL in a hidden local browser page and return a compact page snapshot: visible text plus interactive elements with short refs (e1, e2...). Returns NEED_HUMAN with a reason when CAPTCHA, payment confirmation, or a strong login page is detected. The browser is shared and auto-closes after idle timeout.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'http:// or https:// URL to open' },
        waitUntil: { type: 'string', enum: ['load', 'domcontentloaded', 'networkidle'], description: 'Playwright navigation wait condition (default load)' },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 120000, description: 'Navigation timeout in milliseconds' },
      },
      required: ['url'],
      additionalProperties: false,
    },
    outputSchema: { type: 'object', additionalProperties: true },
    execute: async (args: any) => {
      const result = await manager.openPage({ url: String(args.url), waitUntil: args.waitUntil, timeoutMs: args.timeoutMs })
      return await wrapResultWithSpill(result as unknown as Record<string, unknown>, deps.spillOptions)
    },
  })

  const browserSnapshot = makeTool({
    name: 'browser_snapshot',
    description: 'Take a compact snapshot of an open browser page: visible text and interactive elements marked with stable short refs. Truncated to maxChars. Returns NEED_HUMAN if the page requires human verification.',
    parameters: {
      type: 'object',
      properties: {
        pageId: { type: 'string', description: 'Page id returned by browser_open (e.g. p1)' },
        maxChars: { type: 'integer', minimum: 200, maximum: 30000, description: 'Maximum snapshot size in characters (default 6000)' },
      },
      required: ['pageId'],
      additionalProperties: false,
    },
    outputSchema: { type: 'object', additionalProperties: true },
    execute: async (args: any) => {
      const result = await manager.snapshot(String(args.pageId), args.maxChars)
      return await wrapResultWithSpill(result as unknown as Record<string, unknown>, deps.spillOptions)
    },
  })

  const browserAct = makeTool({
    name: 'browser_act',
    description: 'Perform one semantic action on an open browser page using a ref from a snapshot: click, fill, press, select, scroll (deltaY), or wait (ms). Never uses OS mouse/keyboard. Checks for CAPTCHA/payment/login before and after; on detection returns NEED_HUMAN and stops.',
    parameters: {
      type: 'object',
      properties: {
        pageId: { type: 'string' },
        action: { type: 'string', enum: ['click', 'fill', 'press', 'select', 'scroll', 'wait'] },
        ref: { type: 'string', pattern: '^e[1-9][0-9]*$', description: 'Element ref from latest snapshot (required for click/fill/select; optional for press)' },
        value: { type: 'string', description: 'Value for fill/select' },
        key: { type: 'string', description: 'Key for press, e.g. Enter' },
        deltaY: { type: 'number', minimum: -20000, maximum: 20000, description: 'Vertical scroll delta in pixels' },
        ms: { type: 'integer', minimum: 0, maximum: 30000, description: 'Wait milliseconds' },
        maxChars: { type: 'integer', minimum: 200, maximum: 30000, description: 'Max snapshot chars after the action' },
      },
      required: ['pageId', 'action'],
      additionalProperties: false,
    },
    outputSchema: { type: 'object', additionalProperties: true },
    execute: async (args: any) => {
      const result = await manager.act({
        pageId: String(args.pageId),
        action: args.action,
        ref: args.ref,
        value: args.value,
        key: args.key,
        deltaY: args.deltaY,
        ms: args.ms,
        maxChars: args.maxChars,
      })
      return await wrapResultWithSpill(result as unknown as Record<string, unknown>, deps.spillOptions)
    },
  })

  const browserScreenshot = makeTool({
    name: 'browser_screenshot',
    description: 'Save a PNG screenshot of an open browser page under the browser sandbox screenshots directory and return the absolute file path (never inline base64).',
    parameters: {
      type: 'object',
      properties: {
        pageId: { type: 'string' },
        fullPage: { type: 'boolean', description: 'Capture the full scrollable page (default false)' },
      },
      required: ['pageId'],
      additionalProperties: false,
    },
    outputSchema: { type: 'object', additionalProperties: true },
    execute: async (args: any) => {
      return await manager.screenshot(String(args.pageId), Boolean(args.fullPage))
    },
  })

  const browserClose = makeTool({
    name: 'browser_close',
    description: 'Close one browser page by pageId, or close all pages and the browser when pageId is omitted.',
    parameters: {
      type: 'object',
      properties: {
        pageId: { type: 'string', description: 'Optional page id; omit to close all pages and browser' },
      },
      additionalProperties: false,
    },
    outputSchema: { type: 'object', additionalProperties: true },
    execute: async (args: any) => {
      return await manager.close(args.pageId)
    },
  })

  return [browserOpen, browserSnapshot, browserAct, browserScreenshot, browserClose]
}

export interface BrowserPluginRuntime {
  config: { dataDir?: string; workspaceRoot?: string; toolOutput?: { tmpDir?: string; maxBytes?: number; maxLines?: number }; browser?: BrowserManagerOptions }
  registerTools?: (tools: ToolDefinitionLike[]) => void
  addDisposer?: (fn: () => void | Promise<void>) => void
}

export function applyBrowser(ctx: any, runtime: BrowserPluginRuntime): BrowserManager {
  const config = runtime.config
  const dataDir = config.browser?.dataDir ?? config.dataDir ?? path.join(config.workspaceRoot ?? process.cwd(), '.dsh-omni')
  const manager = new BrowserManager({
    ...config.browser,
    dataDir,
    onEvent: (event) => {
      runtime.config && ctx?.emit?.('omni-agent/browser-event', event)
      config.browser?.onEvent?.(event)
    },
  })
  const tools = createBrowserTools({
    manager,
    spillOptions: {
      tmpDir: config.toolOutput?.tmpDir,
      maxBytes: config.toolOutput?.maxBytes,
      maxLines: config.toolOutput?.maxLines,
    },
  })
  runtime.registerTools?.(tools)
  runtime.addDisposer?.(() => manager.dispose())
  return manager
}

// Exported for focused unit tests of the detection rules.
export const __private = { REF_PATTERN, resolveOptions }
