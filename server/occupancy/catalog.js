/** Harnesses the one-helper design knows. ACP kinds never carry native activity. */
export const HARNESSES = Object.freeze([
  {
    id: "openclaw",
    label: "OpenClaw",
    transport: "acp",
    commandEnv: "OPENCLAW_ACP_COMMAND",
    defaultCommand: "openclaw acp",
  },
  {
    // OpenCode's ACP session list carries no provider or model, so it cannot
    // place a row on a card. Its own store can, read-only, without message text.
    id: "opencode",
    label: "OpenCode",
    transport: "native",
    commandEnv: null,
    defaultCommand: null,
  },
  {
    id: "omp",
    label: "oh-my-pi",
    // ACP (`omp acp`) carries no native activity or endpoint placement;
    // the native extension publishes content-free destination metadata.
    transport: "native",
    commandEnv: null,
    defaultCommand: null,
  },
  {
    id: "hermes",
    label: "Hermes",
    transport: "native",
    commandEnv: null,
    defaultCommand: null,
  },
  {
    id: "dsh",
    label: "DeepSeek Harness",
    transport: "native",
    commandEnv: null,
    defaultCommand: null,
  },
  {
    id: "pi",
    label: "Pi",
    transport: "native",
    commandEnv: null,
    defaultCommand: null,
  },
  {
    // Prime Agent's own CLI is the listing source; it speaks no ACP session list.
    id: "prime",
    label: "Prime",
    transport: "native",
    commandEnv: null,
    defaultCommand: null,
  },
]);

export const HARNESS_IDS = Object.freeze(HARNESSES.map((item) => item.id));
export const ACP_HARNESS_IDS = Object.freeze(
  HARNESSES.filter((item) => item.transport === "acp").map((item) => item.id)
);

const BY_ID = new Map(HARNESSES.map((item) => [item.id, item]));

export function harnessById(id) {
  return BY_ID.get(id) || null;
}

export const COVERAGE = Object.freeze(["supported", "unsupported", "unavailable", "partial"]);
