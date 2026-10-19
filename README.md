# AI Tutor (all middle school subjects)

Students submit a question or photo → AI streams a detailed worked solution from the first reply, including the approach, each step's reasoning or calculation, and the final answer. Follow-up questions retain the conversation and original images.

v0.1.2 removes encrypted solution tokens and changes the `/api/v1` contract. Upgrade clients and the service together; see the [migration guide](docs/api.md#migration-from-v011-to-v012).

## Getting started

```bash
npm install
cp .env.example .env   # 填 LLM_API_KEY
npm run dev        # 前端 http://localhost:3000，后端 http://localhost:8787
```

Run all other commands from the repository root: `npm test`, `npm run typecheck`, and `npm run build`.

Deployment: `npm run package` creates a release package containing only compiled JS. See [docs/deploy.md](docs/deploy.md) for deployment steps.

External clients: see the [tutoring API guide](docs/api.md) and [runnable Node client](examples/tutoring-client.mjs) for recognition, solving, streamed chat and cancellation. [Single-image Docker deployment](docs/deploy-docker.md) publishes only the web port, for example `3010:3000`, with an optional build-time URL prefix.

Testing on a phone: open `http://<电脑IP>:3000` on the same local network. Photos use the system camera control (`<input type="file" capture>`), which can launch the camera over plain HTTP without HTTPS. If the phone cannot open the page, check whether the Mac firewall allows incoming connections to node.

## Tuning the answers

- `apps/server/src/modules/tutoring/tutor.prompt.ts`: direct-answer rules
- `apps/server/src/modules/problem/solve.prompt.ts`: structured solving

See [docs/architecture.md](docs/architecture.md) for the directory structure, module boundaries, and future extensions.
