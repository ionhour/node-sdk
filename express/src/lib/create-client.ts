import { IonhourClient } from '@ionhour/core';
import type { IonhourConfig } from '@ionhour/core';

/**
 * Convenience factory, equivalent to `new IonhourClient(config)` except that
 * declarations (`client.job()` / `client.check()`) report `client: 'express'`.
 * The caller's config object is never mutated.
 */
export function createClient(config: IonhourConfig = {}): IonhourClient {
  return new IonhourClient({ ...config, sdkName: 'express' });
}
