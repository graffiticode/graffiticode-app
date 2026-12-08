// The tab bar both workspace panels share: Edit's Help · Code · Model · Spec
// and Preview's Form · State. One row height and one underline style, so the
// two panels read as a pair.
const classNames = (...classes: (string | false | null | undefined)[]) => classes.filter(Boolean).join(" ");

// A fixed-height row under the panel's title. Opaque, because Edit's bar sits
// in a sticky container over scrolling content.
export const TAB_ROW_CLASS = "flex h-8 items-center border-b border-gray-200 bg-white px-2 text-xs";

// A tab: the selected one is underlined just below its label.
export const tabClass = (selected: boolean) =>
  classNames(
    selected
      ? "border-gray-500 text-gray-700 font-semibold"
      : "border-transparent font-light text-gray-500 hover:border-gray-300 hover:text-gray-700",
    "cursor-pointer whitespace-nowrap border-b px-1 mr-3",
  );
