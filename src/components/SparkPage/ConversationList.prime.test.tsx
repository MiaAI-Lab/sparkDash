import { describe, expect, it } from "vitest";
import { render } from "../../testing/render";
import { ConversationList } from "./ConversationList";
import type { ConversationRow } from "../../api/types";

const now = Date.parse("2026-10-12T12:00:00Z");

function row(partial: Partial<ConversationRow> & Pick<ConversationRow, "id" | "source">): ConversationRow {
  return { handle: partial.handle || partial.id, badge: "unknown", port: 8000, ...partial };
}

describe("ConversationList Prime rows", () => {
  it("labels Prime and shows Prime's own idle and generating states", () => {
    render(
      <ConversationList
        now={now}
        conversations={[
          row({ id: "prime-1", source: "prime", handle: "atlas-project", badge: "idle", lastUsedAt: now - 30_000 }),
          row({ id: "prime-2", source: "prime", handle: "sparkdash", badge: "generating", lastUsedAt: now - 30_000 }),
        ]}
      />
    );
    const text = document.body.textContent || "";
    expect(text).toContain("Prime");
    expect(text).toContain("Idle");
    expect(text).toContain("Generating");
    expect(text).not.toContain("Stalled");
  });

  it("keeps an idle row looking idle, not merely recent", () => {
    render(
      <ConversationList
        now={now}
        conversations={[row({ id: "prime-3", source: "prime", handle: "atlas-project", badge: "idle", lastUsedAt: now - 1_000 })]}
      />
    );
    const item = document.querySelector(".occupancy-row") as HTMLElement;
    // A live session that is a second old is still idle when Prime says so.
    expect(item.className).toContain("idle");
    expect(item.className).not.toContain("recent");
  });
});
