// 面板 <-> worker 契约：src/panel.tsx 与 src/worker.ts 都引用本文件。
export {}
declare module 'orca' {
  interface PluginRequests {
    /** 连接状态：配置、IMAP、SMTP。 */
    'mail.status': {
      output: {
        configured: boolean
        account?: string
        credsPath: string
        imap: { ok: boolean; inboxUnseen?: number; inboxMessages?: number; error?: string }
        smtp: { ok: boolean; error?: string }
      }
    }
    /** 最新邮件列表。 */
    'mail.list': {
      input: { mailbox?: string; limit?: number; unreadOnly?: boolean }
      output: {
        mailbox: string
        messages: Array<{
          uid: number
          from: string
          subject: string
          date: string | null
          seen?: boolean
        }>
        error?: string
      }
    }
    /** 把 Orca 设置与 Secrets 同步写成本机凭据文件。 */
    'mail.sync': { output: { ok: boolean; path?: string; error?: string } }
    /** 保存授权码到加密 Secrets，并同步凭据文件。 */
    'mail.saveAuthCode': { input: { code: string }; output: { ok: boolean; error?: string } }
    /** 保存邮箱地址到插件设置，并同步凭据文件。 */
    'mail.saveAccount': { input: { account: string }; output: { ok: boolean; error?: string } }
    /** 清除凭据：删除加密 Secrets 与本机凭据文件，断开连接。 */
    'mail.clearCredentials': { output: { ok: boolean; error?: string } }
    /** 读取一封邮件的正文。 */
    'mail.read': {
      input: { mailbox?: string; uid: number }
      output: {
        subject: string
        from: string
        date: string | null
        text: string | null
        attachments: Array<{ filename: string; contentType?: string; size?: number }>
        error?: string
      }
    }
  }
  interface PluginPanelEvents {
    /** 凭据同步完成后广播，让面板刷新状态。 */
    'mail.changed': { reason: 'sync' | 'authCode' }
  }
}
