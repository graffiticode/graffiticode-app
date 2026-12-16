// The message of a Free-plan refusal (plan_free) or an unverified plan
// (access_unverified) from a GraphQL or HTTP error, or null for any other error.
// GraphQL: graphql-request's ClientError carries response.errors[].extensions.
export function planRefusalMessage(error: unknown): string | null {
  const e = error as any;
  const gql = Array.isArray(e?.response?.errors) ? e.response.errors : [];
  for (const g of gql) {
    const code = g?.extensions?.code;
    if (code === 'plan_free' || code === 'access_unverified') return String(g.message ?? '');
  }
  const body = e?.response?.data;
  if (body && (body.code === 'plan_free' || body.error === 'access_unverified')) return String(body.message ?? body.detail ?? '');
  if (e?.code === 'plan_free' || e?.code === 'access_unverified') return String(e.message ?? '');
  return null;
}
