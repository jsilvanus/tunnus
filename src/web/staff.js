/**
 * Staff: an administrator, by flag or by the admin group. Staff may see the commit list and change
 * it; only an active administrator (read fresh) may run it.
 * @param {{ is_admin?: boolean, groups?: string[] }} user
 */
export function isStaffUser(user) {
  return Boolean(user.is_admin) || (user.groups ?? []).includes('admin');
}
