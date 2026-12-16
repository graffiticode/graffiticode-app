import { useState, useEffect, useMemo } from "react";
import { EditorView, gutter, GutterMarker } from "@codemirror/view";
import { Decoration, ViewPlugin } from "@codemirror/view";
import { Compartment, EditorState, StateField, StateEffect, RangeSet } from "@codemirror/state";
import { useAccountAccess } from "../hooks/use-account-access";
import useCodeMirror from "../utils/cm/use-codemirror";
import { debounce } from "lodash";
import useGraffiticodeAuth from '@graffiticode/auth-react';
import { diagnosticsOf, isBlocking, isPositioned, type RequestFailure } from "@graffiticode-app/core/lib/compile-problems";
import { ProblemBanner } from "./ProblemBanner";

const getCode = view => {
  if (view === undefined) {
    return "";
  }
  const doc = view.state.doc;
  const lines = [];
  for (const text of doc.iter()) {
    lines.push(text);
  }
  return lines.join("");
};

const debouncedStartCompletion = debounce(({ view, setCode }) => {
  const doc = view.state.doc;
  const lines = [];
  for (const text of doc.iter()) {
    lines.push(text);
  }
  const user = 'public';
  const code = getCode(view);
  if (code !== '') {
    setCode(code);
  }
}, 300);

function customCompletionDisplay({ setCode }) {
  return EditorView.updateListener.of(({ view, docChanged, transactions }) => {
    if (docChanged) {
      // when a completion is active each keystroke triggers the
      // completion source function, to avoid it we close any open
      // completion inmediatly.
      //closeCompletion(view);
      debouncedStartCompletion({ view, setCode });
    }
  });
}

// Create custom effects to update error decorations and gutter markers
const addErrorMarksEffect = StateEffect.define<any>();
const addGutterMarkersEffect = StateEffect.define<any>();

// Custom gutter marker for errors
class ErrorMarker extends GutterMarker {
  message: string;

  constructor(message: string) {
    super();
    this.message = message;
  }

  // Define how the marker is displayed
  toDOM() {
    const marker = document.createElement("div");
    marker.className = "cm-gutter-error-marker";
    marker.textContent = "⚠️";
    return marker;
  }
}

// Create a state field to track error marks
const errorMarksField = StateField.define({
  create() {
    return Decoration.none;
  },
  update(value, tr) {
    // Clear marks when document changes
    value = value.map(tr.changes);

    // Check for our custom effect
    for (const effect of tr.effects) {
      if (effect.is(addErrorMarksEffect)) {
        value = effect.value;
      }
    }

    return value;
  },
  provide: field => EditorView.decorations.from(field)
});

// Create a state field to track gutter markers
const gutterMarkersField = StateField.define({
  create() {
    return RangeSet.empty;
  },
  update(value, tr) {
    // Clear markers when document changes
    value = value.map(tr.changes);

    // Check for our custom effect
    for (const effect of tr.effects) {
      if (effect.is(addGutterMarkersEffect)) {
        value = effect.value;
      }
    }

    return value;
  }
});

// Define the error gutter
const errorGutter = gutter({
  class: "cm-error-gutter",
  markers: view => view.state.field(gutterMarkersField)
});

// Create a ViewPlugin to handle error tooltip positioning
const errorTooltipPlugin = ViewPlugin.fromClass(class {
  view: any;
  tooltipHandlers: any[];
  observer: MutationObserver;

  constructor(view: any) {
    this.view = view;
    this.tooltipHandlers = [];

    // Create a MutationObserver to detect error markers being added to the DOM
    this.observer = new MutationObserver(this.handleDOMChanges.bind(this));
    this.observer.observe(view.dom, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class']
    });
  }

  handleDOMChanges(mutations) {
    // Find any newly added error markers
    for (const mutation of mutations) {
      if (mutation.type === 'childList') {
        for (const node of mutation.addedNodes) {
          if (node.nodeType === Node.ELEMENT_NODE) {
            this.setupErrorMarkers(node);
          }
        }
      } else if (mutation.type === 'attributes' &&
                mutation.attributeName === 'class' &&
                mutation.target.classList.contains('cm-error-highlight')) {
        this.setupErrorMarkers(mutation.target);
      }
    }
  }

  setupErrorMarkers(node) {
    // Check if node is an error marker or contains error markers
    const errorMarkers = node.classList?.contains('cm-error-highlight')
                  ? [node]
                  : Array.from(node.querySelectorAll('.cm-error-highlight'));

    // Also check for gutter markers
    const gutterMarkers = node.classList?.contains('cm-gutter-error-marker')
                  ? [node]
                  : Array.from(node.querySelectorAll('.cm-gutter-error-marker'));

    // Process all markers
    const allMarkers = [...errorMarkers, ...gutterMarkers];

    // For each marker, add mouseover and mouseout event listeners
    for (const marker of allMarkers) {
      if (!marker._hasTooltipHandler) {
        marker._hasTooltipHandler = true;

        const handleMouseOver = () => {
          // Get marker position relative to editor
          const rect = marker.getBoundingClientRect();
          const editorRect = this.view.dom.getBoundingClientRect();

          // Calculate if marker is in the top or bottom third of the editor
          const relativePosition = (rect.top - editorRect.top) / editorRect.height;

          // Remove existing positioning classes
          marker.classList.remove('tooltip-top', 'tooltip-bottom');

          // Add appropriate positioning class
          if (relativePosition < 0.3) {
            // If in top third, position tooltip below
            marker.classList.add('tooltip-bottom');
          } else {
            // Otherwise, position tooltip above
            marker.classList.add('tooltip-top');
          }
        };

        marker.addEventListener('mouseover', handleMouseOver);
        this.tooltipHandlers.push({ element: marker, handler: handleMouseOver });
      }
    }
  }

  destroy() {
    // Clean up event listeners and observer
    this.observer.disconnect();
    for (const {element, handler} of this.tooltipHandlers) {
      element.removeEventListener('mouseover', handler);
    }
  }
});

// Create a decoration for an error
const createErrorMark = (from, to, message, warning = false) => {
  // Ensure message is a string and escape any quotes
  const safeMessage = typeof message === 'string'
    ? message.replace(/"/g, '&quot;')
    : String(message).replace(/"/g, '&quot;');

  return Decoration.mark({
    attributes: {
      // A warning (error handling 3d) is marked, but not as an error.
      class: warning ? "cm-error-highlight cm-warning-highlight" : "cm-error-highlight",
      'data-error': safeMessage // Use data attribute for custom popup
    },
    inclusiveStart: true,
    inclusiveEnd: true
  }).range(from, to);
};

export const CodePanel = ({
  code,
  setCode,
  compiledData,
  requestFailure = null,
  onRetry,
}: {
  code: any;
  setCode: (code: any) => void;
  compiledData: any;
  requestFailure?: RequestFailure | null;
  onRetry?: () => void;
}) => {
  const [ view, setView ] = useState<any>(null);
  // Free (no paid subscription): the code is shown read-only. The editor's
  // extensions are fixed when it mounts, so this is a compartment that the
  // access answer (which arrives later) reconfigures.
  const { isFree } = useAccountAccess();
  const readOnly = useMemo(() => new Compartment(), []);

  // Error handling 3d: every diagnostic keeps its fields; one with a position
  // is marked in the code, one without goes in the banner (it used to be
  // dropped, so a lost or refused compile showed nothing at all).
  const diagnostics = useMemo(() => diagnosticsOf(compiledData?.errors || compiledData?.error), [compiledData]);
  const unplaced = useMemo(() => diagnostics.filter(d => !isPositioned(d)), [diagnostics]);

  const extensions = [
    readOnly.of([]),
    customCompletionDisplay({ setCode }),
    errorMarksField,
    gutterMarkersField,
    errorGutter,
    errorTooltipPlugin
  ];

  const { ref } = useCodeMirror(extensions, setView, code);

  useEffect(() => {
    if (!view) return;
    view.dispatch({
      effects: readOnly.reconfigure(isFree ? [EditorState.readOnly.of(true), EditorView.editable.of(false)] : []),
    });
  }, [view, isFree, readOnly]);

  // Update editor content when code changes
  useEffect(() => {
    if (view) {
      const editorValue = view.state.doc.toString();

      if (code !== editorValue) {
        view.dispatch({
          changes: {
            from: 0,
            to: editorValue.length,
            insert: code || "",
          },
        });
      }
    }
  }, [code, view]);

  // Update error marks when compiledData changes
  useEffect(() => {
    if (!view) return;

    try {
      // The diagnostics with a position; the others are in the banner.
      const errors = diagnostics.filter(isPositioned);
      if (errors.length > 0) {

        // Create decoration sets for errors and gutter markers
        let errorDecorations = [];

        // Track which lines already have gutter markers to avoid duplicates
        const markedLines = new Set();
        let gutterMarkers = [];

        // First, sort errors by line to group them
        const sortedErrors = [...errors].filter(Boolean).sort((a, b) => {
          return a.from - b.from;
        });

        // Group errors by line
        const errorsByLine = {};

        sortedErrors.forEach((error, idx) => {
          if (!error) return;

          // Positions are already checked (diagnosticsOf: -1 when absent).
          let from = error.from;
          let to = error.to < 0 ? from + 1 : error.to;

          // Ensure the range is valid - to must be greater than from
          if (to <= from) {
            to = from + 1;
          }

          // Ensure positions are within document bounds
          const docLength = view.state.doc.length;
          if (from >= docLength) from = Math.max(0, docLength - 1);
          if (to > docLength) to = docLength;

          const errorMessage = error.message;
          // 1. Create a decoration for this error (inline highlighting)
          errorDecorations.push(createErrorMark(from, to, errorMessage, !isBlocking(error)));

          // 2. Group errors by line for gutter markers
          const line = view.state.doc.lineAt(from);
          const lineNumber = line.number;

          if (!errorsByLine[lineNumber]) {
            errorsByLine[lineNumber] = [];
          }
          errorsByLine[lineNumber].push(errorMessage);
        });

        // Create one gutter marker per line with errors
        Object.entries(errorsByLine).forEach(([lineNumber, messages]: [string, any]) => {
          const linePos = view.state.doc.line(parseInt(lineNumber, 10)).from;

          // If multiple errors on this line, combine them into a single message
          let combinedMessage;
          if (messages.length === 1) {
            combinedMessage = messages[0];
          } else {
            combinedMessage = messages.map((msg, i) => `${i+1}. ${msg}`).join('\n\n');
          }

          // Add a gutter marker for this line
          gutterMarkers.push(new ErrorMarker(combinedMessage).range(linePos));

        });

        // Apply error decorations and gutter markers
        view.dispatch({
          effects: [
            addErrorMarksEffect.of(Decoration.set(errorDecorations)),
            addGutterMarkersEffect.of(RangeSet.of(gutterMarkers, true))
          ]
        });
      } else {
        // Clear error marks and gutter markers if no errors
        view.dispatch({
          effects: [
            addErrorMarksEffect.of(Decoration.none),
            addGutterMarkersEffect.of(RangeSet.empty)
          ]
        });
      }
    } catch (err) {
      console.error("Error setting error marks:", err);
      // Clear error marks and gutter markers on error
      view.dispatch({
        effects: [
          addErrorMarksEffect.of(Decoration.none),
          addGutterMarkersEffect.of(RangeSet.empty)
        ]
      });
    }
  }, [diagnostics, view]);

  return (
    <>
      <style jsx global>{`
        /* Editor container styles */
        #editor {
          height: 100%;
          display: flex;
          flex-direction: column;
        }
        #editor .cm-editor {
          flex: 1;
          height: 100%;
        }
        .cm-scroller {
          flex: 1;
          padding-bottom: 4px;
        }
        /* Inline error highlighting */
        .cm-error-highlight {
          background-color: rgba(255, 0, 0, 0.2);
          text-decoration: wavy underline red;
          cursor: text; /* Use normal text/edit cursor */
          position: relative;
        }
        /* Error popup styling - positioned for maximum visibility */
        .cm-error-highlight {
          position: relative; /* Ensure relative positioning for absolute children */
        }
        /* Position tooltip below error near top of editor, above error near bottom */
        /* First, create a rule for all error highlights to check tooltip positioning */
        .cm-error-highlight {
          container-type: inline-size; /* Enable container queries */
        }
        .cm-error-highlight:hover::after {
          content: attr(data-error);
          position: absolute;
          left: 0;
          top: calc(100% + 5px);
          max-height: 300px;
          overflow-y: auto;
          width: max-content;
          max-width: 400px;
          background-color: #f44336;
          color: white;
          padding: 10px 15px;
          border-radius: 6px;
          z-index: 10000;
          box-shadow: none;
          pointer-events: none;
        }
        /* Position tooltip above for errors at the bottom of the editor */
        .cm-warning-highlight {
          background-color: rgba(245, 158, 11, 0.2);
          text-decoration: wavy underline #d97706;
        }
        .cm-warning-highlight:hover::after {
          background-color: #b45309;
        }
        .cm-error-highlight.tooltip-top:hover::after {
          bottom: calc(100% + 5px);
          top: auto;
        }
        /* Gutter error markers */
        .cm-error-gutter {
          width: 20px;
          text-align: center;
        }
        .cm-gutter-error-marker {
          color: #f44336;
          cursor: pointer;
          text-shadow: none;
          box-shadow: none;
          filter: none;
        }
      `}</style>
      <div style={{ height: '100%', display: 'flex', flexDirection: 'column' }}>
        <ProblemBanner diagnostics={unplaced} requestFailure={requestFailure} showingEarlierData={Boolean(requestFailure)} onRetry={onRetry} />
        <div
          id="editor"
          ref={ref}
          style={{ flex: 1, minHeight: 0 }}
        />
      </div>
    </>
  );
};
