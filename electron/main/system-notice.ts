import { Notification } from 'electron'

/** 程式自己的狀態通知；平台不支援或失敗時略過，不影響呼叫端。 */
export function showSystemNotice(title: string, body: string): void {
  try {
    if (Notification.isSupported()) new Notification({ title, body }).show()
  } catch {}
}
