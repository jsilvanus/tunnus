#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { loadConfig } from '../src/config.js';
import { createPool, migrate } from '../src/db.js';
import {
  createSubscription,
  rotateSubscriptionSecret,
  SUBJECT_EVENTS,
} from '../src/subjects/events.js';

const USAGE = `Usage:
  tunnus-subjects subscribe --client <client_id> --url <https url>
                  [--events user.deleted]
  tunnus-subjects list [--json]
  tunnus-subjects enable <id>
  tunnus-subjects disable <id>
  tunnus-subjects rotate-secret <id>
  tunnus-subjects --help

subscribe prints the signing secret once on stdout. Store it in the receiving service
and never log it. Reads DATABASE_URL and KEY_ENCRYPTION_SECRET from the environment.
Deliveries only run when SUBJECT_EVENTS_ENABLED=true on the server.
Events: ${SUBJECT_EVENTS.join(', ')}.
`;

/**
 * @param {string} msg
 * @returns {never}
 */
function fail(msg) {
  process.stderr.write(`${msg}\n\n${USAGE}`);
  process.exit(2);
}

const [command, ...rest] = process.argv.slice(2);
if (!command || command === '--help' || command === '-h') {
  process.stdout.write(USAGE);
  process.exit(0);
}

const config = loadConfig();
const pool = createPool(config.databaseUrl);
try {
  await migrate(pool);
  if (command === 'subscribe') {
    const { values } = parseArgs({
      args: rest,
      options: { client: { type: 'string' }, url: { type: 'string' }, events: { type: 'string' } },
      strict: true,
    });
    if (!values.client || !values.url) fail('subscribe needs --client and --url');
    const events = values.events ? values.events.split(',').map((e) => e.trim()) : undefined;
    const { id, secret } = await createSubscription(pool, config.keyEncryptionSecret, {
      clientId: values.client,
      url: values.url,
      events,
    });
    process.stdout.write(`subscription ${id} created\nsigning secret (shown once): ${secret}\n`);
  } else if (command === 'list') {
    const json = rest.includes('--json');
    const { rows } = await pool.query(
      `SELECT s.id, s.client_id, s.url, s.events, s.active, s.created_at,
              count(o.id) FILTER (WHERE o.delivered_at IS NULL AND NOT o.dead) AS pending,
              count(o.id) FILTER (WHERE o.dead) AS dead
         FROM subject_subscriptions s
         LEFT JOIN subject_event_outbox o ON o.subscription_id = s.id
        GROUP BY s.id ORDER BY s.id`,
    );
    if (json) process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
    else
      for (const r of rows)
        process.stdout.write(
          `${r.id}\t${r.active ? 'active' : 'disabled'}\t${r.client_id}\t${r.url}\t` +
            `events=${r.events.join(',')}\tpending=${r.pending}\tdead=${r.dead}\n`,
        );
  } else if (command === 'enable' || command === 'disable') {
    const id = Number(rest[0]);
    if (!Number.isInteger(id)) fail(`${command} needs a subscription id`);
    const { rowCount } = await pool.query(
      'UPDATE subject_subscriptions SET active = $2, updated_at = now() WHERE id = $1',
      [id, command === 'enable'],
    );
    if (!rowCount) fail(`no subscription ${id}`);
    process.stdout.write(`subscription ${id} ${command}d\n`);
  } else if (command === 'rotate-secret') {
    const id = Number(rest[0]);
    if (!Number.isInteger(id)) fail('rotate-secret needs a subscription id');
    const secret = await rotateSubscriptionSecret(pool, config.keyEncryptionSecret, id);
    if (!secret) fail(`no subscription ${id}`);
    process.stdout.write(
      `subscription ${id} secret rotated\nsigning secret (shown once): ${secret}\n`,
    );
  } else {
    fail(`unknown command "${command}"`);
  }
} finally {
  await pool.end();
}
