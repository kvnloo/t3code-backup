import "~/index.css";

import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { installIosKeyboardViewport } from "./iosKeyboardViewport";

const IPHONE_WEBKIT =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1";

// The chat column as the app lays it out on a phone (AppSidebarLayout, ThreadRouteView, ChatView),
// with the same utility classes, so the real stylesheet (Tailwind layers and index.css) decides every height.
const SHELL = `
  <div data-slot="sidebar-wrapper" class="group/sidebar-wrapper flex min-h-svh w-full h-dvh! min-h-0!">
    <main data-slot="sidebar-inset" class="relative flex min-w-0 w-full flex-1 flex-col surface-grain h-svh min-h-0 overflow-hidden overscroll-y-none md:h-dvh">
      <header data-chat-header class="flex h-12 shrink-0 items-center">Thread</header>
      <div class="relative flex min-h-0 flex-1 flex-col">
        <div class="messages-timeline-scroll h-full min-h-0 overflow-y-auto overscroll-y-contain">
          <div style="height: 2400px">messages</div>
        </div>
        <div data-chat-composer-overlay="true" class="pointer-events-none absolute inset-x-0 bottom-0 z-20 pt-1.5">
          <div class="chat-composer-lane w-full">
            <div data-chat-composer-stack="true" class="pointer-events-auto relative mx-auto w-full">
              <form data-chat-composer-form class="rounded-2xl border">
                <div contenteditable="true" class="composer-tiptap block max-h-52 min-h-[calc(2lh+--spacing(2))] overflow-y-auto p-1 leading-relaxed">Ask</div>
                <div data-chat-composer-footer class="flex h-11 items-center"><button type="button">Send</button></div>
              </form>
            </div>
            <div aria-hidden data-chat-composer-safe-area class="h-[calc(env(safe-area-inset-bottom)+1rem)] sm:h-[calc(env(safe-area-inset-bottom)+1.25rem)]"></div>
          </div>
        </div>
      </div>
    </main>
  </div>`;

async function iphoneShell() {
  await page.viewport(390, 844);
  const root = Object.assign(document.createElement("div"), { id: "root", innerHTML: SHELL });
  document.body.append(root);
  let simInnerHeight = window.innerHeight;
  const viewport = Object.assign(new EventTarget(), {
    width: window.innerWidth,
    height: window.innerHeight,
    offsetTop: 0,
    scale: 1,
  });
  const iphone = new Proxy(window, {
    get(target, key) {
      if (key === "visualViewport") return viewport;
      if (key === "innerHeight") return simInnerHeight;
      if (key === "navigator") return { userAgent: IPHONE_WEBKIT, maxTouchPoints: 5 };
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const stop = installIosKeyboardViewport(iphone);
  const keyboard = (height: number, offsetTop: number, nextInnerHeight = window.innerHeight) => {
    simInnerHeight = nextInnerHeight;
    Object.assign(viewport, { height, offsetTop });
    viewport.dispatchEvent(new Event("resize"));
    viewport.dispatchEvent(new Event("scroll"));
  };
  return {
    root,
    keyboard,
    [Symbol.dispose]: () => {
      stop();
      root.remove();
    },
  };
}

const rect = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();

it("keeps the whole composer above the keyboard in both Safari iOS (fixed innerHeight) and Brave iOS (shrinking innerHeight)", async () => {
  using shell = await iphoneShell();
  const { root, keyboard } = shell;
  const editor = document.querySelector<HTMLElement>(".composer-tiptap")!;
  expect(getComputedStyle(root).position).toBe("fixed");
  expect(getComputedStyle(document.body).minHeight).toBe("0px");
  expect(rect("form").bottom).toBe(844 - 16);

  // Safari iOS: innerHeight stays 844 while visualViewport shrinks to 460 and pans by 300.
  editor.focus();
  keyboard(460, 300, 844);
  expect(rect("header[data-chat-header]").top).toBe(300);
  expect(rect("form").bottom).toBe(300 + 460 - 8);
  expect(rect("form").top).toBeGreaterThan(300);

  // Brave iOS: innerHeight shrinks to 405 together with visualViewport.height (diff = 0), while 100svh stays 844.
  keyboard(405, 0, 405);
  expect(document.documentElement.hasAttribute("data-ios-keyboard")).toBe(true);
  expect(rect("header[data-chat-header]").top).toBe(0);
  expect(rect("form").bottom).toBe(405 - 8);
  expect(rect("form").top).toBeGreaterThan(48);

  // Multiline typing grows composer upward without moving its bottom.
  editor.innerHTML = Array.from({ length: 8 }, (_, line) => `<p>line ${line + 1}</p>`).join("");
  expect(rect("form").bottom).toBe(405 - 8);
  expect(rect("form").top).toBeGreaterThan(48);

  // Dismiss returns cleanly to full 844 height and restores safe-area gap.
  editor.blur();
  keyboard(844, 0, 844);
  expect(document.documentElement.hasAttribute("data-ios-keyboard")).toBe(false);
  expect(rect("header[data-chat-header]").top).toBe(0);
  expect(rect("form").bottom).toBe(844 - 16);
});
