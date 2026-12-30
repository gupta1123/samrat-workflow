// A TTL controls freshness, but by itself never releases entries for old searches
// and cases the reviewer does not open again. Keep only the last 24 per cache.
export function rememberRead<T>(cache: Map<string, T>, key: string, value: T) {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > 24) {
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
}
