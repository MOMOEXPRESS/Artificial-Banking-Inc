/** New account roles never inherit the legacy Approver's blanket mutation access. */
export function adminManagementPath(path: string): boolean {
  return /^\/v1\/guardian\/workspaces(?:\/[^/]+(?:\/(?:card|members(?:\/[^/]+)?|connections|allocations))?)?$/.test(
    path,
  );
}
export function accountRoleMutationAllowed(role: string, method: string, path: string): boolean {
  if (["GET", "HEAD"].includes(method.toUpperCase())) return true;
  if (role === "admin")
    return (
      adminManagementPath(path) ||
      /^\/v1\/guardian\/notifications\/(?:read-all|\d+\/read)$/.test(path)
    );
  if (role === "member")
    return /^\/v1\/guardian\/notifications\/(?:read-all|\d+\/read)$/.test(path);
  return role === "owner" || role === "approver";
}
