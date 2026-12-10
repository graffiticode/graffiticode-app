import { Fragment } from 'react'
import { Listbox, Transition } from '@headlessui/react'
import { ChevronUpDownIcon } from '@heroicons/react/20/solid'
import { UNMARKED_STROKE, markById, marks as allMarks, type Mark } from '../lib/marks'

// The marks, unmarked first (lib/marks.ts). Re-exported for existing importers.
export const marks = allMarks;
export { markById };

// A mark's swatch: its colour, or for unmarked an empty square with a light border.
function Swatch({ mark, width, height }: { mark: Mark; width: number; height: number }) {
  return (
    <svg width={width} height={height} xmlns="http://www.w3.org/2000/svg" aria-label={mark.unmarked ? "Unmarked" : undefined}>
      {mark.unmarked
        ? <rect x="0.5" y="0.5" width={width - 1} height={height - 1} fill="white" stroke={UNMARKED_STROKE} />
        : <rect width="100%" height="100%" fill={mark.color ?? undefined} />}
    </svg>
  );
}

// `includeUnmarked`: the items filter offers the empty square; an item's own selector
// doesn't (its menu has Unmark).
export default function MarkSelector({ mark, setMark, dropUp = false, includeUnmarked = false }: {
  mark: Mark; setMark: (mark: Mark) => void; dropUp?: boolean; includeUnmarked?: boolean;
}) {
  const current = markById(mark?.id);
  const options = includeUnmarked ? allMarks : allMarks.filter(m => !m.unmarked);
  return (
    <Listbox value={current} onChange={setMark} by="id">
      <div className="relative w-20 bg-white">
        <Listbox.Button className="relative w-full cursor-default rounded-none ring-1 ring-gray-300 py-2 pl-3 focus:outline-none focus-visible:border-gray-500 focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-opacity-75 focus-visible:ring-offset-2 focus-visible:ring-offset-gray-300 sm:text-sm hover:ring-2">
          <span className="block truncate">
            <Swatch mark={current} width={22} height={22} />
          </span>
          <span className="pointer-events-none absolute inset-y-0 right-0 flex items-center pr-2">
            <ChevronUpDownIcon
              className="h-5 w-5 text-gray-400"
              aria-hidden="true"
            />
          </span>
        </Listbox.Button>
        <Transition
          as={Fragment}
          leave="transition ease-in duration-100"
          leaveFrom="opacity-100"
          leaveTo="opacity-0"
        >
          <Listbox.Options className={`absolute ${dropUp ? 'bottom-full mb-1' : 'mt-1'} max-h-60 w-full overflow-auto rounded-none bg-white py-1 text-base ring-1 ring-black ring-opacity-25 focus:outline-none sm:text-sm z-[1000]`}>
            {options.map((option) => (
              <Listbox.Option
                key={option.id}
                className={({ active }) =>
                  `relative cursor-default select-none py-2 pl-3 pr-4 ${active ? 'bg-gray-200 text-gray-900' : 'text-gray-900'
                  }`
                }
                value={option}
              >
                <span>
                  <Swatch mark={option} width={24} height={22} />
                </span>
              </Listbox.Option>
            ))}
          </Listbox.Options>
        </Transition>
      </div>
    </Listbox>
  )
}
