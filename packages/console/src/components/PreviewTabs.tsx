import type { ReactNode } from "react";

// The preview panel's tabs: Form (the default) and State. Both views belong to
// the same running form, so the Form pane is only hidden while State is shown:
// never unmounted, which would reload the iframe and lose the taker's work.
export const PREVIEW_TABS = ["Form", "State"] as const;
export type PreviewTab = (typeof PREVIEW_TABS)[number];
export const PREVIEW_TAB_STORAGE_KEY = "graffiticode:preview:tab";

export const normalizePreviewTab = (value: unknown): PreviewTab =>
  (PREVIEW_TABS as readonly unknown[]).includes(value) ? (value as PreviewTab) : "Form";

const classNames = (...classes: (string | false | null | undefined)[]) => classes.filter(Boolean).join(" ");

export function PreviewTabBar({ tab, setTab, hidden = false }: { tab: PreviewTab; setTab: (tab: PreviewTab) => void; hidden?: boolean }) {
  return (
    <nav className={classNames("flex text-xs", hidden && "hidden")} aria-label="Preview tabs" role="tablist">
      {PREVIEW_TABS.map((name) => (
        <button
          key={name}
          type="button"
          role="tab"
          aria-selected={name === tab}
          data-preview-tab={name}
          onClick={() => setTab(name)}
          className={classNames(
            name === tab
              ? "border-gray-500 text-gray-700 font-semibold"
              : "border-transparent font-light text-gray-500 hover:border-gray-300 hover:text-gray-700",
            "whitespace-nowrap border-b px-1 mr-3",
          )}
        >
          {name}
        </button>
      ))}
    </nav>
  );
}

export function PreviewTabPanes({ tab, form, state }: { tab: PreviewTab; form: ReactNode; state: ReactNode }) {
  return (
    <>
      <div className="h-full w-full" data-preview-pane="Form" style={{ display: tab === "Form" ? undefined : "none" }}>
        {form}
      </div>
      {tab === "State" && (
        <div className="h-full w-full" data-preview-pane="State">
          {state}
        </div>
      )}
    </>
  );
}
