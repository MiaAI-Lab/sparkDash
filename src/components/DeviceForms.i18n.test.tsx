import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AddSparkDialog } from "./AddSparkDialog";
import { EditSparkDialog } from "./EditSparkDialog";
import { i18n, setLocale } from "../i18n";
import { flush, render } from "../testing/render";

beforeEach(async () => {
  await setLocale("en");
});

afterEach(async () => {
  await act(() => setLocale("en"));
  vi.unstubAllGlobals();
});

it("localizes device form labels and accessibility text without changing its draft", async () => {
  render(<AddSparkDialog open onClose={() => {}} onAdded={() => {}} />);

  expect(document.querySelector("#add-spark-title")?.textContent).toBe("Add Spark/GPU Host");
  expect(document.querySelector('[aria-label="Progress"]')).not.toBeNull();
  expect(document.querySelector(".stepper")?.textContent).toContain("Connect");

  await act(async () => { await i18n.changeLanguage("zh-CN"); });

  expect(document.querySelector("#add-spark-title")?.textContent).toBe("添加 Spark / GPU 主机");
  expect(document.querySelector('[aria-label="进度"]')).not.toBeNull();
  expect(document.querySelector(".stepper")?.textContent).toContain("连接");
});

it.each(["add", "edit"])("translates the Mac agent fields in %s without losing values or saving", async (mode) => {
  const url = "http://mac.example:8790";
  const mac = {
    id: "mac", name: "Mac", kind: "mac", platform: "darwin", isLocal: false,
    ssh: { host: "mac.example", user: "demo", auth: "key", port: 22 },
    agent: { port: 8790, url },
  };
  const fetchMock = vi.fn(async (path: string, _init?: RequestInit) =>
    Response.json(path.endsWith("/api/sparks") ? { sparks: [mac] } : {}));
  vi.stubGlobal("fetch", fetchMock);
  if (mode === "edit") {
    render(<EditSparkDialog open sparkId="mac" onClose={() => {}} onSaved={() => {}} />);
    await flush();
  } else {
    render(<AddSparkDialog open onClose={() => {}} onAdded={() => {}} />);
    const kind = document.querySelector<HTMLSelectElement>("#add-spark-kind")!;
    act(() => {
      kind.value = "mac";
      kind.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }

  const fields = document.querySelector('[data-testid="mac-agent-fields"]')!;
  const [portLabel, urlLabel] = fields.querySelectorAll("label");
  const port = portLabel.control as HTMLInputElement;
  const address = urlLabel.control as HTMLInputElement;
  expect(portLabel.textContent).toContain("Mac node agent port");
  if (mode === "add") {
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    for (const [input, value] of [[port, "8790"], [address, url]] as const) {
      act(() => {
        setValue.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
  }
  await act(() => setLocale("zh-CN"));
  expect(portLabel.textContent).toContain("Mac 节点代理端口");
  expect(urlLabel.textContent).toContain("Mac 节点代理地址（可选，优先于主机名和端口）");
  const help = document.getElementById(port.getAttribute("aria-describedby")!)!;
  expect(address.getAttribute("aria-describedby")).toBe(help.id);
  expect(help.textContent).toContain("两项都留空时，仅通过 SSH");
  expect(help.textContent).toContain("“不可用”");
  expect([port.value, address.value]).toEqual(["8790", url]);
  await act(() => setLocale("en"));
  expect(urlLabel.textContent).toContain("Mac node agent URL override");
  expect([port.value, address.value]).toEqual(["8790", url]);
  expect(fetchMock.mock.calls.every(([, init]) => !init?.method || init.method === "GET")).toBe(true);
});
