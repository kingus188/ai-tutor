import path from "node:path";
import type { NextConfig } from "next";

// 浏览器只访问同源的 /api，由 Next 转发给后端，省去跨域配置。
// 生产环境也可以改由 Nginx 等网关直接转发。
// 用 127.0.0.1 而不是 localhost：有的系统 localhost 先解析成 IPv6，而后端默认只监听 IPv4
const API_ORIGIN = process.env.API_ORIGIN ?? "http://127.0.0.1:8787";

// 代理默认 30 秒超时。复杂图形题模型可能要一两分钟，超时会让前端收到 500
const PROXY_TIMEOUT_MS = 180_000;

const nextConfig: NextConfig = {
  // 构建期用 --build-arg BASE_PATH=/xxx 注入子路径前缀；不给值=普通部署（根路径）
  basePath: process.env.NEXT_PUBLIC_BASE_PATH || "",
  env: { NEXT_PUBLIC_BASE_PATH: process.env.NEXT_PUBLIC_BASE_PATH || "" },
  // 输出自带最小依赖的 server.js，部署时不需要 node_modules
  output: "standalone",
  // monorepo：从仓库根目录追踪依赖，否则会漏掉 packages/ 和根目录 node_modules 里的文件
  outputFileTracingRoot: path.join(__dirname, "../.."),
  // 项目没有用 <Image>，关掉图片优化，发布包里就不需要 sharp。
  // sharp 带的是构建机平台的原生库（比如 Mac 的），拿到 Linux 服务器上也用不了；去掉后发布包是纯 JS，可以跨平台
  images: { unoptimized: true },
  outputFileTracingExcludes: { "*": ["../../node_modules/sharp/**/*", "../../node_modules/@img/**/*"] },
  transpilePackages: ["@ai-tutor/shared"],
  experimental: { proxyTimeout: PROXY_TIMEOUT_MS },
  async rewrites() {
    return [{ source: "/api/:path*", destination: `${API_ORIGIN}/api/:path*` }];
  },
};

export default nextConfig;
