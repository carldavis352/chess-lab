import type { NextFunction, Request, Response } from 'express';
import { isIP } from 'node:net';

/**
 * The app has no sign-in: it trusts whoever can reach its port, which is this
 * computer (or the user's own private network, when they ask for that). What
 * must not count as "this computer" is a web page open in the same browser, so
 * every request is checked for where it came from.
 *
 *   - Host: an IP address, localhost, or a name listed in `allowedHosts`. A
 *     page that points its own domain name at 127.0.0.1 (DNS rebinding) fails.
 *   - Origin and Sec-Fetch-Site: the API only answers the app's own pages, and
 *     programs that aren't browsers (curl, the MCP server).
 */

/** The name in a Host header, without the port or IPv6 brackets. */
export function hostName(host: string | undefined): string {
  if (!host) return '';
  const v6 = /^\[([^\]]+)\](?::\d+)?$/.exec(host);
  return (v6 ? v6[1]! : host.replace(/:\d+$/, '')).toLowerCase();
}

export function hostAllowed(host: string | undefined, allowed: string[]): boolean {
  const name = hostName(host);
  return name === 'localhost' || isIP(name) !== 0 || allowed.some((a) => a.toLowerCase() === name);
}

/** Whether a browser says the request comes from another site's page (or another port's). */
export function isForeign(req: Pick<Request, 'headers'>): boolean {
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined && site !== 'same-origin' && site !== 'none') return true;
  const origin = req.headers.origin;
  if (origin === undefined) return false;
  try {
    return new URL(origin).host !== req.headers.host;
  } catch {
    return true; // "null": a sandboxed page or a local file
  }
}

function isLoopback(name: string): boolean {
  return name === 'localhost' || name === '::1' || /^(?:::ffff:)?127\.\d+\.\d+\.\d+$/.test(name);
}

/**
 * Whether the person is at this computer, not on another device through the
 * private network or a proxy. Only they may see and change the settings.
 */
export function isLocal(req: Pick<Request, 'headers' | 'socket'>): boolean {
  const forwarded = req.headers['x-forwarded-for'] ?? req.headers.forwarded;
  return forwarded === undefined && isLoopback(req.socket.remoteAddress ?? '') && isLoopback(hostName(req.headers.host));
}

export function guard(allowedHosts: () => string[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!hostAllowed(req.headers.host, allowedHosts())) {
      res.status(403).json({ error: 'Unknown host name. Add it to "allowedHosts" in the settings file to use it.', code: 'HOST' });
      return;
    }
    if (req.path.startsWith('/api') && isForeign(req)) {
      res.status(403).json({ error: 'Requests from other websites are refused.', code: 'ORIGIN' });
      return;
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
    next();
  };
}
