/** The mail providers the Inbox can host. Each is one catalog app in Integrations. */
export type MailProviderId = 'gmail' | 'outlook';

export interface MailAddress {
  name: string;
  email: string;
}

/** One conversation in a list: enough for a row in the Inbox. */
export interface MailThreadSummary {
  /** The provider's thread (Gmail) or conversation (Outlook) id. */
  id: string;
  subject: string;
  snippet: string;
  /** The people who wrote in it, latest first, each once. */
  from: MailAddress[];
  /** When its latest message arrived (ISO 8601). */
  date: string;
  unread: boolean;
  /** How many of its messages are in this list (Outlook: in the inbox page that was read). */
  count: number;
}

export interface MailMessage {
  id: string;
  from: MailAddress;
  to: MailAddress[];
  cc: MailAddress[];
  date: string;
  subject: string;
  /** The HTML body, as sent: show it only in a sandboxed frame. */
  html: string | null;
  text: string | null;
  unread: boolean;
}

export interface MailThread {
  id: string;
  subject: string;
  /** Oldest first. */
  messages: MailMessage[];
}

export interface MailPage {
  threads: MailThreadSummary[];
  /** Pass back as `cursor` for the next page; null at the end. */
  next: string | null;
}

/** A Gmail label or an Outlook mail folder. */
export interface MailLabel {
  id: string;
  name: string;
  /** The provider's own (Inbox, Sent…) or one the person made. */
  kind: 'system' | 'user';
}

export interface Outgoing {
  to: MailAddress[];
  cc?: MailAddress[];
  subject: string;
  text: string;
}

export interface MailApi {
  /** The signed-in account. */
  profile(): Promise<MailAddress>;
  /** The inbox (or `label`), newest first. `query` uses the provider's own search. */
  threads(options?: {
    cursor?: string | null;
    query?: string;
    limit?: number;
    /** A label / folder id from `labels()`; the inbox when left out. */
    label?: string;
  }): Promise<MailPage>;
  /** Labels (Gmail) or mail folders (Outlook) worth browsing, system ones first. */
  labels(): Promise<MailLabel[]>;
  thread(id: string): Promise<MailThread>;
  send(message: Outgoing): Promise<void>;
  /** Reply to a thread's latest message: its sender, or (`all`) everyone on it. */
  reply(threadId: string, reply: { text: string; all?: boolean }): Promise<void>;
  /** Take the thread out of the inbox (it stays in All Mail / Archive). */
  archive(threadId: string): Promise<void>;
  markRead(threadId: string, read: boolean): Promise<void>;
}

export interface MailApiOptions {
  /** A current access token (refreshed by the caller as needed). */
  token: () => Promise<string>;
  fetch?: typeof fetch;
  /** The API's base URL (tests point it at a fake). */
  base?: string;
}

/** A provider answered with an error. `status` 401 means the account must sign in again. */
export class MailError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'MailError';
  }
}
