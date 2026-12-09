// This service's Google ID token for an audience: for its calls to auth's
// act-as (act-as.ts), to the api (lib/api-identity.ts) and to mcp's OAuth
// introspection. On Cloud Run it comes from the metadata server; tests and
// local runs install their own provider.
//
// Browser-safe (no node imports), so lib/api.ts, which also runs in a browser,
// can import it. Nothing in a browser calls it: lib/api-identity.ts returns no
// header there.

export type IdentityTokenProvider = (audience: string) => Promise<string>;

const METADATA_IDENTITY_URL =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity";

// `status` 503: the metadata server didn't answer with a token.
export class IdentityTokenError extends Error {
  readonly status = 503;
  constructor(message: string) {
    super(message);
    this.name = "IdentityTokenError";
  }
}

const metadataIdentityToken: IdentityTokenProvider = async (audience) => {
  // format=full puts the service account's email in the token, which is what
  // auth and the api check against their caller lists.
  const url = `${METADATA_IDENTITY_URL}?audience=${encodeURIComponent(audience)}&format=full`;
  const res = await fetch(url, { headers: { "Metadata-Flavor": "Google" }, signal: AbortSignal.timeout(3000) });
  if (!res.ok) throw new IdentityTokenError(`metadata identity token: ${res.status}`);
  return res.text();
};

let identityTokenProvider: IdentityTokenProvider = metadataIdentityToken;

export function setIdentityTokenProvider(provider: IdentityTokenProvider | null) {
  identityTokenProvider = provider ?? metadataIdentityToken;
}

export const identityToken = (audience: string) => identityTokenProvider(audience);
