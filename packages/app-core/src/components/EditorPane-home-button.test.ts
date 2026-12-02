// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { NoteContent } from "@shared/ipc";
import type { PaneLeaf } from "../lib/pane-layout";
import type { PaneMode } from "../lib/pane-mode";
import { useStore } from "../store";
import { EditorPane } from "./EditorPane";
import { findLeaf } from "../lib/pane-layout";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const note: NoteContent = {
  path: "inbox/Today.md",
  title: "Today",
  folder: "inbox",
  siblingOrder: 0,
  createdAt: 0,
  updatedAt: 0,
  size: 11,
  tags: [],
  wikilinks: [],
  assetEmbeds: [],
  hasAttachments: false,
  excerpt: "Hello there",
  body: "Hello there",
};

const pane: PaneLeaf = {
  kind: "leaf",
  id: "pane-1",
  tabs: [note.path],
  pinnedTabs: [],
  activeTab: note.path,
};

// The Mac app had no way back to Home short of closing every tab. The tab
// strip now carries a Home button beside Back and Forward.
describe("EditorPane Home button", () => {
  let host: HTMLDivElement;
  let root: Root;
  let originalStore: ReturnType<typeof useStore.getState>;

  beforeEach(() => {
    // jsdom has no layout; CodeMirror still measures.
    Object.defineProperty(Range.prototype, "getClientRects", {
      configurable: true,
      value: () => [],
    });
    Object.defineProperty(Range.prototype, "getBoundingClientRect", {
      configurable: true,
      value: () => new DOMRect(),
    });
    for (const method of ["scrollIntoView", "scrollTo"] as const) {
      Object.defineProperty(HTMLElement.prototype, method, {
        configurable: true,
        value: () => {},
      });
    }
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: (media: string) => ({
        matches: false,
        media,
        onchange: null,
        addEventListener() {},
        removeEventListener() {},
        addListener() {},
        removeListener() {},
        dispatchEvent: () => false,
      }),
    });
    // Anything the pane asks the host for on mount answers "nothing".
    (window as unknown as { zen: unknown }).zen = new Proxy(
      {
        getCapabilities: () => ({ supportsCloudSync: true }),
        getAppInfo: () => ({ runtime: "desktop" }),
      } as Record<string, unknown>,
      {
        get: (target, key: string) => target[key] ?? (async () => undefined),
      },
    );
    originalStore = useStore.getState();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    useStore.setState(originalStore, true);
    delete (window as unknown as { zen?: unknown }).zen;
  });

  async function mountIn(mode: PaneMode, open: NoteContent = note): Promise<void> {
    const leaf: PaneLeaf = { ...pane, tabs: [open.path], activeTab: open.path };
    useStore.setState({
      vault: { root: "/vault", name: "Vault" },
      paneLayout: leaf,
      selectedPath: open.path,
      activeNote: open,
      tabsEnabled: true,
      zenMode: false,
      activePaneId: leaf.id,
      noteContents: { [open.path]: open },
      noteDirty: {},
      paneModes: { [leaf.id]: { [open.path]: mode } },
      vimMode: false,
      keymapOverrides: {},
    });
    await act(async () => root.render(createElement(EditorPane, { pane: leaf })));
  }

  it("shows Home beside Back and Forward, and goes Home keeping the tab", async () => {
    await mountIn("edit");
    const home = host.querySelector<HTMLButtonElement>('button[aria-label="Home"]');
    expect(home).not.toBeNull();
    expect(home!.getAttribute("aria-pressed")).toBe("false");
    const strip = home!.parentElement!;
    const labels = [...strip.querySelectorAll("button")].map((b) => b.getAttribute("aria-label"));
    expect(labels.slice(-3)).toEqual([labels.at(-3), labels.at(-2), "Home"]);
    expect(labels.some((l) => l?.startsWith("Go back"))).toBe(true);

    await act(async () => home!.click());

    const state = useStore.getState();
    const leaf = findLeaf(state.paneLayout, "pane-1");
    expect(leaf?.activeTab).toBeNull();
    expect(leaf?.tabs).toEqual([note.path]);
    expect(state.selectedPath).toBeNull();
  });
});
