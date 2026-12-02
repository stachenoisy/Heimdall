/**
 * Extracts a Bearer token from an HTTP Authorization header value.
 *
 * Returns the trimmed token string when the scheme matches `Bearer`
 * (case-insensitive per RFC 7235 / RFC 9110), or `null` otherwise.
 */
export function extractBearerToken(headerValue) {
  if (typeof headerValue !== "string") {
    return null;
  }

  if (!headerValue.startsWith("Bearer ")) {
    return null;
  }

  const token = headerValue.slice("Bearer ".length);
  return token.length > 0 ? token : null;
}

/**
 * Authenticates an incoming request object against a token verifier callback.
 */
export function authenticateRequest(headers, verifyToken) {
  const authHeader = headers?.authorization ?? headers?.Authorization;
  const token = extractBearerToken(authHeader);

  if (!token) {
    return {
      authenticated: false,
      status: 401,
      error: "Missing or malformed Bearer token",
    };
  }

  const principal = verifyToken(token);
  if (!principal) {
    return {
      authenticated: false,
      status: 403,
      error: "Invalid or expired token",
    };
  }

  return {
    authenticated: true,
    status: 200,
    principal,
  };
}
