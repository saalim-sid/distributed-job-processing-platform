import dns, { LookupAddress } from 'dns';
import { lookup } from 'dns/promises';
import { BlockList, isIP, LookupFunction } from 'net';
import { Agent, buildConnector, fetch as undiciFetch } from 'undici';
import { env } from '../config/env';

const blocked = new BlockList();

const BLOCKED_IPV4: [string, number][] = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

const BLOCKED_IPV6: [string, number][] = [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
];

BLOCKED_IPV4.forEach(([net, prefix]) => blocked.addSubnet(net, prefix, 'ipv4'));
BLOCKED_IPV6.forEach(([net, prefix]) => blocked.addSubnet(net, prefix, 'ipv6'));

export function isBlockedAddress(address: string): boolean {
  return blocked.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4');
}

export async function assertSafeWebhookUrl(rawUrl: string): Promise<void> {
  const url = new URL(rawUrl);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Webhook URL must use http or https');
  }
  if (env.webhookAllowPrivate) return;

  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = await lookup(host, { all: true });
  if (addresses.some((a) => isBlockedAddress(a.address))) {
    throw new Error('Webhook URL points to a private or reserved address');
  }
}

const blockedError = (host: string) =>
  new Error(`Webhook connection to ${host} blocked: private or reserved address`);

export const safeLookup: LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    const list = addresses as unknown as LookupAddress[];
    if (err) return callback(err, '', 0);
    if (!env.webhookAllowPrivate && list.some((a) => isBlockedAddress(a.address))) {
      return callback(blockedError(hostname), '', 0);
    }
    if (options.all)
      return (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, list);
    callback(null, list[0].address, list[0].family);
  });
};

const baseConnect = buildConnector({ lookup: safeLookup });

const safeConnect: buildConnector.connector = (opts, callback) => {
  const host = opts.hostname.replace(/^\[|\]$/g, '');
  if (!env.webhookAllowPrivate && isIP(host) && isBlockedAddress(host)) {
    return callback(blockedError(host), null);
  }
  return baseConnect(opts, callback);
};

const webhookAgent = new Agent({ connect: safeConnect });

export const safeFetch = ((url: string, init?: RequestInit) =>
  undiciFetch(url, { ...(init as object), dispatcher: webhookAgent })) as unknown as typeof fetch;
