import type { StateStore } from './watchlistRepository';

const STORAGE_KEY = 'fishStock.statusBarDisplay.v1';

export type StatusBarDisplayMode = 'quotes' | 'holdings' | 'fixed' | 'overview' | 'daily' | 'portfolio';

export interface StatusBarDisplayState {
  version: 1;
  mode: StatusBarDisplayMode;
  fixedKey?: string;
}

export function parseStatusBarDisplayState(value: unknown): StatusBarDisplayState {
  if (
    typeof value === 'object' &&
    value !== null &&
    'version' in value &&
    value.version === 1 &&
    'mode' in value &&
    (value.mode === 'quotes' || value.mode === 'holdings' || value.mode === 'overview'
      || value.mode === 'daily' || value.mode === 'portfolio')
  ) {
    return { version: 1, mode: value.mode };
  }
  if (typeof value === 'object' && value !== null && 'version' in value && value.version === 1
    && 'mode' in value && value.mode === 'fixed' && 'fixedKey' in value
    && typeof value.fixedKey === 'string' && value.fixedKey.length > 0) {
    return { version: 1, mode: 'fixed', fixedKey: value.fixedKey };
  }
  return { version: 1, mode: 'quotes' };
}

export class StatusBarDisplayStore {
  private state: StatusBarDisplayState | undefined;

  public constructor(private readonly store: StateStore) {}

  public async load(): Promise<StatusBarDisplayState> {
    if (!this.state) {
      this.state = parseStatusBarDisplayState(this.store.get<unknown>(STORAGE_KEY));
    }
    return { ...this.state };
  }

  public getMode(): StatusBarDisplayMode {
    if (!this.state) {
      throw new Error('StatusBarDisplayStore 必须先调用 load()');
    }
    return this.state.mode;
  }

  public getFixedKey(): string | undefined {
    return this.state?.fixedKey;
  }

  public async setMode(mode: StatusBarDisplayMode, fixedKey?: string): Promise<void> {
    if (!this.state) {
      throw new Error('StatusBarDisplayStore 必须先调用 load()');
    }
    if (mode === 'fixed' && !fixedKey) {
      throw new Error('请选择固定标的');
    }
    if (this.state.mode === mode && this.state.fixedKey === fixedKey) {
      return;
    }
    const next = { version: 1 as const, mode, ...(fixedKey ? { fixedKey } : {}) };
    await this.store.update(STORAGE_KEY, next);
    this.state = next;
  }
}
