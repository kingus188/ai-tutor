# AI Tutor (all middle school subjects)

Students upload a photo of a problem → AI recognizes and solves it (the model answer is stored encrypted and hidden from the student) → subject-specific strategies guide the student toward solving it step by step.

## Getting started

```bash
npm install
cp .env.example .env   # 填 LLM_API_KEY 和 SOLUTION_SECRET
npm run dev        # 前端 http://localhost:3000，后端 http://localhost:8787
```

Run all other commands from the repository root: `npm test`, `npm run typecheck`, and `npm run build`.

Deployment: `npm run package` creates a release package containing only compiled JS. See [docs/deploy.md](docs/deploy.md) for deployment steps.

External clients: see the [tutoring API guide](docs/api.md) and [runnable Node client](examples/tutoring-client.mjs) for recognition, solving, streamed chat and cancellation. [Single-image Docker deployment](docs/deploy-docker.md) publishes only the web port, for example `3010:3000`, with an optional build-time URL prefix.

Testing on a phone: open `http://<电脑IP>:3000` on the same local network. Photos use the system camera control (`<input type="file" capture>`), which can launch the camera over plain HTTP without HTTPS. If the phone cannot open the page, check whether the Mac firewall allows incoming connections to node.

## Tuning the tutoring behavior

- `apps/server/src/modules/tutoring/tutor.prompt.ts`: tutoring rules
- `apps/server/src/modules/tutoring/subject-strategies.ts`: strategies for each subject
- `apps/server/src/modules/problem/solve.prompt.ts`: recognition and solving

See [docs/architecture.md](docs/architecture.md) for the directory structure, module boundaries, and future extensions.
