/**
 * `fetch` to the harness server, carrying the server's credential (CORTEX_SERVER_TOKEN, or the token file for the port in the URL).
 * With no token known it is exactly `fetch(url, init)`. The one place the small command modules get the header from, so the
 * credential logic stays in @nexus-cortex/core (config/serverToken).
 */
import { withServerAuth } from '@nexus-cortex/core/config/serverToken.js';

export function serverFetch(url: string, init?: RequestInit): Promise<Response> {
  const withAuth = withServerAuth(url, init);
  return withAuth === undefined ? fetch(url) : fetch(url, withAuth);
}
