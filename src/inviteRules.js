/**
 * Pure rules for invitations (docs/invitations-plan.md, "Which groups"). No database access here,
 * so that invitations.js and the tests can use them without an import cycle. The queries that feed
 * these rules are in invitations.js and accounts.js.
 */

import { hasPrivilegedPart } from './agentRules.js';

/**
 * Whether a group may be given through an invitation, given the names of its closure: the group
 * itself and everything it implies, transitively. The closure must have no privileged name part,
 * and must not reach one of INVITE_GROUPS (an invited person cannot invite others). The caller
 * checks that the group is `invitable` and that the inviter holds it.
 * @param {string[]} closureNames
 * @param {string[]} inviteGroups
 * @returns {boolean}
 */
export function isGiveable(closureNames, inviteGroups) {
  return closureNames.every((name) => !hasPrivilegedPart(name) && !inviteGroups.includes(name));
}

/**
 * Every character that must not appear in a purpose: control characters and the bidirectional
 * formatting characters that can reorder the text on a page.
 */
const UNSAFE_TEXT = /[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;

/**
 * The purpose as it is stored: control and bidi characters removed, trimmed. Empty is refused by
 * the caller, and so is a longer one (100 characters).
 * @param {unknown} raw
 * @returns {string}
 */
export function cleanPurpose(raw) {
  return typeof raw === 'string' ? raw.replace(UNSAFE_TEXT, '').trim() : '';
}

/** Longest name of a person who joins by invitation, in code points. */
export const NAME_MAX_CHARS = 100;

/**
 * The name a person types on the invitation page, as it is stored: control and bidi characters
 * become spaces, runs of spaces are one, and the ends are trimmed. The caller checks the length
 * (1 to NAME_MAX_CHARS code points).
 * @param {unknown} raw
 * @returns {string}
 */
export function cleanName(raw) {
  return typeof raw === 'string' ? raw.replace(UNSAFE_TEXT, ' ').replace(/\s+/gu, ' ').trim() : '';
}

/**
 * Whether a person may delete their own account (docs/invitations-plan.md, phase 5): an account that
 * joined by invitation, that is a person, and that is neither an administrator nor in the group
 * `admin`. Pending people may too, since they may withdraw. Pure: the caller passes the loaded user.
 * @param {{ joined_by_invite?: boolean, account_type?: string, is_admin?: boolean, groups?: string[] }} user
 */
export function mayDeleteOwnAccount(user) {
  return (
    user.joined_by_invite === true &&
    user.account_type === 'person' &&
    !user.is_admin &&
    !(user.groups ?? []).includes('admin')
  );
}
