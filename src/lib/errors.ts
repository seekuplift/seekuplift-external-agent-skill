/**
 * The shared typed refusal for the API routes — a leaf module so builders
 * (dbc-launch.ts, which launch.ts imports) can raise it without an import
 * cycle. Re-exported from launch.ts, which remains the canonical import
 * path for the routes and orchestration modules.
 */

/** A refusal with an HTTP status and optional structured error fields. */
export class LaunchError extends Error {
  readonly status: number
  readonly fields: Record<string, unknown>
  constructor(
    message: string,
    status = 400,
    fields: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'LaunchError'
    this.status = status
    this.fields = fields
  }
}
