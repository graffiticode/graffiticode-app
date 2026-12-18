// I4: the origin a frontend's attesting relay names to a View (lib/attested-view.ts
// rewriteDataUrl, and the gallery's `?origin=`).
//
// Normally that is the frontend's public origin (installationHosts().console or
// .app). A staged candidate is reached instead at its own Cloud Run tag URL
// (`https://<tag>---<service>-<hash>-<region>.a.run.app`), and its page names
// that tag as the View's parent (FormIFrame and FormHarness pass
// window.location.origin). The View (l0000-view dataSourceFor) accepts a relay
// URL only on its parent's origin, so a candidate that named its public origin
// would have its relay refused and its generations dropped. So, and only then,
// the relay names this revision's own tag.
//
// Where the alias comes from: never from the request alone. The tag is this
// revision's own, from Cloud Run's runtime variables (K_SERVICE, K_REVISION;
// the deploy CLI names a revision `<service>-<tag>`), and the rest of the host
// from GC_CANDIDATE_TAG_DOMAIN (deploy.json: `<service>-<hash>-<region>.a.run.app`
// of this very service). The request's Host only chooses between exactly two
// values, the public origin and that one alias; any other Host, and every
// X-Forwarded-Host, Origin or query value, is ignored. A request whose Host is
// the alias reaches this revision anyway (Cloud Run routes a tag URL by its
// Host), so the alias names the same code and the same identity.
//
// Installation hosts, OAuth resources and public metadata are untouched: only
// the relay's destination changes, on the candidate's own tag. Without the
// variable (another installation, local development) it is always the public
// origin.
const LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const TAG_DOMAIN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.a\.run\.app$/;

export const CANDIDATE_TAG_DOMAIN_ENV = "GC_CANDIDATE_TAG_DOMAIN";

type Env = Record<string, string | undefined>;

// This revision's own tag origin, or null when it can't be derived exactly.
export function ownTagOrigin(env: Env = process.env): string | null {
  const service = env.K_SERVICE ?? "";
  const revision = env.K_REVISION ?? "";
  const domain = env[CANDIDATE_TAG_DOMAIN_ENV] ?? "";
  if (!LABEL.test(service) || !revision.startsWith(`${service}-`)) return null;
  // The domain must be this service's own, not another's.
  if (!TAG_DOMAIN.test(domain) || !domain.startsWith(`${service}-`)) return null;
  const tag = revision.slice(service.length + 1);
  if (!LABEL.test(tag) || tag.includes("---")) return null;
  const label = `${tag}---${domain.slice(0, -".a.run.app".length)}`;
  // One DNS label: Cloud Run's tag URLs are `<tag>---<service-host-label>`.
  if (label.length > 63) return null;
  return `https://${label}.a.run.app`;
}

// The relay origin for one request: the public origin, unless the request's
// Host is exactly this revision's own tag host.
export function relayOrigin({ canonical, requestHost, env = process.env }: {
  canonical: string;
  requestHost: string | null | undefined;
  env?: Env;
}): string {
  const publicOrigin = new URL(canonical).origin;
  const own = ownTagOrigin(env);
  if (!own || typeof requestHost !== "string") return publicOrigin;
  return requestHost.toLowerCase() === new URL(own).host ? own : publicOrigin;
}
