/**
 * A browser-like environment for plugin tests: a DOM for the chip and popover,
 * and a view that applies transactions without rendering the document.
 */
import { JSDOM } from "jsdom";
import type { EditorState, Transaction } from "prosemirror-state";

const PAGE_URL = "http://localhost/w/doc/d";
const GLOBALS = ["window", "document", "CustomEvent"] as const;

/** Install the globals the plugin touches. Returns the function that undoes it. */
export function installDom(): () => void {
  const { window } = new JSDOM("<!doctype html><body></body>", { url: PAGE_URL });
  const host = globalThis as any;
  const saved = GLOBALS.map((name) => [name, host[name]] as const);
  const savedFetch = host.fetch;

  host.window = window;
  host.document = window.document;
  host.CustomEvent = window.CustomEvent;

  return () => {
    for (const [name, value] of saved) {
      if (value === undefined) {
        delete host[name];
        continue;
      }
      host[name] = value;
    }
    host.fetch = savedFetch;
  };
}

export function fakeView(state: EditorState) {
  const view = {
    state,
    pluginViews: [] as any[],
    dispatch(tr: Transaction) {
      const prevState = view.state;
      view.state = prevState.apply(tr);
      for (const pluginView of view.pluginViews) {
        pluginView.update?.(view, prevState);
      }
    },
    coordsAtPos: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
    focus() {},
  };

  return view;
}
