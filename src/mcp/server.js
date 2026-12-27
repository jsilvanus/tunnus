import { readFileSync } from 'node:fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import { ApiError, describeApiError } from '../client/http.js';
import {
  clearCommitList,
  getFixedTimeRemainingMs,
  isFixedTimeRunning,
  loadMcpState,
  resolveMcpStatePath,
  saveMcpState,
  stageAction,
} from '../client/mcpState.js';
import { clientOperations } from '../client/operations.js';
import { checkEntries } from './checks.js';
import { reasonText } from './reasons.js';
import { MAX_STAGED } from './entries.js';
import { sentencesFor } from './describe.js';
import {
  isReferenceSchema,
  mapOperationInput,
  mapOperationReferences,
  maskEarlierEntries,
  projectOperationOutput,
  REDACTED_MCP_USER,
  scrubEmailAddresses,
} from './identity.js';

/** @typedef {import('../client/operations.js').ClientOperation} ClientOperation */

export const SERVER_NAME = 'tunnus';
export const SERVER_VERSION = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
).version;

/** Direct identity fields of a staged body. Their plain values are not shown in restricted modes. */
const STAGED_IDENTITY_FIELDS = new Set(['email', 'display_name', 'title', 'phone_number']);

/**
 * Restricted modes: a staged value under an identity field (at any depth) shows as the fixed
 * redacted value, unless it is a pseudo:/ref: reference that the client itself can use. Other
 * values are copied as they are.
 * @param {any} value
 * @returns {any}
 */
export function redactStagedIdentity(value) {
  if (Array.isArray(value)) return value.map(redactStagedIdentity);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => {
      if (!STAGED_IDENTITY_FIELDS.has(key)) return [key, redactStagedIdentity(child)];
      if (child === null || child === undefined) return [key, child];
      if (typeof child === 'string' && /^(pseudo|ref):/.test(child)) return [key, child];
      return [key, REDACTED_MCP_USER];
    }),
  );
}

/**
 * The paragraph about people in a restricted mode (docs/mcp-unlinkable-identities.md).
 * @param {'pseudo_ref' | 'ref_only'} mode
 */
function restrictedPeopleInstructions(mode) {
  const common =
    'In this restricted identity mode the signed-in user is `self`. ' +
    'References (`ref:`) work only in this session: list again if one is refused. ' +
    'Do not try to find out who a pseudonym or a reference is, or to match them.';
  if (mode === 'ref_only') {
    return common + ' People come as references from listings.';
  }
  return (
    common +
    ' When the user names a person, call listPseudonyms, match what the user said against the ' +
    'label and spoken_forms, use the exact `value`, and ask the user if several fit or none does.'
  );
}

/**
 * @param {string} [accountUrl]
 * @param {{ cli?: boolean, mode?: 'open' | 'pseudo_ref' | 'ref_only' }} [options] `cli: false` leaves out
 *   the CLI (the hosted server's list is not the CLI's local state file). `mode` other than `open`
 *   adds the paragraph about people.
 */
export function serverInstructions(
  accountUrl = '/account/changes',
  { cli = true, mode = 'open' } = {},
) {
  return (
    'Tunnus admin API. Each tool is one operation of the admin API. Mutative actions are staged ' +
    'into a commit list unless a 15-minute fixed-time window is active. ' +
    `Users can manage the 15-minute lease, lock/unlock the commit list, and review/execute staged actions at ${accountUrl}${cli ? ' (or via CLI)' : ''}. ` +
    (cli
      ? 'Admin token management is not available here; it needs the tunnus CLI.'
      : 'Admin token management is not available here.') +
    (mode === 'open' ? '' : ' ' + restrictedPeopleInstructions(mode))
  );
}

export const INSTRUCTIONS = serverInstructions();

/**
 * @typedef {{
 *   name: string,
 *   title: string,
 *   description: string,
 *   inputSchema: any,
 *   annotations: Record<string, boolean | string>,
 *   operation: ClientOperation | null,
 * }} McpTool
 */

/**
 * The description of a user-reference input in a restricted mode (what the client may pass).
 * @param {string} mode
 * @param {unknown} annotation `x-tunnus-user-reference`: true, or 'allow_unlinked'
 */
function referenceInputDescription(mode, annotation) {
  if (annotation === 'allow_unlinked') {
    return mode === 'ref_only'
      ? 'ref:<handle> of a person without an account (from a listing in this session). Never self, names, e-mail addresses or ids.'
      : 'pseudo:<label> or ref:<handle> of a person without an account. Never self, names, e-mail addresses or ids.';
  }
  return mode === 'ref_only'
    ? 'self, or a ref:<handle> from a listing in this session. Never names, e-mail addresses or ids.'
    : 'self, the exact value from listPseudonyms, or a ref:<handle> from a listing in this session. Never names, e-mail addresses or ids.';
}

/**
 * @param {any} schema
 * @param {string} mode
 * @returns {any}
 */
function identityInputSchema(schema, mode) {
  if (!schema || typeof schema !== 'object') return schema;
  if (mode !== 'open' && Boolean(schema['x-tunnus-user-reference'])) {
    return {
      type: 'string',
      description: referenceInputDescription(mode, schema['x-tunnus-user-reference']),
    };
  }
  if (Array.isArray(schema)) return schema.map((item) => identityInputSchema(item, mode));
  return Object.fromEntries(
    Object.entries(schema).map(([key, value]) => [
      key,
      key === 'properties' && value && typeof value === 'object'
        ? Object.fromEntries(
            Object.entries(value).map(([name, child]) => [name, identityInputSchema(child, mode)]),
          )
        : ['items', 'oneOf', 'anyOf', 'allOf'].includes(key)
          ? identityInputSchema(value, mode)
          : value,
    ]),
  );
}
/**
 * The JSON Schema of a tool's input: path and query parameters as properties, the request body as `body`.
 * @param {ClientOperation} op
 */
function inputSchemaFor(op, mode = 'open') {
  /** @type {Record<string, any>} */
  const properties = {};
  /** @type {string[]} */
  const required = [];
  for (const p of [...op.pathParams, ...op.queryParams]) {
    if (mode !== 'open' && (p.sensitiveUserSearch || p.restrictedHidden)) continue;
    properties[p.name] = identityInputSchema(
      p.description ? { ...p.schema, description: p.description } : p.schema,
      mode,
    );
    if (p.required) required.push(p.name);
  }
  if (op.bodySchema) {
    if ('body' in properties)
      throw new Error(`${op.operationId}: parameter named body clashes with the body`);
    properties.body = identityInputSchema(op.bodySchema, mode);
    if (op.bodyRequired) required.push('body');
  }
  return {
    type: 'object',
    properties,
    ...(required.length ? { required } : {}),
    additionalProperties: false,
  };
}

/**
 * Hints: GET is read-only; GET, PUT and DELETE are idempotent; DELETE, updateUser and destructive ops are destructive.
 * @param {ClientOperation} op
 */
function annotationsFor(op) {
  return {
    title: op.summary,
    readOnlyHint: op.method === 'get',
    destructiveHint: Boolean(
      op.destructive || op.method === 'delete' || op.operationId === 'updateUser',
    ),
    idempotentHint: ['get', 'put', 'delete'].includes(op.method),
    openWorldHint: false,
  };
}

export const COMMIT_LIST_TOOLS = /** @type {McpTool[]} */ ([
  {
    name: 'getCommitList',
    title: 'Get staged commit list and mutative status',
    description:
      'Inspect the list of staged mutative actions and check if a 15-minute fixed-time window is active.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      title: 'Get staged commit list and mutative status',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    operation: null,
  },
  {
    name: 'executeCommitList',
    title: 'Execute staged commit list',
    description:
      'Execute all staged mutative actions against the admin API in order. Can only be executed by MCP if the 15-minute fixed-time window is active and the list is locked.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      title: 'Execute staged commit list',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    operation: null,
  },
  {
    name: 'clearCommitList',
    title: 'Clear staged commit list',
    description: 'Clear all staged mutative actions without executing them.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      title: 'Clear staged commit list',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    operation: null,
  },
]);

/** The description a restricted listing gets, on top of the operation's summary. */
const RESTRICTED_LISTING_NOTE =
  'People come as references of this session, in random order; a reference and a pseudonym are ' +
  'never shown as the same person, do not try to match them.';

/**
 * The MCP tools: all exposed operations (including mutative ones) plus commit list tools.
 * Operations marked `x-tunnus-mcp: false` stay excluded. In a restricted mode the operations marked
 * `x-tunnus-restricted: false` are left out and those marked `x-tunnus-restricted-only` are added.
 * @param {any} spec
 * @returns {McpTool[]}
 */
export function mcpTools(spec, mode = 'open') {
  const ops = clientOperations(spec)
    .filter((op) => op.mcp)
    .filter((op) => (mode === 'open' ? !op.restrictedOnly : op.restricted !== false))
    .map((op) => ({
      name: op.operationId,
      title: op.summary,
      description: descriptionFor(op, mode),
      inputSchema: inputSchemaFor(op, mode),
      annotations: annotationsFor(op),
      operation: op,
    }));
  return [...ops, ...COMMIT_LIST_TOOLS];
}

/**
 * @param {ClientOperation} op
 * @param {string} mode
 */
function descriptionFor(op, mode) {
  if (mode === 'open') return op.description ? `${op.summary}\n\n${op.description}` : op.summary;
  if (op.operationId === 'listPseudonyms') {
    return op.description ? `${op.summary}\n\n${op.description}` : op.summary;
  }
  if (op.operationId === 'listUsers' || op.operationId === 'listGroupMembers') {
    return `${op.summary}\n\n${RESTRICTED_LISTING_NOTE}`;
  }
  // Only an operation that takes a person says how to name one; the others keep the summary alone.
  if (!takesUserReference(op)) return op.summary;
  const people =
    mode === 'pseudo_ref'
      ? 'People are `self`, an exact value from listPseudonyms, or a ref:<handle> from this session. Never use names, e-mail addresses or ids.'
      : 'People are `self` or a ref:<handle> from this session. Never use names, e-mail addresses or ids.';
  return op.summary + String.fromCharCode(10, 10) + people;
}

/**
 * True when a parameter or a part of the request body is annotated as a user reference.
 * @param {any} schema
 * @returns {boolean}
 */
function schemaTakesUserReference(schema) {
  if (!schema || typeof schema !== 'object') return false;
  if (isReferenceSchema(schema)) return true;
  if (schemaTakesUserReference(schema.items)) return true;
  if (Object.values(schema.properties ?? {}).some((child) => schemaTakesUserReference(child))) {
    return true;
  }
  return [...(schema.oneOf ?? []), ...(schema.anyOf ?? []), ...(schema.allOf ?? [])].some(
    (branch) => schemaTakesUserReference(branch),
  );
}

/** @param {ClientOperation} op */
function takesUserReference(op) {
  return (
    [...op.pathParams, ...op.queryParams].some((p) => isReferenceSchema(p.schema)) ||
    schemaTakesUserReference(op.bodySchema)
  );
}

/** @param {string} text */
function errorResult(text) {
  return { isError: true, content: [{ type: 'text', text }] };
}

/**
 * A staged entry without its `identity` record (open-mode answers never show it).
 * @param {any} item
 * @returns {any}
 */
function withoutIdentity(item) {
  return Object.fromEntries(Object.entries(item).filter(([key]) => key !== 'identity'));
}

/**
 * The view of one staged entry in a restricted mode, built only from its `identity` record (the
 * arguments as the client wrote them). Each user reference shows as `self`; a `ref:` only in the
 * session that staged it; a `pseudo:` only in pseudo_ref and while its label still points at the
 * subject it was staged with; anything else is `redacted`. An entry without `identity` (staged in
 * open mode, or by an older version) shows every reference as `redacted`.
 * @param {any} item
 * @param {{
 *   mode: 'open' | 'pseudo_ref' | 'ref_only',
 *   sessionHash: string | null,
 *   currentLabels: Map<string, string> | null,
 *   op: ClientOperation | undefined,
 *   labelsAsWritten?: boolean,
 * }} options `labelsAsWritten`: the local program cannot compare labels (the API resolves them when the
 *   entry runs), so a pseudo: value shows as written in pseudo_ref
 * @returns {any}
 */
export function restrictedView(
  item,
  { mode, sessionHash, currentLabels, op, labelsAsWritten = false },
) {
  const identity = item.identity ?? null;
  /** @param {unknown} value */
  const viewRef = (value) => {
    if (typeof value !== 'string' || !identity) return REDACTED_MCP_USER;
    if (value === 'self') return 'self';
    if (value.startsWith('ref:')) {
      return sessionHash !== null && identity.session === sessionHash ? value : REDACTED_MCP_USER;
    }
    if (value.startsWith('pseudo:') && mode === 'pseudo_ref') {
      if (labelsAsWritten) return value;
      const staged = identity.labels?.[value];
      return typeof staged === 'string' && currentLabels?.get(value) === staged
        ? value
        : REDACTED_MCP_USER;
    }
    return REDACTED_MCP_USER;
  };
  const source = identity ?? { params: item.params ?? {}, body: item.body };
  const mapped = op
    ? mapOperationReferences(op, source.params ?? {}, source.body, viewRef)
    : { params: source.params ?? {}, body: source.body };
  // An invitation reference shows only in the session that staged it. The stored id never shows.
  /** @param {unknown} value */
  const viewInvitation = (value) =>
    typeof value === 'string' &&
    value.startsWith('inv:') &&
    identity &&
    sessionHash !== null &&
    identity.session === sessionHash
      ? value
      : REDACTED_MCP_USER;
  for (const p of op?.pathParams ?? []) {
    if (p.invitationReference === true && Object.hasOwn(source.params ?? {}, p.name)) {
      mapped.params = { ...mapped.params, [p.name]: viewInvitation(source.params[p.name]) };
    }
  }
  if (item.operationId === 'createInvitation' && mapped.body && typeof mapped.body === 'object') {
    // The purpose is typed by a leader and may name a person. Another session of this owner does not see it.
    mapped.body = { ...mapped.body, purpose: 'not shown' };
  }
  return {
    id: item.id,
    operationId: item.operationId,
    command: item.command,
    summary: item.summary,
    stagedAt: item.stagedAt,
    params: redactStagedIdentity(scrubEmailAddresses(mapped.params)),
    body: redactStagedIdentity(scrubEmailAddresses(mapped.body)),
    stagedBy: { label: 'MCP client' },
  };
}

/** The text of a failure in a restricted mode that does not say what went wrong. */
const GENERIC_FAILURE =
  'The operation failed. Check the supplied reference and permissions, then try again.';

/**
 * A failure of an API call made by the local program in a restricted mode. The API's own message is
 * not passed on; a 400 on a user reference gets the hosted wording.
 * @param {ApiError} err
 * @param {ClientOperation | undefined} op
 * @param {string} mode
 */
function remoteFailureText(err, op, mode) {
  if (err.status === 400 && op && takesUserReference(op)) {
    return identityFailureText({}, mode);
  }
  return GENERIC_FAILURE;
}

/**
 * The text of a failure while a user reference is resolved or shown (restricted modes only).
 * @param {unknown} err
 * @param {string} mode
 * @returns {string}
 */
function identityFailureText(err, mode) {
  const code = /** @type {{ code?: string } | null | undefined} */ (err)?.code;
  if (code === 'identity_session_required') {
    return (
      'This client keeps no MCP session, so references cannot be used. Reconnect the connector; ' +
      (mode === 'ref_only'
        ? 'if it still fails, use self.'
        : 'if it still fails, use listPseudonyms and self.')
    );
  }
  if (code === 'target_not_linked') return 'This identity is not linked to a Tunnus account.';
  if (code === 'target_already_linked') {
    return 'This identity is already linked to a Tunnus account.';
  }
  return mode === 'ref_only'
    ? 'Unknown or expired user reference. List again to get a new reference.'
    : 'Unknown or expired user reference. List again to get a new reference, or use the exact value from listPseudonyms.';
}

/**
 * The identity of a local MCP program in a restricted mode: its mode, and the session of this process
 * (the hash, which entries record, and the key, which the CLI sends when it runs them).
 * @typedef {{ mode: 'pseudo_ref' | 'ref_only', sessionHash: string, sessionKey: string }} RemoteIdentity
 */

/**
 * An MCP server over the admin API, with the low-level SDK `Server`.
 * `callApi` performs one operation: `(op, { params, body }) => { status, body }`, and throws ApiError.
 * `remoteIdentity` (restricted modes, local program): the API maps and projects every call, so this server
 * only restricts the tools, stages with the session of its process, and shows staged entries.
 * `identity` (restricted modes, hosted endpoint): `begin()` gives the per-call object (forms, labels,
 * lookups, resolve and represent); nothing it holds lives longer than one tool call. `recordLookup`
 * writes the audit event of a pseudonym lookup; `currentLabels()` gives the owner's labels now.
 * @param {{
 *   spec: any,
 *   callApi: (op: ClientOperation, args: { params: Record<string, unknown>, body?: unknown }) => Promise<{ status: number, body: any }>,
 *   state?: import('../client/mcpState.js').McpState,
 *   stateStore?: any,
 *   statePath?: string,
 *   issuer?: string,
 *   accountUrl?: string,
 *   userId?: string,
 *   actor?: { userId?: string, email?: string, label?: string } | null,
 *   remoteIdentity?: RemoteIdentity | null,
 *   identity?: {
 *     mode: 'open' | 'pseudo_ref' | 'ref_only',
 *     sessionHash?: string | null,
 *     begin: () => any,
 *     currentLabels: () => Promise<Map<string, string>>,
 *     recordLookup: (lookup: { userId: string | null, pseudonymId: string, operation: string }) => Promise<void>,
 *   } | null,
 *   loadState?: typeof loadMcpState,
 *   saveState?: typeof saveMcpState,
 *   readFile?: (path: string) => string,
 *   writeFile?: (path: string, content: string) => void,
 *   mkdir?: (path: string, options: { recursive: boolean }) => void,
 * }} deps
 */
export function createMcpServer({
  spec,
  callApi,
  state: memoryState,
  stateStore,
  statePath,
  issuer,
  accountUrl,
  userId,
  actor,
  identity = null,
  remoteIdentity = null,
  loadState = loadMcpState,
  saveState = saveMcpState,
  readFile,
  writeFile,
  mkdir,
}) {
  // `remoteIdentity` (the local program, tunnus-mcp.js): the admin API maps and projects; this server
  // only stages and shows what the API's session of this process allows.
  const remote = remoteIdentity !== null;
  const identityMode = remoteIdentity?.mode ?? identity?.mode ?? 'open';
  const restricted = identityMode !== 'open';
  // A staged-only tool runs only on the changes page, so the local program does not offer it.
  const tools = mcpTools(spec, identityMode).filter(
    (t) => !(!stateStore && t.operation?.stagedOnly === true),
  );
  const byName = new Map(tools.map((t) => [t.name, t]));
  const operations = clientOperations(spec);
  const opsById = new Map(operations.map((o) => [o.operationId, o]));

  const resolvedAccountUrl =
    accountUrl || (issuer ? `${issuer}/account/changes` : '/account/changes');

  /** @returns {Promise<import('../client/mcpState.js').McpState>} */
  const getState = async () => {
    if (stateStore) return await stateStore.getState(userId);
    if (memoryState) return memoryState;
    const resolvedPath = statePath ?? resolveMcpStatePath();
    return loadState({ statePath: resolvedPath, readFile });
  };

  /** @param {import('../client/mcpState.js').McpState} s */
  const persistState = async (s) => {
    if (stateStore || memoryState) return;
    const resolvedPath = statePath ?? resolveMcpStatePath();
    saveState({ statePath: resolvedPath, state: s, writeFile, mkdir });
  };

  // The hosted server (stateStore) keeps its list in the database, which the CLI cannot reach.
  const cli = !stateStore;
  const cliCommit = cli ? ' (or CLI with "tunnus mcp commit")' : '';
  const cliStage = cli ? ' (or run "tunnus mcp commit" on CLI)' : '';
  const instructions = serverInstructions(resolvedAccountUrl, { cli, mode: identityMode });
  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {} }, instructions },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map(({ name, title, description, inputSchema, annotations }) => ({
      name,
      title,
      description,
      inputSchema,
      annotations,
    })),
  }));

  /**
   * One tool call. In a restricted mode nothing it throws reaches the client (see the handler below).
   * @param {any} request
   * @param {any} call the per-call identity object (null in open mode)
   */
  const runTool = async (request, call) => {
    const tool = byName.get(request.params.name);
    if (!tool) throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${request.params.name}`);
    const args = /** @type {Record<string, unknown>} */ (request.params.arguments ?? {});

    const unknown = Object.keys(args).filter((k) => !(k in tool.inputSchema.properties));
    if (unknown.length) return errorResult(`Unknown argument: ${unknown.join(', ')}`);
    const missing = /** @type {string[]} */ (tool.inputSchema.required ?? []).filter(
      (k) => args[k] === undefined,
    );
    if (missing.length) return errorResult(`Missing required argument: ${missing.join(', ')}`);

    // Handle commit-list specific tools
    if (tool.name === 'getCommitList') {
      const state = await getState();
      const remainingSeconds = Math.round(getFixedTimeRemainingMs(state) / 1000);
      const running = isFixedTimeRunning(state);
      let commitList;
      if (!restricted) {
        // The stored entries are listed as they are; `identity` is a restricted-mode record only.
        const listed = state.commitList.map(withoutIdentity);
        const sentences = await sentencesFor(listed, {
          locale: 'en',
          mode: 'open',
          callApi,
          getUserOp: opsById.get('getUser'),
          getGroupOp: opsById.get('getGroup'),
        });
        commitList = listed.map((item, i) => ({ ...item, sentence: sentences[i] }));
      } else {
        // Restricted: built only from the `identity` record (restrictedView); nothing else is read.
        const currentLabels = remote ? null : await identity?.currentLabels();
        const views = state.commitList.map((item) =>
          restrictedView(item, {
            mode: identityMode,
            sessionHash: call.sessionHash,
            currentLabels: currentLabels ?? null,
            op: opsById.get(item.operationId),
            labelsAsWritten: remote,
          }),
        );
        const sentences = await sentencesFor(views, { locale: 'en', mode: identityMode });
        commitList = views.map((item, i) => ({ ...item, sentence: sentences[i] }));
      }
      const data = {
        mode: state.mode ?? (running ? 'direct' : 'commit-list'),
        fixedTimeRunning: running,
        fixedTimeUntil: state.fixedTimeUntil,
        remainingSeconds,
        listLocked: Boolean(state.listLocked),
        commitList,
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
        structuredContent: data,
      };
    }

    if (tool.name === 'clearCommitList') {
      const lockedMessage =
        `The commit list is locked for review or execution and cannot be cleared. ` +
        `Direct the user to ${resolvedAccountUrl} to unlock the list first.`;
      if (stateStore?.clearCommitList) {
        const res = await stateStore.clearCommitList({ userId, refuseLocked: true });
        if (res?.busy) {
          return errorResult('A run of the commit list is in progress. Try again in a moment.');
        }
        if (res?.ok === false) return errorResult(lockedMessage);
      } else {
        const state = await getState();
        if (state.listLocked) return errorResult(lockedMessage);
        clearCommitList(state);
        await persistState(state);
      }
      return {
        content: [{ type: 'text', text: 'Commit list cleared.' }],
        structuredContent: { cleared: true },
      };
    }

    if (tool.name === 'executeCommitList') {
      if (restricted) {
        return errorResult(
          `Executing staged actions is disabled for MCP in restricted identity mode (${identityMode}). ` +
            `Review and execute the staged commit list on the web interface at ${resolvedAccountUrl}${cliCommit}.`,
        );
      }
      const state = await getState();
      if (!isFixedTimeRunning(state)) {
        return errorResult(
          'Commit list can only be executed by MCP when a fixed-time window is running. ' +
            `Execute it on the web interface at ${resolvedAccountUrl}${cliCommit}, or activate a 15-minute window at ${resolvedAccountUrl}.`,
        );
      }
      if (!state.listLocked) {
        return errorResult(
          `The commit list must be locked before execution to prevent concurrent additions. Visit ${resolvedAccountUrl} to lock and review the list before execution.`,
        );
      }
      if (state.commitList.length === 0) {
        return {
          content: [{ type: 'text', text: 'Commit list is empty.' }],
          structuredContent: { executed: [] },
        };
      }
      if (stateStore?.executeCommitList) {
        const res = await stateStore.executeCommitList({ userId, callApi, opsById });
        if (!res.ok) return errorResult(res.error);
        const left = res.skipped?.length ?? 0;
        return {
          content: [
            {
              type: 'text',
              text:
                `Executed ${res.executed.length} action(s) from commit list.` +
                (left > 0
                  ? ` ${left} invitation(s) stay on the list: they run only on the changes page at ${resolvedAccountUrl}.`
                  : ''),
            },
          ],
          structuredContent: { executed: res.executed },
        };
      }

      /** @type {any[]} */
      const executed = [];
      while (state.commitList.length > 0) {
        const item = state.commitList[0];
        const op = opsById.get(item.operationId);
        if (!op) {
          await persistState(state);
          return errorResult(`Unknown operation in commit list: ${item.operationId}`);
        }
        try {
          const res = await callApi(op, { params: item.params, body: item.body });
          executed.push({
            id: item.id,
            operationId: item.operationId,
            command: item.command,
            status: res.status,
            body: res.body,
          });
          state.commitList.shift();
          await persistState(state);
        } catch (err) {
          await persistState(state);
          if (err instanceof ApiError) {
            return errorResult(
              `Failed executing ${item.command} (${item.id}):\n${describeApiError(err).join('\n')}`,
            );
          }
          throw err;
        }
      }
      return {
        content: [
          { type: 'text', text: `Executed ${executed.length} action(s) from commit list.` },
        ],
        structuredContent: { executed },
      };
    }

    if (!tool.operation) {
      throw new McpError(ErrorCode.InternalError, `No operation for ${tool.name}`);
    }

    const { body, ...rawParams } = args;
    let params = rawParams;
    let mappedBody = body;
    if (restricted && !remote) {
      try {
        const mapped = await mapOperationInput(tool.operation, rawParams, body, (value, options) =>
          call.resolveUser(value, options),
        );
        params = mapped.params;
        mappedBody = mapped.body;
      } catch (err) {
        return errorResult(identityFailureText(err, identityMode));
      }
    }
    const isMutative = tool.operation.method !== 'get';

    if (isMutative) {
      const state = await getState();
      // A staged-only operation (an invitation) never runs directly: it is staged, and runs on the changes page.
      if (identityMode === 'open' && isFixedTimeRunning(state) && !tool.operation.stagedOnly) {
        // Direct execution allowed by active fixed-time window ONLY in open mode
        try {
          const res = await callApi(tool.operation, {
            params,
            body: tool.operation.bodySchema ? mappedBody : undefined,
          });
          const structured = res.body ?? {};
          return {
            content: [{ type: 'text', text: JSON.stringify(structured, null, 2) }],
            structuredContent: structured,
          };
        } catch (err) {
          if (err instanceof ApiError) return errorResult(describeApiError(err).join('\n'));
          throw err;
        }
      }

      if (state.mode === 'disabled' && (identityMode === 'open' || !isFixedTimeRunning(state))) {
        return errorResult(
          `Mutative actions are currently disabled for MCP. Direct the user to ${resolvedAccountUrl} to enable a 15-minute direct window or allow staging${cli ? ' (or run "tunnus mcp allow" on CLI)' : ''}.`,
        );
      }

      // Check if list is locked
      if (state.listLocked) {
        return errorResult(
          `The commit list is currently locked against new entries (pending review or execution). Direct the user to ${resolvedAccountUrl} to unlock the list or execute current actions.`,
        );
      }

      // Local program: a user reference the API does not resolve in this session is refused now. The
      // checks below would let it through (an unknown person is not a reason to refuse a check).
      if (remote) {
        for (const p of [...tool.operation.pathParams, ...tool.operation.queryParams]) {
          const value = rawParams[p.name];
          if (
            !isReferenceSchema(p.schema) ||
            p.schema['x-tunnus-user-reference'] === 'allow_unlinked'
          ) {
            continue;
          }
          if (typeof value !== 'string' || value === 'self') continue;
          try {
            await callApi(/** @type {ClientOperation} */ (opsById.get('getUser')), {
              params: { userId: value },
            });
          } catch {
            return errorResult(identityFailureText({}, identityMode));
          }
        }
      }

      // Restricted: the entry keeps the arguments as the client wrote them, with the session and the
      // subject of each label, so that it can be shown and checked later without a lookup.
      /** @type {any} */
      let storedBody = mappedBody;
      /** @type {any} */
      let identityRecord = null;
      if (restricted && remote) {
        // Kept as written: the API maps the references when the entry runs, with this session's key.
        identityRecord = {
          session: call.sessionHash,
          sessionKey: remoteIdentity.sessionKey,
          params: rawParams,
          body,
          labels: {},
        };
      } else if (restricted) {
        if (tool.name === 'createUser' && body && typeof body === 'object') {
          // A reference given as e-mail is stored as `ref` (the subject), and `email` is dropped.
          const moved = { ...storedBody };
          const givenEmail = /** @type {any} */ (body).email;
          if (typeof givenEmail === 'string' && /^(pseudo|ref):/.test(givenEmail)) {
            moved.ref = moved.email;
            delete moved.email;
          }
          storedBody = moved;
        }
        identityRecord = {
          session: call.sessionHash,
          params: rawParams,
          body,
          labels: Object.fromEntries(call.labels),
        };
      }

      const actionPayload = {
        operationId: tool.name,
        command: tool.operation.command,
        summary: tool.operation.summary,
        method: tool.operation.method,
        path: tool.operation.path,
        params,
        body: tool.operation.bodySchema ? storedBody : undefined,
        stagedBy: actor ?? null,
        ...(identityRecord ? { identity: identityRecord } : {}),
      };

      // Checked before it is staged: against the API, and against the entries already listed. In a
      // restricted mode the earlier entries are masked where they would join the new one.
      const earlier = restricted
        ? maskEarlierEntries(state.commitList, actionPayload, (id) => opsById.get(id))
        : state.commitList;
      const verdict = (
        await checkEntries([...earlier, { id: 'new-entry', ...actionPayload }], {
          spec,
          callApi,
          // Restricted modes: a reason never says whether an address already has an account.
          neutral: restricted,
        })
      ).at(-1);
      if (!verdict?.ok) {
        return errorResult(
          `The change was not staged: ${(verdict?.reasons ?? []).map((r) => reasonText(r)).join('; ')}. ` +
            `Review the commit list at ${resolvedAccountUrl}.`,
        );
      }

      const fullMessage =
        `The commit list is full (${MAX_STAGED} entries). Direct the user to ${resolvedAccountUrl} ` +
        `to run or remove entries before staging more.`;
      let stagedId;
      if (stateStore?.stageAction) {
        const res = await stateStore.stageAction({ userId, action: actionPayload, actor });
        if (!res.ok) {
          return errorResult(
            res.reason === 'busy'
              ? 'A run of the commit list is in progress. Try again in a moment.'
              : res.reason === 'full'
                ? fullMessage
                : `The commit list is currently locked against new entries. Direct the user to ${resolvedAccountUrl} to unlock the list.`,
          );
        }
        stagedId = res.staged.id;
      } else {
        if (state.commitList.length >= MAX_STAGED) return errorResult(fullMessage);
        const staged = stageAction(state, actionPayload);
        await persistState(state);
        stagedId = staged.id;
      }

      const sentenceItem = restricted
        ? restrictedView(
            { id: stagedId, ...actionPayload },
            {
              mode: identityMode,
              sessionHash: call.sessionHash,
              currentLabels: call.labels,
              op: tool.operation,
              labelsAsWritten: remote,
            },
          )
        : { id: stagedId, ...actionPayload };
      const [sentence] = await sentencesFor([sentenceItem], {
        locale: 'en',
        mode: identityMode,
        callApi: identityMode === 'open' ? callApi : undefined,
        getUserOp: opsById.get('getUser'),
        getGroupOp: opsById.get('getGroup'),
      });
      const structured = {
        staged: true,
        id: stagedId,
        operationId: tool.name,
        command: tool.operation.command,
        sentence,
        message:
          `Action staged to commit list (${stagedId}): ${sentence} (${tool.operation.command}). ` +
          `Direct the user to ${resolvedAccountUrl} to review and commit staged actions or enable a 15-minute direct execution window${cliStage}.`,
      };
      return {
        content: [{ type: 'text', text: structured.message }],
        structuredContent: structured,
      };
    }

    // Read-only operation: execute immediately. A lookup by pseudonym is audited before the call.
    if (restricted && !remote) {
      try {
        for (const lookup of call.lookups) {
          await identity?.recordLookup({ ...lookup, operation: tool.name });
        }
      } catch {
        return errorResult(
          'The operation failed. Check the supplied reference and permissions, then try again.',
        );
      }
    }
    try {
      const res = await callApi(tool.operation, {
        params,
        body: tool.operation.bodySchema ? mappedBody : undefined,
      });
      const structured =
        restricted && !remote
          ? await projectOperationOutput(tool.operation, res.body ?? {}, {
              represent: call.representUser,
              representInvitation: call.representInvitation,
              ownerUserId: userId ?? '',
            })
          : (res.body ?? {});
      return {
        content: [{ type: 'text', text: JSON.stringify(structured, null, 2) }],
        structuredContent: structured,
      };
    } catch (err) {
      if (err instanceof ApiError) {
        if (remote) return errorResult(remoteFailureText(err, tool.operation, identityMode));
        return errorResult(
          restricted
            ? 'The operation failed. Check the supplied reference and permissions, then try again.'
            : describeApiError(err).join('\n'),
        );
      }
      if (remote && restricted && !(err instanceof McpError)) {
        return errorResult(GENERIC_FAILURE);
      }
      if (restricted && !(err instanceof McpError)) {
        return errorResult(identityFailureText(err, identityMode));
      }
      throw err;
    }
  };

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    // Nothing lives longer than one tool call: a JSON-RPC batch shares this server object.
    const call = identity
      ? identity.begin()
      : remote
        ? {
            sessionHash: remoteIdentity.sessionHash,
            sessionKey: remoteIdentity.sessionKey,
            labels: new Map(),
            lookups: [],
          }
        : null;
    try {
      return await runTool(request, call);
    } catch (err) {
      if (!restricted || err instanceof McpError) throw err;
      // Restricted: no stack, no internal text, and never a 500.
      if (remote) return errorResult(GENERIC_FAILURE);
      return errorResult(identityFailureText(err, identityMode));
    }
  });

  return server;
}
