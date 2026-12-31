// 139 Mail 面板：连接状态、授权码保存、最新邮件列表。
// 无 hooks、无 DOM：状态全部放在 atom 里（Orca components 面板约定）。
import {
  atom,
  Badge,
  Button,
  Code,
  Heading,
  Input,
  List,
  ListItem,
  plugin,
  read,
  Row,
  Separator,
  set,
  Spinner,
  Stack,
  Text,
  type PanelContext
} from 'orca'

interface StatusView {
  configured: boolean
  account?: string
  credsPath: string
  imap: { ok: boolean; inboxUnseen?: number; inboxMessages?: number; error?: string }
  smtp: { ok: boolean; error?: string }
}

interface MessageView {
  uid: number
  from: string
  subject: string
  date: string | null
  seen?: boolean
}

interface MailBody {
  uid: number
  subject: string
  from: string
  date: string | null
  text: string | null
  attachments: Array<{ filename: string; contentType?: string; size?: number }>
  loading?: boolean
}

const status = atom<StatusView | null>(null)
const messages = atom<MessageView[]>([])
const accountDraft = atom('accountDraft', '')
const authCodeDraft = atom('')
const busy = atom(false)
const notice = atom<string | null>(null)
const openBody = atom<MailBody | null>(null)

function refreshStatus(): void {
  void plugin.request('mail.status')
    .then((view) => set(status, view))
    .catch((err) => set(notice, String((err as Error).message)))
}

function refreshMessages(mailbox = 'INBOX'): void {
  set(busy, true)
  void plugin.request('mail.list', { mailbox, limit: 10 })
    .then((view) => {
      set(messages, view.messages)
      if (view.error) set(notice, view.error)
    })
    .catch((err) => set(notice, String((err as Error).message)))
    .finally(() => set(busy, false))
}

async function saveAndConnect(): Promise<void> {
  const account = read(accountDraft).trim()
  const code = read(authCodeDraft).trim()
  if (!account) {
    set(notice, '请先填写邮箱地址')
    return
  }
  set(busy, true)
  try {
    const savedAccount = await plugin.request('mail.saveAccount', { account })
    if (!savedAccount.ok) {
      set(notice, `保存邮箱地址失败：${savedAccount.error ?? '未知原因'}`)
      return
    }
    // 授权码可能早已存过：留空则跳过，只重新同步
    if (code) {
      const savedCode = await plugin.request('mail.saveAuthCode', { code })
      if (!savedCode.ok) {
        set(notice, `保存授权码失败：${savedCode.error ?? '未知原因'}`)
        return
      }
      set(authCodeDraft, '')
    }
    set(notice, '已保存并同步，正在刷新状态…')
    refreshStatus()
    refreshMessages()
  } catch (err) {
    set(notice, String((err as Error).message))
  } finally {
    set(busy, false)
  }
}

async function openMessage(uid: number): Promise<void> {
  const known = read(messages).find((m) => m.uid === uid)
  set(openBody, {
    uid,
    subject: known?.subject ?? '(加载中…)',
    from: known?.from ?? '',
    date: known?.date ?? null,
    text: null,
    attachments: [],
    loading: true,
  })
  try {
    const body = await plugin.request('mail.read', { mailbox: 'INBOX', uid })
    set(openBody, {
      uid,
      subject: body.subject,
      from: body.from,
      date: body.date,
      text: body.text ? body.text.slice(0, 8000) : '(无文本正文)',
      attachments: body.attachments,
    })
    if (body.error) set(notice, body.error)
    refreshStatus()
  } catch (err) {
    set(openBody, { uid, subject: '读取失败', from: '', date: null, text: String((err as Error).message), attachments: [] })
  }
}

async function syncCredentials(): Promise<void> {
  set(busy, true)
  try {
    const answer = await plugin.request('mail.sync')
    set(notice, answer.ok ? '凭据已同步' : `同步失败：${answer.error ?? '未知原因'}`)
    refreshStatus()
  } finally {
    set(busy, false)
  }
}

async function clearCredentials(): Promise<void> {
  set(busy, true)
  try {
    const answer = await plugin.request('mail.clearCredentials')
    if (answer.ok) {
      set(notice, '凭据已清除（授权码与本机凭据文件已删除）')
      set(messages, [])
      refreshStatus()
    } else {
      set(notice, `清除失败：${answer.error ?? '未知原因'}`)
    }
  } catch (err) {
    set(notice, String((err as Error).message))
  } finally {
    set(busy, false)
  }
}

function formatWhen(iso: string | null): string {
  if (!iso) return ''
  const date = new Date(iso)
  const now = new Date()
  const sameDay = date.toDateString() === now.toDateString()
  return sameDay
    ? date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('mail.changed', () => refreshStatus()))
  void plugin.request('mail.status')
    .then((view) => {
      set(status, view)
      // 地址框留空时回填当前已配置的账号，方便确认
      if (view.account && !read(accountDraft)) set(accountDraft, view.account)
    })
    .catch((err) => set(notice, String((err as Error).message)))
  refreshMessages()
}

export default function Panel() {
  const view = read(status)
  const list = read(messages)
  const draft = read(authCodeDraft)
  const accountValue = read(accountDraft)
  const isBusy = read(busy)
  const hint = read(notice)
  const imap = view?.imap
  const smtp = view?.smtp

  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>139 Mail</Heading>
        {view?.configured ? <Badge tone="success">{view.account}</Badge> : <Badge tone="warning">未配置</Badge>}
      </Row>

      <Stack gap="xs">
        <Row gap="xs">
          <Text muted size="xs">IMAP</Text>
          {imap?.ok ? (
            <Badge tone="success">正常 · 未读 {imap.inboxUnseen ?? '?'}</Badge>
          ) : (
            <Badge tone="danger">{imap?.error ? `失败：${imap.error}` : '未检查'}</Badge>
          )}
        </Row>
        <Row gap="xs">
          <Text muted size="xs">SMTP</Text>
          {smtp?.ok ? (
            <Badge tone="success">正常</Badge>
          ) : (
            <Badge tone="danger">{smtp?.error ? `失败：${smtp.error}` : '未检查'}</Badge>
          )}
        </Row>
      </Stack>

      <Stack gap="xs">
        <Input
          label="139 邮箱地址"
          placeholder="your_name@139.com"
          value={accountValue}
          onChange={(value) => set(accountDraft, value)}
        />
        <Input
          label="IMAP/SMTP 授权码"
          type="password"
          placeholder="139 邮箱网页版生成的客户端授权码"
          value={draft}
          onChange={(value) => set(authCodeDraft, value)}
          onSubmit={() => void saveAndConnect()}
        />
        <Row gap="xs">
          <Button onPress={() => void saveAndConnect()} disabled={isBusy}>保存并连接</Button>
          <Button variant="ghost" onPress={() => void syncCredentials()} disabled={isBusy}>重新同步凭据</Button>
          <Button variant="ghost" onPress={() => refreshStatus()} disabled={isBusy}>刷新状态</Button>
          <Button variant="ghost" tone="danger" onPress={() => void clearCredentials()} disabled={isBusy}>清除凭据</Button>
        </Row>
        <Text muted size="xs">
          授权码获取：mail.139.com → 设置 → 账号与安全 → 开启 IMAP/SMTP 服务并生成客户端授权码。
          凭据同步位置：{view?.credsPath ?? '~/.orca139mail/credentials.json'}
        </Text>
      </Stack>

      {hint ? <Text size="xs" muted>{hint}</Text> : null}

      <Row justify="between">
        <Heading level={2}>最新邮件（收件箱）</Heading>
        {isBusy ? <Badge tone="accent">加载中…</Badge> : null}
      </Row>
      <Stack gap="xs">
        {list.length === 0 && !isBusy ? <Text muted size="xs">暂无邮件或尚未连接成功。</Text> : null}
        <List>
          {list.map((message) => (
            <ListItem
              key={String(message.uid)}
              title={`${message.seen === false ? '● ' : ''}${message.subject}`}
              description={`${message.from} · ${formatWhen(message.date)}`}
              onPress={() => void openMessage(message.uid)}
              current={read(openBody)?.uid === message.uid}
            />
          ))}
        </List>
      </Stack>

      {read(openBody) ? (
        <Stack gap="xs">
          <Separator />
          {read(openBody)?.loading ? <Spinner label="正在读取正文…" /> : null}
          <Text size="sm" weight="semibold">{read(openBody)?.subject}</Text>
          <Text muted size="xs">{read(openBody)?.from}{read(openBody)?.date ? ` · ${formatWhen(read(openBody)?.date ?? null)}` : ''}</Text>
          <Code block>{read(openBody)?.text?.slice(0, 4000)}</Code>
          {read(openBody)?.attachments?.length ? (
            <Text muted size="xs">附件：{read(openBody)?.attachments?.map((a) => a.filename).join('、')}</Text>
          ) : null}
        </Stack>
      ) : null}
    </Stack>
  )
}
