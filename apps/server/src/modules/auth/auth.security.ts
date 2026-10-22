import {
  createHmac,
  randomBytes,
  scrypt as nodeScrypt,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import { promisify } from "node:util";
import { AppError } from "../../http/errors";

export const DAY = 86_400_000;
export const PASSWORD_AGE = 90 * DAY;
export const SESSION_AGE = 60 * 60_000;
export const ABSOLUTE_AGE = 24 * SESSION_AGE;

/*! Password lifecycle policy adapted from QuantumZhou.
 * MIT License
 * Copyright (c) 2025 philfanzhou
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
export function assertStrongPassword(password: string): void {
  if (
    password.length < 12 ||
    password.length > 128 ||
    !/[A-Z]/.test(password) ||
    !/[a-z]/.test(password) ||
    !/[0-9]/.test(password) ||
    !/[^A-Za-z0-9]/.test(password)
  ) {
    throw new AppError(
      400,
      "WEAK_PASSWORD",
      "密码须为12至128位，包含大小写字母、数字和符号",
    );
  }
}
const parameters = { N: 16384, r: 8, p: 1 };
const scryptAsync = promisify(nodeScrypt);
// Bound both native worker-pool work and memory; reject rather than retain an unbounded queue.
let activeDerivations = 0;
async function derivePassword(password: string, salt: string): Promise<Buffer> {
  if (activeDerivations >= 8)
    throw new AppError(429, "AUTH_BUSY", "认证请求繁忙，请稍后重试");
  activeDerivations++;
  try {
    return (await scryptAsync(password, salt, 64)) as Buffer;
  } finally {
    activeDerivations--;
  }
}
export function hashPasswordSync(password: string): string {
  const salt = randomBytes(16).toString("hex");
  return `${salt}:${scryptSync(password, salt, 64, parameters).toString("hex")}`;
}
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString("hex");
  return `${salt}:${(await derivePassword(password, salt)).toString("hex")}`;
}
export async function verifyPassword(
  password: string,
  hash: string,
): Promise<boolean> {
  const [salt, expected] = hash.split(":");
  if (!salt || !expected || expected.length !== 128) return false;
  const actual = await derivePassword(password, salt);
  return timingSafeEqual(actual, Buffer.from(expected, "hex"));
}
export interface TokenClaims {
  sid: string;
  sub: string;
  exp: number;
}
export function signToken(claims: TokenClaims, secret: string): string {
  const header = Buffer.from(
    JSON.stringify({ alg: "HS256", typ: "JWT" }),
  ).toString("base64url");
  const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const input = `${header}.${body}`;
  return `${input}.${createHmac("sha256", secret).update(input).digest("base64url")}`;
}
export function verifyToken(
  token: string | undefined,
  secret: string,
  now: number,
): TokenClaims {
  const fail = () => new AppError(401, "UNAUTHENTICATED", "请先登录");
  if (!token || token.length > 2048) throw fail();
  const parts = token.split(".");
  if (parts.length !== 3) throw fail();
  const [header, body, signature] = parts as [string, string, string];
  const expected = createHmac("sha256", secret)
    .update(`${header}.${body}`)
    .digest();
  const actual = Buffer.from(signature, "base64url");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
    throw fail();
  try {
    const metadata = JSON.parse(Buffer.from(header, "base64url").toString());
    const claims = JSON.parse(
      Buffer.from(body, "base64url").toString(),
    ) as TokenClaims;
    if (
      metadata.alg !== "HS256" ||
      metadata.typ !== "JWT" ||
      typeof claims.sid !== "string" ||
      typeof claims.sub !== "string" ||
      !Number.isSafeInteger(claims.exp) ||
      claims.exp <= Math.floor(now / 1000)
    )
      throw fail();
    return claims;
  } catch {
    throw fail();
  }
}
