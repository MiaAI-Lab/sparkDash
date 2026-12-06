import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { authHeaders, reportAuthRequired } from "../../api/authToken";

interface Stats {
  model: string | null;
  ttftMs: number | null;
  tokens: number | null;
  tokPerSec: number | null;
  totalMs: number | null;
}

interface ChatModel {
  id: string;
  label: string;
}

/** A one-message chat box against the local LLM (via POST /api/chat) to check it answers. */
export function ChatPage() {
  const { t } = useTranslation("chat");
  const [input, setInput] = useState("");
  const [prompt, setPrompt] = useState<string | null>(null);
  const [reply, setReply] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stats, setStats] = useState<Stats | null>(null);
  const [models, setModels] = useState<ChatModel[]>([]);
  const [selectedModel, setSelectedModel] = useState("");
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const res = await fetch("/api/chat/models", { headers: authHeaders() });
        if (!res.ok) return;
        const body = await res.json().catch(() => ({}));
        if (!alive) return;
        const raw = Array.isArray(body?.models) ? body.models : [];
        const list: ChatModel[] = raw.filter(
          (m: any): m is ChatModel => !!m && typeof m === "object" && typeof m.id === "string" && m.id.trim().length > 0 && typeof m.label === "string" && m.label.trim().length > 0,
        );
        setModels(list);
        const fallback = list[0]?.id ?? "";
        const def = typeof body?.defaultId === "string" ? body.defaultId : "";
        setSelectedModel(list.some((m) => m.id === def) ? def : fallback);
      } catch {
        /* picker stays hidden */
      }
    })();
    return () => { alive = false; };
  }, []);

  const send = useCallback(async () => {
    const message = input.trim();
    if (!message || busy) return;
    setBusy(true);
    setError(null);
    setReply("");
    setPrompt(message);
    setStats(null);
    const ac = new AbortController();
    abortRef.current = ac;
    const t0 = performance.now();
    let first: number | null = null;
    let model: string | null = null;
    let tokens: number | null = null;
    let text = "";
    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders() },
        body: JSON.stringify(models.length > 1 && selectedModel ? { message, model: selectedModel } : { message }),
        signal: ac.signal,
      });
      if (!res.ok || !res.body) {
        if (res.status === 401) reportAuthRequired();
        const body = await res.json().catch(() => ({ error: res.statusText }));
        throw new Error(body.error || `HTTP ${res.status}`);
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const raw of lines) {
          const line = raw.trim();
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "[DONE]") continue;
          try {
            const j = JSON.parse(data);
            if (j.model) model = j.model;
            if (j.usage?.completion_tokens != null) tokens = j.usage.completion_tokens;
            const piece: string = j.choices?.[0]?.delta?.content ?? "";
            if (piece) {
              if (first === null) first = performance.now();
              text += piece;
              setReply(text);
            }
          } catch {
            /* partial or non-JSON line */
          }
        }
      }
      const end = performance.now();
      const decodeSec = first !== null ? (end - first) / 1000 : 0;
      setStats({
        model,
        ttftMs: first !== null ? first - t0 : null,
        tokens,
        tokPerSec: tokens && tokens > 1 && decodeSec > 0 ? (tokens - 1) / decodeSec : null,
        totalMs: end - t0,
      });
      setInput("");
    } catch (err) {
      if ((err as Error).name !== "AbortError") setError((err as Error).message);
    } finally {
      setBusy(false);
      abortRef.current = null;
    }
  }, [input, busy, models, selectedModel]);

  return (
    <div className="mx-auto flex w-full min-w-0 max-w-3xl flex-col gap-4">
      <header>
        <h1 className="text-xl font-semibold">{t("title")}</h1>
        <p className="text-sm opacity-70">{t("description")}</p>
      </header>
      {models.length > 1 ? (
        <label className="flex items-center gap-2 text-sm">
          <span className="opacity-70">{t("model")}</span>
          <select
            aria-label={t("modelAria")}
            className="min-w-0 flex-1 rounded-md border border-current/20 bg-transparent px-2 py-1"
            value={selectedModel}
            onChange={(e) => setSelectedModel(e.target.value)}
          >
            {models.map((m) => (
              <option key={m.id} value={m.id}>{m.label}</option>
            ))}
          </select>
        </label>
      ) : null}
      <form
        className="flex flex-col gap-2 sm:flex-row sm:items-end"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <textarea
          className="chat-input min-h-[4rem] w-full min-w-0 flex-1 rounded-md p-2"
          value={input}
          placeholder={t("placeholder")}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
          }}
          aria-label={t("messageAria")}
        />
        {busy ? (
          <button type="button" className="btn btn--sm" onClick={() => abortRef.current?.abort()}>
            {t("stop")}
          </button>
        ) : (
          <button type="submit" className="btn btn--sm" disabled={!input.trim()}>
            {t("send")}
          </button>
        )}
      </form>
      {error ? <div className="rounded-md border border-red-500/50 p-2 text-sm text-red-500">{error}</div> : null}
      {prompt ? (
        <section className="flex min-w-0 flex-col gap-2 rounded-md border border-current/20 p-3 text-sm [overflow-wrap:anywhere]" aria-live="polite">
          <div className="whitespace-pre-wrap break-words opacity-70">{t("you", { prompt })}</div>
          <div className="whitespace-pre-wrap break-words">{reply || (busy ? t("waiting") : "")}</div>
          {stats ? (
            <div className="break-words font-mono text-xs opacity-70" data-testid="chat-stats">
              {t("stats", {
                model: stats.model ?? t("unknown"),
                ttft: stats.ttftMs != null ? t("ttftMs", { ms: Math.round(stats.ttftMs) }) : t("unknown"),
                tokens: stats.tokens ?? t("unknown"),
                rate: stats.tokPerSec != null ? t("tokPerSec", { value: stats.tokPerSec.toFixed(1) }) : t("tokPerSecUnknown"),
                total: stats.totalMs != null ? t("totalSec", { value: (stats.totalMs / 1000).toFixed(2) }) : t("unknown"),
              })}
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
