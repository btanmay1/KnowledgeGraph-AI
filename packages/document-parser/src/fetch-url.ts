import { lookup } from 'node:dns/promises';
import { Agent, request } from 'undici';
import ipaddr from 'ipaddr.js';
import { AppError } from '@kg/shared';

const reject = (m: string): never => { throw new AppError(422, 'url_rejected', m); };

export function isPublicAddress(ip: string): boolean {
  let a = ipaddr.parse(ip);
  if (a.kind() === 'ipv6' && (a as ipaddr.IPv6).isIPv4MappedAddress()) a = (a as ipaddr.IPv6).toIPv4Address();
  return a.range() === 'unicast';
}

/**
 * Downloads a public page. Every hop is resolved, checked and then connected to by the checked
 * address, so neither a redirect nor a changing DNS record can reach an internal host.
 */
export async function fetchUrl(input: string, maxBytes: number): Promise<{ data: Buffer; contentType: string; finalUrl: string }> {
  let url: URL;
  try { url = new URL(input); } catch { return reject('This is not a valid URL'); }
  for (let hop = 0; hop < 5; hop++) {
    if (url.protocol !== 'https:' && url.protocol !== 'http:') reject('Only http and https URLs are supported');
    if (url.username || url.password) reject('URLs with credentials are not supported');
    if (url.port && !['80', '443'].includes(url.port)) reject('Only ports 80 and 443 are allowed');
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const addresses = ipaddr.isValid(host) ? [{ address: host, family: ipaddr.parse(host).kind() === 'ipv6' ? 6 : 4 }]
      : await lookup(host, { all: true }).catch(() => reject(`Could not resolve ${host}`));
    if (!addresses.length || addresses.some((a) => !isPublicAddress(a.address))) reject('This address is not on the public internet');
    const pinned = addresses[0]!;
    const agent = new Agent({ connect: { timeout: 10_000, lookup: (_h, o, cb) => (o.all ? (cb as any)(null, [pinned]) : cb(null, pinned.address, pinned.family)) } });
    try {
      const res = await request(url, {
        dispatcher: agent, headersTimeout: 15_000, bodyTimeout: 20_000,
        headers: { 'user-agent': 'KnowledgePlatformFetcher/1.0', accept: 'text/html,text/plain,application/pdf,application/json;q=0.8' },
      }).catch((e) => { throw new AppError(422, 'url_unreachable', `Could not download the page: ${e.code ?? e.message}`); });
      const location = res.headers.location;
      if (res.statusCode >= 300 && res.statusCode < 400 && location) {
        res.body.destroy();
        url = new URL(String(location), url);
        continue;
      }
      if (res.statusCode !== 200) reject(`The site returned HTTP ${res.statusCode}`);
      const parts: Buffer[] = [];
      let size = 0;
      for await (const c of res.body) {
        size += c.length;
        if (size > maxBytes) { res.body.destroy(); reject('The page is larger than the upload limit'); }
        parts.push(c);
      }
      return { data: Buffer.concat(parts), contentType: String(res.headers['content-type'] ?? ''), finalUrl: url.href };
    } finally { void agent.close().catch(() => {}); }
  }
  return reject('Too many redirects');
}

export function filenameForUrl(finalUrl: string, contentType: string): string {
  const u = new URL(finalUrl);
  const type = contentType.split(';')[0]!.trim().toLowerCase();
  const ext = { 'text/html': '.html', 'application/xhtml+xml': '.html', 'application/pdf': '.pdf', 'text/plain': '.txt', 'text/markdown': '.md', 'application/json': '.json', 'text/csv': '.csv' }[type];
  if (!ext) throw new AppError(422, 'unsupported_format', `Unsupported content type: ${type || 'unknown'}`);
  const stem = `${u.hostname}${u.pathname}${u.search}`.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 150) || u.hostname;
  return stem.toLowerCase().endsWith(ext) ? stem : stem + ext;
}
