import { splitUserinfo } from "../detect/detect.js";

/** True when an endpoint address names this machine. */
export function isLocalEndpoint(endpoint: string): boolean {
  try {
    const host = new URL(splitUserinfo(endpoint).clean).hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
  } catch {
    return false;
  }
}
