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
import { ImapFlow } from 'imapflow';
import tls from 'node:tls';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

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
    const parsed = extractMailBody(found.source);
    return {
      ...summarizeMessage(found),
      text: parsed.text,
      attachments: parsed.attachments,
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

// ---------------------------------------------------------------------------
// 轻量 SMTP 客户端（零依赖替代 nodemailer：隐式 TLS 465 + AUTH LOGIN）
// ---------------------------------------------------------------------------

const SMTP_TIMEOUT_MS = 30_000;

/** 读一条完整的 SMTP 响应（多行以 "NNN " 行结束） */
function smtpRead(sock) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const finish = (fn, value) => {
      sock.removeListener('data', onData);
      clearTimeout(timer);
      fn(value);
    };
    const onData = (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split(/\r?\n/);
      // 找最后一个状态码行（"NNN " 表示响应结束；"NNN-" 还在继续）
      for (let i = lines.length - 2; i >= 0; i--) {
        const m = lines[i].match(/^(\d{3})[ ]/);
        if (m) {
          const rest = lines.slice(i).join('\r\n');
          if (/\r?\n$/.test(buf)) finish(resolve, { code: Number(m[1]), text: rest.replace(/\r?\n$/, '') });
          return;
        }
      }
    };
    const timer = setTimeout(() => finish(reject, new Error(`SMTP 响应超时（${SMTP_TIMEOUT_MS}ms）`)), SMTP_TIMEOUT_MS);
    sock.on('data', onData);
    sock.once('error', (err) => finish(reject, err));
  });
}

async function smtpCommand(sock, line) {
  sock.write(line + '\r\n');
  const resp = await smtpRead(sock);
  if (resp.code >= 500) throw new Error(`SMTP ${resp.code}: ${resp.text.split(/\r?\n/)[0]}`);
  return resp;
}

/** 建立 TLS SMTP 会话并完成 EHLO + AUTH LOGIN；返回 socket（已登录） */
async function smtpConnect(host, port, user, pass) {
  const sock = tls.connect({ host, port, servername: host });
  sock.setTimeout(SMTP_TIMEOUT_MS);
  sock.once('timeout', () => sock.destroy(new Error('SMTP 连接超时')));
  const greeting = await smtpRead(sock); // 220 服务问候
  if (greeting.code !== 220) throw new Error(`SMTP 问候异常: ${greeting.code}`);
  await smtpCommand(sock, 'EHLO orca-mail139.local');
  const auth1 = await smtpCommand(sock, 'AUTH LOGIN');
  if (auth1.code !== 334) throw new Error(`服务器不支持 AUTH LOGIN: ${auth1.code}`);
  const auth2 = await smtpCommand(sock, Buffer.from(user).toString('base64'));
  if (auth2.code !== 334) throw new Error(`SMTP 用户名被拒: ${auth2.code} ${auth2.text.slice(-60)}`);
  const auth3 = await smtpCommand(sock, Buffer.from(pass).toString('base64'));
  if (auth3.code !== 235) throw new Error(`SMTP 授权码被拒（${auth3.code}）：请确认授权码有效`);
  return sock;
}

async function smtpStatus() {
  const creds = readCreds();
  if (!creds) return { ok: false, error: '未配置凭据' };
  let sock;
  try {
    sock = await smtpConnect(creds.smtp.host, Number(creds.smtp.port) || 465, creds.account, creds.authCode);
    await smtpCommand(sock, 'QUIT');
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  } finally {
    try {
      sock?.end();
    } catch {
      // 已断开则忽略
    }
  }
}

// ---------------------------------------------------------------------------
// 轻量 MIME 正文提取（零依赖替代 mailparser，覆盖 139 邮箱常见编码）
// ---------------------------------------------------------------------------

/** 解码 MIME encoded-word（=?charset?B/Q?...?=），用于附件文件名 */
function decodeEncodedWords(str) {
  return String(str).replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (_, charset, enc, data) => {
    try {
      const bytes = enc.toUpperCase() === 'B'
        ? Buffer.from(data, 'base64')
        : qpToBuffer(data);
      return decodeBytes(bytes, charset);
    } catch {
      return data;
    }
  });
}

/** quoted-printable 字节解码 */
function qpToBuffer(str) {
  const bytes = [];
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '=') {
      if (str[i + 1] === '\r' || str[i + 1] === '\n') {
        // 软换行
        i += str[i + 1] === '\r' && str[i + 2] === '\n' ? 2 : 1;
        continue;
      }
      const hex = str.slice(i + 1, i + 3);
      if (/^[0-9A-F]{2}$/i.test(hex)) {
        bytes.push(parseInt(hex, 16));
        i += 2;
        continue;
      }
    }
    bytes.push(str.charCodeAt(i) & 0xff);
  }
  return Buffer.from(bytes);
}

/** 按 charset 解码字节（Node 全 ICU 的 TextDecoder 支持 gbk/gb18030/big5 等） */
function decodeBytes(buf, charset) {
  const cs = String(charset || 'utf-8').toLowerCase();
  try {
    return new TextDecoder(cs).decode(buf);
  } catch {
    try {
      return new TextDecoder('utf-8', { fatal: false }).decode(buf);
    } catch {
      return buf.toString('utf8');
    }
  }
}

/** 解析 RFC822 头部（处理折行），返回 { headers, bodyStart } */
function parseHeaders(buf) {
  const text = buf.toString('latin1');
  let headEnd = text.indexOf('\r\n\r\n');
  let bodyStart = headEnd + 4;
  if (headEnd === -1) {
    headEnd = text.indexOf('\n\n');
    bodyStart = headEnd + 2;
  }
  if (headEnd === -1) return { headers: {}, bodyStart: 0 };
  const headers = {};
  let current = null;
  for (const line of text.slice(0, headEnd).split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && current) headers[current] += ' ' + line.trim();
    else {
      const m = line.match(/^([\w-]+):\s*(.*)$/);
      if (m) {
        current = m[1].toLowerCase();
        headers[current] = m[2];
      }
    }
  }
  return { headers, bodyStart };
}

/** 剥离 HTML 标签为近似纯文本（仅当邮件只有 text/html 时使用） */
function htmlToText(html) {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 递归提取 text/plain（无则从 text/html 剥标签），同时收集附件 */
function extractPart(buf, depth, out) {
  const { headers, bodyStart } = parseHeaders(buf);
  const contentType = headers['content-type'] || 'text/plain';
  const disposition = headers['content-disposition'] || '';
  const body = buf.slice(bodyStart);

  if (/^multipart\//i.test(contentType) && depth < 8) {
    const boundary = (contentType.match(/boundary="?([^";]+)"?/i) || [])[1];
    if (boundary) {
      const parts = body.toString('latin1').split('--' + boundary);
      for (const part of parts.slice(1)) {
        if (part.startsWith('--')) break;
        extractPart(Buffer.from(part.replace(/^\r?\n/, ''), 'latin1'), depth + 1, out);
      }
      return;
    }
  }

  const isAttachment = /attachment/i.test(disposition) || (/^application\//i.test(contentType) && !/pdf/i.test(contentType));
  if (isAttachment) {
    const nameMatch = (disposition + '; ' + contentType).match(/filename\*?=(?:"([^";]+)"|([^;]+))/i);
    const filename = nameMatch ? (nameMatch[1] || nameMatch[2]).trim() : '(未命名)';
    out.attachments.push({
      filename: decodeEncodedWords(filename),
      contentType: contentType.split(';')[0].trim(),
      size: body.length,
    });
    return;
  }

  const enc = (headers['content-transfer-encoding'] || '7bit').toLowerCase().trim();
  let decoded;
  if (enc === 'base64') decoded = Buffer.from(body.toString('latin1').replace(/\s+/g, ''), 'base64');
  else if (enc === 'quoted-printable') decoded = qpToBuffer(body.toString('latin1'));
  else decoded = body;

  const charset = (contentType.match(/charset="?([^";]+)"?/i) || [])[1] || 'utf-8';
  const text = decodeBytes(decoded, charset);

  if (/^text\/html/i.test(contentType)) out.html = (out.html || '') + text;
  else if (/^text\/plain/i.test(contentType) || !out.text) out.text = (out.text || '') + text;
}

/** 从原始 RFC822 源提取 { text, attachments } */
function extractMailBody(source) {
  const out = { text: null, html: null, attachments: [] };
  try {
    extractPart(source, 0, out);
  } catch (err) {
    console.error('[mail139] MIME 解析降级:', String(err?.message || err));
  }
  if (!out.text && out.html) out.text = htmlToText(out.html);
  return { text: out.text, attachments: out.attachments };
}

/** RFC822 邮件构造：主题 encoded-word，正文 base64（UTF-8），支持纯文本与 HTML */
function buildMimeMessage({ from, toList, ccList, subject, text, html }) {
  const subjectHeader = /[^\x20-\x7e]/.test(subject)
    ? `=?UTF-8?B?${Buffer.from(subject, 'utf8').toString('base64')}?=`
    : subject;
  const lines = [
    `From: ${from}`,
    `To: ${toList.join(', ')}`,
  ];
  if (ccList.length) lines.push(`Cc: ${ccList.join(', ')}`);
  lines.push(`Subject: ${subjectHeader}`);
  lines.push('Date: ' + new Date().toUTCString());
  lines.push('MIME-Version: 1.0');
  lines.push(`Message-ID: <${Date.now()}.${Math.random().toString(36).slice(2)}@orca-mail139.local>`);

  if (html && !text) {
    lines.push('Content-Type: text/html; charset=UTF-8');
    lines.push('Content-Transfer-Encoding: base64');
    lines.push('');
    lines.push(Buffer.from(html, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n'));
  } else {
    lines.push('Content-Type: text/plain; charset=UTF-8');
    lines.push('Content-Transfer-Encoding: base64');
    lines.push('');
    const body = (text || html || '').replace(/\r\n/g, '\n');
    lines.push(Buffer.from(body, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n'));
  }
  // SMTP DATA 中的行首点转义（..）
  return lines.join('\r\n').replace(/(^|\r\n)\./g, '$1..');
}

function parseAddresses(value) {
  return String(value)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => (s.match(/<([^>]+)>/) || [null, s])[1])
    .filter(Boolean);
}

async function sendMail({ to, cc, subject, text, html }) {
  const creds = readCreds();
  if (!creds) throw new Error(`未配置：缺少凭据文件 ${CREDS_FILE}`);
  if (!to) throw new Error('缺少收件人（to）');
  const toList = parseAddresses(to);
  const ccList = cc ? parseAddresses(cc) : [];
  if (!toList.length) throw new Error('收件人地址无效');

  let sock;
  try {
    sock = await smtpConnect(creds.smtp.host, Number(creds.smtp.port) || 465, creds.account, creds.authCode);
    await smtpCommand(sock, `MAIL FROM:<${creds.account}>`);
    const accepted = [];
    for (const rcpt of [...toList, ...ccList]) {
      const resp = await smtpCommand(sock, `RCPT TO:<${rcpt}>`);
      if (resp.code === 250 || resp.code === 251) accepted.push(rcpt);
    }
    const rejected = [...toList, ...ccList].filter((r) => !accepted.includes(r));
    if (!accepted.length) throw new Error('所有收件人均被服务器拒绝');
    await smtpCommand(sock, 'DATA');
    const mime = buildMimeMessage({ from: creds.account, toList, ccList, subject, text, html });
    const dataResp = await smtpCommand(sock, mime + '\r\n.');
    if (dataResp.code !== 250) throw new Error(`发送被拒: ${dataResp.code} ${dataResp.text.slice(0, 100)}`);
    await smtpCommand(sock, 'QUIT');
    return { messageId: `<${Date.now()}@orca-mail139.local>`, accepted, rejected };
  } finally {
    try {
      sock?.end();
    } catch {
      // 已断开则忽略
    }
  }
}

// ---------------------------------------------------------------------------
// MCP 工具注册（低层 Server API：inputSchema 直接用 JSON Schema，避免引入 zod 的 1MB 体积）
// ---------------------------------------------------------------------------

const TOOL_DEFINITIONS = [
  {
    name: 'mail_status',
    description: '查看 139 邮箱连接状态：IMAP 是否可登录、SMTP 是否可用、收件箱未读数',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'mail_folders',
    description: '列出 139 邮箱的所有文件夹（收件箱、已发送、草稿箱等）',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'mail_list',
    description: '列出 139 邮箱某个文件夹的最新邮件（默认收件箱，最新在前）',
    inputSchema: {
      type: 'object',
      properties: {
        mailbox: { type: 'string', description: '邮箱文件夹路径，如 INBOX、已发送（用 mail_folders 查看可用值）', default: 'INBOX' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 10, description: '返回条数（1-50）' },
        unreadOnly: { type: 'boolean', default: false, description: '只看未读' },
      },
    },
  },
  {
    name: 'mail_search',
    description: '在 139 邮箱中搜索邮件（按发件人/收件人/主题/正文的任意组合）',
    inputSchema: {
      type: 'object',
      properties: {
        mailbox: { type: 'string', description: '邮箱文件夹路径，默认 INBOX' },
        from: { type: 'string', description: '发件人包含的关键字' },
        to: { type: 'string', description: '收件人包含的关键字' },
        subject: { type: 'string', description: '主题包含的关键字' },
        body: { type: 'string', description: '正文包含的关键字' },
        sinceDays: { type: 'integer', minimum: 1, maximum: 365, description: '限定最近 N 天' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 10, description: '返回条数上限' },
      },
    },
  },
  {
    name: 'mail_read',
    description: '读取一封邮件的完整内容（先从 mail_list / mail_search 拿 uid）',
    inputSchema: {
      type: 'object',
      properties: {
        mailbox: { type: 'string', description: '邮箱文件夹路径，默认 INBOX' },
        uid: { type: 'integer', description: '邮件 uid' },
      },
      required: ['uid'],
    },
  },
  {
    name: 'mail_send',
    description: '通过 139 邮箱发送一封邮件（SMTP）。发出前先向用户确认收件人和内容。',
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: '收件人地址，多个用逗号分隔' },
        subject: { type: 'string', description: '主题' },
        text: { type: 'string', description: '纯文本正文' },
        html: { type: 'string', description: 'HTML 正文（可选）' },
        cc: { type: 'string', description: '抄送' },
      },
      required: ['to', 'subject'],
    },
  },
  {
    name: 'mail_configure',
    description: '配置 139 邮箱凭据（写入本机 ~/.orca139mail/credentials.json）。仅在用户明确要求配置邮箱时使用。',
    inputSchema: {
      type: 'object',
      properties: {
        account: { type: 'string', description: '139 邮箱地址或手机号' },
        authCode: { type: 'string', description: 'IMAP/SMTP 客户端授权码（139 邮箱网页版设置里生成）' },
        imapHost: { type: 'string' },
        smtpHost: { type: 'string' },
      },
      required: ['account', 'authCode'],
    },
  },
];

async function dispatchTool(name, args) {
  args = args || {};
  if (name === 'mail_status') {
    const [imap, smtp] = await Promise.all([imapStatus(), smtpStatus()]);
    return { ...credsSummary(), imap, smtp };
  }
  if (name === 'mail_folders') return { folders: await listFolders() };
  if (name === 'mail_list') {
    const mailbox = args.mailbox || 'INBOX';
    const limit = Math.min(Math.max(Number(args.limit) || 10, 1), 50);
    const messages = await listMessages(mailbox, limit, Boolean(args.unreadOnly));
    return { mailbox, count: messages.length, messages };
  }
  if (name === 'mail_search') {
    const mailbox = args.mailbox || 'INBOX';
    const limit = Math.min(Math.max(Number(args.limit) || 10, 1), 50);
    const messages = await searchMessages(mailbox, args, limit);
    return { mailbox, count: messages.length, messages };
  }
  if (name === 'mail_read') {
    return readMessage(args.mailbox || 'INBOX', Number(args.uid));
  }
  if (name === 'mail_send') {
    return { ok: true, ...(await sendMail(args)) };
  }
  if (name === 'mail_configure') {
    const patch = { account: args.account, authCode: args.authCode };
    if (args.imapHost) patch.imap = { host: args.imapHost };
    if (args.smtpHost) patch.smtp = { host: args.smtpHost };
    const written = writeCreds(patch);
    resetImap();
    const status = await imapStatus();
    return { ok: true, written, imap: status };
  }
  throw new Error(`未知工具: ${name}`);
}

// ---------------------------------------------------------------------------
// MCP stdio 服务器（手写 JSON-RPC，行分隔帧；替代 MCP SDK 省 ~580KB）
// ---------------------------------------------------------------------------

const PROTOCOL_VERSION = '2024-11-05';

function mcpSend(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function mcpRespond(id, result) {
  mcpSend({ jsonrpc: '2.0', id, result });
}

function mcpRespondError(id, code, message) {
  mcpSend({ jsonrpc: '2.0', id, error: { code, message } });
}

function mcpServe() {
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    const { id, method, params } = msg;
    if (method === 'initialize') {
      mcpRespond(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'mail139', version: '0.1.0' },
      });
      return;
    }
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') return;
    if (method === 'tools/list') {
      mcpRespond(id, { tools: TOOL_DEFINITIONS });
      return;
    }
    if (method === 'tools/call') {
      const { name, arguments: args } = params || {};
      dispatchTool(name, args)
        .then((result) => mcpRespond(id, { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }))
        .catch((err) =>
          mcpRespond(id, {
            content: [{ type: 'text', text: `mail139 错误：${String(err?.message || err)}\n\n提示：如提示未配置，请先在 Orca 侧栏 139 Mail 面板保存邮箱地址与授权码。` }],
            isError: true,
          }),
        );
      return;
    }
    if (id !== undefined) mcpRespondError(id, -32601, `Method not found: ${method}`);
  });
  rl.on('close', () => process.exit(0));
  console.error('[mail139] MCP server ready on stdio');
}

function buildServer() {
  // 保留空实现以兼容旧引用；MCP stdio 走 mcpServe()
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
  mcpServe();
}

main().catch((err) => {
  console.error('[mail139] fatal:', err);
  process.exit(1);
});
