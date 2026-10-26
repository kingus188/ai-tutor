import { after } from "node:test";
import { createApp, type AppDeps } from "../src/app";
import { createAuthService } from "../src/modules/auth/auth.service";

// Existing model/stream tests exercise the same real cookie session as clients.
export const testAuth = createAuthService({
  databasePath: ":memory:",
  jwtSecret: "model-contract-tests-secret-at-least-32-characters",
  adminUsername: "contract-admin",
  adminPassword: "Contract-Password42!",
});
const issued = await testAuth.login({ username: "contract-admin", password: "Contract-Password42!" });
export const AUTH_HEADERS = {
  "Content-Type": "application/json",
  "X-Requested-With": "ai-tutor",
  Cookie: `ai_tutor_session=${issued.token}`,
};
export function createAuthenticatedApp(deps: Omit<AppDeps, "auth">) {
  return createApp({ ...deps, auth: testAuth });
}
after(() => testAuth.close());
