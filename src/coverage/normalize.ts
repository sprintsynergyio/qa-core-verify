/** A static path or URL the coverage check can compare. Query, hash, and a trailing slash are dropped. */
export function normalizeRoute(raw: string, baseURL: string | undefined): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  const hashless = trimmed.split('#')[0] ?? trimmed;
  if (hashless.startsWith('/')) {
    const pathOnly = hashless.split('?')[0] ?? hashless;
    return collapseSlash(pathOnly);
  }
  if (!hashless.startsWith('http://') && !hashless.startsWith('https://')) return undefined;
  let url: URL;
  try {
    url = new URL(hashless);
  } catch {
    return undefined;
  }
  const pathOnly = collapseSlash(url.pathname.length === 0 ? '/' : url.pathname);
  if (baseURL) {
    try {
      const base = new URL(baseURL);
      if (url.origin === base.origin) return pathOnly;
    } catch {
      // The config baseURL is not a URL. Keep the origin on the route.
    }
  }
  return `${url.origin}${pathOnly}`;
}

function collapseSlash(value: string): string {
  const collapsed = value.replace(/\/{2,}/g, '/');
  if (collapsed.length > 1 && collapsed.endsWith('/')) return collapsed.slice(0, -1);
  return collapsed.length === 0 ? '/' : collapsed;
}
