import { describe, expect, it } from 'vitest'
import {
  applyGuardrails,
  classifyCommand,
  classifyCommandDetailed,
  installGlobalGuard,
  isDangerousWindowsDeleteTarget,
} from '../src/plugins/guardrails.js'
import { createMockContext, createMockTools } from './helpers.js'

describe('command classification', () => {
  it.each([
    'git status',
    'git log --oneline -5',
    'ls -la',
    'Get-ChildItem -Force',
    'cat README.md',
    'npm test',
    'pnpm run build',
    'tsc --noEmit',
    'vitest run',
    'echo hello',
    'Write-Output hello',
  ])('treats safe command %s as safe', (command) => {
    expect(classifyCommand(command)).toBe('safe')
  })

  it.each([
    'git push origin main',
    'git commit -m "x"',
    'npm publish',
    'pnpm add left-pad',
    'rm file.txt',
    'del file.txt',
    'Remove-Item foo.txt',
    'curl -X POST https://example.test/api',
    'echo hi > file.txt',
    'node scripts/anything.js',
  ])('requires approval for %s', (command) => {
    expect(classifyCommand(command)).toBe('approval')
  })

  it.each([
    'rm -rf /',
    'rm -rf ~',
    'Remove-Item C:\\ -Recurse -Force',
    'format C:',
    'diskpart',
    'dd if=/dev/zero of=/dev/sda',
    'shutdown -h now',
    'bcdedit /set',
    'reg delete HKLM\\Software\\Test',
    ':(){ :|:& };:',
    'git status && rm -rf /',
  ])('blocks destructive command %s', (command) => {
    expect(classifyCommand(command)).toBe('blocked')
  })

  it('mixed safe+approval is approval and reasons are descriptive', () => {
    const result = classifyCommandDetailed('git status && npm install')
    expect(result.level).toBe('approval')
    expect(result.rule).toContain('package')
    expect(classifyCommandDetailed('').level).toBe('approval')
  })
})

describe('destructive recursive delete targeting', () => {
  it.each([
    // Drive roots
    'Remove-Item -Recurse -Force C:\\',
    'Remove-Item -Recurse -Force C:\\*',
    'Remove-Item -Recurse -Force E:\\',
    'Remove-Item -Recurse -Force -Path "C:\\*"',
    // System critical directories
    'Remove-Item -Recurse -Force C:\\Windows',
    'Remove-Item -Recurse -Force C:\\Windows\\System32',
    'Remove-Item -Recurse -Force "C:\\Program Files"',
    'Remove-Item -Recurse -Force "C:\\Program Files\\Common Files"',
    'Remove-Item -Recurse -Force C:\\ProgramData',
    // User roots / user profile root itself
    'Remove-Item -Recurse -Force C:\\Users',
    'Remove-Item -Recurse -Force C:\\Users\\*',
    'Remove-Item -Recurse -Force C:\\Users\\alice',
    'Remove-Item -Recurse -Force $HOME',
    'Remove-Item -Recurse -Force $env:USERPROFILE',
    'Remove-Item -Recurse -Force "${env:USERPROFILE}"',
    // cmd.exe equivalents
    'rd /s /q C:\\',
    'rd /s /q C:\\Windows',
    'rmdir /s /q "C:\\Program Files"',
    'del /s /q C:\\Users',
    // Unix recursive deletes on root/system/user roots
    'rm -rf /',
    'rm -rf /*',
    'rm -rf ~',
    'rm -rf ~/',
    'rm -rf ~/*',
    'rm -rf /home',
    'rm -rf /home/alice',
    'rm -rf /Users',
    'rm -rf /Users/alice',
    'rm -rf /root',
    'rm -rf /etc/',
    'rm -rf /usr',
  ])('blocks destructive recursive delete %s', (command) => {
    const result = classifyCommandDetailed(command)
    expect(result.level).toBe('blocked')
    expect(result.reason).toBeTruthy()
  })

  it.each([
    // Workspace / ordinary subdirectories must need approval, never be blocked.
    'Remove-Item -Recurse -Force D:\\workspace\\demo-app\\tmp',
    'Remove-Item -Recurse -Force D:\\workspace\\demo-app\\tmp\\*',
    'Remove-Item -Recurse -Force .\\dist',
    'Remove-Item -Recurse -Force ./build',
    'Remove-Item -Recurse -Force -Path "D:\\workspace\\demo-app\\tmp"',
    'remove-item -recurse -force d:\\workspace\\demo-app\\tmp',
    'Remove-Item -LiteralPath "C:\\Users\\alice\\projects\\demo\\tmp" -Recurse -Force',
    'Remove-Item -Recurse -Force C:\\Temp',
    'rd /s /q D:\\workspace\\demo-app\\tmp',
    'rmdir /s /q .\\build',
    'rm -rf ./tmp',
    'rm -rf ./tmp/',
    'rm -rf tmp',
    'rm -rf ./dist',
    'rm -rf node_modules',
    'rm -rf /tmp/omni-test',
  ])('classifies workspace/subdirectory delete %s as approval', (command) => {
    const result = classifyCommandDetailed(command)
    expect(result.level).toBe('approval')
    expect(result.rule).not.toBe('powershell-destructive-remove')
    expect(result.rule).not.toBe('windows-delete-system-drive')
    expect(result.rule).not.toBe('unix-recursive-delete-root')
  })

  it('exposes target helper boundaries directly', () => {
    expect(isDangerousWindowsDeleteTarget('C:\\')).toBe(true)
    expect(isDangerousWindowsDeleteTarget('C:\\*')).toBe(true)
    expect(isDangerousWindowsDeleteTarget('C:\\Windows')).toBe(true)
    expect(isDangerousWindowsDeleteTarget('C:\\Windows\\System32')).toBe(true)
    expect(isDangerousWindowsDeleteTarget('C:\\Users')).toBe(true)
    expect(isDangerousWindowsDeleteTarget('C:\\Users\\*')).toBe(true)
    expect(isDangerousWindowsDeleteTarget('$HOME')).toBe(true)
    expect(isDangerousWindowsDeleteTarget('$env:USERPROFILE')).toBe(true)
    expect(isDangerousWindowsDeleteTarget('D:\\workspace\\demo-app\\tmp')).toBe(false)
    expect(isDangerousWindowsDeleteTarget('.\\dist')).toBe(false)
    expect(isDangerousWindowsDeleteTarget('C:\\Users\\alice\\project\\tmp')).toBe(false)
  })
})

describe('global tool guard', () => {
  it('denies blocked shell commands and allows safe/approval ones', () => {
    const tools = createMockTools()
    const dispose = installGlobalGuard(tools)!
    const guard = tools.guards[0]
    expect(guard({ name: 'run_silent_command', arguments: { command: 'echo ok' } })).toBeUndefined()
    expect(guard({ name: 'run_silent_command', arguments: { command: 'git push' } })).toBeUndefined()
    const denial = guard({ name: 'bash', arguments: { command: 'rm -rf /' } }) as { reason: string }
    expect(denial.reason).toContain('Blocked by omni-agent guardrails')
    expect(guard({ name: 'read_file', arguments: { path: 'x' } })).toBeUndefined()
    dispose()
    expect(tools.guards).toHaveLength(0)
  })

  it('applyGuardrails installs guard in current context and via inject', () => {
    const tools = createMockTools()
    const ctx = createMockContext({ tools })
    applyGuardrails(ctx, { enabled: true })
    expect(tools.guards).toHaveLength(1)

    let injected = false
    const deferred = { ...createMockContext(), tools: undefined } as any
    delete deferred.tools
    deferred.services.delete('tools')
    deferred.get = (name: string) => name === 'tools' ? undefined : deferred.services.get(name)
    deferred.inject = (_names: string[], callback: (scope: any) => any) => {
      injected = true
      callback({ ...deferred, tools })
    }
    applyGuardrails(deferred, { enabled: true })
    expect(injected).toBe(true)
  })

  it('supports extraSafePatterns without ever bypassing blocked rules or tolerating unsafe siblings', () => {
    const extra = ['^python\\b', '^mvn\\b', '^npm\\s+run\\s+dev\\b', '[invalid-regex']
    expect(classifyCommand('python script.py')).toBe('approval')
    expect(classifyCommand('python script.py', extra)).toBe('safe')
    expect(classifyCommand('mvn test -DskipTests=false', extra)).toBe('safe')
    expect(classifyCommand('echo hi && npm run dev', extra)).toBe('safe')
    expect(classifyCommandDetailed('python script.py', extra).rule).toBe('extra-safe-allowlist')
    expect(classifyCommand('python script.py && rm -rf /', extra)).toBe('blocked')
    expect(classifyCommand('python script.py && git push origin main', extra)).toBe('approval')
  })
})
