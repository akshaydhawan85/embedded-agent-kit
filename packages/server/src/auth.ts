import { timingSafeEqual } from 'node:crypto';

export interface Identity {
  userId: string;
}

/**
 * Verifies the bearer token the embedded component sends. In production the
 * host backend mints a short-lived token for its signed-in user (for example
 * a JWT the agent server can verify); this port keeps that choice outside
 * the kit.
 */
export interface AuthVerifier {
  verify(token: string): Promise<Identity | null>;
}

/** Fixed token-to-user map. For local development and tests only. */
export function staticTokenAuth(tokens: Record<string, string>): AuthVerifier {
  const entries = Object.entries(tokens).map(([token, userId]) => [Buffer.from(token), userId] as const);
  return {
    async verify(token) {
      const candidate = Buffer.from(token);
      for (const [known, userId] of entries) {
        if (known.length === candidate.length && timingSafeEqual(known, candidate)) return { userId };
      }
      return null;
    },
  };
}

/** Parse `token1=user1,token2=user2`. */
export function parseStaticTokens(value: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of (value ?? '').split(',')) {
    const [token, userId] = pair.split('=').map((part) => part.trim());
    if (token && userId) out[token] = userId;
  }
  return out;
}
