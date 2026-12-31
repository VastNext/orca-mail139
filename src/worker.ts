// 插件 worker：负责把 Orca Settings/Secrets 同步成本机凭据文件，并把面板/命令的
// 请求转发给打包好的 CLI（mcp/dist/mail139.cjs，见 build.mjs）。
// worker 本身不带 npm 依赖，IMAP/SMTP 全部在打包产物里执行。
import type { OrcaWorkerApi } from 'orca/worker'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const CREDS_DIR = path.join(os.homedir(), '.orca139mail')
const CREDS_FILE = path.join(CREDS_DIR, 'credentials.json')
// 面板请求超时 30s，CLI 必须在其之前返回；139 服务器对频繁新建连接限流，
// 因此 worker 保持一个常驻 daemon 进程（复用 IMAP 连接），请求经 stdin/stdout 转发。
const CLI_TIMEOUT_MS = 25_000

/** 从 worker 文件位置推导打包 CLI 的路径（兼容转译后的不同目录层级）。 */
function findCli(): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const candidates = [
    path.join(here, '..', 'mcp', 'dist', 'mail139.cjs'),
    path.join(here, '..', '..', 'mcp', 'dist', 'mail139.cjs'),
    path.join(here, 'mcp', 'dist', 'mail139.cjs'),
  ]
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate
    } catch {
      // 忽略探测失败，继续下一个候选
    }
  }
  return null
}

/** Orca worker 里 process.execPath 是 Orca.exe（Electron），不是 Node；优先用 PATH 里的 node。
 *  代理类环境变量必须剥离：本机代理（如 127.0.0.1:7890）会把 139 的 IMAP/SMTP
 *  连接挂死（非 HTTP 端口走 CONNECT 隧道被代理挂起），139 是国内直连服务。 */
const NO_PROXY_ENV: NodeJS.ProcessEnv = (() => {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of Object.keys(env)) {
    if (/^(https?_proxy|all_proxy|no_proxy)$/.test(key.toLowerCase())) delete env[key]
  }
  return env
})()

function spawnNode(args: string[]): ReturnType<typeof spawn> {
  if (process.env.ORCA_ELECTRON_AS_NODE === '1') {
    // 兜底路径：让 Electron 二进制以纯 Node 模式运行
    return spawn(process.execPath, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...NO_PROXY_ENV, ELECTRON_RUN_AS_NODE: '1' },
    })
  }
  return spawn('node', args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: NO_PROXY_ENV })
}

// ---- 常驻 daemon：一次登录，多次请求复用 IMAP 连接 ----
interface Pending {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}
let daemon: ReturnType<typeof spawn> | null = null
let daemonBuf = ''
let daemonSeq = 1
const daemonPending = new Map<number, Pending>()

function killDaemon(): void {
  const child = daemon
  daemon = null
  daemonBuf = ''
  if (child) {
    try {
      child.kill()
    } catch {
      // 进程已退出则忽略
    }
  }
  for (const [, p] of daemonPending) {
    clearTimeout(p.timer)
    p.reject(new Error('mail139 daemon 进程退出，请求中断'))
  }
  daemonPending.clear()
}

function ensureDaemon(): ReturnType<typeof spawn> {
  if (daemon && daemon.exitCode === null && !daemon.killed) return daemon
  if (daemon) killDaemon()
  const cli = findCli()
  if (!cli) throw new Error(`找不到 mcp/dist/mail139.cjs（请先运行 node build.mjs 构建）`)
  const child = spawnNode([cli, 'daemon'])
  child.stdout?.setEncoding('utf8')
  child.stdout?.on('data', (chunk: string) => {
    daemonBuf += chunk
    let idx: number
    while ((idx = daemonBuf.indexOf('\n')) !== -1) {
      const line = daemonBuf.slice(0, idx).trim()
      daemonBuf = daemonBuf.slice(idx + 1)
      if (!line) continue
      try {
        const msg = JSON.parse(line) as { id: number; result?: unknown; error?: string }
        const pending = daemonPending.get(msg.id)
        if (!pending) continue
        daemonPending.delete(msg.id)
        clearTimeout(pending.timer)
        if (msg.error) pending.reject(new Error(msg.error))
        else pending.resolve(msg.result)
      } catch {
        // 非 JSON 行忽略
      }
    }
  })
  child.stderr?.on('data', (chunk: Buffer) => orcaLog(chunk.toString()))
  child.on('exit', (code: number | null) => {
    orcaLog(`[mail139] daemon 退出（code=${code}），下次请求将重启`)
    killDaemon()
  })
  daemon = child
  return child
}

/** 向 daemon 发请求；daemon 未运行则启动。 */
async function runCli(args: string[]): Promise<unknown> {
  const child = ensureDaemon()
  const id = daemonSeq++
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      daemonPending.delete(id)
      // 超时视为 daemon 可能已挂死（139 限流/网络问题），杀掉重建
      killDaemon()
      reject(new Error(`daemon 请求超时（${CLI_TIMEOUT_MS}ms）：${args.join(' ')}`))
    }, CLI_TIMEOUT_MS)
    daemonPending.set(id, { resolve, reject, timer })
    child.stdin?.write(JSON.stringify({ id, cmd: args[0], args: args.slice(1) }) + '\n')
  })
}

/** 设置值是 JSON：收窄成字符串记录，缺省用空对象。 */
function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function asString(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() ? value : fallback
}

function asPort(value: unknown, fallback: number): number {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

// activate 内部才有 orca 句柄；这里用模块级转发让 runCli 能把 stderr 送到 Orca 日志。
let logSink: ((message: string) => void) | null = null
function orcaLog(message: string): void {
  if (logSink) logSink(message)
}

interface MailStatus {
  configured: boolean
  account?: string
  credsPath: string
  imap: { ok: boolean; inboxUnseen?: number; inboxMessages?: number; error?: string }
  smtp: { ok: boolean; error?: string }
}

interface MessageRow {
  uid: number
  from: string
  subject: string
  date: string | null
  seen?: boolean
}

interface MailListResult {
  mailbox: string
  messages: MessageRow[]
  error?: string
}

/** settings.get 返回 JsonValue，这里收窄成字符串字段读取 */
function settingText(settings: unknown, key: string, fallback: string): string {
  if (settings && typeof settings === 'object' && !Array.isArray(settings)) {
    const value = (settings as Record<string, unknown>)[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
    if (typeof value === 'number') return String(value)
  }
  return fallback
}

export default function activate(orca: OrcaWorkerApi): void {
  logSink = (message) => orca.log(message)

  /** 读取设置与授权码，写本机凭据文件。 */
  async function syncCredentials(): Promise<{ ok: boolean; path?: string; error?: string }> {
    try {
      // worker 端 settings.get() 直接返回 Record<string, JsonValue>
      const settings = asRecord(await orca.settings.get())
      const authCode = await orca.secrets.get('authCode')
      // 调试：打印键名与值类型，不打印授权码内容
      orca.log(`[mail139] sync: keys=${JSON.stringify(Object.keys(settings))} account=${JSON.stringify(settings.account)} authCode=${authCode ? `有(${authCode.length}字符)` : '无'}`)
      const account = settingText(settings, 'account', '')
      if (!account || !authCode) {
        return { ok: false, error: !account ? '尚未填写 139 邮箱地址（面板里填写后点保存并连接）' : '尚未保存授权码' }
      }
      const creds = {
        account,
        authCode,
        imap: {
          host: settingText(settings, 'imapHost', 'imap.139.com'),
          port: asPort((settings as Record<string, unknown>).imapPort, 993),
        },
        smtp: {
          host: settingText(settings, 'smtpHost', 'smtp.139.com'),
          port: asPort((settings as Record<string, unknown>).smtpPort, 465),
        },
      }
      fs.mkdirSync(CREDS_DIR, { recursive: true, mode: 0o700 })
      fs.writeFileSync(CREDS_FILE, JSON.stringify(creds, null, 2), { mode: 0o600 })
      orca.panels.post('mail.changed', { reason: 'sync' })
      return { ok: true, path: CREDS_FILE }
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message || err) }
    }
  }

  async function statusReport(): Promise<MailStatus> {
    const base: MailStatus = {
      configured: false,
      credsPath: CREDS_FILE,
      imap: { ok: false, error: '未配置' },
      smtp: { ok: false, error: '未配置' },
    }
    try {
      orca.log('[mail139] statusReport: 运行 CLI status')
      const raw = (await runCli(['status'])) as Partial<MailStatus> & { path?: string }
      orca.log(`[mail139] statusReport: CLI 完成 configured=${String(raw.configured)}`)
      // JSON 不允许 undefined：account 只在有值时携带
      const report: MailStatus = {
        configured: Boolean(raw.configured),
        credsPath: raw.path ?? CREDS_FILE,
        imap: raw.imap ?? base.imap,
        smtp: raw.smtp ?? base.smtp,
      }
      if (typeof raw.account === 'string') report.account = raw.account
      return report
    } catch (err) {
      orca.log(`[mail139] statusReport 失败: ${String((err as Error).message)}`)
      return { ...base, imap: { ok: false, error: String((err as Error).message) }, smtp: { ok: false, error: String((err as Error).message) } }
    }
  }

  // ---- 单飞去重：同一请求进行中时共享同一个 Promise，避免并发 CLI 抢 139 连接 ----
  let statusInFlight: Promise<MailStatus> | null = null
  const statusOnce = (): Promise<MailStatus> => (statusInFlight ??= statusReport().finally(() => (statusInFlight = null)))
  let listInFlight: Promise<MailListResult> | null = null
  const listPending = new Map<string, Promise<MailListResult>>()

  // ---- 面板请求 ----
  orca.panels.handle('mail.status', async () => {
    if (!statusInFlight) statusInFlight = statusOnce()
    return statusInFlight
  })

  orca.panels.handle('mail.list', async ({ mailbox, limit, unreadOnly }) => {
    const target = mailbox || 'INBOX'
    const capped = Math.min(Math.max(limit ?? 10, 1), 50)
    const key = `${target}|${capped}|${unreadOnly ? 1 : 0}`
    let flight = listPending.get(key)
    if (!flight) {
      flight = (async (): Promise<MailListResult> => {
        const args = ['list', '--mailbox', target, '--limit', String(capped)]
        if (unreadOnly) args.push('--unread')
        try {
          const raw = asRecord(await runCli(args))
          const rows = Array.isArray(raw.messages) ? (raw.messages as MessageRow[]) : []
          return { mailbox: typeof raw.mailbox === 'string' ? raw.mailbox : target, messages: rows }
        } catch (err) {
          return { mailbox: target, messages: [], error: String((err as Error).message) }
        }
      })()
      listPending.set(key, flight)
      void flight.finally(() => listPending.delete(key))
    }
    return flight
  })

  orca.panels.handle('mail.read', async ({ mailbox, uid }) => {
    const target = mailbox || 'INBOX'
    const base = { subject: '', from: '', date: null, text: null, attachments: [] }
    try {
      const raw = asRecord(await runCli(['read', '--mailbox', target, '--uid', String(uid)]))
      return {
        subject: typeof raw.subject === 'string' ? raw.subject : '(无主题)',
        from: typeof raw.from === 'string' ? raw.from : '',
        date: typeof raw.date === 'string' ? raw.date : null,
        text: typeof raw.text === 'string' ? raw.text : null,
        attachments: Array.isArray(raw.attachments) ? (raw.attachments as Array<{ filename: string; contentType?: string; size?: number }>) : [],
      }
    } catch (err) {
      return { ...base, error: String((err as Error).message) }
    }
  })

  orca.panels.handle('mail.sync', async () => syncCredentials())

  orca.panels.handle('mail.saveAuthCode', async ({ code }) => {
    const trimmed = String(code || '').trim()
    if (!trimmed) return { ok: false, error: '授权码为空' }
    try {
      await orca.secrets.set('authCode', trimmed)
    } catch (err) {
      return { ok: false, error: `保存到加密 Secrets 失败：${String((err as Error).message)}` }
    }
    const sync = await syncCredentials()
    orca.panels.post('mail.changed', { reason: 'authCode' })
    return sync
  })

  orca.panels.handle('mail.saveAccount', async ({ account }) => {
    const trimmed = String(account || '').trim()
    if (!trimmed) return { ok: false, error: '邮箱地址为空' }
    try {
      await orca.settings.set('account', trimmed)
      orca.log(`[mail139] saveAccount: 已写入 account=${trimmed}`)
    } catch (err) {
      return { ok: false, error: `保存邮箱地址失败：${String((err as Error).message)}` }
    }
    const sync = await syncCredentials()
    orca.panels.post('mail.changed', { reason: 'sync' })
    return sync
  })

  orca.panels.handle('mail.clearCredentials', async () => {
    try {
      await orca.secrets.delete('authCode')
    } catch {
      // secrets 不存在时忽略
    }
    try {
      fs.rmSync(CREDS_FILE, { force: true })
    } catch {
      // 文件不存在时忽略
    }
    orca.panels.post('mail.changed', { reason: 'sync' })
    return { ok: true }
  })

  // ---- 命令面板 ----
  orca.commands.register('mail139.syncCredentials', async () => {
    const sync = await syncCredentials()
    await orca.host.call('notifications.show', {
      title: '139 Mail',
      body: sync.ok ? `凭据已同步到 ${sync.path}` : `同步失败：${sync.error ?? '未知原因'}`,
    })
    return sync.ok ? '凭据已同步' : `同步失败：${sync.error ?? '未知原因'}`
  })

  orca.commands.register('mail139.status', async () => {
    const sync = await syncCredentials()
    const status = await statusReport()
    const lines = [
      status.configured ? `账号：${status.account ?? '(未知)'}` : '未配置：请在设置里填邮箱地址并在面板保存授权码',
      `IMAP：${status.imap.ok ? `正常，收件箱 ${status.imap.inboxMessages ?? '?'} 封，未读 ${status.imap.inboxUnseen ?? '?'} 封` : `失败：${status.imap.error ?? '未知'}`}`,
      `SMTP：${status.smtp.ok ? '正常' : `失败：${status.smtp.error ?? '未知'}`}`,
    ]
    if (!sync.ok) lines.push(`凭据同步：${sync.error ?? '失败'}`)
    const summary = lines.join('\n')
    await orca.host.call('notifications.show', { title: '139 Mail 状态', body: summary })
    return summary
  })

  // ---- 设置变化自动同步 ----
  orca.settings.onDidChange(async () => {
    const sync = await syncCredentials()
    orca.log(`[mail139] 设置变化触发同步: ${sync.ok ? '成功' : `失败（${sync.error}）`}`)
  })

  // ---- worker 启动时自动同步一次（凭据齐全会直接生成凭据文件，无需手动操作）----
  void syncCredentials().then((sync) => {
    orca.log(`[mail139] 启动自动同步: ${sync.ok ? '成功' : `跳过（${sync.error}）`}`)
  })
}
