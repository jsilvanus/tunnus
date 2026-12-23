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
  mapIdentitySchema,
  mapOperationInput,
  projectOperationOutput,
  REDACTED_MCP_USER,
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
 * @param {string} [accountUrl]
 * @param {{ cli?: boolean }} [options] `cli: false` leaves out the CLI (the hosted server's list is not
 *   the CLI's local state file).
 */
export function serverInstructions(accountUrl = '/account/changes', { cli = true } = {}) {
  return (
    'Tunnus admin API. Each tool is one operation of the admin API. Mutative actions are staged ' +
    'into a commit list unless a 15-minute fixed-time window is active. ' +
    `Users can manage the 15-minute lease, lock/unlock the commit list, and review/execute staged actions at ${accountUrl}${cli ? ' (or via CLI)' : ''}. ` +
    (cli
      ? 'Admin token management is not available here; it needs the tunnus CLI.'
      : 'Admin token management is not available here.')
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
 * @param {any} schema
 * @param {string} mode
 * @returns {any}
 */
function identityInputSchema(schema, mode) {
  if (!schema || typeof schema !== 'object') return schema;
  if (mode !== 'open' && Boolean(schema['x-tunnus-user-reference'])) {
    return {
      type: 'string',
      description:
        mode === 'ref_only'
          ? 'Use a temporary ref:<handle> identifier.'
          : 'Use pseudo:<alias> or ref:<handle>; raw names and UUIDs are not accepted.',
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
    if (mode !== 'open' && p.sensitiveUserSearch) continue;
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

/**
 * The MCP tools: all exposed operations (including mutative ones) plus commit list tools.
 * Operations marked `x-tunnus-mcp: false` stay excluded.
 * @param {any} spec
 * @returns {McpTool[]}
 */
export function mcpTools(spec, mode = 'open') {
  const ops = clientOperations(spec)
    .filter((op) => op.mcp)
    .map((op) => ({
      name: op.operationId,
      title: op.summary,
      description:
        mode === 'open'
          ? op.description
            ? `${op.summary}\n\n${op.description}`
            : op.summary
          : op.summary +
            String.fromCharCode(10, 10) +
            (mode === 'pseudo_ref'
              ? 'Use pseudo:<alias> or ref:<handle> for users. Never use raw names, emails, or UUIDs.'
              : 'Use ref:<handle> only for users.'),
      inputSchema: inputSchemaFor(op, mode),
      annotations: annotationsFor(op),
      operation: op,
    }));
  return [...ops, ...COMMIT_LIST_TOOLS];
}

/** @param {string} text */
function errorResult(text) {
  return { isError: true, content: [{ type: 'text', text }] };
}

/**
 * An MCP server over the admin API, with the low-level SDK `Server`.
 * `callApi` performs one operation: `(op, { params, body }) => { status, body }`, and throws ApiError.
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
 *   identity?: { mode: 'open' | 'pseudo_ref' | 'ref_only', resolveUser: (value: string, options?: { allowUnlinked?: boolean }) => Promise<string>, representUser: (value: string) => Promise<string> } | null,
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
  loadState = loadMcpState,
  saveState = saveMcpState,
  readFile,
  writeFile,
  mkdir,
}) {
  const identityMode = identity?.mode ?? 'open';
  const resolvedCache = new Map();
  const representedCache = new Map();
  /**
   * @param {string} value
   * @param {{ allowUnlinked?: boolean }} [options]
   */
  const resolveIdentityUser = async (value, options) => {
    if (identityMode === 'ref_only' && typeof value === 'string' && value.startsWith('pseudo:')) {
      throw new Error('Pseudonym inputs are not allowed in ref_only mode');
    }
    const cacheKey = options?.allowUnlinked ? `${value}:unlinked` : value;
    if (resolvedCache.has(cacheKey)) return resolvedCache.get(cacheKey);
    if (!identity?.resolveUser) throw new Error('Restricted MCP identity context is unavailable');
    const result = await identity.resolveUser(value, options);
    resolvedCache.set(cacheKey, result);
    return result;
  };
  /**
   * Cache the pending promise, not the result: items in one response are mapped in parallel, and a
   * result cache would miss each of them and mint several refs for the same person.
   * @param {string} value
   */
  const representIdentityUser = (value) => {
    let pending = representedCache.get(value);
    if (!pending) {
      if (!identity?.representUser) {
        return Promise.reject(new Error('Restricted MCP identity context is unavailable'));
      }
      pending = identity.representUser(value);
      representedCache.set(value, pending);
      // A failed lookup is not kept, so a later request can try again.
      pending.catch(() => representedCache.delete(value));
    }
    return pending;
  };
  const tools = mcpTools(spec, identityMode);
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
  const instructions = serverInstructions(resolvedAccountUrl, { cli });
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

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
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
      // One readable sentence per entry. Restricted modes never show names or emails (see describe.js).
      const sentences = await sentencesFor(state.commitList, {
        locale: 'en',
        mode: identityMode,
        callApi: identityMode === 'open' ? callApi : undefined,
        getUserOp: opsById.get('getUser'),
        getGroupOp: opsById.get('getGroup'),
        representUser: representIdentityUser,
      });
      const listed =
        identityMode === 'open'
          ? state.commitList
          : await Promise.all(
              state.commitList.map(async (item) => {
                const op = opsById.get(item.operationId);
                if (!op)
                  return {
                    id: item.id,
                    operationId: item.operationId,
                    command: item.command,
                    summary: item.summary,
                    stagedAt: item.stagedAt,
                  };
                const paramSchema = {
                  type: 'object',
                  properties: Object.fromEntries(
                    [...op.pathParams, ...op.queryParams].map((p) => [p.name, p.schema]),
                  ),
                };
                return {
                  ...item,
                  // The stored list is unchanged; only this view is redacted.
                  params: redactStagedIdentity(
                    await mapIdentitySchema(
                      item.params ?? {},
                      paramSchema,
                      representIdentityUser,
                      'output',
                    ),
                  ),
                  body: redactStagedIdentity(
                    await mapIdentitySchema(
                      item.body,
                      op.bodySchema,
                      representIdentityUser,
                      'output',
                    ),
                  ),
                  stagedBy: item.stagedBy ? { label: item.stagedBy.label ?? 'MCP client' } : null,
                };
              }),
            );
      const commitList = listed.map((item, i) => ({ ...item, sentence: sentences[i] }));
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
      if (identityMode !== 'open') {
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
        if (!res.ok) {
          return errorResult(
            identityMode === 'open'
              ? res.error
              : 'One or more staged operations failed. Review the commit list in the account page.',
          );
        }
        return {
          content: [
            { type: 'text', text: `Executed ${res.executed.length} action(s) from commit list.` },
          ],
          structuredContent: {
            executed:
              identityMode === 'open'
                ? res.executed
                : await Promise.all(
                    res.executed.map(async (/** @type {any} */ item) => ({
                      ...item,
                      body: await projectOperationOutput(
                        opsById.get(item.operationId),
                        item.body,
                        representIdentityUser,
                      ),
                    })),
                  ),
          },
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
          const safeBody =
            identityMode === 'open'
              ? res.body
              : await projectOperationOutput(op, res.body, representIdentityUser);
          executed.push({
            id: item.id,
            operationId: item.operationId,
            command: item.command,
            status: res.status,
            body: safeBody,
          });
          state.commitList.shift();
          await persistState(state);
        } catch (err) {
          await persistState(state);
          if (err instanceof ApiError) {
            return errorResult(
              identityMode === 'open'
                ? `Failed executing ${item.command} (${item.id}):\n${describeApiError(err).join('\n')}`
                : 'A staged operation failed. Review the commit list in the account page.',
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
    if (identityMode !== 'open') {
      try {
        const mapped = await mapOperationInput(
          tool.operation,
          rawParams,
          body,
          resolveIdentityUser,
        );
        params = mapped.params;
        mappedBody = mapped.body;
      } catch (err) {
        const errCode = /** @type {{ code?: string } | null | undefined} */ (err)?.code;
        return errorResult(
          errCode === 'target_not_linked'
            ? 'This identity is not linked to a Tunnus account.'
            : errCode === 'target_already_linked'
              ? 'This identity is already linked to a Tunnus account.'
              : 'Unknown, expired, or invalid user reference. Use a valid typed reference from the pseudonyms page.',
        );
      }
    }
    const isMutative = tool.operation.method !== 'get';

    if (isMutative) {
      const state = await getState();
      if (identityMode === 'open' && isFixedTimeRunning(state)) {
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

      const actionPayload = {
        operationId: tool.name,
        command: tool.operation.command,
        summary: tool.operation.summary,
        method: tool.operation.method,
        path: tool.operation.path,
        params,
        body: tool.operation.bodySchema ? mappedBody : undefined,
        stagedBy: actor ?? null,
      };

      // Checked before it is staged: against the API, and against the entries already listed.
      const verdict = (
        await checkEntries([...state.commitList, { id: 'new-entry', ...actionPayload }], {
          spec,
          callApi,
          // Restricted modes: a reason never says whether an address already has an account.
          neutral: identityMode !== 'open',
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

      const [sentence] = await sentencesFor([{ id: stagedId, ...actionPayload }], {
        locale: 'en',
        mode: identityMode,
        callApi: identityMode === 'open' ? callApi : undefined,
        getUserOp: opsById.get('getUser'),
        getGroupOp: opsById.get('getGroup'),
        representUser: representIdentityUser,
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

    // Read-only operation: execute immediately
    try {
      const res = await callApi(tool.operation, {
        params,
        body: tool.operation.bodySchema ? mappedBody : undefined,
      });
      const structured =
        identityMode === 'open'
          ? (res.body ?? {})
          : await projectOperationOutput(tool.operation, res.body ?? {}, representIdentityUser);
      return {
        content: [{ type: 'text', text: JSON.stringify(structured, null, 2) }],
        structuredContent: structured,
      };
    } catch (err) {
      if (err instanceof ApiError)
        return errorResult(
          identityMode === 'open'
            ? describeApiError(err).join('\n')
            : 'The operation failed. Check the supplied reference and permissions, then try again.',
        );
      throw err;
    }
  });

  return server;
}
