import type { AccountRow } from '../types';
export type RuleMode = 'details' | 'busy' | 'off';
export interface Rule {
  source_id: string;
  target_id: string;
  mode: RuleMode;
  delete_history: number;
}
export type Destination = Pick<AccountRow, 'id' | 'privacy_mode'>;
export const defaultMode = (target: Destination): RuleMode =>
  target.privacy_mode ? 'busy' : 'details';
export class SyncRules {
  private pairs = new Map<string, Map<string, Rule>>();
  constructor(readonly rows: Rule[] = []) {
    for (const row of rows) {
      let sources = this.pairs.get(row.target_id);
      if (!sources) this.pairs.set(row.target_id, (sources = new Map()));
      sources.set(row.source_id, row);
    }
  }
  custom(target: string) {
    return this.pairs.has(target);
  }
  mode(source: string, target: Destination): RuleMode {
    return source === target.id
      ? 'off'
      : (this.pairs.get(target.id)?.get(source)?.mode ?? defaultMode(target));
  }
  removeHistory(source: string, target: string) {
    return this.pairs.get(target)?.get(source)?.delete_history === 1;
  }
}
