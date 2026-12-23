import nodemailer from 'nodemailer';
import { t } from './i18n.js';
import { logger as defaultLogger } from './logger.js';

/**
 * A Brevo template to send instead of the text. `params` are passed to the template.
 * When `fallbackId` is also set, a 4xx on `id` tries `fallbackId` before falling back to text/HTML.
 * @typedef {{ id: number, fallbackId?: number, params: Record<string, unknown> }} TemplateRef
 * @typedef {{
 *   from?: string,
 *   to: string | string[],
 *   subject: string,
 *   text: string,
 *   html?: string,
 *   template?: TemplateRef,
 * }} Message
 * @typedef {{ send(message: Message): Promise<void> }} Transport
 * @typedef {{
 *   info: (o: object, m: string) => void,
 *   debug: (o: object, m: string) => void,
 *   warn: (o: object, m: string) => void,
 * }} Log
 * @typedef {{
 *   sendCode(to: string, code: string, link: string, locale: import('./i18n.js').Locale): Promise<void>,
 *   sendInactiveWarning(to: string, deleteOn: Date, locale: import('./i18n.js').Locale): Promise<void>,
 *   sendInvitedInactiveWarning(to: string, disableOn: Date, locale: import('./i18n.js').Locale): Promise<void>,
 *   sendPasskeyNotice(to: string, kind: 'added' | 'removed', locale: import('./i18n.js').Locale): Promise<void>,
 *   sendAgentEmailCode?(to: string, code: string, agentName: string, locale: import('./i18n.js').Locale): Promise<void>,
 *   sendUserEmailCode?(to: string, code: string, locale: import('./i18n.js').Locale): Promise<void>,
 *   send?(message: Message): Promise<void>,
 * }} Mailer
 */

/**
 * Split `Name <addr@host>` into parts.
 * @param {string} from
 */
export function parseFrom(from) {
  const m = /^\s*(?:"?([^"<]*?)"?\s*)?<([^>]+)>\s*$/.exec(from);
  return m ? { name: m[1] || undefined, email: m[2] } : { name: undefined, email: from.trim() };
}

/**
 * The privacy notice link: PRIVACY_NOTICE_URL when set, else the built-in page.
 * @param {import('./config.js').Config} config
 */
function privacyUrl(config) {
  return config.brand.privacyNoticeUrl || `${config.issuer}/privacy`;
}

/**
 * Footer shared by all mails: the controller (when configured) and a link to the privacy notice.
 * @param {import('./config.js').Config} config
 * @param {import('./i18n.js').Locale} locale
 */
function mailFooter(config, locale) {
  const lines = [];
  if (config.brand.copyright) {
    lines.push(config.brand.copyright);
  }
  if (config.controller.name) {
    const contact = config.controller.contact ? ` (${config.controller.contact})` : '';
    lines.push(`${t(locale, 'mail_controller', { controller: config.controller.name })}${contact}`);
  }
  lines.push(t(locale, 'mail_privacy_link', { url: privacyUrl(config) }));
  return `\n\n-- \n${lines.join('\n')}`;
}

/**
 * Build the sign-in mail (subject, text) for a locale, with the mail footer.
 * @param {import('./config.js').Config} config
 * @param {string} code
 * @param {string} link
 * @param {import('./i18n.js').Locale} locale
 */
export function buildCodeMail(config, code, link, locale) {
  return {
    subject: t(locale, 'mail_subject', { code }),
    text: t(locale, 'mail_body', { code, link }) + mailFooter(config, locale),
  };
}

/** Longest agent name shown in a mail. Names are user-supplied: see agentNameForMail. */
const MAIL_AGENT_NAME_MAX = 60;

/**
 * An agent's name as it may appear in a mail: line breaks and tabs become spaces, runs of spaces
 * collapse, and the result is cut short. The text is then escaped for HTML by buildAgentEmailMail.
 * @param {unknown} name
 */
export function agentNameForMail(name) {
  const flat = String(name ?? '')
    .replace(/[\r\n\t\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > MAIL_AGENT_NAME_MAX ? `${flat.slice(0, MAIL_AGENT_NAME_MAX - 1)}…` : flat;
}

/**
 * Escape text for an HTML body (the same five characters as the pages).
 * @param {string} s
 */
function escapeHtml(s) {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Build the mail that confirms an agent's own address (docs/agent-accounts-plan.md, "Optional
 * email address"): subject, plain text and HTML. The HTML is the text split into paragraphs and
 * escaped, so the agent's name cannot inject markup. There is no provider template for this mail,
 * so every provider sends this built-in text.
 * @param {import('./config.js').Config} config
 * @param {{ code: string, agentName: string, locale: import('./i18n.js').Locale }} p
 * @returns {{ subject: string, text: string, html: string }}
 */
export function buildAgentEmailMail(config, { code, agentName, locale }) {
  const agent = agentNameForMail(agentName);
  const text = t(locale, 'mail_agent_body', { agent, code }) + mailFooter(config, locale);
  const html = text
    .split(/\n\n+/)
    .map((paragraph) => `<p>${escapeHtml(paragraph).replace(/\n/g, '<br>')}</p>`)
    .join('\n');
  return { subject: t(locale, 'mail_agent_subject'), text, html };
}

/**
 * Build the mail that confirms a person's own address (docs/invitations-plan.md, phase 1): subject,
 * plain text and HTML. The code is in the text, never in a link. Built-in text, like the agent mail.
 * @param {import('./config.js').Config} config
 * @param {{ code: string, locale: import('./i18n.js').Locale }} p
 * @returns {{ subject: string, text: string, html: string }}
 */
export function buildUserEmailMail(config, { code, locale }) {
  const text = t(locale, 'mail_user_email_body', { code }) + mailFooter(config, locale);
  const html = text
    .split(/\n\n+/)
    .map((paragraph) => `<p>${escapeHtml(paragraph).replace(/\n/g, '<br>')}</p>`)
    .join('\n');
  return { subject: t(locale, 'mail_user_email_subject'), text, html };
}

/**
 * Build the inactivity warning (subject, text). The deletion date is written as YYYY-MM-DD in UTC.
 * @param {import('./config.js').Config} config
 * @param {import('./i18n.js').Locale} locale
 * @param {Date} deleteOn
 */
export function buildInactiveWarningMail(config, locale, deleteOn) {
  const brand = config.brand.name;
  const date = deleteOn.toISOString().slice(0, 10);
  return {
    subject: t(locale, 'mail_inactive_subject', { brand }),
    text: t(locale, 'mail_inactive_body', { brand, date }) + mailFooter(config, locale),
  };
}

/**
 * Build the warning for an invited account that will be disabled for inactivity (docs/invitations-plan.md,
 * phase 5). Plain text with its own wording: it says the account will be disabled and that signing
 * in keeps it. No Brevo template, because the inactivity template speaks of deletion.
 * @param {import('./config.js').Config} config
 * @param {import('./i18n.js').Locale} locale
 * @param {Date} disableOn
 */
export function buildInvitedInactiveMail(config, locale, disableOn) {
  const brand = config.brand.name;
  const date = disableOn.toISOString().slice(0, 10);
  return {
    subject: t(locale, 'mail_invited_inactive_subject', { brand }),
    text: t(locale, 'mail_invited_inactive_body', { brand, date }) + mailFooter(config, locale),
  };
}

/**
 * Build the passkey notice (subject, text) for a person's account: a passkey was added or removed.
 * Plain text, no passkey name, no template. The link goes to the passkey page.
 * @param {import('./config.js').Config} config
 * @param {'added' | 'removed'} kind
 * @param {import('./i18n.js').Locale} locale
 */
export function buildPasskeyNoticeMail(config, kind, locale) {
  const brand = config.brand.name;
  const url = `${config.issuer}/account/passkeys`;
  const key = kind === 'added' ? 'added' : 'removed';
  return {
    subject: t(locale, `mail_passkey_${key}_subject`, { brand }),
    text: t(locale, `mail_passkey_${key}_body`, { brand, url }) + mailFooter(config, locale),
  };
}

/**
 * Template parameters for the sign-in mail. Every value is a string.
 * @param {import('./config.js').Config} config
 * @param {string} code
 * @param {string} link
 * @param {import('./i18n.js').Locale} locale
 * @returns {Record<string, string>}
 */
export function buildCodeTemplateParams(config, code, link, locale) {
  return {
    code,
    link,
    brand_name: config.brand.name,
    privacy_url: privacyUrl(config),
    controller_name: config.controller.name,
    controller_contact: config.controller.contact,
    locale,
  };
}

/**
 * Template parameters for the inactivity warning. Every value is a string.
 * @param {import('./config.js').Config} config
 * @param {import('./i18n.js').Locale} locale
 * @param {Date} deleteOn
 * @returns {Record<string, string>}
 */
export function buildInactiveTemplateParams(config, locale, deleteOn) {
  return {
    date: deleteOn.toISOString().slice(0, 10),
    brand_name: config.brand.name,
    privacy_url: privacyUrl(config),
    controller_name: config.controller.name,
    controller_contact: config.controller.contact,
    locale,
  };
}

/**
 * The template for a mail kind and locale: the locale's own id, else the default id, else none.
 * @param {{ default?: number, fi?: number, sv?: number, en?: number }} ids
 * @param {import('./i18n.js').Locale} locale
 * @returns {number | undefined}
 */
export function templateIdFor(ids, locale) {
  return ids[locale] ?? ids.default;
}

/**
 * Build the template reference for a mail kind and locale: prefers the locale-specific id,
 * includes `ids.default` as `fallbackId` when both are configured and distinct, and returns
 * `undefined` when neither is configured.
 * @param {{ default?: number, fi?: number, sv?: number, en?: number }} ids
 * @param {import('./i18n.js').Locale} locale
 * @param {Record<string, unknown>} params
 * @returns {TemplateRef | undefined}
 */
export function buildTemplateRef(ids, locale, params) {
  const id = templateIdFor(ids, locale);
  if (id === undefined) return undefined;
  const fallbackId =
    ids[locale] !== undefined && ids.default !== undefined && ids.default !== ids[locale]
      ? ids.default
      : undefined;
  return {
    id,
    ...(fallbackId !== undefined ? { fallbackId } : {}),
    params,
  };
}

/**
 * @param {import('./config.js').Config} config
 * @param {Transport} transport
 * @returns {Mailer}
 */
export function createMailer(config, transport) {
  return {
    async sendCode(to, code, link, locale) {
      /** @type {Message} */
      const message = { to, ...buildCodeMail(config, code, link, locale) };
      const template = buildTemplateRef(
        config.brevoTemplates.signin,
        locale,
        buildCodeTemplateParams(config, code, link, locale),
      );
      if (template !== undefined) message.template = template;
      await transport.send(message);
    },
    async sendInactiveWarning(to, deleteOn, locale) {
      /** @type {Message} */
      const message = { to, ...buildInactiveWarningMail(config, locale, deleteOn) };
      const template = buildTemplateRef(
        config.brevoTemplates.inactive,
        locale,
        buildInactiveTemplateParams(config, locale, deleteOn),
      );
      if (template !== undefined) message.template = template;
      await transport.send(message);
    },
    async sendInvitedInactiveWarning(to, disableOn, locale) {
      /** @type {Message} */
      const message = { to, ...buildInvitedInactiveMail(config, locale, disableOn) };
      await transport.send(message);
    },
    async sendPasskeyNotice(to, kind, locale) {
      /** @type {Message} */
      const message = { to, ...buildPasskeyNoticeMail(config, kind, locale) };
      await transport.send(message);
    },
    async sendAgentEmailCode(to, code, agentName, locale) {
      /** @type {Message} */
      const message = { to, ...buildAgentEmailMail(config, { code, agentName, locale }) };
      await transport.send(message);
    },
    async sendUserEmailCode(to, code, locale) {
      /** @type {Message} */
      const message = { to, ...buildUserEmailMail(config, { code, locale }) };
      await transport.send(message);
    },
    async send(message) {
      await transport.send(message);
    },
  };
}

/**
 * Development transport that logs instead of sending. It ignores templates; it only notes which
 * template id would have been used.
 * @param {Log} logger
 * @returns {Transport}
 */
export function createConsoleTransport(logger) {
  return {
    async send(message) {
      logger.info(
        {
          ...(message.from !== undefined ? { from: message.from } : {}),
          to: message.to,
          subject: message.subject,
          text: message.text,
          ...(message.html !== undefined ? { html: message.html } : {}),
        },
        'mail (console provider)',
      );
      if (message.template)
        logger.debug(
          { templateId: message.template.id },
          'mail template (console provider, unused)',
        );
    },
  };
}

/** Timeout for one call to the mail provider, in milliseconds. */
export const MAIL_TIMEOUT_MS = 10_000;

/** How long a Brevo template's existence check is cached, in milliseconds (one hour). */
export const TEMPLATE_CACHE_TTL_MS = 60 * 60 * 1000;

/**
 * Nodemailer options for the SMTP transport: the URL plus connect, greeting and socket timeouts,
 * so a hung server cannot hold a request open.
 * @param {string} smtpUrl
 */
export function smtpTransportOptions(smtpUrl) {
  return {
    url: smtpUrl,
    connectionTimeout: MAIL_TIMEOUT_MS,
    greetingTimeout: MAIL_TIMEOUT_MS,
    socketTimeout: MAIL_TIMEOUT_MS,
  };
}

/**
 * @param {string} smtpUrl
 * @param {string} from
 * @returns {Transport}
 */
export function createSmtpTransport(smtpUrl, from) {
  const transporter = nodemailer.createTransport(smtpTransportOptions(smtpUrl));
  return {
    async send(message) {
      await transporter.sendMail({
        from: message.from ?? from,
        to: message.to,
        subject: message.subject,
        text: message.text,
        ...(message.html !== undefined ? { html: message.html } : {}),
      });
    },
  };
}

/**
 * Brevo transactional email API.
 *
 * With a `template`, the mail is sent by template id and params (the template holds the subject
 * and body). Before sending, each template id is checked with GET /v3/smtp/templates/{id}; a
 * missing or inactive template is skipped (with a warning) and the next candidate or plain text
 * is used instead, so no failing send is made. The check result is cached per id for
 * TEMPLATE_CACHE_TTL_MS. If the check itself fails (5xx, timeout, network), the template is
 * assumed usable and is not cached.
 *
 * If Brevo still answers a template send with a 4xx (a template deleted within the cache window,
 * say), the same mail is sent once more as plain text, and a warning is logged with the error
 * name and status only. A 5xx, a timeout or a network error is thrown as it is.
 * @param {string} apiKey
 * @param {string} from
 * @param {typeof fetch} [fetchImpl]
 * @param {Log} [log]
 * @returns {Transport}
 */
export function createBrevoTransport(apiKey, from, fetchImpl = fetch, log = defaultLogger) {
  const defaultSender = parseFrom(from);
  /** @type {Map<number, { usable: boolean, expires: number }>} */
  const templateCache = new Map();

  /**
   * @param {Record<string, unknown>} body
   * @param {{ name: string | undefined, email: string }} [sender]
   */
  async function post(body, sender = defaultSender) {
    const res = await fetchImpl('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'api-key': apiKey,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({ sender, ...body }),
      signal: AbortSignal.timeout(MAIL_TIMEOUT_MS),
    });
    if (!res.ok)
      throw Object.assign(new Error(`Brevo responded ${res.status}`), { status: res.status });
  }

  /**
   * Whether a Brevo template exists and is active. A 404 or an inactive template is not usable;
   * any other failure of the check counts as usable and is not cached, so the send decides.
   * @param {number} templateId
   * @returns {Promise<boolean>}
   */
  async function templateUsable(templateId) {
    const now = Date.now();
    const hit = templateCache.get(templateId);
    if (hit !== undefined && hit.expires > now) return hit.usable;
    let usable;
    try {
      const res = await fetchImpl(`https://api.brevo.com/v3/smtp/templates/${templateId}`, {
        method: 'GET',
        headers: { 'api-key': apiKey, accept: 'application/json' },
        signal: AbortSignal.timeout(MAIL_TIMEOUT_MS),
      });
      if (res.status === 404) {
        usable = false;
      } else if (!res.ok) {
        return true;
      } else {
        const body = /** @type {{ isActive?: unknown }} */ (await res.json().catch(() => ({})));
        usable = body.isActive !== false;
      }
    } catch {
      return true;
    }
    templateCache.set(templateId, { usable, expires: now + TEMPLATE_CACHE_TTL_MS });
    return usable;
  }

  return {
    async send(message) {
      const sender = message.from !== undefined ? parseFrom(message.from) : defaultSender;
      const recipients = Array.isArray(message.to) ? message.to : [message.to];
      const to = recipients.map((email) => ({ email }));
      const content = {
        subject: message.subject,
        textContent: message.text,
        ...(message.html !== undefined ? { htmlContent: message.html } : {}),
      };
      if (!message.template) {
        await post({ to, ...content }, sender);
        return;
      }
      const candidateIds = [
        message.template.id,
        ...(message.template.fallbackId !== undefined &&
        message.template.fallbackId !== message.template.id
          ? [message.template.fallbackId]
          : []),
      ];
      const usableIds = [];
      for (const templateId of candidateIds) {
        if (await templateUsable(templateId)) {
          usableIds.push(templateId);
        } else {
          log.warn({ templateId }, 'Brevo template missing or inactive; not using it');
        }
      }
      for (const templateId of usableIds) {
        try {
          await post({ to, templateId, params: message.template.params }, sender);
          return;
        } catch (err) {
          const status = /** @type {{ status?: unknown }} */ (err).status;
          if (typeof status !== 'number' || status < 400 || status >= 500) throw err;
          log.warn(
            { error: /** @type {Error} */ (err).name, status },
            'Brevo template rejected; sending plain text instead',
          );
        }
      }
      await post({ to, ...content }, sender);
    },
  };
}

/**
 * @param {import('./config.js').Config} config
 * @param {Log} logger
 * @returns {Mailer}
 */
export function createMailerFromConfig(config, logger) {
  const transport =
    config.mailProvider === 'smtp'
      ? createSmtpTransport(config.smtpUrl, config.mailFrom)
      : config.mailProvider === 'brevo'
        ? createBrevoTransport(config.brevoApiKey, config.mailFrom, fetch, logger)
        : createConsoleTransport(logger);
  return createMailer(config, transport);
}
