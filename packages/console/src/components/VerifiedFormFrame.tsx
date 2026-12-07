import { useEffect, type ReactNode } from "react";
import useSWR from "swr";
import { getFormOrigin } from "../utils/swr/fetchers";
import type { FormOrigin } from "../lib/preview-snapshot";
import type { PreviewInspection } from "../hooks/use-preview-snapshot";

// Resolves the form's origin (GET /form/origin) BEFORE the iframe mounts, so
// the form can't post its only snapshot before there is an origin to check it
// against. A failed resolution still mounts the form (Form is unaffected);
// State then says the origin is unverified and inspects nothing for that
// iframe.
type Props = {
  apiHost: string;
  accessToken: string | null | undefined;
  // The token request has finished, with or without a token.
  tokenSettled: boolean;
  uid: string;
  lang: string;
  id: string;
  connectionId: string | null;
  inspection: PreviewInspection;
  children: (origin: FormOrigin) => ReactNode;
  // Tests only.
  fetchOrigin?: typeof getFormOrigin;
};

export function VerifiedFormFrame({ apiHost, accessToken, tokenSettled, uid, lang, id, connectionId, inspection, children, fetchOrigin = getFormOrigin }: Props) {
  const ready = tokenSettled && !!id;
  const { data, error } = useSWR(
    ready ? ["form-origin", inspection.contextKey, uid] : null,
    () => fetchOrigin({ apiHost, accessToken, id, lang, connectionId }),
    { revalidateOnFocus: false, revalidateOnReconnect: false, revalidateIfStale: false, shouldRetryOnError: false },
  );
  const origin: FormOrigin =
    data ? { status: "verified", origin: data }
      : error ? { status: "failed", reason: String(error?.message ?? error) }
        : ready ? { status: "pending" }
          : tokenSettled ? { status: "failed", reason: "no form to verify" } : { status: "pending" };

  const { contextKey, onOrigin } = inspection;
  const key = origin.status === "verified" ? origin.origin : origin.status === "failed" ? `!${origin.reason}` : "";
  useEffect(() => {
    onOrigin(contextKey, origin);
  }, [contextKey, origin.status, key]); // eslint-disable-line react-hooks/exhaustive-deps

  if (origin.status === "pending") {
    return (
      <div className="flex h-full items-center justify-center" data-form-origin="pending">
        <div className="h-8 w-8 animate-spin rounded-full border-b-2 border-gray-900" />
      </div>
    );
  }
  return <>{children(origin)}</>;
}
