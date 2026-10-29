#!/usr/bin/env node
// 单容器双进程入口。对外只暴露前端端口（默认 3000），后端只监听容器内回环地址
// （可选的 Ruoyu 兼容接口按 RUOYU_COMPAT_HOST/PORT 单独监听，经 --env-file 透传），
// 前端在编译期已把 /api 转发到 http://127.0.0.1:8787，与这里的默认值对应。
// 子进程异常退出时 3 秒后自动重启，等价于 systemd 部署里 Restart=always 的行为。
import { spawn } from "node:child_process";

// 后端端口固定 8787：前端在编译期把 /api 转发地址写死为 http://127.0.0.1:8787，
// 后端换端口会导致 /api 静默断链。对外端口由 docker run -p 控制，与这里无关。
const WEB_PORT = process.env.WEB_PORT ?? "3000";

let shuttingDown = false;
const children = new Map();

function start(name, cwd, args, extraEnv) {
  const child = spawn(process.execPath, args, {
    cwd,
    env: { ...process.env, ...extraEnv },
    stdio: ["ignore", "inherit", "inherit"],
  });
  children.set(name, child);
  console.log(`[entrypoint] ${name} 已启动 (pid ${child.pid})`);
  child.on("exit", (code, signal) => {
    children.delete(name);
    if (shuttingDown) return;
    // 配置缺失时后端会立即退出并打印“配置错误”，这里持续重启，
    // 配合 HEALTHCHECK 让容器呈现 unhealthy，日志里能看到原因
    console.error(`[entrypoint] ${name} 退出 (code=${code} signal=${signal})，3 秒后重启`);
    setTimeout(() => start(name, cwd, args, extraEnv), 3000).unref();
  });
}

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[entrypoint] 收到 ${signal}，停止所有进程`);
  for (const child of children.values()) child.kill("SIGTERM");
  // 10 秒后仍没退出的强杀，避免 docker stop 等到超时被 SIGKILL
  setTimeout(() => {
    for (const child of children.values()) child.kill("SIGKILL");
  }, 10_000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

start("server", "/app/server", ["index.js"], {
  PORT: "8787",
  HOST: "127.0.0.1",
  AUTH_DATABASE_PATH: process.env.AUTH_DATABASE_PATH || "/app/data/auth.sqlite",
  // 学习库同样放进持久卷；默认的相对路径会落在 /app/server 下，重建容器即丢失
  LEARNING_DATABASE_PATH: process.env.LEARNING_DATABASE_PATH || "/app/data/learning.sqlite",
});
start("web", "/app/web/apps/web", ["server.js"], {
  NODE_ENV: "production",
  PORT: WEB_PORT,
  HOSTNAME: "0.0.0.0",
});
