/** Thrown by route handlers to produce a specific JSON error response. */
export class HttpError extends Error {
  status: number;
  detail?: unknown;

  constructor(status: number, message: string, detail?: unknown) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.detail = detail;
  }
}

/** Best-effort classification of errors thrown by @reviewer/core. */
export function classifyError(err: unknown): HttpError {
  if (err instanceof HttpError) return err;
  // ReviewError already carries a specific code/status for the review
  // lifecycle's known failure modes; pass it through verbatim.
  if ((err as { name?: string } | null)?.name === "ReviewError") {
    const e = err as { code: string; message: string; detail?: string; status: number };
    return new HttpError(e.status, e.code, e.message);
  }
  // core's reviewer-state commands (cli-output.ts): a refusal with its own status.
  if ((err as { name?: string } | null)?.name === "CommandError") {
    const e = err as { code: string; message: string; status: number };
    return new HttpError(e.status, e.code, e.message);
  }
  // core's discard guards (see `discardRevision`): a refusal, not a failure.
  if ((err as { name?: string } | null)?.name === "DiscardRefusedError") {
    const e = err as { code: string; message: string };
    return new HttpError(409, e.code, e.message);
  }
  // gh could not reach GitHub at all (see core's github.ts): the machine is
  // offline, which the app says once in its own banner.
  if ((err as { name?: string } | null)?.name === "GithubOfflineError") {
    return new HttpError(503, "github_offline", "GitHub can't be reached. Purview works offline; this needs GitHub.");
  }
  // GitHub would not render the PR diff: the plain sentence, not gh's stderr.
  if ((err as { name?: string } | null)?.name === "DiffUnavailableError") {
    return new HttpError(502, "gh_failed", (err as Error).message);
  }
  const message = err instanceof Error ? err.message : String(err);

  if (/^No PR state at /.test(message) || /^No files\.json for revision/.test(message)) {
    return new HttpError(404, "not_found", message);
  }
  if (/^gh .* failed:/.test(message)) {
    return new HttpError(502, "gh_failed", message);
  }
  if (
    /^Invalid PR key/.test(message) ||
    /^Invalid repo key/.test(message) ||
    /^Not a pull request URL/.test(message)
  ) {
    return new HttpError(400, "invalid_key", message);
  }
  if (/does not cover \d+ hunk|references \d+ hunk id/.test(message)) {
    return new HttpError(400, "validation_error", message);
  }
  if (/^No analysis to export/.test(message)) {
    return new HttpError(409, "no_analysis", message);
  }
  if (/cannot import\.$/.test(message)) {
    return new HttpError(400, "wrong_pr", message);
  }
  if ((err as { name?: string } | null)?.name === "ZodError") {
    return new HttpError(400, "validation_error", (err as { issues?: unknown }).issues ?? message);
  }
  return new HttpError(500, "internal_error", message);
}
