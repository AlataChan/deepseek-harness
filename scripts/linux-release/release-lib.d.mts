/** Reconcile the systemd route override, returning an undo operation if it changed.
 * @param dropInDir Resident service override directory.
 * @param etcRoot IM service configuration directory.
 * @param slug Validated tenant directory name.
 * @param state Ingress systemd unit properties.
 * @returns Restoration operation for installer rollback.
 */
export function reconcileResidentRoute(
  dropInDir: string, etcRoot: string, slug: string, state: string,
): Promise<(() => Promise<void>) | undefined>
