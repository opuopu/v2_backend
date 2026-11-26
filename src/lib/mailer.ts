import config from '../config';

// Outgoing email behind one interface: Resend in production, the console in development.
// Mail bodies can carry one-time links, so only the development mailer ever prints them.

export type MailMessage = { to: string; subject: string; text: string; html?: string };

export interface Mailer {
  send(message: MailMessage): Promise<void>;
}

const RESEND_URL = 'https://api.resend.com/emails';

export class ResendMailer implements Mailer {
  constructor(
    private readonly apiKey: string,
    private readonly from: string,
  ) {}

  async send(message: MailMessage): Promise<void> {
    const res = await fetch(RESEND_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: this.from,
        to: [message.to],
        subject: message.subject,
        text: message.text,
        ...(message.html ? { html: message.html } : {}),
      }),
      signal: AbortSignal.timeout(10_000),
    });
    // Only the status is reported; the body may echo the message, which can hold a link.
    if (!res.ok) throw new Error(`Resend rejected the email with status ${res.status}`);
  }
}

export class DevMailer implements Mailer {
  constructor() {
    if (config.NODE_ENV === 'production') {
      throw new Error('DevMailer must not be used in production');
    }
  }

  async send(message: MailMessage): Promise<void> {
    // eslint-disable-next-line no-console
    console.log(`[dev mail] to=${message.to} subject=${message.subject}\n${message.text}`);
  }
}

let current: Mailer | null = null;

export const getMailer = (): Mailer => {
  if (current) return current;
  if (config.resend_api_key && config.mail_from) {
    current = new ResendMailer(config.resend_api_key, config.mail_from);
  } else {
    // Config refuses to start in production without Resend, so this is development or test only.
    current = new DevMailer();
  }
  return current;
};

/** Replaces the mailer, for tests. Pass null to go back to the configured one. */
export const setMailer = (mailer: Mailer | null): void => {
  current = mailer;
};
