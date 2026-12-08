// The editor's hold on the Model tab's latest inspection (plan PR C). It is
// React state of its own, which dropping a user's SWR entries doesn't touch,
// so it is scoped here: forgotten when the signed-in audience changes, and
// used only for the chain and audience it was read for (inspectionFor).
import { useCallback, useEffect, useState } from "react";
import type { ModelChange } from "../components/ModelPanel";
import { copyTextFor, inspectionFor } from "../lib/editor-diagnostics";

export function useEditorModel({ taskId, audience }: { taskId: string | null | undefined; audience: string | null | undefined }) {
  const [inspection, setInspection] = useState<ModelChange | null>(null);
  const onModelChange = useCallback((change: ModelChange) => setInspection(change), []);
  useEffect(() => {
    setInspection(prev => (prev && prev.identity.audience !== audience ? null : prev));
  }, [audience]);
  const current = inspectionFor({ inspection, taskId, audience });
  const copyText = useCallback(
    ({ tab, specText }: { tab: string; specText: string }) => copyTextFor({ tab, specText, inspection: current }),
    [current],
  );
  return { current, onModelChange, copyText };
}
