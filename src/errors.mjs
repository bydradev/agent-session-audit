/** An error that carries the process exit code the CLI should return. */
export class AuditError extends Error {
  constructor(message, { exitCode = 2, cause } = {}) {
    super(message, { cause });
    this.name = "AuditError";
    this.exitCode = exitCode;
  }
}

/** How to set the key, in the error every path without one gives. */
export const MISSING_KEY =
  "SUBQ_API_KEY is not set. Set it in this shell, then run again:\n" +
  "  export SUBQ_API_KEY=<your key>\n" +
  "It is read from the environment only, never from a file in the repository. --dry-run needs no key.";
