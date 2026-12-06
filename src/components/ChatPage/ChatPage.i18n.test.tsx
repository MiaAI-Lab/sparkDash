import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "../../i18n";
import { flush, render } from "../../testing/render";
import { ChatPage } from "./ChatPage";

interface ModelsResponse {
  models: { id: string; label: string }[];
  defaultId: string | null;
}

function modelsResponse({ models, defaultId }: ModelsResponse) {
  return { ok: true, json: async () => ({ models, defaultId }) };
}

function streamResponse() {
  const chunks = [
    `data: ${JSON.stringify({ model: "discovered-model", choices: [{ delta: { content: "Hello" } }] })}\n\n`,
    `data: ${JSON.stringify({ usage: { completion_tokens: 3 } })}\n\n`,
    "data: [DONE]\n\n",
  ];
  return {
    ok: true,
    body: {
      getReader() {
        let i = 0;
        return {
          read: async () => (i < chunks.length ? { done: false, value: new TextEncoder().encode(chunks[i++]) } : { done: true, value: undefined }),
        };
      },
    },
  };
}

function stubFetch(models: ModelsResponse, stream = streamResponse()) {
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL) => {
    if (String(url) === "/api/chat/models") return modelsResponse(models);
    return stream;
  }));
}

beforeEach(async () => {
  await setLocale("en");
});
afterEach(async () => {
  await setLocale("en");
  vi.unstubAllGlobals();
});

async function settle() {
  await act(async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });
}

async function typeMessage(container: HTMLElement, message: string) {
  const textarea = container.querySelector<HTMLTextAreaElement>("textarea.chat-input")!;
  await act(async () => {
    textarea.focus();
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    setter.call(textarea, message);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function submit(container: HTMLElement) {
  await act(async () => {
    container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flush();
  });
}

describe("Chat page localization", () => {
  it("relocalizes copy and keeps typed text across an English / Simplified Chinese round-trip", async () => {
    stubFetch({ models: [], defaultId: null });
    const { container } = render(<ChatPage />);
    const textarea = container.querySelector<HTMLTextAreaElement>("textarea.chat-input")!;
    expect(container.textContent).toContain("One message at a time to the local model on this Spark");
    expect(textarea.getAttribute("placeholder")).toContain("Enter to send");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(textarea, "Visible typed text");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(textarea.value).toBe("Visible typed text");
    await act(() => setLocale("zh-CN"));
    expect(container.querySelector("h1")?.textContent).toBe("聊天");
    expect(container.textContent).toContain("用于确认模型可以正常回复");
    expect(textarea.getAttribute("placeholder")).toContain("Shift+Enter 换行");
    expect(container.querySelector("button")?.textContent).toBe("发送");
    expect(textarea.value).toBe("Visible typed text");
    await act(() => setLocale("en"));
    expect(container.querySelector("h1")?.textContent).toBe("Chat");
    expect(container.querySelector("button")?.textContent).toBe("Send");
    expect(textarea.value).toBe("Visible typed text");
  });

  it("posts the typed message and shows the streamed reply plus stats", async () => {
    stubFetch({ models: [], defaultId: null });
    const { container } = render(<ChatPage />);
    const textarea = container.querySelector<HTMLTextAreaElement>("textarea.chat-input")!;
    await act(async () => {
      textarea.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(textarea, "Ping");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await flush();
    });
    expect(fetch).toHaveBeenCalledWith("/api/chat", expect.objectContaining({ method: "POST" }));
    expect(container.textContent).toContain("You: Ping");
    expect(container.textContent).toContain("Hello");
    expect(container.querySelector("[data-testid=chat-stats]")?.textContent).toContain("discovered-model");
  });

  it("shows a model picker preselected to the default and submits it", async () => {
    stubFetch({ models: [
      { id: "local-a", label: "Local A" },
      { id: "local-b", label: "Local B" },
    ], defaultId: "local-a" });
    const { container } = render(<ChatPage />);
    await settle();
    const select = container.querySelector<HTMLSelectElement>("select");
    expect(select).not.toBeNull();
    expect(select!.value).toBe("local-a");
    await typeMessage(container, "Ping");
    await submit(container);
    const postCall = vi.mocked(fetch).mock.calls.find(([url]) => String(url) === "/api/chat");
    expect(postCall).toBeDefined();
    expect(JSON.parse(postCall![1]!.body as string)).toEqual({ message: "Ping", model: "local-a" });
  });

  it("hides the model picker when zero or one model is configured", async () => {
    for (const models of [[], [{ id: "only-model", label: "Only" }]]) {
      stubFetch({ models, defaultId: models[0]?.id ?? null });
      const { container } = render(<ChatPage />);
      await settle();
      expect(container.querySelector("select")).toBeNull();
    }
  });
});
