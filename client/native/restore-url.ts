// Only use this for restoring a tab. Live navigation, including a sign-in
// redirect, must reach the browser unchanged.
export function restorableUrl(address?: string): string | null {
  if (!address || !/^https?:\/\//i.test(address)) return null;
  try {
    const url = new URL(address);
    if (url.username || url.password) return null;
    const fragment = new URLSearchParams(url.hash.slice(1).replace(/^\/?[^?=]*\?/, ""));
    for (const params of [url.searchParams, fragment]) {
      for (const key of params.keys()) {
        if (/^(code|access_token|refresh_token|id_token|oauth_token|oauth_verifier)$/i.test(key))
          return null;
      }
    }
    return address;
  } catch {
    return null;
  }
}
