/**
 * Copy every own `Reflect` metadata entry from `from` to `to`. Decorators
 * such as `@Cron` (`SetMetadata`) write to the method function itself, so a
 * decorator that replaces `descriptor.value` must carry that metadata over or
 * a decorator applied before it silently loses its effect. No-op without the
 * `reflect-metadata` polyfill.
 */
export function copyMethodMetadata(from: object, to: object): void {
  if (typeof Reflect.getOwnMetadataKeys !== 'function') {
    return;
  }
  for (const key of Reflect.getOwnMetadataKeys(from)) {
    Reflect.defineMetadata(key, Reflect.getOwnMetadata(key, from), to);
  }
}
