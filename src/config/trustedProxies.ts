import { isIP } from 'node:net';

// Accept only explicit proxy addresses and networks. A malformed list must
// never enable trust for all peers or interpret a number as a hop count.
export const trustedProxies = (raw: string | undefined): string[] | false => {
  if (!raw?.trim()) return false;
  const proxies = raw.split(',').map(item => item.trim());
  const valid = proxies.every(item => {
    const [address, prefix, ...extra] = item.split('/');
    const family = isIP(address);
    if (!family || extra.length || address.includes('%')) return false;
    if (prefix === undefined) return true;
    return /^[1-9]\d{0,2}$/.test(prefix) && Number(prefix) <= (family === 4 ? 32 : 128);
  });
  if (!valid) {
    console.warn('Invalid TRUSTED_PROXY_CIDRS. Forwarded addresses will be ignored.');
    return false;
  }
  return proxies;
};
