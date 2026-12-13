import { randomUUID } from 'node:crypto';

// Only an explicit operator acknowledgement may skip the inaccessible calendar.
// Remaining calendars still pass through the Worker's normal verified cleanup.
export function deletedAccountRemovalProgress(account) {
  const text = account.last_error ?? '';
  let error;
  try {
    error = JSON.parse(text.slice(text.indexOf('{')));
  } catch {}
  if (account.mode !== 'removing' ||
      !text.startsWith(`Token refresh failed for ${account.email}: 400 `) ||
      error?.error !== 'invalid_grant' ||
      error?.error_description !== 'Account has been deleted') {
    throw new Error('Requires a removing account with a recorded Google account-deleted response.');
  }
  const progress = account.scan_state ? JSON.parse(account.scan_state) : { cleaned: [] };
  if (!Array.isArray(progress.cleaned)) throw new Error('Invalid maintenance progress.');
  return {
    ...progress,
    cleaned: [...new Set([...progress.cleaned, account.id])],
    pageToken: undefined,
    targetId: undefined,
    skippedDeletedCalendar: account.id,
  };
}

export async function acknowledgeDeletedAccount(execute, account) {
  const progress = deletedAccountRemovalProgress(account);
  const quote = (v) => `'${String(v).replaceAll("'", "''")}'`;
  return withSyncLease(execute, async (guard) => {
    const result = await execute(
      `UPDATE accounts SET scan_state=${quote(JSON.stringify(progress))} WHERE id=${quote(account.id)}
       AND mode='removing' AND last_error=${quote(account.last_error)}
       AND scan_state IS ${account.scan_state == null ? 'NULL' : quote(account.scan_state)} AND ${guard}`
    );
    if (!result.meta?.changes)
      throw new Error('Account progress changed or lease expired. Inspect status and retry.');
    return { queued: true, accountId: account.id, skippedCalendar: account.calendar_id,
      message: 'Deleted calendar cleanup waived explicitly; Worker must verify cleanup on all remaining calendars before removing tracking.' };
  });
}

// Only enqueue work under the same lease as the Worker. Remote calendar writes
// belong to the resumable Worker job; no local command bypasses its coordination.
export async function withSyncLease(execute, action) {
  const owner = randomUUID();
  const lock =
    await execute(`INSERT INTO sync_lock(name,owner,locked_until) VALUES('global','${owner}',unixepoch()+120)
    ON CONFLICT(name) DO UPDATE SET owner=excluded.owner,locked_until=excluded.locked_until WHERE sync_lock.locked_until<=unixepoch()`);
  if (!lock.meta?.changes)
    throw new Error(
      'Another sync or maintenance operation holds the lease. Retry shortly.'
    );
  const guard = `EXISTS(SELECT 1 FROM sync_lock WHERE name='global' AND owner='${owner}' AND locked_until>unixepoch())`;
  try {
    return await action(guard);
  } finally {
    await execute(
      `UPDATE sync_lock SET owner=NULL,locked_until=0 WHERE name='global' AND owner='${owner}'`
    );
  }
}
export async function queuePurge(execute, accountId) {
  const id = String(accountId).replaceAll("'", "''");
  return withSyncLease(execute, async (guard) => {
    const result = await execute(
      `UPDATE accounts SET mode='purging',scan_state=NULL,last_error=NULL WHERE id='${id}' AND mode='active' AND ${guard}`
    );
    if (!result.meta?.changes)
      throw new Error(
        'Account is missing, already undergoing maintenance, or the lease expired. Inspect status.'
      );
    return { queued: true, accountId };
  });
}
export async function queueFullScan(execute, accountId) {
  return withSyncLease(execute, async (guard) => {
    const selector = accountId
      ? `AND id='${String(accountId).replaceAll("'", "''")}'`
      : '';
    const result = await execute(
      `UPDATE accounts SET sync_token=NULL,scan_state=NULL,last_full_sync=NULL,force_scan=1,next_poll=0 WHERE mode='active' ${selector} AND ${guard}`
    );
    if (!result.meta?.changes)
      throw new Error(
        'No matching active accounts, or the lease expired. Inspect status and retry.'
      );
    return result;
  });
}
