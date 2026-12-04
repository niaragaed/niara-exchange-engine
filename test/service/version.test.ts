import { describe, expect, it } from "vitest";
import { createStandbyApp } from "../../src/service/http.ts";
import { deployedCommit } from "../../src/service/version.ts";

/** /health reports the deployed commit (Railway's RAILWAY_GIT_COMMIT_SHA), or "unknown". */
describe("deployed commit", () => {
  it("is the short SHA of RAILWAY_GIT_COMMIT_SHA, lower case", () => {
    expect(deployedCommit({ RAILWAY_GIT_COMMIT_SHA: "057b9793eff39f4c92cc8262f16da597ef2fbdc4" })).toBe("057b979");
    expect(deployedCommit({ RAILWAY_GIT_COMMIT_SHA: " 057B9793EFF3 " })).toBe("057b979");
  });

  it("is \"unknown\" when the variable is missing, empty or not a commit hash", () => {
    expect(deployedCommit({})).toBe("unknown");
    expect(deployedCommit({ RAILWAY_GIT_COMMIT_SHA: "" })).toBe("unknown");
    expect(deployedCommit({ RAILWAY_GIT_COMMIT_SHA: "main" })).toBe("unknown");
    expect(deployedCommit({ RAILWAY_GIT_COMMIT_SHA: "<script>" })).toBe("unknown");
  });

  it("is in /health, also while on standby", async () => {
    const app = createStandbyApp({ commit: "057b979" });
    expect(await (await app.request("/health")).json()).toMatchObject({ status: "standby", commit: "057b979" });
    const unset = createStandbyApp({ commit: deployedCommit({}) });
    expect(await (await unset.request("/health")).json()).toMatchObject({ commit: "unknown" });
  });
});
