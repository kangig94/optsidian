import type { SearchIndexProgress, VaultState } from './protocol.js';
import { canonicalPathOrResolved } from '../canonical-path.js';

export type VaultRecord = {
  vault: string;
  state: VaultState;
  snapshotId?: string;
  updatedAt?: string;
  error?: string;
  progress?: SearchIndexProgress;
};

export class VaultRegistry {
  private readonly vaults = new Map<string, VaultRecord>();

  get(vault: string): VaultRecord {
    const key = canonicalPathOrResolved(vault);
    const current = this.vaults.get(key);
    if (current) return current;
    const record: VaultRecord = { vault: key, state: 'unloaded' };
    this.vaults.set(key, record);
    return record;
  }

  list(): VaultRecord[] {
    return [...this.vaults.values()].sort((left, right) => left.vault.localeCompare(right.vault));
  }

  completeQuery(start: VaultRecord, snapshotId: string | undefined) {
    if (start.state === 'updating' || start.state === 'loading' || this.vaults.get(start.vault) !== start) return;
    this.transition(start.vault, 'ready', { snapshotId });
  }

  transition(vault: string, state: VaultState, patch: Partial<Omit<VaultRecord, 'vault' | 'state'>> = {}): VaultRecord {
    const current = this.get(vault);
    const next: VaultRecord = {
      ...current,
      ...patch,
      state,
      updatedAt: new Date().toISOString(),
    };
    if (patch.progress === undefined && (state === 'ready' || state === 'unloaded')) {
      delete next.progress;
    }
    this.vaults.set(current.vault, next);
    return next;
  }
}
