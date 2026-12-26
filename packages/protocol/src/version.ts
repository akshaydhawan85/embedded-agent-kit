/**
 * Protocol versioning.
 *
 * The protocol version is a semantic version that describes the wire contract
 * (request bodies, the AgentEvent union, SSE framing, headers). It moves
 * independently of the npm package versions.
 *
 * Bump rules (see docs/design.md for the long form):
 *
 * - MAJOR: anything an existing client or server could misread. Removing or
 *   renaming a field or event type, changing a field's type or meaning,
 *   making an optional request field required, changing `seq` semantics or
 *   SSE framing. Peers with different majors refuse each other with
 *   `400 incompatible_protocol`.
 * - MINOR: additive changes that older peers can ignore safely. New optional
 *   fields, new event types (clients must skip event types they do not
 *   know), new endpoints, new reject reasons.
 * - PATCH: no wire change. Documentation, clarified validation messages,
 *   tighter limits that valid traffic never reached.
 *
 * Negotiation: the client sends its version in the `x-agent-protocol` header
 * (or `?v=` for transports that cannot set headers). The server accepts any
 * version with the same major and answers with its own version in the same
 * header, so either side can feature-detect on minor.
 */

export const PROTOCOL_VERSION = '1.0.0';

/** Request and response header that carries the protocol version. */
export const PROTOCOL_HEADER = 'x-agent-protocol';

export interface SemVer {
  major: number;
  minor: number;
  patch: number;
  prerelease?: string;
}

const SEMVER = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})(?:-([0-9A-Za-z.-]{1,32}))?$/;

/** Strict MAJOR.MINOR.PATCH parser with an optional prerelease tag. */
export function parseSemver(value: string): SemVer | null {
  const match = SEMVER.exec(value.trim());
  if (!match) return null;
  const [, major, minor, patch, prerelease] = match;
  const parsed: SemVer = { major: Number(major), minor: Number(minor), patch: Number(patch) };
  if (prerelease) parsed.prerelease = prerelease;
  return parsed;
}

export type Negotiation =
  | { ok: true; server: string; client: string }
  | {
      ok: false;
      code: 'incompatible_protocol' | 'invalid_protocol_version';
      message: string;
      server: string;
      client?: string;
    };

/**
 * Decide whether a client speaking `clientVersion` can talk to this server.
 * Same major: compatible. Different major: `incompatible_protocol`.
 * Missing or malformed: `invalid_protocol_version`.
 */
export function negotiateProtocol(
  clientVersion: string | null | undefined,
  serverVersion: string = PROTOCOL_VERSION,
): Negotiation {
  const server = parseSemver(serverVersion);
  if (!server) throw new Error(`server protocol version is not semver: ${serverVersion}`);
  if (clientVersion === null || clientVersion === undefined || clientVersion.trim() === '') {
    return {
      ok: false,
      code: 'invalid_protocol_version',
      message: `send the protocol version in the ${PROTOCOL_HEADER} header`,
      server: serverVersion,
    };
  }
  const client = parseSemver(clientVersion);
  if (!client) {
    return {
      ok: false,
      code: 'invalid_protocol_version',
      message: 'protocol version must be MAJOR.MINOR.PATCH',
      server: serverVersion,
      client: clientVersion,
    };
  }
  if (client.major !== server.major) {
    return {
      ok: false,
      code: 'incompatible_protocol',
      message: `client speaks ${client.major}.x, server speaks ${server.major}.x`,
      server: serverVersion,
      client: clientVersion,
    };
  }
  return { ok: true, server: serverVersion, client: clientVersion };
}
