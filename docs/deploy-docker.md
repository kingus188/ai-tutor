# Private Agent container

镜像只运行一个 Node Agent 后端，无 Next.js、Web 入口或账号数据库。Node 基础镜像需 >= 22.19。

```sh
docker build -t ai-tutor:agent .
deploy/docker/run.sh ai-tutor:agent
```

脚本读取本地 `.env`，复用默认 `ai-tutor-data` 持久卷，设置 `AGENT_DATABASE_PATH=/app/data/learning.sqlite`。`DATA_VOLUME` 可指定已有卷；旧 `AUTH_VOLUME` 仍作为卷名回退。不会删除已有容器；升级前先按环境流程停止并移除旧容器，保留持久卷。

默认 `NETWORK_MODE=host` 适用于 Linux，使 BFF 通过宿主回环地址访问。Docker Desktop 需自行启用并验证 host networking，或使用 `NETWORK_MODE=container:<BFF容器名>` 共享网络命名空间。普通 bridge 网络中的另一个容器或宿主不能直接访问容器的回环地址，仅发布端口也无法解决。

镜像不发布公网 Web 端口，不允许将 HOST 改为 0.0.0.0。跨主机时由共享网络命名空间中的私有网关提供受来源限制的入口，绝不能公开转发。原 `/app/data/auth.sqlite` 和学习业务表保留，不参与 Agent 请求。

容器健康检查检查内部 `/health`。`npm run verify:public-api` 验证打包后的 Node 服务，不等同于 Docker 构建、目标机器网络或真实模型验收。
