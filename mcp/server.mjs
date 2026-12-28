// 139 邮箱 MCP 服务器 + CLI（双模式，单文件构建产物由 esbuild 打包）
//
// 运行模式：
//   node mail139.cjs                     → MCP stdio 服务器（Orca 的 agent 使用）
//   node mail139.cjs status              → 连接状态 JSON（插件 worker 的面板/命令调用）
//   node mail139.cjs list --limit 10     → 最新邮件 JSON
//   node mail139.cjs read --uid 123      → 单封邮件正文 JSON
//   node mail139.cjs configure --account a@139.com --auth-code XXX → 写凭据
//
// 凭据来源：~/.orca139mail/credentials.json（由插件 worker 从 Orca Secrets 同步，
// 或用 mail_configure 工具 / configure 子命令直接写入）。
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod/v4';
import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import { simpleParser } from 'mailparser';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 139 邮箱是国内直连服务：剥离代理类环境变量（如 Clash 的 ALL_PROXY/HTTPS_PROXY），
// 否则本机代理会把 IMAP/SMTP 的非 HTTP 端口连接挂死。
for (const key of Object.keys(process.env)) {
  if (/^(https?_proxy|all_proxy|no_proxy)$/i.test(key)) delete process.env[key];
}

const CREDS_DIR = path.join(os.homedir(), '.orca139mail');
const CREDS_FILE = path.join(CREDS_DIR, 'credentials.json');
const T0 = Date.now();
// daemon 模式下的进度跟踪（一次性 CLI 也用）
const trace = (m) => console.error(`[cli ${((Date.now() - T0) / 1000).toFixed(1)}s] ${m}`);
const DEFAULTS = {
  imap: { host: 'imap.139.com', port: 993 },
  smtp: { host: 'smtp.139.com', port: 465 },
};

// ---------------------------------------------------------------------------
// 凭据
// ---------------------------------------------------------------------------

/** 规范化账号：纯手机号补 @139.com */
function normalizeAccount(account) {
  const v = String(account || '').trim();
  if (!v) return '';
  return v.includes('@') ? v : `${v}@139.com`;
}

function readCreds() {
  try {
    const raw = JSON.parse(fs.readFileSync(CREDS_FILE, 'utf8'));
    const account = normalizeAccount(raw.account);
    if (!account || !raw.authCode) return null;
    return {
      account,
      authCode: String(raw.authCode),
      imap: { ...DEFAULTS.imap, ...(raw.imap || {}) },
      smtp: { ...DEFAULTS.smtp, ...(raw.smtp || {}) },
    };
  } catch {
    return null;
  }
}

function writeCreds(patch) {
  const current = (() => {
    try { return JSON.parse(fs.readFileSync(CREDS_FILE, 'utf8')); } catch { return {}; }
  })();
  const next = { ...current, ...patch };
  next.account = normalizeAccount(next.account);
  if (!next.account || !next.authCode) {
    throw new Error('需要 account（邮箱地址或手机号）与 authCode（授权码）两个字段');
  }
  next.imap = { ...DEFAULTS.imap, ...(current.imap || {}), ...(patch.imap || {}) };
  next.smtp = { ...DEFAULTS.smtp, ...(current.smtp || {}), ...(patch.smtp || {}) };
  fs.mkdirSync(CREDS_DIR, { recursive: true });
  fs.writeFileSync(CREDS_FILE, JSON.stringify(next, null, 2), { mode: 0o600 });
  return CREDS_FILE;
}

function credsSummary() {
  const c = readCreds();
  if (!c) return { configured: false, path: CREDS_FILE };
  return { configured: true, path: CREDS_FILE, account: c.account };
}

// ---------------------------------------------------------------------------
// IMAP 客户端（单例复用连接，139 服务器对并发连接有限制）
// ---------------------------------------------------------------------------

let imapClient = null;
let imapConnecting = null;

function imapConfig(creds) {
  return {
    host: creds.imap.host,
    port: Number(creds.imap.port) || 993,
    secure: true,
    auth: { user: creds.account, pass: creds.authCode },
    logger: false,
    connectionTimeout: 20000,
    greetingTimeout: 20000,
  };
}

async function getImap() {
  const creds = readCreds();
  if (!creds) throw new Error(`未配置：缺少凭据文件 ${CREDS_FILE}。请先在插件面板保存授权码，或调用 mail_configure 工具。`);
  if (imapClient?.usable) return { client: imapClient, creds };
  if (imapConnecting) return imapConnecting;
  imapConnecting = (async () => {
    try {
      const client = new ImapFlow(imapConfig(creds));
      await client.connect();
      imapClient = client;
      return { client, creds };
    } finally {
      imapConnecting = null;
    }
  })();
  return imapConnecting;
}

function resetImap(err) {
  const client = imapClient;
  imapClient = null;
  if (client) {
    try { client.close(); } catch { /* 已断开则忽略 */ }
  }
  if (err) console.error('[mail139] IMAP 连接重置:', String(err?.message || err));
}

/** 在一个邮箱锁内执行 IMAP 操作；断线时自动重连一次 */
async function withMailbox(mailbox, fn) {
  const { client } = await getImap();
  const lock = await client.getMailboxLock(mailbox);
  try {
    return await fn(client);
  } catch (err) {
    resetImap(err);
    throw err;
  } finally {
    lock.release();
  }
}

// ---------------------------------------------------------------------------
// 邮件操作
// ---------------------------------------------------------------------------

function envelopeSender(addr) {
  if (!addr) return '';
  return addr.name ? `${addr.name} <${addr.address}>` : String(addr.address || '');
}

function summarizeMessage(msg) {
  const env = msg.envelope || {};
  const when = env.date || msg.internalDate || null;
  return {
    uid: msg.uid,
    seq: msg.seq,
    from: envelopeSender(env.from?.[0]),
    to: (env.to || []).map(envelopeSender).join(', '),
    subject: env.subject || '(无主题)',
    date: when ? when.toISOString() : null,
    seen: msg.flags ? msg.flags.has('\\Seen') : undefined,
  };
}

/** 列出某个文件夹最新的邮件（按 sequence 取尾部，即最新的若干封） */
async function listMessages(mailbox, limit, unreadOnly) {
  return withMailbox(mailbox, async (client) => {
    // 打开的邮箱计数在 exists（status() 结果才用 messages 字段）
    const info = client.mailbox;
    const total = Number(info?.exists ?? info?.messages ?? 0);
    if (!total) return [];
    const start = Math.max(1, total - Math.max(1, limit) + 1);
    const rows = [];
    for await (const msg of client.fetch(`${start}:${total}`, { uid: true, flags: true, envelope: true, internalDate: true })) {
      if (unreadOnly && msg.flags?.has('\\Seen')) continue;
      rows.push(summarizeMessage(msg));
    }
    // sequence 升序遍历，反转后最新的排前面
    return rows.reverse().slice(0, limit);
  });
}

async function searchMessages(mailbox, criteria, limit) {
  return withMailbox(mailbox, async (client) => {
    const query = {};
    if (criteria.from) query.from = criteria.from;
    if (criteria.to) query.to = criteria.to;
    if (criteria.subject) query.subject = criteria.subject;
    if (criteria.body) query.body = criteria.body;
    if (criteria.sinceDays) {
      const since = new Date(Date.now() - criteria.sinceDays * 86400000);
      query.since = since;
    }
    // search() 默认返回序列号（seq）数组，升序，尾部是最新邮件
    const seqs = await client.search(query);
    if (!seqs || seqs.length === 0) return [];
    const picked = seqs.slice(-Math.max(1, limit));
    const rows = [];
    for await (const msg of client.fetch(picked, { uid: true, flags: true, envelope: true, internalDate: true })) {
      rows.push(summarizeMessage(msg));
    }
    return rows.reverse();
  });
}

async function readMessage(mailbox, uid) {
  return withMailbox(mailbox, async (client) => {
    let found = null;
    for await (const msg of client.fetch({ uid: Number(uid) }, { uid: true, envelope: true, source: true }, { uid: true })) {
      found = msg;
    }
    if (!found) throw new Error(`未找到 uid=${uid} 的邮件（文件夹 ${mailbox}）`);
    const parsed = await simpleParser(found.source);
    return {
      ...summarizeMessage(found),
      text: parsed.text || null,
      html: parsed.html ? String(parsed.html).slice(0, 200000) : null,
      attachments: (parsed.attachments || []).map((a) => ({
        filename: a.filename || '(未命名)',
        contentType: a.contentType,
        size: a.size,
      })),
    };
  });
}

async function listFolders() {
  const { client } = await getImap();
  try {
    const boxes = await client.list();
    return boxes.map((b) => ({
      path: b.path,
      name: b.name,
      specialUse: b.specialUse || null,
      listed: b.listed,
    }));
  } catch (err) {
    resetImap(err);
    throw err;
  }
}

async function imapStatus() {
  const creds = readCreds();
  if (!creds) return { ok: false, error: '未配置凭据' };
  try {
    const { client } = await getImap();
    const status = await client.status('INBOX', { messages: true, unseen: true });
    return { ok: true, account: creds.account, inboxMessages: status.messages, inboxUnseen: status.unseen };
  } catch (err) {
    resetImap(err);
    return { ok: false, account: creds.account, error: String(err?.message || err) };
  }
}

async function smtpStatus() {
  const creds = readCreds();
  if (!creds) return { ok: false, error: '未配置凭据' };
  const transport = nodemailer.createTransport({
    host: creds.smtp.host,
    port: Number(creds.smtp.port) || 465,
    secure: true,
    auth: { user: creds.account, pass: creds.authCode },
    connectionTimeout: 20000,
  });
  try {
    await transport.verify();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  } finally {
    transport.close();
  }
}

async function sendMail({ to, cc, subject, text, html }) {
  const creds = readCreds();
  if (!creds) throw new Error(`未配置：缺少凭据文件 ${CREDS_FILE}`);
  const transport = nodemailer.createTransport({
    host: creds.smtp.host,
    port: Number(creds.smtp.port) || 465,
    secure: true,
    auth: { user: creds.account, pass: creds.authCode },
    connectionTimeout: 30000,
  });
  try {
    const info = await transport.sendMail({
      from: creds.account,
      to,
      cc: cc || undefined,
      subject,
      text: text || undefined,
      html: html || undefined,
    });
    return { messageId: info.messageId, accepted: info.accepted, rejected: info.rejected };
  } finally {
    transport.close();
  }
}

// ---------------------------------------------------------------------------
// MCP 工具注册
// ---------------------------------------------------------------------------

const mailboxSchema = z.string().default('INBOX').describe('邮箱文件夹路径，如 INBOX、已发送（用 mail_folders 查看可用值）');

function buildServer() {
  const server = new McpServer({ name: 'mail139', version: '0.1.0' });

  server.registerTool(
    'mail_status',
    {
      description: '查看 139 邮箱连接状态：IMAP 是否可登录、SMTP 是否可用、收件箱未读数',
      inputSchema: {},
    },
    async () => {
      const [imap, smtp] = await Promise.all([imapStatus(), smtpStatus()]);
      return { content: [{ type: 'text', text: JSON.stringify({ ...credsSummary(), imap, smtp }, null, 2) }] };
    },
  );

  server.registerTool(
    'mail_folders',
    {
      description: '列出 139 邮箱的所有文件夹（收件箱、已发送、草稿箱等）',
      inputSchema: {},
    },
    async () => {
      const folders = await listFolders();
      return { content: [{ type: 'text', text: JSON.stringify(folders, null, 2) }] };
    },
  );

  server.registerTool(
    'mail_list',
    {
      description: '列出 139 邮箱某个文件夹的最新邮件（默认收件箱，最新在前）',
      inputSchema: {
        mailbox: mailboxSchema,
        limit: z.number().int().min(1).max(50).default(10).describe('返回条数（1-50）'),
        unreadOnly: z.boolean().default(false).describe('只看未读'),
      },
    },
    async ({ mailbox, limit, unreadOnly }) => {
      const messages = await listMessages(mailbox, limit, unreadOnly);
      return { content: [{ type: 'text', text: JSON.stringify({ mailbox, count: messages.length, messages }, null, 2) }] };
    },
  );

  server.registerTool(
    'mail_search',
    {
      description: '在 139 邮箱中搜索邮件（按发件人/收件人/主题/正文的任意组合）',
      inputSchema: {
        mailbox: mailboxSchema,
        from: z.string().optional().describe('发件人包含的关键字'),
        to: z.string().optional().describe('收件人包含的关键字'),
        subject: z.string().optional().describe('主题包含的关键字'),
        body: z.string().optional().describe('正文包含的关键字'),
        sinceDays: z.number().int().min(1).max(365).optional().describe('限定最近 N 天'),
        limit: z.number().int().min(1).max(50).default(10).describe('返回条数上限'),
      },
    },
    async ({ mailbox, limit, ...criteria }) => {
      const messages = await searchMessages(mailbox, criteria, limit);
      return { content: [{ type: 'text', text: JSON.stringify({ mailbox, count: messages.length, messages }, null, 2) }] };
    },
  );

  server.registerTool(
    'mail_read',
    {
      description: '读取一封邮件的完整内容（先从 mail_list / mail_search 拿 uid）',
      inputSchema: {
        mailbox: mailboxSchema,
        uid: z.number().int().describe('邮件 uid'),
      },
    },
    async ({ mailbox, uid }) => {
      const message = await readMessage(mailbox, uid);
      return { content: [{ type: 'text', text: JSON.stringify(message, null, 2) }] };
    },
  );

  server.registerTool(
    'mail_send',
    {
      description: '通过 139 邮箱发送一封邮件（SMTP）。发出前先向用户确认收件人和内容。',
      inputSchema: {
        to: z.string().describe('收件人地址，多个用逗号分隔'),
        subject: z.string().describe('主题'),
        text: z.string().optional().describe('纯文本正文'),
        html: z.string().optional().describe('HTML 正文（可选，与 text 二选一或同时给）'),
        cc: z.string().optional().describe('抄送'),
      },
    },
    async (args) => {
      const result = await sendMail(args);
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, ...result }, null, 2) }] };
    },
  );

  server.registerTool(
    'mail_configure',
    {
      description: '配置 139 邮箱凭据（写入本机 ~/.orca139mail/credentials.json）。仅在用户明确要求配置邮箱时使用。',
      inputSchema: {
        account: z.string().describe('139 邮箱地址或手机号'),
        authCode: z.string().describe('IMAP/SMTP 客户端授权码（139 邮箱网页版设置里生成）'),
        imapHost: z.string().optional(),
        smtpHost: z.string().optional(),
      },
    },
    async ({ account, authCode, imapHost, smtpHost }) => {
      const patch = { account, authCode };
      if (imapHost) patch.imap = { host: imapHost };
      if (smtpHost) patch.smtp = { host: smtpHost };
      const written = writeCreds(patch);
      resetImap();
      const status = await imapStatus();
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, written, imap: status }, null, 2) }] };
    },
  );

  return server;
}

// ---------------------------------------------------------------------------
// CLI 模式（worker 面板调用）
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// CLI 模式（worker 面板调用）——同时提供 daemon 模式：worker 保持一个常驻进程，
// 复用 IMAP 单例连接，避免每次请求都重新登录触发 139 服务器的连接限流。
// ---------------------------------------------------------------------------

/** 执行一个子命令，返回结果对象（供一次性 CLI 与 daemon 共用） */
async function runCommand(cmd, rest) {
  const flag = (name, fallback) => {
    const i = rest.indexOf(`--${name}`);
    if (i === -1 || rest[i + 1] === undefined) return fallback;
    return rest[i + 1];
  };

  if (cmd === 'status') {
    trace('读取凭据…');
    const creds = readCreds();
    trace(creds ? `凭据 OK（${creds.account}），连接 IMAP…` : '凭据缺失');
    const imap = await imapStatus();
    trace(`IMAP: ${imap.ok ? '成功' : `失败 ${imap.error}`}`);
    trace('验证 SMTP…');
    const smtp = await smtpStatus();
    trace(`SMTP: ${smtp.ok ? '成功' : `失败 ${smtp.error}`}`);
    return { ...credsSummary(), imap, smtp };
  }
  if (cmd === 'list') {
    const mailbox = flag('mailbox', 'INBOX');
    const limit = Number(flag('limit', 10)) || 10;
    const unreadOnly = rest.includes('--unread');
    trace(`连接并拉取 ${mailbox} 最新 ${limit} 封…`);
    const messages = await listMessages(mailbox, limit, unreadOnly);
    trace(`拉取完成 ${messages.length} 封`);
    return { mailbox, messages };
  }
  if (cmd === 'read') {
    const mailbox = flag('mailbox', 'INBOX');
    const uid = Number(flag('uid', 0));
    if (!uid) throw new Error('read 需要 --uid');
    trace(`读取 ${mailbox} uid=${uid}…`);
    return readMessage(mailbox, uid);
  }
  if (cmd === 'configure') {
    const written = writeCreds({
      account: flag('account', ''),
      authCode: flag('auth-code', flag('authCode', '')),
      ...(flag('imap-host') ? { imap: { host: flag('imap-host') } } : {}),
      ...(flag('smtp-host') ? { smtp: { host: flag('smtp-host') } } : {}),
    });
    resetImap();
    return { ok: true, written };
  }
  throw new Error(`未知子命令: ${cmd || '(空)'}`);
}

/** daemon 模式：stdin 收 JSON 行请求 {id, cmd, args}，stdout 回 JSON 行响应 {id, result|error} */
function runDaemon() {
  const readline = require('node:readline');
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  trace('daemon 就绪，等待请求');
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let req;
    try {
      req = JSON.parse(line);
    } catch {
      return;
    }
    const { id, cmd, args = [] } = req;
    runCommand(cmd, Array.isArray(args) ? args : [])
      .then((result) => {
        process.stdout.write(JSON.stringify({ id, result }) + '\n');
      })
      .catch((err) => {
        resetImap(err);
        process.stdout.write(JSON.stringify({ id, error: String(err?.message || err) }) + '\n');
      });
  });
  rl.on('close', () => {
    // stdin 关闭：worker 退出或崩溃，断开 IMAP 并退出
    resetImap();
    process.exit(0);
  });
}

async function cliMain(argv) {
  const [cmd, ...rest] = argv;
  const out = (value) => {
    process.stdout.write(JSON.stringify(value, null, 2));
  };

  if (cmd === 'daemon') {
    runDaemon();
    return;
  }
  try {
    out(await runCommand(cmd, rest));
  } catch (err) {
    process.stdout.write(JSON.stringify({ error: String(err?.message || err) }, null, 2));
    process.exitCode = 1;
  }
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length > 0) {
    // CLI 模式：结果走 stdout 的 JSON，错误也以 JSON 输出并以非零码退出
    try {
      await cliMain(argv);
    } catch (err) {
      process.stdout.write(JSON.stringify({ error: String(err?.message || err) }, null, 2));
      process.exitCode = 1;
    }
    return;
  }

  // MCP stdio 模式：stdout 是协议通道，一切日志只走 stderr
  const server = buildServer();
  await server.connect(new StdioServerTransport());
  console.error('[mail139] MCP server ready on stdio');
}

main().catch((err) => {
  console.error('[mail139] fatal:', err);
  process.exit(1);
});
