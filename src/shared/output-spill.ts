import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'

export interface SpillOptions {
  /** Byte threshold above which output is spilled. Default 8192. */
  maxBytes?: number
  /** Line threshold above which output is spilled. Default 200. */
  maxLines?: number
  /** Directory for full-output log files. Defaults to the OS temp directory. */
  tmpDir?: string
  /** Number of leading/trailing lines preserved in the summary. Default 40 each. */
  headLines?: number
  tailLines?: number
}

export interface SpillResult {
  spilled: boolean
  /** Original output when not spilled; a bounded head+tail summary when spilled. */
  summary: string
  fullOutputPath?: string
  bytes: number
  lines: number
  omittedLines: number
}

export const DEFAULT_MAX_OUTPUT_BYTES = 8192
export const DEFAULT_MAX_OUTPUT_LINES = 200

function splitLines(raw: string): string[] {
  if (raw.length === 0) return []
  return raw.split(/\r?\n/)
}

/**
 * Preserve small tool output verbatim. Over-limit output is written in full to
 * a spill file and replaced with a compact head + path + tail summary.
 */
export async function spillIfNeeded(raw: string, options: SpillOptions = {}): Promise<SpillResult> {
  const text = String(raw ?? '')
  const maxBytes = Math.max(1, Math.floor(options.maxBytes ?? DEFAULT_MAX_OUTPUT_BYTES))
  const maxLines = Math.max(1, Math.floor(options.maxLines ?? DEFAULT_MAX_OUTPUT_LINES))
  // Keep the default summary compact when callers use a small maxLines budget.
  const defaultSlice = Math.max(1, Math.min(40, Math.floor(maxLines / 2)))
  const headCount = Math.max(0, Math.floor(options.headLines ?? defaultSlice))
  const tailCount = Math.max(0, Math.floor(options.tailLines ?? defaultSlice))
  const bytes = Buffer.byteLength(text, 'utf8')
  const lines = splitLines(text)
  if (bytes <= maxBytes && lines.length <= maxLines) {
    return { spilled: false, summary: text, bytes, lines: lines.length, omittedLines: 0 }
  }

  const tmpDir = path.resolve(options.tmpDir ?? path.join(os.tmpdir(), 'dsh-omni-agent-spill'))
  await fs.mkdir(tmpDir, { recursive: true })
  const filename = `tool-${Date.now()}-${randomBytes(4).toString('hex')}.log`
  const fullOutputPath = path.join(tmpDir, filename)
  await fs.writeFile(fullOutputPath, text, 'utf8')

  const head = lines.slice(0, headCount)
  const tailStart = Math.max(head.length, lines.length - tailCount)
  const tail = tailCount > 0 ? lines.slice(tailStart) : []
  const omittedLines = Math.max(0, lines.length - head.length - tail.length)
  const marker = `... [output truncated: showing ${head.length} head + ${tail.length} tail of ${lines.length} lines (${bytes} bytes); ${omittedLines} lines omitted; full output: ${fullOutputPath}] ...`
  const pieces: string[] = []
  if (head.length > 0) pieces.push(head.join('\n'))
  pieces.push(marker)
  if (tail.length > 0) pieces.push(tail.join('\n'))
  const summary = pieces.join('\n')
  return { spilled: true, summary, fullOutputPath, bytes, lines: lines.length, omittedLines }
}
