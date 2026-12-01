// What the claim page keeps after an ordinary claim that left survey responses (L0182) in the
// workspace. The ordinary copy is done: its token is cleared, so a remount or a revisit with the
// same link can't copy again. The claim link is still the proof the survey responses' own
// continuation needs, so it is kept here, separately, with the result to show again.
//
// Session storage, like the claim token itself: this tab's claim, gone with the tab. Holds only
// the claim link's token (which the page already stashed), counts and the first copied item's
// link: no item content.

export const SURVEY_CLAIM_KEY = 'graffiticode:claim-surveys';

export type SurveyClaimRecord = {
  // The claim link: the proof for the survey responses' continuation.
  token: string;
  // Survey responses the ordinary claim left (not copied by it).
  skipped: number;
  // The ordinary copy, completed: how many items, and the first one's link (null: none copied).
  copied: { count: number; target: string } | null;
};

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export function readSurveyClaim(store: Store): SurveyClaimRecord | null {
  try {
    const raw = store.getItem(SURVEY_CLAIM_KEY);
    if (!raw) return null;
    const r = JSON.parse(raw);
    if (typeof r?.token !== 'string' || !r.token || !Number.isInteger(r.skipped) || r.skipped <= 0) return null;
    const c = r.copied;
    const copied = c && Number.isInteger(c.count) && c.count > 0 && typeof c.target === 'string' && c.target.startsWith('/items/') ? { count: c.count, target: c.target } : null;
    return { token: r.token, skipped: r.skipped, copied };
  } catch {
    return null;
  }
}

export function writeSurveyClaim(store: Store, record: SurveyClaimRecord) {
  store.setItem(SURVEY_CLAIM_KEY, JSON.stringify(record));
}
