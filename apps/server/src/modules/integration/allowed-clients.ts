import { BlockList, isIP } from "node:net";
import { getConnInfo } from "@hono/node-server/conninfo";
import type { MiddlewareHandler } from "hono";
import { AppError } from "../../http/errors";

/** isIP() family code of an IPv4 address. */
const IPV4_FAMILY = 4;
/** isIP() family code of an IPv6 address. */
const IPV6_FAMILY = 6;
/** Highest prefix length of an IPv4 CIDR block. */
const IPV4_MAX_PREFIX = 32;
/** Highest prefix length of an IPv6 CIDR block. */
const IPV6_MAX_PREFIX = 128;
/** Rejected sources kept in memory before the throttle log is reset. */
const LOG_SOURCE_LIMIT = 1000;
/** How long a rejected source stays out of the log. */
const LOG_THROTTLE_MS = 60_000;

// RUOYU_COMPAT_ALLOWED_IPS 的单项：IP 地址或 CIDR 网段，例如 10.20.0.25、192.168.31.0/24
export function isAllowedClientEntry(entry: string): boolean {
  const [address, prefix, extra] = entry.split("/");
  const family = isIP(address);
  if (family === 0 || extra !== undefined) return false;
  if (prefix === undefined) return true;
  if (!/^\d{1,3}$/.test(prefix)) return false;
  return (
    Number(prefix) <=
    (family === IPV4_FAMILY ? IPV4_MAX_PREFIX : IPV6_MAX_PREFIX)
  );
}

export function isLoopbackAddress(address: string): boolean {
  const normalized = normalize(address);
  return normalized === "::1" || /^127\./.test(normalized);
}

export function createAllowedClients(entries: string[]): BlockList {
  const list = new BlockList();
  for (const entry of entries) {
    const [address, prefix] = entry.split("/");
    const type = isIP(address) === IPV6_FAMILY ? "ipv6" : "ipv4";
    if (prefix === undefined) list.addAddress(address, type);
    else list.addSubnet(address, Number(prefix), type);
  }
  return list;
}

// 本机回环（容器内自检）始终放行；其余来源只认 TCP 连接的对端地址，不信任任何转发头
export function isAllowedClient(list: BlockList, address: string): boolean {
  const normalized = normalize(address);
  if (isLoopbackAddress(normalized)) return true;
  const family = isIP(normalized);
  if (family === 0) return false;
  return list.check(normalized, family === IPV6_FAMILY ? "ipv6" : "ipv4");
}

// 双栈监听时 IPv4 客户端会显示成 ::ffff:a.b.c.d
function normalize(address: string): string {
  return address.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, "");
}

export function allowedClientsOnly(list: BlockList): MiddlewareHandler {
  const logged = new Map<string, number>();
  return async (c, next) => {
    const peer =
      c.env?.incoming || c.env?.server?.incoming
        ? getConnInfo(c).remote.address
        : undefined;
    if (!peer || !isAllowedClient(list, peer)) {
      c.header("Cache-Control", "no-store");
      const source = peer ?? "unknown";
      const now = Date.now();
      if ((logged.get(source) ?? 0) <= now) {
        if (logged.size >= LOG_SOURCE_LIMIT) logged.clear();
        logged.set(source, now + LOG_THROTTLE_MS);
        console.warn(
          `Ruoyu compatibility rejected client ${source}; check RUOYU_COMPAT_ALLOWED_IPS`,
        );
      }
      throw new AppError(
        403,
        "CLIENT_REJECTED",
        "来源地址不在兼容接口白名单内",
      );
    }
    return next();
  };
}
