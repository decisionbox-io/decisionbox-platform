// Loading a third-party script tag, once.
//
// Repeated calls for the same src share the first tag's outcome, so two things
// on the page reaching for the same vendor SDK do not load it twice — which
// matters here because Google's client library defines a global, and a second
// copy racing the first is how that global ends up half-initialised.

const inFlight = new Map<string, Promise<void>>();

export function loadScript(src: string): Promise<void> {
  const existing = inFlight.get(src);
  if (existing) return existing;

  const promise = new Promise<void>((resolve, reject) => {
    const el = document.createElement('script');
    el.src = src;
    el.async = true;
    el.onload = () => resolve();
    el.onerror = () => {
      // Let a later attempt retry rather than caching the failure forever.
      inFlight.delete(src);
      el.remove();
      reject(new Error(`Failed to load ${src}`));
    };
    document.head.appendChild(el);
  });

  inFlight.set(src, promise);
  return promise;
}

// resetScriptCacheForTest clears the module-level load cache.
export function resetScriptCacheForTest(): void {
  inFlight.clear();
}
