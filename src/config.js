import { parseServiceScopesConfig } from './oidc/serviceScopes.js';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { findLocalLogoFile, findLocalFaviconFile } from './branding.js';
import { parseDiscoveryUpstreams } from './services/discoveryFederation.js';
import { DEFAULT_THEME_COLORS, normalizeHex, setBrandTheme } from './web/theme.js';
import { isIP } from 'node:net';

/**
 * @param {NodeJS.ProcessEnv} env
 * @param {string} name
 * @param {number} fallback
 * @returns {number}
 */
function int(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a non-negative integer`);
  return n;
}

/**
 * Split a comma-separated list, trimming and dropping empty items.
 * @param {string | undefined} v
 * @returns {string[]}
 */
export function parseList(v) {
  return (v ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * A Brevo template id from an env var: unset or empty gives undefined; otherwise a positive integer.
 * @param {NodeJS.ProcessEnv} env
 * @param {string} name
 * @returns {number | undefined}
 */
function templateId(env, name) {
  const raw = env[name];
  if (raw === undefined || raw === '') return undefined;
  const n = Number(raw);
  if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(n))
    throw new Error(`${name} must be a positive integer`);
  return n;
}

/**
 * Brevo template ids per mail kind: BREVO_TEMPLATE_<KIND>_ID is the default and
 * BREVO_TEMPLATE_<KIND>_ID_FI / _SV / _EN override it for one locale. Read only when
 * MAIL_PROVIDER=brevo; for any other provider every id is undefined and nothing is checked.
 * @param {NodeJS.ProcessEnv} env
 * @param {string} mailProvider
 */
export function loadBrevoTemplates(env, mailProvider) {
  /** @param {'SIGNIN' | 'INACTIVE'} kind */
  const read = (kind) => {
    const base = `BREVO_TEMPLATE_${kind}_ID`;
    if (mailProvider !== 'brevo')
      return { default: undefined, fi: undefined, sv: undefined, en: undefined };
    return {
      default: templateId(env, base),
      fi: templateId(env, `${base}_FI`),
      sv: templateId(env, `${base}_SV`),
      en: templateId(env, `${base}_EN`),
    };
  };
  return { signin: read('SIGNIN'), inactive: read('INACTIVE') };
}

/**
 * Retention-related settings.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function loadRetentionConfig(env = process.env) {
  return {
    inactiveUserDeleteDays: int(env, 'INACTIVE_USER_DELETE_DAYS', 365),
    inactiveUserWarnDays: int(env, 'INACTIVE_USER_WARN_DAYS', 30),
    auditRetentionDays: int(env, 'AUDIT_RETENTION_DAYS', 365),
    auditIpRetentionDays: int(env, 'AUDIT_IP_RETENTION_DAYS', 30),
  };
}

/**
 * Agent account settings (docs/agent-accounts-plan.md). Off unless AGENTS_ENABLED=true.
 * AGENT_RESOURCE_URLS are https URLs, checked like MCP_RESOURCE_URLS.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function loadAgentsConfig(env = process.env) {
  const resourceUrls = parseList(env.AGENT_RESOURCE_URLS).map((u) => u.replace(/\/+$/, ''));
  for (const raw of resourceUrls) {
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      throw new Error('AGENT_RESOURCE_URLS entries must be https URLs');
    }
    if (parsed.protocol !== 'https:')
      throw new Error('AGENT_RESOURCE_URLS entries must be https URLs');
  }
  // Resources that never get an agent, whatever the client says (wins over AGENT_RESOURCE_URLS).
  const blockedResourceUrls = parseList(env.AGENT_BLOCKED_RESOURCE_URLS).map((u) =>
    u.replace(/\/+$/, ''),
  );
  for (const raw of blockedResourceUrls) {
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      throw new Error('AGENT_BLOCKED_RESOURCE_URLS entries must be https URLs');
    }
    if (parsed.protocol !== 'https:')
      throw new Error('AGENT_BLOCKED_RESOURCE_URLS entries must be https URLs');
  }
  const defaultDays = int(env, 'AGENT_DEFAULT_DAYS', 90);
  if (defaultDays < 1) throw new Error('AGENT_DEFAULT_DAYS must be at least 1');
  // Domains an agent's own address may use (docs/agent-accounts-plan.md, "Optional email address").
  // Lowercased, without a leading @; matched exactly. Empty means any domain.
  const emailDomains = [
    ...new Set(parseList(env.AGENT_EMAIL_DOMAINS).map((d) => d.toLowerCase().replace(/^@+/, ''))),
  ];
  return {
    enabled: env.AGENTS_ENABLED === 'true',
    ownerGroups: parseList(env.AGENT_OWNER_GROUPS),
    maxPerOwner: int(env, 'AGENT_MAX_PER_OWNER', 10),
    defaultDays,
    resourceUrls: [...new Set(resourceUrls)],
    blockedResourceUrls: [...new Set(blockedResourceUrls)],
    emailDomains,
  };
}

/**
 * Passkey settings (docs/passkeys-plan.md). Off unless PASSKEYS_ENABLED=true. The RP ID and
 * origins are checked only when the feature is on, so a disabled instance starts as before.
 * @param {NodeJS.ProcessEnv} env
 * @param {string} issuer
 */
export function loadPasskeysConfig(env, issuer) {
  const issuerUrl = new URL(issuer);
  const enabled = env.PASSKEYS_ENABLED === 'true';
  const rpId = (env.PASSKEY_RP_ID ?? '').trim().toLowerCase() || issuerUrl.hostname;
  const origins = parseList(env.PASSKEY_ORIGINS);
  const emailReverifyDays = int(env, 'PASSKEY_EMAIL_REVERIFY_DAYS', 90);
  const issuerOrigin = issuerUrl.origin;
  if (!enabled) {
    return {
      enabled,
      rpId,
      origins: origins.length ? origins : [issuerOrigin],
      emailReverifyDays,
    };
  }

  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(rpId)) {
    throw new Error(
      'PASSKEY_RP_ID must be a plain host name: letters, digits, hyphens and dots, no scheme, port or path',
    );
  }
  if (isIP(rpId) || /^\d+$/.test(rpId.split('.').at(-1) ?? '')) {
    throw new Error('PASSKEY_RP_ID must be a host name, not an IP address');
  }
  if (!rpId.includes('.') && rpId !== 'localhost') {
    throw new Error('PASSKEY_RP_ID must contain a dot, unless it is localhost');
  }
  const issuerHost = issuerUrl.hostname;
  if (issuerHost !== rpId && !issuerHost.endsWith('.' + rpId)) {
    throw new Error('PASSKEY_RP_ID must be the ISSUER host or a parent domain of it');
  }

  const originList = origins.length ? origins : [issuerOrigin];
  for (const o of originList) {
    let parsed;
    try {
      parsed = new URL(o);
    } catch {
      throw new Error('PASSKEY_ORIGINS entries must be origins such as https://host');
    }
    if (parsed.origin !== o) throw new Error('PASSKEY_ORIGINS entries must be exact origins');
    const local = parsed.hostname === 'localhost';
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && local))
      throw new Error('PASSKEY_ORIGINS entries must be https, or http for localhost');
    if (parsed.hostname !== rpId && !parsed.hostname.endsWith('.' + rpId))
      throw new Error('PASSKEY_ORIGINS entries must be at PASSKEY_RP_ID or below it');
  }
  if (!originList.includes(issuerOrigin))
    throw new Error('PASSKEY_ORIGINS must include the ISSUER origin');

  return { enabled, rpId, origins: originList, emailReverifyDays };
}

/**
 * Invitation settings (docs/invitations-plan.md). Off unless INVITES_ENABLED=true. A malformed
 * number always stops start-up. The range rules and the requirements (passkeys, INVITE_GROUPS) are
 * checked only when the feature is on, so a disabled instance with stale values still starts.
 * @param {NodeJS.ProcessEnv} env
 * @param {boolean} passkeysEnabled
 */
export function loadInvitesConfig(env, passkeysEnabled) {
  /** @param {string} name @param {number} fallback */
  const num = (name, fallback) => {
    const raw = env[name];
    if (raw === undefined || raw === '') return fallback;
    if (!/^\d+$/.test(raw.trim())) throw new Error(`${name} must be a whole number`);
    return Number(raw.trim());
  };
  const enabled = env.INVITES_ENABLED === 'true';
  const config = {
    enabled,
    groups: parseList(env.INVITE_GROUPS),
    minAge: num('INVITE_MIN_AGE', 15),
    defaultDays: num('INVITE_DEFAULT_DAYS', 7),
    maxDays: num('INVITE_MAX_DAYS', 30),
    maxUses: num('INVITE_MAX_USES', 100),
    accountInactiveDays: num('INVITE_ACCOUNT_INACTIVE_DAYS', 365),
    accountDeleteDays: num('INVITE_ACCOUNT_DELETE_DAYS', 30),
    pendingDays: num('INVITE_PENDING_DAYS', 14),
  };
  if (!enabled) return config;

  if (!passkeysEnabled) throw new Error('INVITES_ENABLED=true needs PASSKEYS_ENABLED=true');
  if (config.groups.length === 0) throw new Error('INVITES_ENABLED=true needs INVITE_GROUPS');
  if (config.minAge > 120) throw new Error('INVITE_MIN_AGE must be at most 120');
  if (config.maxDays < 1) throw new Error('INVITE_MAX_DAYS must be at least 1');
  if (config.defaultDays < 1 || config.defaultDays > config.maxDays)
    throw new Error('INVITE_DEFAULT_DAYS must be at least 1 and at most INVITE_MAX_DAYS');
  if (config.maxUses < 1) throw new Error('INVITE_MAX_USES must be at least 1');
  if (config.accountDeleteDays < 1)
    throw new Error('INVITE_ACCOUNT_DELETE_DAYS must be at least 1');
  if (config.pendingDays < 1) throw new Error('INVITE_PENDING_DAYS must be at least 1');
  return config;
}

/**
 * @typedef {{ name: string, purpose: string, location: string }} Processor
 */

/**
 * Read the processors of the privacy notice from PROCESSORS (inline JSON) or
 * PROCESSORS_FILE (path to a JSON file). Setting both is an error.
 * @param {NodeJS.ProcessEnv} env
 * @param {(path: string, encoding: 'utf8') => string} readFile
 * @returns {Processor[]}
 */
export function parseProcessors(env, readFile) {
  const inline = (env.PROCESSORS ?? '').trim();
  const file = (env.PROCESSORS_FILE ?? '').trim();
  if (inline && file) throw new Error('Set PROCESSORS or PROCESSORS_FILE, not both');
  if (!inline && !file) return [];

  let text = inline;
  let source = 'PROCESSORS';
  if (file) {
    source = 'PROCESSORS_FILE';
    try {
      text = readFile(file, 'utf8');
    } catch {
      throw new Error('PROCESSORS_FILE could not be read');
    }
  }

  /** @type {unknown} */
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`${source} must be valid JSON`);
  }
  if (!Array.isArray(data)) throw new Error(`${source} must be a JSON array`);

  return data.map((/** @type {any} */ item, i) => {
    const fields = /** @type {const} */ (['name', 'purpose', 'location']);
    const ok =
      item !== null &&
      typeof item === 'object' &&
      fields.every((k) => typeof item[k] === 'string' && item[k].trim() !== '');
    if (!ok)
      throw new Error(`${source} item ${i} must have non-empty string name, purpose and location`);
    return { name: item.name.trim(), purpose: item.purpose.trim(), location: item.location.trim() };
  });
}

/** The placeholder value used in .env.example. Never a real secret. */
const PLACEHOLDER = 'change-me';

/**
 * TRUST_PROXY: 'true' and 'false' stay booleans, an all-digit value becomes a hop count
 * (Express treats a numeric string as an address list, so '1' would trust nothing), and any
 * other value is kept as an address list.
 * @param {string} raw
 * @returns {boolean | number | string}
 */
export function parseTrustProxy(raw) {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (/^\d+$/.test(raw)) return Number(raw);
  return raw;
}

/**
 * Reject secrets that are too short or still the example placeholder.
 * KEY_ENCRYPTION_SECRET must be 32+ characters; each COOKIE_SECRETS item 16+.
 * @param {NodeJS.ProcessEnv} env
 */
function validateSecrets(env) {
  const keySecret = /** @type {string} */ (env.KEY_ENCRYPTION_SECRET);
  if (keySecret === PLACEHOLDER)
    throw new Error('KEY_ENCRYPTION_SECRET must not be the example placeholder');
  if (keySecret.length < 32)
    throw new Error('KEY_ENCRYPTION_SECRET must be at least 32 characters');
  for (const item of parseList(env.COOKIE_SECRETS)) {
    if (item.startsWith(PLACEHOLDER))
      throw new Error('COOKIE_SECRETS must not contain the example placeholder');
    if (item.length < 16) throw new Error('COOKIE_SECRETS items must be at least 16 characters');
  }
}

/**
 * Load and validate the whole configuration from the environment.
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ readFile?: (path: string, encoding: 'utf8') => string, existsSync?: (p: string) => boolean }} [io] injectable file system helpers
 */
export function loadConfig(env = process.env, io = {}) {
  const readFile =
    io.readFile ?? ((/** @type {string} */ p, /** @type {'utf8'} */ enc) => readFileSync(p, enc));
  const missing = ['ISSUER', 'DATABASE_URL', 'KEY_ENCRYPTION_SECRET', 'COOKIE_SECRETS'].filter(
    (k) => !env[k],
  );
  if (missing.length) throw new Error(`Missing required settings: ${missing.join(', ')}`);

  const issuer = /** @type {string} */ (env.ISSUER);
  const url = new URL(issuer);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('ISSUER must be http(s)');
  if (issuer.endsWith('/')) throw new Error('ISSUER must not end with a slash');
  const basePath = url.pathname === '/' ? '' : url.pathname;

  if (!['console', 'smtp', 'brevo'].includes(env.MAIL_PROVIDER ?? 'console'))
    throw new Error('MAIL_PROVIDER must be console, smtp or brevo');
  // The console provider writes sign-in codes to the log. Refuse it on a public (https) issuer
  // unless the operator opts in, so a forgotten MAIL_PROVIDER is caught at start-up.
  if ((env.MAIL_PROVIDER ?? 'console') === 'console' && url.protocol === 'https:') {
    if (env.ALLOW_CONSOLE_MAIL !== 'true')
      throw new Error(
        'MAIL_PROVIDER must be smtp or brevo for an https ISSUER (console logs sign-in codes); ' +
          'set ALLOW_CONSOLE_MAIL=true only for a non-production test instance',
      );
  }
  if (env.MAIL_PROVIDER === 'smtp' && !env.SMTP_URL)
    throw new Error('SMTP_URL is required for smtp');
  if (env.MAIL_PROVIDER === 'brevo' && !env.BREVO_API_KEY)
    throw new Error('BREVO_API_KEY is required for brevo');
  if (!['fi', 'sv', 'en'].includes(env.DEFAULT_LOCALE ?? 'en'))
    throw new Error('DEFAULT_LOCALE must be fi, sv or en');

  validateSecrets(env);

  const intervalHours = int(env, 'CLEANUP_INTERVAL_HOURS', 24);
  if (intervalHours < 1) throw new Error('CLEANUP_INTERVAL_HOURS must be at least 1');

  const mcpEnabled = env.MCP_ENABLED === 'true';
  const mcpOauthEnabled = mcpEnabled || env.MCP_OAUTH_ENABLED === 'true';
  const mcpResourceRaw = (env.MCP_RESOURCE_URL ?? '').trim().replace(/\/+$/, '');
  const mcpResourceUrl = mcpResourceRaw || `${issuer}/mcp`;
  if (mcpResourceRaw) {
    let parsed;
    try {
      parsed = new URL(mcpResourceRaw);
    } catch {
      throw new Error('MCP_RESOURCE_URL must be an http or https URL');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('MCP_RESOURCE_URL must be an http or https URL');
    }
  }
  const extraMcpResources = parseList(env.MCP_RESOURCE_URLS).map((u) => u.replace(/\/+$/, ''));
  for (const raw of extraMcpResources) {
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      throw new Error('MCP_RESOURCE_URLS entries must be http or https URLs');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('MCP_RESOURCE_URLS entries must be http or https URLs');
    }
  }
  const mcpResourceUrls = [...new Set([mcpResourceUrl, ...extraMcpResources])];
  const cimdAllowLoopback = env.CIMD_ALLOW_LOOPBACK === 'true';
  const cimdAllowedHosts = parseList(env.CIMD_ALLOWED_HOSTS).map((h) => h.toLowerCase());

  const trustProxy = parseTrustProxy(env.TRUST_PROXY ?? 'false');
  const passkeys = loadPasskeysConfig(env, issuer);
  const config = {
    issuer,
    basePath,
    databaseUrl: /** @type {string} */ (env.DATABASE_URL),
    port: int(env, 'PORT', 3000),
    keyEncryptionSecret: /** @type {string} */ (env.KEY_ENCRYPTION_SECRET),
    discoveryUpstreams: parseDiscoveryUpstreams(parseList(env.DISCOVERY_UPSTREAMS)),
    discoveryCorsOrigins: parseList(env.DISCOVERY_CORS_ORIGINS),
    cookieSecrets: parseList(env.COOKIE_SECRETS),
    trustProxy,
    clientsFile: env.CLIENTS_FILE ?? '',
    signupAllow: env.SIGNUP_EMAIL_ALLOW ?? '',
    signupDeny: env.SIGNUP_EMAIL_DENY ?? '',
    defaultGroups: parseList(env.DEFAULT_GROUPS),
    sessionTtlDays: int(env, 'SESSION_TTL_DAYS', 14),
    totpEmailReverifyDays: int(env, 'TOTP_EMAIL_REVERIFY_DAYS', 7),
    mailProvider: /** @type {'console' | 'smtp' | 'brevo'} */ (env.MAIL_PROVIDER ?? 'console'),
    mailFrom: env.MAIL_FROM ?? `${env.BRAND_NAME ?? 'Tunnus'} <no-reply@localhost>`,
    smtpUrl: env.SMTP_URL ?? '',
    brevoApiKey: env.BREVO_API_KEY ?? '',
    brevoTemplates: loadBrevoTemplates(env, env.MAIL_PROVIDER ?? 'console'),
    mailRelayToken: env.MAIL_RELAY_TOKEN ?? '',
    vapid: {
      publicKey: env.VAPID_PUBLIC_KEY ?? '',
      privateKey: env.VAPID_PRIVATE_KEY ?? '',
      subject: env.VAPID_SUBJECT ?? 'mailto:it@riihimaenseurakunta.fi',
    },
    limits: {
      perEmailPerHour: int(env, 'RATE_LIMIT_EMAIL_PER_HOUR', 5),
      perIpPerHour: int(env, 'RATE_LIMIT_IP_PER_HOUR', 20),
      mailPerDay: int(env, 'MAIL_DAILY_CAP', 500),
      anonymousPerIpPerMinute: int(env, 'RATE_LIMIT_ANON_PER_IP_PER_MINUTE', 30),
      anonymousIpRetentionSeconds: int(env, 'RATE_LIMIT_ANON_IP_RETENTION_SECONDS', 60),
      // Choices of an agent to continue as, per IP and minute (docs/agent-accounts-plan.md, phase 5).
      continueAsPerIpPerMinute: int(env, 'RATE_LIMIT_CONTINUE_AS_PER_IP_PER_MINUTE', 20),
    },
    controller: {
      name: env.CONTROLLER_NAME ?? '',
      contact: env.CONTROLLER_CONTACT ?? '',
      url: env.CONTROLLER_URL ?? '',
    },
    brand: (() => {
      let logoUrl = env.BRAND_LOGO_URL ?? '';
      if (!logoUrl) {
        const logoFile = findLocalLogoFile(env.BRAND_LOGO_FILE, io);
        if (logoFile) {
          const ext = path.extname(logoFile).toLowerCase() || '.png';
          logoUrl = `${basePath}/logo${ext}`;
        }
      }
      let faviconUrl = (env.BRAND_FAVICON_URL ?? '').trim();
      if (!faviconUrl) {
        const faviconFile = findLocalFaviconFile(env.BRAND_FAVICON_FILE, io);
        if (faviconFile) {
          const ext = path.extname(faviconFile).toLowerCase() || '.ico';
          faviconUrl = `${basePath}/favicon${ext}`;
        }
      }
      return {
        name: env.BRAND_NAME ?? 'Tunnus',
        logoUrl,
        color: normalizeHex(env.BRAND_COLOR) ?? DEFAULT_THEME_COLORS.primary,
        themeColors: {
          secondary: normalizeHex(env.BRAND_SECONDARY_COLOR) ?? DEFAULT_THEME_COLORS.secondary,
          success: normalizeHex(env.BRAND_SUCCESS_COLOR) ?? DEFAULT_THEME_COLORS.success,
          warning: normalizeHex(env.BRAND_WARNING_COLOR) ?? DEFAULT_THEME_COLORS.warning,
          danger: normalizeHex(env.BRAND_DANGER_COLOR) ?? DEFAULT_THEME_COLORS.danger,
          info: normalizeHex(env.BRAND_INFO_COLOR) ?? DEFAULT_THEME_COLORS.info,
        },
        privacyNoticeUrl: env.PRIVACY_NOTICE_URL ?? '',
        copyright: (env.BRAND_COPYRIGHT ?? env.BRAND_COPYRIGHT_NOTICE ?? '').trim(),
        tagline: (env.BRAND_TAGLINE ?? env.BRAND_SUBTITLE ?? '').trim(),
        termsUrl: (env.BRAND_TERMS_URL ?? env.TERMS_URL ?? '').trim(),
        supportUrl: (env.BRAND_SUPPORT_URL ?? env.SUPPORT_URL ?? '').trim(),
        faviconUrl,
      };
    })(),
    defaultLocale: /** @type {'fi' | 'sv' | 'en'} */ (env.DEFAULT_LOCALE ?? 'en'),
    retention: loadRetentionConfig(env),
    keyRetiredGraceDays: int(env, 'KEY_RETIRED_GRACE_DAYS', 7),
    keyReloadIntervalSeconds: int(env, 'KEY_RELOAD_INTERVAL_SECONDS', 60),
    adminValidateResponses: env.ADMIN_VALIDATE_RESPONSES === 'true',
    metricsBearerToken: env.METRICS_BEARER_TOKEN ?? '',
    privacy: {
      dpoContact: env.DPO_CONTACT ?? '',
      processors: parseProcessors(env, readFile),
    },
    cleanup: {
      disabled: env.CLEANUP_DISABLED === 'true',
      startDelaySeconds: int(env, 'CLEANUP_START_DELAY_SECONDS', 60),
      intervalHours,
    },
    // Subject events (user.deleted to subscribed services). Off by default: nothing is sent until
    // SUBJECT_EVENTS_ENABLED=true and an operator adds a subscription (bin/tunnus-subjects.js).
    subjectEvents: {
      enabled: env.SUBJECT_EVENTS_ENABLED === 'true',
      intervalSeconds: int(env, 'SUBJECT_EVENTS_INTERVAL_SECONDS', 30),
    },
    // Resource indicator the subject lookup accepts; a client must list it in allowed_resources.
    subjectLookupResource: env.SUBJECT_LOOKUP_RESOURCE ?? '',
    subjectLookupRatePerMinute: int(env, 'SUBJECT_LOOKUP_RATE_PER_MINUTE', 60),
    allowedResourceOrigins: parseList(env.ALLOWED_RESOURCE_ORIGINS),
    // Agent accounts (off by default); see loadAgentsConfig.
    agents: loadAgentsConfig(env),
    // Passkey sign-in (off by default); see loadPasskeysConfig.
    passkeys,
    // Invitations (off by default); see loadInvitesConfig. Needs passkeys.
    invites: loadInvitesConfig(env, passkeys.enabled),
    // Service scope families (print printers, new capabilities); see src/oidc/serviceScopes.js.
    serviceScopes: parseServiceScopesConfig(env.SERVICE_SCOPES),
    mcp: {
      enabled: mcpEnabled,
      oauthEnabled: mcpOauthEnabled,
      resourceUrl: mcpResourceUrl,
      resourceUrls: mcpResourceUrls,
      cimdAllowLoopback,
      cimdAllowedHosts,
    },
  };
  setBrandTheme(config.brand);
  return config;
}

/** @typedef {ReturnType<typeof loadConfig>} Config */

/**
 * Load clients from a JSON file. String values of the form `${NAME}` or `${NAME:-default}`
 * are replaced with the environment variable NAME or the given default.
 * If a variable is unset and has no default fallback, an error is thrown.
 * If any default fallback is used for a client, that client is marked as `disabled: true`.
 * @param {string} file
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Record<string, any>[]}
 */
export function loadClients(file, env = process.env) {
  if (!file) return [];
  const clients = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(clients)) throw new Error('CLIENTS_FILE must contain a JSON array');
  return clients.map((c) => {
    let usedDefault = false;
    const resolved = Object.fromEntries(
      Object.entries(c).map(([k, v]) => [
        k,
        typeof v === 'string'
          ? v.replace(/\$\{([A-Z0-9_]+)(?::-([^}]*))?\}/g, (_, n, fallback) => {
              if (env[n] !== undefined) return env[n];
              if (fallback !== undefined) {
                usedDefault = true;
                return fallback;
              }
              throw new Error(`Client file references unset ${n}`);
            })
          : v,
      ]),
    );
    if (usedDefault) {
      resolved.disabled = true;
    }
    return resolved;
  });
}
