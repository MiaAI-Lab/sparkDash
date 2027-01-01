import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import pageHelper from "../../../server/plugins/pageHelper.js?raw";
import { clearToken, setToken } from "../../api/authToken";
import { render } from "../../testing/render";
import { PluginIcon } from "./PluginIcon";
import { PluginPage } from "./PluginPage";

const plugin = (name: string) => ({ name, title: `The ${name}`, icon: null, order: 0, page: true, error: null });

it("frames the plugin page with a title and replaces the frame for another plugin", () => {
  const { container, root } = render(<PluginPage plugin={plugin("one")} />);
  const first = container.querySelector("iframe")!;
  expect(first.title).toBe("The one");
  expect(first.getAttribute("src")).toBe("/plugin-files/one/");
  act(() => root.render(<PluginPage plugin={plugin("two")} />));
  const second = container.querySelector("iframe")!;
  expect(second.getAttribute("src")).toBe("/plugin-files/two/");
  expect(second).not.toBe(first);
});

it("shows the box for a missing or unknown icon name", () => {
  const html = (name: string | null) => render(<PluginIcon name={name} />).container.innerHTML;
  expect(html(null)).toBe(html("box"));
  expect(html("constructor")).toBe(html("box"));
  expect(html("bolt")).not.toBe(html("box"));
});

describe("page helper", () => {
  afterEach(() => {
    clearToken();
    vi.unstubAllGlobals();
    document.querySelectorAll("iframe").forEach((frame) => frame.remove());
    document.documentElement.removeAttribute("style");
    document.documentElement.setAttribute("data-theme", "dark");
  });

  function loadHelper() {
    const request = vi.fn(async (_request: Request) => "answer");
    vi.stubGlobal("fetch", request);
    // Node's Request does not know the page's address, which a browser resolves against.
    vi.stubGlobal("Request", class extends Request {
      constructor(input: string | Request, options?: RequestInit) {
        super(typeof input === "string" ? new URL(input, location.href) : input, options);
      }
    });
    (0, eval)(pageHelper);
    const { sparkdash } = window as unknown as { sparkdash: { fetch(input: string | Request, options?: RequestInit): Promise<unknown> } };
    return { sparkdash, request };
  }

  it("adds the dashboard's token as a header, never to the address", async () => {
    const { sparkdash, request } = loadHelper();
    await sparkdash.fetch("/api/plugins/one/x");
    expect(request.mock.calls[0][0].headers.get("authorization")).toBeNull();
    setToken("secret-token");
    expect(await sparkdash.fetch("/api/plugins/one/x", { method: "POST", headers: { "X-Own": "1" } })).toBe("answer");
    const [sent] = request.mock.calls[1];
    expect(sent.url).toBe(`${location.origin}/api/plugins/one/x`);
    expect(sent.method).toBe("POST");
    expect(sent.headers.get("authorization")).toBe("Bearer secret-token");
    expect(sent.headers.get("x-own")).toBe("1");
  });

  it("takes a Request like fetch() does", async () => {
    setToken("secret-token");
    const { sparkdash, request } = loadHelper();
    await sparkdash.fetch(new Request("/api/plugins/one/x", { method: "POST", body: "text", headers: { "X-Own": "1" } }));
    const [sent] = request.mock.calls[0];
    expect(sent.url).toBe(`${location.origin}/api/plugins/one/x`);
    expect(sent.method).toBe("POST");
    expect(await sent.text()).toBe("text");
    expect(sent.headers.get("authorization")).toBe("Bearer secret-token");
    expect(sent.headers.get("x-own")).toBe("1");
    await expect(sparkdash.fetch(new Request("https://example.com/"))).rejects.toThrow("only calls the dashboard");
    expect(request).toHaveBeenCalledOnce();
  });

  it("refuses to send the login to another origin", async () => {
    setToken("secret-token");
    const { sparkdash, request } = loadHelper();
    for (const url of ["https://example.com/", "//example.com/api/x", "http://localhost:1/api"]) {
      await expect(sparkdash.fetch(url)).rejects.toThrow("only calls the dashboard");
    }
    expect(request).not.toHaveBeenCalled();
  });

  it("takes over the theme, its colours and the language, and follows a change", async () => {
    const dashboard = document.documentElement;
    dashboard.setAttribute("data-theme", "light");
    dashboard.style.setProperty("--color-surface", "#ffffff");
    const frame = document.createElement("iframe");
    document.body.append(frame);
    (frame.contentWindow as unknown as { eval(code: string): void }).eval(pageHelper);
    const root = frame.contentDocument!.documentElement;
    expect(root.dataset.theme).toBe("light");
    expect(root.lang).toBe(dashboard.lang);
    expect(root.style.getPropertyValue("--color-surface")).toBe("#ffffff");
    dashboard.style.setProperty("--color-surface", "#0b0c0e");
    dashboard.setAttribute("data-theme", "oled");
    await vi.waitFor(() => expect(root.dataset.theme).toBe("oled"));
    expect(root.style.getPropertyValue("--color-surface")).toBe("#0b0c0e");
  });
});
