import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EditorState, TextSelection } from "prosemirror-state";
import { schema } from "prosemirror-schema-basic";
import { proofreadPlugin, proofreadPluginKey, runProofreadCheck } from "../proofread-plugin";
import { fakeView, installDom } from "./dom";

type View = ReturnType<typeof fakeView>;

let restoreDom: () => void;
let views: View[] = [];

beforeEach(() => {
  restoreDom = installDom();
});

afterEach(() => {
  for (const view of views) {
    for (const pluginView of view.pluginViews) {
      pluginView.destroy();
    }
  }
  views = [];
  restoreDom();
});

const paragraph = (text: string) => schema.node("paragraph", null, [schema.text(text)]);

/** A view over one paragraph per text, with the plugin running. */
function mount(...texts: string[]) {
  const plugin = proofreadPlugin({ docId: "d" });
  const doc = schema.node("doc", null, texts.map(paragraph));
  const view = fakeView(EditorState.create({ doc, plugins: [plugin] }));
  views.push(view);
  view.pluginViews.push(plugin.spec.view!(view as any));

  return { plugin, view };
}

function select(view: View, from: number, to: number) {
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to)));
}

/**
 * A view whose whole paragraph was checked and rewritten as `improved`.
 * Results are cached by text, so every test must use its own.
 */
async function checked(text: string, improved: string) {
  globalThis.fetch = (async () => Response.json({ improved })) as unknown as typeof fetch;
  const editor = mount(text);
  select(editor.view, 1, editor.view.state.doc.content.size - 1);
  await runProofreadCheck(editor.view as any, { docId: "d" });

  return editor;
}

function click({ plugin, view }: ReturnType<typeof mount>, pos: number) {
  plugin.props.handleClick!.call(plugin, view as any, pos, { clientX: 0, clientY: 0 } as any);
}

const press = (selector: string) => (document.querySelector(selector) as HTMLElement).click();
const typeAt = (view: View, text: string, pos: number) => view.dispatch(view.state.tr.insertText(text, pos));
const underlined = (view: View) =>
  proofreadPluginKey
    .getState(view.state)!
    .find()
    .map((d) => view.state.doc.textBetween(d.from, d.to));

// The interface message shown when the checked passage can no longer be found.
const CHANGED_MESSAGE = "The text changed while checking. Run it again.";

/**
 * Start a check of paragraph `index` and hold the model's answer, so the test can
 * edit the document first. `answer` releases it and waits for the underlines.
 */
function checking(texts: string[], index: number, improved: string) {
  let release!: (response: Response) => void;
  globalThis.fetch = (() =>
    new Promise<Response>((resolve) => {
      release = resolve;
    })) as unknown as typeof fetch;

  const { view } = mount(...texts);
  const before = texts.slice(0, index).reduce((size, text) => size + text.length + 2, 0);
  select(view, before + 1, before + 1 + texts[index].length);
  const run = runProofreadCheck(view as any, { docId: "d" });

  const answer = async () => {
    release(Response.json({ improved }));
    await run;
  };

  return { view, answer };
}

describe("a slow check", () => {
  test("follows the passage when text is typed above", async () => {
    const { view, answer } = checking(["Intro", "aa bad cc dd f1"], 1, "aa good cc dd f1");
    typeAt(view, "zz ", 1);
    await answer();
    expect(underlined(view)).toEqual(["bad"]);
  });

  test("follows the passage after a whole-document replace", async () => {
    const { view, answer } = checking(["Intro", "aa bad cc dd f2"], 1, "aa good cc dd f2");
    const { doc, tr } = view.state;
    view.dispatch(tr.replaceWith(0, doc.content.size, [paragraph("Nuevo"), ...doc.content.content]));
    await answer();
    expect(underlined(view)).toEqual(["bad"]);
  });

  test("drops results when the passage changed", async () => {
    const { view, answer } = checking(["aa bad cc dd f3"], 0, "aa good cc dd f3");
    typeAt(view, "x", 5);
    await answer();
    expect(underlined(view)).toEqual([]);
    expect(document.body.textContent).toContain(CHANGED_MESSAGE);
  });

  test("picks the passage nearest the selection", async () => {
    const twice = ["aa bad cc dd f4", "aa bad cc dd f4"];
    const { view, answer } = checking(twice, 1, "aa good cc dd f4");
    typeAt(view, "zz ", 1);
    await answer();
    expect(underlined(view)).toEqual(["bad"]);
    const [deco] = proofreadPluginKey.getState(view.state)!.find();
    expect(deco.from).toBeGreaterThan(view.state.doc.firstChild!.nodeSize);
  });
});

describe("accepting a suggestion", () => {
  test("follows text typed above an open chip", async () => {
    const editor = await checked("aa bad cc dd e1", "aa good cc dd e1");
    click(editor, 5);
    typeAt(editor.view, "zz ", 1);
    press(".ai-proofread-main");
    expect(editor.view.state.doc.textContent).toBe("zz aa good cc dd e1");
  });

  test("leaves text alone when it changed", async () => {
    const editor = await checked("aa bad cc dd e2", "aa good cc dd e2");
    click(editor, 5);
    typeAt(editor.view, "x", 5);
    press(".ai-proofread-main");
    expect(editor.view.state.doc.textContent).toBe("aa bxad cc dd e2");
  });

  test("leaves text alone after a whole-document replace", async () => {
    const editor = await checked("aa bad cc dd e3", "aa good cc dd e3");
    click(editor, 5);
    const { doc, tr } = editor.view.state;
    editor.view.dispatch(tr.replaceWith(0, doc.content.size, doc.content));
    press(".ai-proofread-main");
    expect(editor.view.state.doc.textContent).toBe("aa bad cc dd e3");
  });

  test("dismissing keeps other suggestions in place", async () => {
    const editor = await checked("aa bad cc wrng e4", "aa good cc wrong e4");
    click(editor, 5);
    typeAt(editor.view, "zz ", 1);
    press('[aria-label="Ignore this suggestion"]');
    expect(underlined(editor.view)).toEqual(["wrng"]);
  });
});
