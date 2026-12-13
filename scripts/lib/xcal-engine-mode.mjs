import { withSyncLease } from './xcal-sync-maintenance.mjs';
export async function setEngineMode(execute, mode) {
  if (!['legacy', 'prepare', 'activate', 'pause'].includes(mode))
    throw new Error('Unknown engine mode');
  return withSyncLease(execute, async (guard) => {
    const assignments =
      mode === 'legacy'
        ? "engine_version=1,mode='active'"
        : mode === 'prepare'
          ? "engine_version=2,mode='preparing'"
          : mode === 'activate'
            ? "engine_version=2,mode='active'"
            : "mode='paused'";
    const prerequisite =
      mode === 'activate'
        ? 'AND backfill_done=1'
        : mode === 'legacy'
          ? 'AND backfill_done=0 AND rows_read=0 AND rows_written=0'
          : '';
    const result = await execute(
      `UPDATE sync_control SET ${assignments} WHERE id=1 ${prerequisite} AND ${guard}`
    );
    if (!result.meta?.changes)
      throw new Error(
        'Engine prerequisite is unmet or the lease expired. Inspect status before retrying.'
      );
    return { mode };
  });
}
