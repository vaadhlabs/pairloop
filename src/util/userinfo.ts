/**
 * The userinfo of an endpoint URL ends at the last `@` before the path: a password may hold a raw `@`
 * (`http://alice:p@ss@host/v1`), and splitting at the first one would send the rest of it as the host.
 */
const USERINFO = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*)@/i;

/** An endpoint URL fit to print: any `user:pass@` becomes `***@`. */
export function hideUserinfo(url: string): string {
  return url.replace(USERINFO, "$1***@");
}

/**
 * Splits `user:pass@` off an endpoint URL: the URL without it, the Basic header, the secrets that are always
 * hidden (the token and the whole password) and fragments that are hidden too when long enough to mean anything
 * (the password as typed, and its pieces around an `@` in case something on the way split it there). `names` is the
 * user name, decoded and as typed: an error report hides it as a fragment; a model's answer is left alone, where
 * hiding a common name would garble ordinary text.
 */
export function splitUserinfo(endpoint: string): { clean: string; basic: string; secrets: string[]; fragments: string[]; names: string[] } {
  const m = USERINFO.exec(endpoint);
  if (!m) return { clean: endpoint, basic: "", secrets: [], fragments: [], names: [] };
  const info = m[2]!;
  const decode = (v: string) => { try { return decodeURIComponent(v); } catch { return v; } };
  const colon = info.indexOf(":");
  const user = decode(colon < 0 ? info : info.slice(0, colon));
  const pass = colon < 0 ? "" : decode(info.slice(colon + 1));
  const token = Buffer.from(`${user}:${pass}`).toString("base64");
  const rawPass = colon < 0 ? "" : info.slice(colon + 1);
  return {
    clean: m[1] + endpoint.slice(m[0].length),
    basic: `Basic ${token}`,
    secrets: [token, pass].filter((x) => x.length > 0),
    fragments: [rawPass, ...pass.split("@"), ...rawPass.split("@")].filter((x) => x.length > 0 && x !== pass),
    names: [...new Set([user, colon < 0 ? info : info.slice(0, colon)])].filter((x) => x.length > 0),
  };
}

/** An endpoint URL with any `user:pass@` cut out, for handing to another program, which gets no Basic auth. */
export function stripUserinfo(url: string): string {
  return url.replace(USERINFO, "$1");
}
