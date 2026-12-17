/** An error that carries the process exit code the CLI should return. */
export class AuditError extends Error {
  constructor(message, { exitCode = 2, cause } = {}) {
    super(message, { cause });
    this.name = "AuditError";
    this.exitCode = exitCode;
  }
}
