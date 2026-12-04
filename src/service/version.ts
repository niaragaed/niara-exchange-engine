/**
 * The git commit this process was built from, for `GET /health`: the short SHA (7 hex
 * characters) of Railway's `RAILWAY_GIT_COMMIT_SHA` (set by Railway for deployments
 * triggered from a GitHub repository; see docs.railway.com, Variables Reference, Git
 * variables), or "unknown" when it is not set or not a commit hash (local runs, a CLI
 * upload). A public value: no secret is read.
 */
export function deployedCommit(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const sha = env["RAILWAY_GIT_COMMIT_SHA"]?.trim() ?? "";
  return /^[0-9a-f]{7,40}$/i.test(sha) ? sha.slice(0, 7).toLowerCase() : "unknown";
}
