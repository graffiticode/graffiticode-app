// Where the console signs act-as grants for MCP and OpenAPI (act-as-grants.ts).
// Constants only, so config.ts can name them and stay browser-safe.
export const ACT_AS_GRANT_PATH = "/api/internal/act-as-grant";
// The audience a caller's Google ID token is issued for: a name, not a host,
// so it doesn't change with the console's address.
export const ACT_AS_GRANT_AUDIENCE = "urn:graffiticode:console:act-as-grant";
