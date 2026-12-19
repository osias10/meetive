/**
 * Single URL policy for the OpenAI-compatible Whisper mode (main, worker, renderer).
 * https and http are both allowed for any host (user decision); the transport class
 * only selects which plaintext warning the settings UI shows.
 */
export type WhisperUrlTransport =
  | "https"
  | "loopback"
  | "private-http"
  | "public-http";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Warning-text selection only. `hostname` as produced by the WHATWG URL parser. */
export function isPrivateAddressLiteral(hostname: string): boolean {
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    // 10/8, 172.16/12, 192.168/16. 169.254/16 (link-local, cloud metadata) and 0/8 stay excluded.
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  // IPv6 unique local fc00::/7 and link-local fe80::/10: the canonical first group must be
  // four digits ("[fd::1]" is 00fd::1, a public address). IPv4-mapped forms are not accepted.
  return /^\[(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):[0-9a-f:]*\]$/i.test(hostname);
}

export function whisperUrlTransport(url: URL): WhisperUrlTransport | null {
  if (url.protocol === "https:") return "https";
  if (url.protocol !== "http:") return null;
  if (LOOPBACK.has(url.hostname)) return "loopback";
  return isPrivateAddressLiteral(url.hostname) ? "private-http" : "public-http";
}

/** Returns the base URL without a trailing `/v1`; "" for empty input; throws INVALID_WHISPER_URL. */
export function normalizeWhisperUrl(value: string): string {
  if (typeof value !== "string") throw new Error("INVALID_WHISPER_URL");
  const input = value.trim();
  if (!input) return "";
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error("INVALID_WHISPER_URL");
  }
  if (
    !whisperUrlTransport(url) ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    input.includes("?") ||
    input.includes("#") ||
    /^https?:\/\/[^/\\]*@/i.test(input)
  )
    throw new Error("INVALID_WHISPER_URL");
  url.pathname = url.pathname.replace(/\/+$/, "").replace(/\/v1$/i, "");
  return url.href.replace(/\/+$/, "");
}

/**
 * Which plaintext warning applies: "lan" for http to a private address literal,
 * "public" for http to a hostname or public IP, null for https, loopback or invalid input.
 */
export function plaintextWhisperUrlRisk(value: string): "lan" | "public" | null {
  try {
    const normalized = normalizeWhisperUrl(value);
    if (!normalized) return null;
    const transport = whisperUrlTransport(new URL(normalized));
    return transport === "private-http"
      ? "lan"
      : transport === "public-http"
        ? "public"
        : null;
  } catch {
    return null;
  }
}
