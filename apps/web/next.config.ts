import type { NextConfig } from "next";

// 浏览器只访问同源的 /api，由 Next 转发给后端，省去跨域配置。
// 生产环境也可以改由 Nginx 等网关直接转发。
const API_ORIGIN = process.env.API_ORIGIN ?? "http://localhost:8787";

const nextConfig: NextConfig = {
  transpilePackages: ["@ai-tutor/shared"],
  async rewrites() {
    return [{ source: "/api/:path*", destination: `${API_ORIGIN}/api/:path*` }];
  },
};

export default nextConfig;
