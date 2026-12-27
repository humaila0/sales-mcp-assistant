interface Env {
  /**
   * Neon connection string for the inventory and sales database (sample data only).
   * Optional in the type because it is a secret: when it has not been provided the
   * Worker must fail with a clear message (src/db/neon.ts), not with a type error.
   */
  DATABASE_URL?: string;
}

declare namespace Cloudflare {
  interface Env {
    /** See the note on DATABASE_URL above. */
    DATABASE_URL?: string;
  }
}
