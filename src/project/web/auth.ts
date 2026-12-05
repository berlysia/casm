// Who is asking: the request must come through Tailscale Serve (Host is the window's public name,
// Tailscale-User-Login is the owner) and, for a change, from the window's own page (Origin).
// The connection itself is checked in server.ts (only tailscaled, as root, may connect).
import type { IncomingHttpHeaders } from "node:http";
import { publicHost, publicOrigin } from "./config.ts";
import type { WebConfig } from "./config.ts";

export class Forbidden extends Error {}

function single(headers: IncomingHttpHeaders, name: string): string | null {
  const value = headers[name];
  if (Array.isArray(value)) return null;
  return typeof value === "string" ? value : null;
}

// Returns the Tailscale login of the person; throws Forbidden otherwise.
export function checkRequest(
  method: string,
  headers: IncomingHttpHeaders,
  config: WebConfig,
): string {
  const host = single(headers, "host")?.toLowerCase();
  if (host !== publicHost(config) && !(config.httpsPort === 443 && host === `${config.host}:443`))
    throw new Forbidden("host");
  const login = single(headers, "tailscale-user-login");
  if (login === null || login !== config.owner) throw new Forbidden("login");
  if (method !== "GET" && method !== "HEAD") {
    if (single(headers, "origin") !== publicOrigin(config)) throw new Forbidden("origin");
    if (
      single(headers, "sec-fetch-site") !== null &&
      single(headers, "sec-fetch-site") !== "same-origin"
    )
      throw new Forbidden("fetch-site");
  }
  return login;
}
