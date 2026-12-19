import { copyFileSync, existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeAtomic } from './files.ts'
import { paths } from './paths.ts'

const REPO = 'https://github.com/dreamhunter2333/cloudflare_temp_email'

/** Upstream builds with pnpm, and the checkout is a git clone. */
export function requireTools(): void {
  for (const tool of ['git', 'pnpm']) {
    if (!Bun.which(tool)) throw new Error(`${tool} is not on PATH: buzon needs it to deploy`)
  }
}

/**
 * The child's stdout goes to stderr, so `--json` output stays alone on stdout. `input`, when
 * given, is the child's whole stdin: secret values travel there, never in argv.
 */
export async function run(cmd: string[], cwd: string, input?: string): Promise<void> {
  const stdin = input === undefined ? 'inherit' : Buffer.from(input)
  const child = Bun.spawn(cmd, { cwd, stdin, stdout: 2 as never, stderr: 'inherit' })
  const code = await child.exited
  if (code !== 0) throw new Error(`\`${cmd.join(' ')}\` failed (exit ${code}) in ${cwd}`)
}

/** Like `run`, but stdout is returned instead of shown. */
async function output(cmd: string[], cwd: string): Promise<string> {
  const child = Bun.spawn(cmd, { cwd, stdin: 'ignore', stdout: 'pipe', stderr: 'inherit' })
  const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
  if (code !== 0) throw new Error(`\`${cmd.join(' ')}\` failed (exit ${code}) in ${cwd}`)
  return out
}

function capture(cmd: string[], cwd?: string): { code: number | null; out: string } {
  const result = Bun.spawnSync(cmd, { cwd, stdout: 'pipe', stderr: 'inherit' })
  return { code: result.exitCode, out: result.stdout.toString() }
}

/** A shallow clone of `tag`, made on first use. Local edits stop a deploy from shipping them. */
export async function checkout(tag: string): Promise<string> {
  const dir = paths.upstream(tag)
  if (!existsSync(dir)) {
    await run(['git', 'clone', '--quiet', '--depth', '1', '--branch', tag, REPO, dir], '/')
    return dir
  }
  const status = capture(['git', 'status', '--porcelain'], dir)
  if (status.code !== 0) throw new Error(`${dir} is not a git checkout: remove it and retry`)
  if (status.out.trim()) throw new Error(`${dir} has local changes:\n${status.out.trimEnd()}`)
  return dir
}

/** Dependencies installed and the user's `wrangler.toml` copied into the worker. */
export async function prepare(tag: string): Promise<string> {
  requireTools()
  if (!existsSync(paths.wrangler)) throw new Error(`no wrangler config at ${paths.wrangler}`)
  const dir = await checkout(tag)
  for (const part of ['worker', 'frontend']) {
    await run(['pnpm', 'install', '--frozen-lockfile'], join(dir, part))
  }
  copyWranglerToml(dir)
  return dir
}

/** The user's `wrangler.toml` into the checkout's worker, again after buzon edits it. */
export function copyWranglerToml(dir: string): void {
  copyFileSync(paths.wrangler, join(dir, 'worker', 'wrangler.toml'))
}

type WranglerToml = {
  name?: string
  d1_databases?: { database_name?: string; database_id?: string }[]
}

function firstDatabase(file: string) {
  const parsed = Bun.TOML.parse(readFileSync(file, 'utf8')) as WranglerToml
  return parsed.d1_databases?.[0]
}

/** The Worker's name, which Email Routing rules send mail to. */
export function workerName(file = paths.wrangler): string {
  if (!existsSync(file)) throw new Error(`no wrangler config at ${file} to name the Worker`)
  const name = (Bun.TOML.parse(readFileSync(file, 'utf8')) as WranglerToml).name
  if (!name) throw new Error(`${file} has no \`name\``)
  return name
}

export function databaseName(file = paths.wrangler): string {
  const name = firstDatabase(file)?.database_name
  if (!name) throw new Error(`${file} names no D1 database`)
  return name
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The D1 database id, or `undefined` while it is missing or a placeholder. */
export function databaseId(file = paths.wrangler): string | undefined {
  const id = firstDatabase(file)?.database_id
  return id && UUID.test(id) ? id : undefined
}

/** Sets `database_id` of the first D1 binding, keeping the rest of the file as written. */
export function writeDatabaseId(id: string, file = paths.wrangler): void {
  const text = readFileSync(file, 'utf8')
  const block = /^\[\[d1_databases\]\][^\n]*\n(?:(?!\s*\[)[^\n]*(?:\n|$))*/m.exec(text)
  if (!block) throw new Error(`${file} has no [[d1_databases]] table`)
  const line = `database_id = ${JSON.stringify(id)}`
  const body = /^database_id\s*=.*$/m.test(block[0])
    ? block[0].replace(/^database_id\s*=.*$/m, line)
    : `${block[0].replace(/\n?$/, '\n')}${line}\n`
  writeAtomic(file, text.slice(0, block.index) + body + text.slice(block.index + block[0].length))
}

/** `wrangler`, from a checkout's own dependencies. */
export type Wrangler = {
  run: (args: string[], input?: string) => Promise<void>
  output: (args: string[]) => Promise<string>
}

export function wranglerIn(dir: string): Wrangler {
  const cwd = join(dir, 'worker')
  return {
    run: (args, input) => run(['pnpm', 'wrangler', ...args], cwd, input),
    output: (args) => output(['pnpm', '--silent', 'wrangler', ...args], cwd),
  }
}

export function wrangler(dir: string, args: string[]): Promise<void> {
  return wranglerIn(dir).run(args)
}

/** The `db/` files the newer checkout has and the older one lacks, oldest first. */
export function addedDbFiles(older: string, newer: string): string[] {
  const before = new Set(readdirSync(join(older, 'db')))
  return readdirSync(join(newer, 'db'))
    .filter((file) => file.endsWith('.sql') && !before.has(file))
    .toSorted()
}

/** Changelog lines that name `file`. Some patches are never named there. */
export function changelogMentions(dir: string, file: string): string[] {
  const changelog = readFileSync(join(dir, 'CHANGELOG_EN.md'), 'utf8')
  return changelog
    .split('\n')
    .filter((line) => line.includes(file))
    .map((line) => line.trim())
}

/** A unified diff of the two `wrangler.toml.template` files, empty when they match. */
export function templateDiff(older: string, newer: string): string {
  const file = join('worker', 'wrangler.toml.template')
  const { code, out } = capture([
    'git',
    'diff',
    '--no-index',
    '--no-color',
    '--',
    join(older, file),
    join(newer, file),
  ])
  if (code === null || code > 1) throw new Error('could not diff the wrangler templates')
  return out
}
