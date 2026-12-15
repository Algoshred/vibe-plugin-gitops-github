/**
 * Pagination cursor encoding and origin/scheme validation (BOFF-17640).
 *
 * Prevents stored provider credentials from ever being sent to an
 * attacker-controlled origin or downgraded to plaintext HTTP via a
 * caller-supplied pagination cursor or request path.
 */
import { GitOpsError } from "./types.js";

const OPAQUE_CURSOR_PREFIX = "v1.";
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

function parseConfiguredBase(apiBase: string): {
  url: URL;
  basePrefix: string;
} {
  let url: URL;
  try {
    url = new URL(apiBase);
  } catch {
    throw new GitOpsError("INVALID", "Invalid provider API base URL");
  }
  const isHttps = url.protocol === "https:";
  const isLoopbackHttp =
    url.protocol === "http:" && isLoopbackHost(url.hostname);
  if (!isHttps && !isLoopbackHttp) {
    throw new GitOpsError(
      "INVALID",
      "Provider API base URL must use HTTPS (HTTP is permitted only for loopback hosts)",
    );
  }
  if (url.username || url.password) {
    throw new GitOpsError(
      "INVALID",
      "Provider API base URL must not contain embedded credentials",
    );
  }
  const basePrefix = url.pathname.replace(/\/+$/, "");
  return { url, basePrefix };
}

function assertDestinationSafe(
  base: { url: URL; basePrefix: string },
  candidate: URL,
): string {
  const isHttps = candidate.protocol === "https:";
  const isAllowedLoopbackHttp =
    candidate.protocol === "http:" &&
    base.url.protocol === "http:" &&
    isLoopbackHost(base.url.hostname) &&
    isLoopbackHost(candidate.hostname);

  if (!isHttps && !isAllowedLoopbackHttp) {
    throw new GitOpsError(
      "INVALID",
      `Refusing non-HTTPS pagination/request URL: ${candidate.protocol}`,
    );
  }
  if (candidate.origin !== base.url.origin) {
    throw new GitOpsError(
      "INVALID",
      `Refusing cross-origin pagination/request URL: expected ${base.url.origin}, got ${candidate.origin}`,
    );
  }
  if (candidate.username || candidate.password) {
    throw new GitOpsError(
      "INVALID",
      "Refusing pagination/request URL with embedded credentials",
    );
  }
  if (
    base.basePrefix.length > 0 &&
    candidate.pathname !== base.basePrefix &&
    !candidate.pathname.startsWith(`${base.basePrefix}/`)
  ) {
    throw new GitOpsError(
      "INVALID",
      `Refusing pagination/request URL outside configured API base path ${base.basePrefix}`,
    );
  }
  return candidate.toString();
}

/**
 * Validate a relative path or absolute URL against the configured provider API
 * origin and HTTPS scheme before attaching credentials.
 */
export function resolveSafeProviderUrl(
  apiBase: string,
  pathOrUrl: string,
): string {
  if (!pathOrUrl || /[\r\n\0\\]/.test(pathOrUrl)) {
    throw new GitOpsError(
      "INVALID",
      "Invalid request path or pagination cursor",
    );
  }
  const trimmed = pathOrUrl.trim();
  if (!trimmed || trimmed.startsWith("//")) {
    throw new GitOpsError(
      "INVALID",
      "Invalid request path or pagination cursor",
    );
  }

  const base = parseConfiguredBase(apiBase);

  if (trimmed.startsWith("/")) {
    const joined = `${base.url.origin}${base.basePrefix}${trimmed}`;
    let candidate: URL;
    try {
      candidate = new URL(joined);
    } catch {
      throw new GitOpsError("INVALID", "Malformed relative request path");
    }
    return assertDestinationSafe(base, candidate);
  }

  let candidate: URL;
  try {
    candidate = new URL(trimmed);
  } catch {
    throw new GitOpsError(
      "INVALID",
      "Invalid pagination cursor: must be a relative path or matching provider URL",
    );
  }
  return assertDestinationSafe(base, candidate);
}

/**
 * Validate an upstream `next` pagination URL against the configured provider
 * origin and encode its relative path+query as an opaque cursor token.
 */
export function encodeOpaqueCursor(
  apiBase: string,
  nextUrl: string | null | undefined,
): string | undefined {
  if (!nextUrl) return undefined;
  try {
    const validated = resolveSafeProviderUrl(apiBase, nextUrl);
    const base = parseConfiguredBase(apiBase);
    const parsed = new URL(validated);
    const relPath =
      base.basePrefix.length > 0 && parsed.pathname.startsWith(base.basePrefix)
        ? parsed.pathname.slice(base.basePrefix.length) || "/"
        : parsed.pathname;
    const payload = `${relPath}${parsed.search}`;
    return `${OPAQUE_CURSOR_PREFIX}${Buffer.from(payload, "utf-8").toString("base64url")}`;
  } catch {
    return undefined;
  }
}

/**
 * Decode an opaque pagination cursor (or validate a caller-supplied cursor)
 * against the configured provider origin and HTTPS scheme.
 */
export function resolvePaginationCursor(
  apiBase: string,
  cursor: string,
): string {
  if (cursor.startsWith(OPAQUE_CURSOR_PREFIX)) {
    const encoded = cursor.slice(OPAQUE_CURSOR_PREFIX.length);
    if (!encoded || !/^[A-Za-z0-9_-]+$/.test(encoded)) {
      throw new GitOpsError("INVALID", "Malformed opaque pagination cursor");
    }
    const decoded = Buffer.from(encoded, "base64url").toString("utf-8");
    if (!decoded.startsWith("/") || decoded.startsWith("//")) {
      throw new GitOpsError(
        "INVALID",
        "Invalid opaque pagination cursor target",
      );
    }
    return resolveSafeProviderUrl(apiBase, decoded);
  }
  return resolveSafeProviderUrl(apiBase, cursor);
}
