/** Mail and HTML as plain text, for previews and AI context. */
import type { MailThread } from '@workspace/mail';

export const day = (iso: string) => (iso.length >= 10 ? iso.slice(0, 10) : iso);

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n');
}

type Message = MailThread['messages'][number];

export const messageText = (m: Message) => (m.text ?? (m.html ? htmlToText(m.html) : '')).trim();

/** Read a thread's text (plain, newest message last), capped; or just one of its messages. */
export function threadText(thread: MailThread, cap: number, onlyMessage?: string) {
  const parts = [`# ${thread.subject || '(no subject)'}`];
  for (const m of thread.messages) {
    if (onlyMessage && m.id !== onlyMessage) continue;
    parts.push(`From ${m.from.name || m.from.email} · ${day(m.date)}\n\n${messageText(m)}`);
  }
  return parts.join('\n\n---\n\n').slice(0, cap);
}
