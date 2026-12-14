import { spawn, type ChildProcess } from 'node:child_process'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { AI_PROVIDERS } from '../../shared/providers'
import type { ClaudeCodeSignIn, ClaudeCodeStatus } from '../../shared/types'
import type { AiConfig } from '../settings'
import type { AiClient, ChatRequest } from './types'

// Writes notes with Claude Code, installed and signed in on this computer, so they count toward the
// user's own Claude plan instead of being billed through the API. Heard runs the unmodified `claude`
// program in print mode (`claude -p`). Claude Code keeps its own sign-in, which Heard never sees. That
// sign-in ends after a set time whether or not it's used, so Heard can also hold a one-year token from
// `claude setup-token` (as this provider's key) and hand it to the runs it starts.
// Flags and output format: https://code.claude.com/docs/en/cli-reference and .../headless
// Sign-in, tokens and which one wins: https://code.claude.com/docs/en/authentication

const SETUP_URL = 'https://code.claude.com/docs/en/setup'
const NOT_FOUND = `Heard couldn't find Claude Code on this computer. Install it (${SETUP_URL}), then press Sign in under Settings → AI.`
const NOT_SIGNED_IN =
  "Claude Code on this computer isn't signed in, or its sign-in has run out. That sign-in is separate from the Claude desktop app's. In Settings → AI, press Sign in, or add a one-year token."
const TOKEN_REFUSED =
  "Claude Code couldn't use its one-year token. Tokens last a year, so it may have run out. In Settings → AI, press Get a token and paste the new one."
const NOT_A_PLAN =
  'Claude Code is signed in with an API key or a cloud provider, so it would bill that rather than your Claude plan. To use your plan, press Sign in under Settings → AI and choose your Claude account.'
const ANSWER_TIMEOUT_MS = 10 * 60_000
const STATUS_TIMEOUT_MS = 30_000
const TOKEN_CHECK_TIMEOUT_MS = 90_000
/** The variable Claude Code reads a `claude setup-token` token from. It wins over Claude Code's own sign-in. */
const TOKEN_ENV = 'CLAUDE_CODE_OAUTH_TOKEN'
/** What would make Claude Code bill something other than the plan, or refuse to start (see childEnv). */
const NOT_PASSED_ON = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDECODE']
/** Claude Code's whole prompt. The conversation itself goes in the instructions file (see conversationFor). */
const PROMPT = "Write the assistant's next reply to the conversation at the end of your instructions, and nothing else."
/** Model names as Claude Code takes them: aliases such as opus, and full names such as claude-opus-4-6[1m]. */
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]*$/

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/**
 * The folder of each Node version that nvm keeps under `root`, newest first. Every version has its own
 * global packages, so a claude installed with npm under one drops off the PATH when another is in use.
 */
function nodeVersionDirs(root: string): string[] {
  try {
    return readdirSync(root)
      .filter((name) => /^v\d+\.\d+\.\d+$/.test(name))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      .map((name) => join(root, name))
  } catch {
    return []
  }
}

/** Where nvm for Windows keeps its Node versions: beside itself, unless `nvm root` moved them. */
function nvmWindowsRoots(): string[] {
  const { NVM_HOME, APPDATA } = process.env
  const nvmHome = NVM_HOME || (APPDATA ? join(APPDATA, 'nvm') : '')
  if (!nvmHome) return []
  let moved = ''
  try {
    moved = /^root:[ \t]*(.+?)[ \t]*$/m.exec(readFileSync(join(nvmHome, 'settings.txt'), 'utf8'))?.[1] ?? ''
  } catch {
    // No settings file: the versions are beside nvm.
  }
  return moved && moved !== nvmHome ? [moved, nvmHome] : [nvmHome]
}

/**
 * Where `claude` is: first on the PATH, so it's the one a terminal runs (an older install may linger
 * elsewhere), then where its installers put it, since an app opened from the Dock may not get that PATH,
 * then under every Node version nvm has, whichever one is in use: `nvm use` takes the others off the PATH.
 */
function findClaude(): string | null {
  const home = homedir()
  const dirs = (process.env.PATH ?? '')
    .split(delimiter)
    .map((dir) => dir.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean)
  const { LOCALAPPDATA, APPDATA, NVM_DIR } = process.env
  // In each folder the program itself before npm's .cmd wrapper, which only cmd.exe can run.
  const inWindowsDir = (dir: string) => [join(dir, 'claude.exe'), join(dir, 'claude.cmd')]
  const candidates =
    process.platform === 'win32'
      ? [
          ...dirs.flatMap(inWindowsDir),
          join(home, '.local', 'bin', 'claude.exe'),
          ...(LOCALAPPDATA ? [join(LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', 'claude.exe')] : []),
          ...(APPDATA ? [join(APPDATA, 'npm', 'claude.cmd')] : []),
          ...nvmWindowsRoots().flatMap(nodeVersionDirs).flatMap(inWindowsDir)
        ]
      : [
          ...dirs.map((dir) => join(dir, 'claude')),
          join(home, '.local', 'bin', 'claude'),
          join(home, '.claude', 'local', 'claude'),
          '/opt/homebrew/bin/claude',
          '/usr/local/bin/claude',
          ...nodeVersionDirs(join(NVM_DIR || join(home, '.nvm'), 'versions', 'node')).map((dir) => join(dir, 'bin', 'claude'))
        ]
  return candidates.find(isFile) ?? null
}

/**
 * Heard's environment, less what would make Claude Code bill something other than the plan, plus the
 * one-year token when Heard has one.
 */
function childEnv(token: string | null): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(process.env)) {
    // An API key or token here would win over the plan sign-in, and the plan talks to Anthropic itself,
    // not to another base URL. CLAUDECODE marks a Claude Code session (Heard started from one with
    // npm run dev), which Claude Code may refuse to start another inside.
    if (NOT_PASSED_ON.includes(name.toUpperCase())) continue
    env[name] = value
  }
  // In the environment rather than on the command line, where other programs could read it.
  if (token) env[TOKEN_ENV] = token
  // Claude Code attaches any file named after an @ in its prompt. Heard's prompt is a fixed sentence
  // (see conversationFor), and versions that have this switch don't read such files at all.
  env.CLAUDE_CODE_DISABLE_FILE_MENTIONS = '1'
  return env
}

/** Starts `claude`. An npm install on Windows is a .cmd script, which only cmd.exe can run. */
function launch(exe: string, args: string[], cwd: string, token: string | null): ChildProcess {
  const options = { cwd, env: childEnv(token), windowsHide: true }
  if (process.platform === 'win32' && /\.cmd$/i.test(exe)) {
    // Every argument is a fixed flag, a checked model name (MODEL_NAME) or a path Heard made, none
    // containing quotes, so quoting is enough.
    return spawn([exe, ...args].map((part) => `"${part}"`).join(' '), { ...options, shell: true })
  }
  return spawn(exe, args, options)
}

/** Ends a run, including the claude that a .cmd script started on Windows. */
function stop(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return
  if (process.platform === 'win32') {
    const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe')
    spawn(taskkill, ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true }).on('error', () => child.kill())
  } else {
    child.kill()
  }
}

interface RunOptions {
  cwd: string
  /** The one-year token to run with, if Heard has one. */
  token: string | null
  input?: string
  signal?: AbortSignal
  timeoutMs: number
  onLine(line: string): void
}

/** Runs `claude` with these arguments, passing each line it prints to `onLine`. */
function runClaude(args: string[], options: RunOptions): Promise<{ code: number | null; stderr: string }> {
  const exe = findClaude()
  if (!exe) return Promise.reject(new Error(NOT_FOUND))
  return new Promise((resolve, reject) => {
    const child = launch(exe, args, options.cwd, options.token)
    let stdout = ''
    let stderr = ''
    let settled = false
    const settle = (finish: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      finish()
    }
    const onAbort = () => {
      stop(child)
      settle(() => reject(new Error('Stopped.')))
    }
    const timer = setTimeout(() => {
      stop(child)
      settle(() => reject(new Error('Claude Code took too long to answer.')))
    }, options.timeoutMs)
    if (options.signal?.aborted) onAbort()
    else options.signal?.addEventListener('abort', onAbort, { once: true })

    const readLines = (final: boolean) => {
      let newline: number
      while ((newline = stdout.indexOf('\n')) >= 0) {
        const line = stdout.slice(0, newline).trim()
        stdout = stdout.slice(newline + 1)
        if (line && !settled) options.onLine(line)
      }
      if (final && stdout.trim() && !settled) options.onLine(stdout.trim())
    }
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk
      readLines(false)
    })
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-2000)
    })
    child.on('error', (err) => {
      const missing = (err as NodeJS.ErrnoException).code === 'ENOENT'
      settle(() => reject(new Error(missing ? NOT_FOUND :`Could not start Claude Code: ${err.message}`)))
    })
    child.on('close', (code) => {
      readLines(true)
      settle(() => resolve({ code, stderr: stderr.trim() }))
    })
    // Claude Code may exit before reading its input, e.g. when it isn't signed in.
    child.stdin?.on('error', () => {})
    child.stdin?.end(options.input ?? '')
  })
}

/** One line of `--output-format stream-json`, with only the fields Heard reads. */
interface StreamLine {
  type?: string
  parent_tool_use_id?: string | null
  event?: { type?: string; delta?: { type?: string; text?: string } }
  subtype?: string
  is_error?: boolean
  result?: string
  errors?: string[]
  stop_reason?: string | null
}

function claudeArgs(config: AiConfig, request: ChatRequest, systemFile: string): string[] {
  return [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    // Heard's instructions replace Claude Code's own, and it gets no tools, MCP servers or user settings
    // (so no hooks or plugins): it only writes text, and nothing set up for coding runs alongside it.
    // Its prompt is a fixed sentence, so nothing in a meeting can make it attach a file (conversationFor).
    '--system-prompt-file', systemFile,
    '--tools', '',
    '--strict-mcp-config',
    '--setting-sources', 'project',
    '--max-turns', '1',
    '--no-session-persistence',
    '--effort', request.effort,
    // "default" leaves the choice to Claude Code, which picks a model the plan includes.
    ...(config.model && config.model !== 'default' ? ['--model', config.model] : [])
  ]
}

/**
 * The conversation, written out in full and ending on the turn to answer, for the end of the instructions
 * file. It never goes in Claude Code's prompt: that is typed input, where an @ before a path attaches that
 * file from this computer, and what was said in a meeting can steer what Claude wrote in earlier turns.
 * The instructions file is read as it is.
 */
function conversationFor(request: ChatRequest): string {
  const turns = request.messages.map((m) => `<${m.role}>\n${m.content}\n</${m.role}>`).join('\n\n')
  return `<conversation>\n${turns}\n</conversation>`
}

/** What Claude Code reported, worded for the error banner. */
function failure(message: string, usingToken: boolean): string {
  const text = message.trim()
  // Seen from Claude Code: "Not logged in", "Login reached its time limit", "Login expired", and for a
  // token it can't use, "Failed to authenticate. API Error: 401 OAuth access token is invalid."
  if (/not logged in|\/login|oauth (access )?token|authenticat|login expired|time limit/i.test(text)) {
    return usingToken ? TOKEN_REFUSED : NOT_SIGNED_IN
  }
  return `Claude Code: ${text.slice(0, 300)}`
}

/**
 * When a sign-in ends, from `claude auth status`. Its form isn't documented (the text output gives a
 * range of days), so this takes a time, a date, or the earliest of several.
 */
function endTime(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? (value < 1e11 ? value * 1000 : value) : null
  if (typeof value === 'string') {
    const time = Date.parse(value)
    return Number.isNaN(time) ? null : time
  }
  if (value && typeof value === 'object') {
    const times = Object.values(value)
      .map(endTime)
      .filter((time): time is number => time !== null)
    return times.length > 0 ? Math.min(...times) : null
  }
  return null
}

/**
 * Whether Claude Code is installed and can reach the user's Claude plan, and how. Throws what's wrong
 * otherwise, worded for the user. Claude Code takes any token at this point and only finds out whether
 * it's good by using it, so `verify` has it write one word with a token (a small request on the plan).
 */
export async function checkClaudeCode(config: AiConfig, verify: boolean): Promise<ClaudeCodeStatus> {
  // An empty folder of its own to run in, so no settings left in the shared temp folder come along.
  const dir = await mkdtemp(join(tmpdir(), 'heard-claude-'))
  const status = { json: '' }
  let code: number | null
  try {
    ;({ code } = await runClaude(['auth', 'status'], {
      cwd: dir,
      token: config.apiKey,
      timeoutMs: STATUS_TIMEOUT_MS,
      onLine(line) {
        status.json += `${line}\n`
      }
    }))
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
  }
  let report: { authMethod?: string; loginExpiresAt?: unknown } = {}
  try {
    report = JSON.parse(status.json) as typeof report
  } catch {
    // Not JSON: the exit code still says whether it's signed in.
  }
  const method = report.authMethod
  if (code !== 0 || method === 'none') throw new Error(NOT_SIGNED_IN)
  if (method && method !== 'claude.ai' && method !== 'oauth_token') throw new Error(NOT_A_PLAN)
  if (method !== 'oauth_token') return { via: 'sign-in', endsAt: endTime(report.loginExpiresAt) }

  if (verify) {
    const signal = AbortSignal.timeout(TOKEN_CHECK_TIMEOUT_MS)
    try {
      await claudeCodeClient({ ...config, model: 'haiku' }).stream(
        { system: 'Reply with the single word OK.', context: '', messages: [{ role: 'user', content: 'Check.' }], effort: 'low' },
        () => {},
        signal
      )
    } catch (err) {
      throw signal.aborted ? new Error('Claude Code took too long to answer.') : err
    }
  }
  // Only whoever saved the token knows when it was made (see claudeCodeStatus).
  return { via: 'token', endsAt: null }
}

/**
 * Writes a script into `dir` that runs Claude Code's own sign-in (or makes a one-year token) and returns
 * its path. Opened like a document, it runs in a terminal window: both steps may ask for a code from
 * the browser, and the token is printed for the user to copy, so neither can run out of sight.
 */
export async function writeSignInScript(kind: ClaudeCodeSignIn, dir: string): Promise<string> {
  const exe = findClaude()
  if (!exe) throw new Error(NOT_FOUND)
  const command = kind === 'token' ? 'setup-token' : 'auth login'
  const before =
    kind === 'token'
      ? 'Making a one-year Claude Code token for Heard. Your browser will open.'
      : 'Signing in to Claude Code for Heard. Your browser will open.'
  const after =
    kind === 'token'
      ? 'Copy the token above before you close this window, then paste it into Heard: Settings, AI, One-year token.'
      : 'Once it says you are signed in, go back to Heard.'
  await mkdir(dir, { recursive: true })

  if (process.platform === 'win32') {
    const file = join(dir, `claude-${kind}.cmd`)
    const lines = [
      '@echo off',
      // So a path with accented letters in it reads correctly from this UTF-8 file.
      'chcp 65001 >nul',
      'title Claude Code',
      ...NOT_PASSED_ON.map((name) => `set "${name}="`),
      'cd /d "%USERPROFILE%"',
      `echo ${before}`,
      'echo.',
      // `call` runs an npm install's .cmd as well as the program itself. A % would start a variable.
      `call "${exe.replace(/%/g, '%%')}" ${command}`,
      'echo.',
      `echo ${after}`,
      'pause'
    ]
    await writeFile(file, `${lines.join('\r\n')}\r\n`, 'utf8')
    return file
  }

  const file = join(dir, `claude-${kind}.command`)
  const lines = [
    '#!/bin/sh',
    `unset ${NOT_PASSED_ON.join(' ')}`,
    'cd "$HOME"',
    `echo '${before}'`,
    'echo',
    `'${exe.replace(/'/g, `'\\''`)}' ${command}`,
    'echo',
    `echo '${after}'`
  ]
  await writeFile(file, `${lines.join('\n')}\n`, 'utf8')
  await chmod(file, 0o755)
  return file
}

export function claudeCodeClient(config: AiConfig): AiClient {
  const usingToken = Boolean(config.apiKey)
  return {
    async stream(request, onText, signal) {
      // On Windows an npm install's claude.cmd runs through cmd.exe, and the model is the one setting
      // that reaches its command line.
      if (config.model && config.model !== 'default' && !MODEL_NAME.test(config.model)) {
        throw new Error(`Claude Code can't use the model "${config.model}". Choose default, opus, sonnet or haiku in Settings → AI.`)
      }
      // An empty folder to run in, so no project's settings or CLAUDE.md come along, with the instructions in it.
      const dir = await mkdtemp(join(tmpdir(), 'heard-claude-'))
      try {
        const systemFile = join(dir, 'system.md')
        await writeFile(systemFile, `${request.system}\n\n${request.context}\n\n${conversationFor(request)}`, 'utf8')
        const seen: { text: string; result?: StreamLine } = { text: '' }
        const { code, stderr } = await runClaude(claudeArgs(config, request, systemFile), {
          cwd: dir,
          token: config.apiKey,
          input: PROMPT,
          signal,
          timeoutMs: ANSWER_TIMEOUT_MS,
          onLine(line) {
            let message: StreamLine
            try {
              message = JSON.parse(line) as StreamLine
            } catch {
              return
            }
            if (message.type === 'result') seen.result = message
            if (message.type !== 'stream_event' || message.parent_tool_use_id) return
            const { event } = message
            if (event?.type === 'content_block_delta' && event.delta?.type === 'text_delta' && event.delta.text) {
              seen.text += event.delta.text
              onText(event.delta.text)
            }
          }
        })
        const { result } = seen
        if (!result) {
          throw new Error(failure(stderr || `Claude Code stopped without answering (exit code ${code ?? 'none'}).`, usingToken))
        }
        if (result.stop_reason === 'refusal') throw new Error('Claude declined to answer this one.')
        if (result.is_error || result.subtype !== 'success') {
          throw new Error(
            failure(result.result || result.errors?.join(' ') || stderr || `It stopped early (${result.subtype}).`, usingToken)
          )
        }
        return result.result || seen.text
      } finally {
        await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
      }
    },

    async listModels() {
      // Claude Code takes model aliases rather than listing models, so this checks it's ready to use.
      await checkClaudeCode(config, false)
      return AI_PROVIDERS['claude-code'].suggestedModels
    }
  }
}
