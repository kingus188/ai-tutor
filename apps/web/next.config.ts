import type { NextConfig } from "next";

// 浏览器只访问同源的 /api，由 Next 转发给后端，省去跨域配置。
// 生产环境也可以改由 Nginx 等网关直接转发。
const API_ORIGIN = process.env.API_ORIGIN ?? "http://localhost:8787";

// 代理默认 30 秒超时。复杂图形题模型可能要一两分钟，超时会让前端收到 500
const PROXY_TIMEOUT_MS = 180_000;

const nextConfig: NextConfig = {
  transpilePackages: ["@ai-tutor/shared"],
  experimental: { proxyTimeout: PROXY_TIMEOUT_MS },
  async rewrites() {
    return [{ source: "/api/:path*", destination: `${API_ORIGIN}/api/:path*` }];
  },
};

export default nextConfig;
