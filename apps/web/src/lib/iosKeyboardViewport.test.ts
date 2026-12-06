import { describe, expect, it, vi } from "vite-plus/test";

import { installIosKeyboardViewport } from "./iosKeyboardViewport";

const IPHONE_WEBKIT =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1";
const IPAD_DESKTOP_MODE =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Safari/605.1.15";
const ANDROID_CHROME =
  "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36";

class FakeElement {
  readonly attributes = new Map<string, string>();
  readonly style = {
    values: new Map<string, string>(),
    get height() {
      return this.values.get("height") ?? "";
    },
    set height(value: string) {
      this.values.set("height", value);
    },
    get transform() {
      return this.values.get("transform") ?? "";
    },
    set transform(value: string) {
      this.values.set("transform", value);
    },
    setProperty(name: string, value: string) {
      this.values.set(name, value);
    },
    removeProperty(name: string) {
      this.values.delete(name);
    },
  };
  constructor(
    readonly tagName = "DIV",
    readonly isContentEditable = false,
  ) {}
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  hasAttribute(name: string) {
    return this.attributes.has(name);
  }
}

function fixture(
  options: { userAgent?: string; maxTouchPoints?: number; touchCalloutSupport?: boolean } = {},
) {
  const html = new FakeElement("HTML");
  const root = new FakeElement();
  const meta = { content: "width=device-width, initial-scale=1.0, viewport-fit=cover" };
  const editor = new FakeElement("DIV", true);
  const button = new FakeElement("BUTTON");
  const viewport = Object.assign(new EventTarget(), {
    width: 390,
    height: 844,
    offsetTop: 0,
    scale: 1,
  });
  const doc = Object.assign(new EventTarget(), {
    documentElement: html,
    activeElement: null as FakeElement | null,
    visibilityState: "visible",
    getElementById: (id: string) => (id === "root" ? root : null),
    querySelector: (selector: string) => (selector === 'meta[name="viewport"]' ? meta : null),
  });
  const scrolls: [number, number][] = [];
  const win = Object.assign(new EventTarget(), {
    innerWidth: 390,
    innerHeight: 844,
    devicePixelRatio: 3,
    scrollX: 0,
    scrollY: 0,
    visualViewport: viewport,
    CSS: {
      supports: (prop: string, val: string) =>
        Boolean(options.touchCalloutSupport) && prop === "-webkit-touch-callout" && val === "none",
    },
    navigator: {
      userAgent: options.userAgent ?? IPHONE_WEBKIT,
      maxTouchPoints: options.maxTouchPoints ?? 5,
    },
    document: doc,
    scrollTo: (x: number, y: number) => {
      scrolls.push([x, y]);
      win.scrollX = x;
      win.scrollY = y;
    },
  });
  const stop = installIosKeyboardViewport(win as unknown as Window);
  const focus = (element: FakeElement) => {
    doc.activeElement = element;
    doc.dispatchEvent(new Event("focusin"));
  };
  const blurTo = (next: FakeElement | null) => {
    doc.activeElement = null;
    doc.dispatchEvent(Object.assign(new Event("focusout"), { relatedTarget: next }));
    doc.activeElement = next;
  };
  // Simulates iOS Safari (innerHeight stays 844 while visualViewport shrinks).
  const keyboard = (height: number, offsetTop = viewport.offsetTop, scale = 1) => {
    Object.assign(viewport, { height, offsetTop, scale });
    viewport.dispatchEvent(new Event("resize"));
    viewport.dispatchEvent(new Event("scroll"));
  };
  // Simulates Brave iOS where window.innerHeight shrinks together with visualViewport.height.
  const braveKeyboard = (height: number, offsetTop = 0) => {
    win.innerHeight = height;
    Object.assign(viewport, { height, offsetTop, scale: 1 });
    win.dispatchEvent(new Event("resize"));
    viewport.dispatchEvent(new Event("resize"));
    viewport.dispatchEvent(new Event("scroll"));
  };
  const state = () => ({
    ios: html.hasAttribute("data-ios-viewport"),
    keyboard: html.hasAttribute("data-ios-keyboard"),
    height: root.style.height,
    transform: root.style.transform,
  });
  return {
    win,
    meta,
    editor,
    button,
    root,
    stop,
    focus,
    blurTo,
    keyboard,
    braveKeyboard,
    state,
    scrolls,
  };
}

const OFF = { ios: false, keyboard: false, height: "", transform: "" };

describe("iOS viewport shell and keyboard pin", () => {
  it("always locks the shell on iOS and tracks visualViewport height and pan through keyboard open/close", () => {
    const { win, editor, focus, keyboard, state, scrolls } = fixture();
    expect(state()).toEqual({
      ios: true,
      keyboard: false,
      height: "844px",
      transform: "translate3d(0, 0px, 0)",
    });

    focus(editor);
    keyboard(460, 300);
    expect(state()).toEqual({
      ios: true,
      keyboard: true,
      height: "460px",
      transform: "translate3d(0, 300px, 0)",
    });

    keyboard(460, 120);
    expect(state()).toEqual({
      ios: true,
      keyboard: true,
      height: "460px",
      transform: "translate3d(0, 120px, 0)",
    });

    win.scrollY = 240;
    keyboard(844, 0);
    expect(state()).toEqual({
      ios: true,
      keyboard: false,
      height: "844px",
      transform: "translate3d(0, 0px, 0)",
    });
    expect(scrolls).toEqual([[0, 0]]);
  });

  it("handles Brave iOS when window.innerHeight shrinks together with visualViewport.height", () => {
    const { editor, focus, braveKeyboard, state } = fixture();
    focus(editor);
    // innerHeight === visualViewport.height === 405 (difference is 0).
    braveKeyboard(405, 0);
    expect(state()).toEqual({
      ios: true,
      keyboard: true,
      height: "405px",
      transform: "translate3d(0, 0px, 0)",
    });

    // Keyboard closes: both return to 844.
    braveKeyboard(844, 0);
    expect(state()).toEqual({
      ios: true,
      keyboard: false,
      height: "844px",
      transform: "translate3d(0, 0px, 0)",
    });
  });

  it("keeps the shell height synced even when focus is momentarily lost while keyboard stays up", () => {
    const { editor, button, focus, blurTo, braveKeyboard, state } = fixture();
    focus(editor);
    braveKeyboard(420, 0);
    blurTo(button);
    // Keyboard is still 424 px below baseline, so height and keyboard flag stay intact.
    expect(state()).toEqual({
      ios: true,
      keyboard: true,
      height: "420px",
      transform: "translate3d(0, 0px, 0)",
    });
  });

  it("tracks browser toolbar height changes without falsely triggering keyboard mode", () => {
    const { keyboard, state } = fixture();
    keyboard(784, 0);
    expect(state()).toEqual({
      ios: true,
      keyboard: false,
      height: "784px",
      transform: "translate3d(0, 0px, 0)",
    });
  });

  it("lands on whole device pixels and steps aside during real pinch zoom", () => {
    const { editor, focus, keyboard, state } = fixture();
    focus(editor);
    keyboard(459.9, 0);
    expect(state().height).toBe(`${Math.round(459.9 * 3) / 3}px`);

    keyboard(460, 0, 1.4);
    expect(state()).toEqual(OFF);

    // Returns to pinned shell when user zooms back out.
    keyboard(844, 0, 1);
    expect(state()).toEqual({
      ios: true,
      keyboard: false,
      height: "844px",
      transform: "translate3d(0, 0px, 0)",
    });
  });

  it.each([
    ["an Android phone", ANDROID_CHROME, 5, false],
    ["a Mac (Safari, no touch)", IPAD_DESKTOP_MODE, 0, false],
  ])("does nothing on %s", (_name, userAgent, maxTouchPoints, touchCalloutSupport) => {
    const { meta, editor, focus, keyboard, state } = fixture({
      userAgent,
      maxTouchPoints,
      touchCalloutSupport,
    });
    focus(editor);
    keyboard(460, 300);
    expect(state()).toEqual(OFF);
    expect(meta.content).not.toContain("maximum-scale");
  });

  it("detects iPad desktop mode and UA masking via -webkit-touch-callout", () => {
    const ipad = fixture({ userAgent: IPAD_DESKTOP_MODE, maxTouchPoints: 5 });
    expect(ipad.state().ios).toBe(true);

    const maskedWebkit = fixture({
      userAgent: IPAD_DESKTOP_MODE,
      maxTouchPoints: 0,
      touchCalloutSupport: true,
    });
    expect(maskedWebkit.state().ios).toBe(true);
  });

  it("stops iOS focus zoom once, and stop() cleans up completely", () => {
    const { meta, editor, focus, keyboard, state, stop } = fixture();
    expect(meta.content).toBe(
      "width=device-width, initial-scale=1.0, viewport-fit=cover, maximum-scale=1",
    );
    focus(editor);
    keyboard(460, 200);
    stop();
    expect(state()).toEqual(OFF);
    keyboard(400, 100);
    expect(state()).toEqual(OFF);
  });

  it("recovers full height after blur when Brave iOS drops the final resize event during a drawer race", () => {
    vi.useFakeTimers();
    try {
      const { win, editor, button, focus, blurTo, braveKeyboard, state, stop } = fixture();
      focus(editor);
      braveKeyboard(460, 0);
      expect(state()).toMatchObject({ keyboard: true, height: "460px" });

      blurTo(button);
      vi.advanceTimersByTime(450);
      win.innerHeight = 844;
      win.visualViewport.height = 844;

      vi.advanceTimersByTime(200);
      expect(state()).toEqual({
        ios: true,
        keyboard: false,
        height: "844px",
        transform: "translate3d(0, 0px, 0)",
      });
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("escapes stale shrunk innerHeight after blur once visualViewport returns to full height", () => {
    const { win, editor, button, focus, blurTo, braveKeyboard, state, stop } = fixture();
    focus(editor);
    braveKeyboard(460, 0);
    expect(state()).toMatchObject({ keyboard: true, height: "460px" });

    blurTo(button);
    win.visualViewport.height = 844;
    win.visualViewport.dispatchEvent(new Event("resize"));
    expect(state()).toEqual({
      ios: true,
      keyboard: false,
      height: "844px",
      transform: "translate3d(0, 0px, 0)",
    });
    stop();
  });

  it("self-heals on the next tap if keyboard dismissal finished silently after all settle timers", () => {
    vi.useFakeTimers();
    try {
      const { win, editor, button, focus, blurTo, braveKeyboard, state, stop } = fixture();
      focus(editor);
      braveKeyboard(460, 0);
      blurTo(button);
      vi.advanceTimersByTime(1500);
      expect(state()).toMatchObject({ keyboard: true, height: "460px" });

      win.innerHeight = 844;
      win.visualViewport.height = 844;
      win.document.dispatchEvent(new Event("pointerup"));
      expect(state()).toEqual({
        ios: true,
        keyboard: false,
        height: "844px",
        transform: "translate3d(0, 0px, 0)",
      });
      stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
