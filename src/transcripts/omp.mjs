// OMP transcript format: JSONL under
// $HOME/.omp/agent/sessions/<escaped-cwd>/<timestamp>_<id>.jsonl, with child
// sessions in a directory named after the parent session id.
//
// A message record is
//   { type: "message", id, parentId, timestamp, message: { role, content: [...] } }
// and each content block becomes at most one event.

export const name = "omp";
export const label = "OMP";

const ROLE_MAP = {
  user: "user",
  assistant: "assistant",
  toolResult: "tool",
  tool: "tool",
  developer: "developer",
  system: "system",
};

/**
 * True when the file is JSONL and looks like an OMP transcript: a session
 * record carrying a numeric version, or a message record with a role and
 * content. Anything else (foreign JSONL included) is rejected.
 */
export function detect(filePath, records) {
  if (typeof filePath !== "string" || !filePath.toLowerCase().endsWith(".jsonl")) {
    return false;
  }
  if (!Array.isArray(records)) return false;
  return records.some(
    (record) =>
      record &&
      typeof record === "object" &&
      ((record.type === "session" && typeof record.version === "number") ||
        (record.type === "message" &&
          record.message &&
          typeof record.message === "object" &&
          typeof record.message.role === "string" &&
          "content" in record.message)),
  );
}

/**
 * Turn one record into raw events (no id yet). Only `message` records carry
 * conversation; every other record type is storage metadata and yields [].
 */
export function parseRecord(record, { file, source, recordIndex } = {}) {
  if (!record || record.type !== "message" || !record.message || typeof record.message !== "object") {
    return [];
  }
  const message = record.message;
  const role = ROLE_MAP[message.role] ?? "user";
  const timestamp = record.timestamp == null ? undefined : String(record.timestamp);
  const events = [];

  for (const block of contentBlocks(message.content)) {
    if (!block || typeof block !== "object") continue;
    switch (block.type) {
      case "text":
        // A text block inside a toolResult message is tool output, whatever
        // the block type says.
        events.push(
          makeEvent({
            role,
            kind: role === "tool" ? "tool_result" : "text",
            tool: role === "tool" ? message.toolName : undefined,
            text: asText(block.text),
            timestamp,
            source,
            file,
            recordIndex,
            // A toolResult message carries its call id on the message.
            callId: role === "tool" ? message.toolCallId : undefined,
          }),
        );
        break;
      case "thinking":
        // Private reasoning is dropped; droppedForRecord counts it.
        break;
      case "toolCall": {
        const args = asObject(block.arguments);
        events.push(
          makeEvent({
            role,
            kind: "tool_call",
            tool: block.name,
            command: deriveCommand(block.name, args),
            text: JSON.stringify(args),
            timestamp,
            source,
            file,
            recordIndex,
            callId: block.id,
          }),
        );
        break;
      }
      case "toolResult":
        events.push(
          makeEvent({
            role: "tool",
            kind: "tool_result",
            tool: block.toolName,
            text: textOf(block.content),
            timestamp,
            source,
            file,
            recordIndex,
            callId: block.toolCallId,
          }),
        );
        break;
      default:
        // image, file, audio, ... are binary payloads, not conversation text.
        break;
    }
  }
  return events;
}

/**
 * Bytes and categories of what parseRecord dropped for one record, so the
 * caller can report them. Categories: metadata, reasoning, binary,
 * toolDetails and providerCopy.
 */
export function droppedForRecord(record) {
  if (!record || typeof record !== "object") return [];
  const totals = new Map();
  const add = (category, bytes) => {
    if (!bytes) return;
    totals.set(category, (totals.get(category) ?? 0) + bytes);
  };

  if (record.type !== "message") {
    add("metadata", jsonBytes(record));
  } else {
    for (const block of contentBlocks(record.message?.content)) {
      collectDropped(block, add);
    }
    const message = record.message && typeof record.message === "object" ? record.message : {};
    // `details` is the structured copy of a tool result that OMP keeps for its
    // own display (execution traces, old and new text of an edit, diffs). The
    // tool output itself is in `content` and is kept.
    if (message.details !== undefined) add("toolDetails", jsonBytes(message.details));
    // `providerPayload` is the provider's replay copy of the turn: encrypted
    // reasoning items plus a second copy of the text and tool calls.
    if (message.providerPayload !== undefined) {
      const payload = message.providerPayload;
      let reasoning = 0;
      for (const item of Array.isArray(payload?.items) ? payload.items : []) {
        if (item && typeof item === "object" && item.type === "reasoning") reasoning += jsonBytes(item);
      }
      add("reasoning", reasoning);
      add("providerCopy", jsonBytes(payload) - reasoning);
    }
  }

  return [...totals].map(([category, bytes]) => ({ category, bytes }));
}

/** Session metadata from the session record and any parentSession field. */
export function metadata(records = []) {
  const list = Array.isArray(records) ? records : [];
  const session = list.find((record) => record && record.type === "session") ?? {};

  let parentSession;
  for (const record of list) {
    if (record && typeof record.parentSession === "string" && record.parentSession) {
      parentSession = record.parentSession;
    }
  }
  if (parentSession === undefined && typeof session.parentSession === "string") {
    parentSession = session.parentSession;
  }

  return {
    sessionId: session.sessionId ?? session.id ?? session.session_id,
    parentSession,
    cwd: session.cwd,
    version: session.version,
  };
}

/**
 * Best-effort command or target of a tool call, for the event's `command`
 * field. Unknown tools have no command.
 */
export function deriveCommand(toolName, args) {
  const values = asObject(args);
  switch (String(toolName ?? "").toLowerCase()) {
    case "bash":
    case "shell":
      return commandValue(values.command);
    case "read":
    case "write":
    case "edit":
      return commandValue(values.file_path ?? values.path);
    case "grep":
    case "glob":
      return commandValue(values.query ?? values.pattern);
    case "fetch":
      return commandValue(values.url);
    default:
      return undefined;
  }
}

function makeEvent({ role, kind, tool, command, text, timestamp, source, file, recordIndex, callId }) {
  const event = { role, kind };
  if (tool !== undefined) event.tool = tool;
  if (command !== undefined) event.command = command;
  event.text = text;
  if (timestamp !== undefined) event.timestamp = timestamp;
  event.source = source;
  event.file = file;
  event.recordIndex = recordIndex;
  // Internal link between a tool call and its output (the evidence check
  // uses it); never packed or reported.
  if (typeof callId === "string" && callId !== "") event.callId = callId;
  return event;
}

function contentBlocks(content) {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? content : [];
}

function collectDropped(block, add) {
  if (!block || typeof block !== "object") return;
  if (block.type === "thinking") {
    add("reasoning", jsonBytes(block));
    return;
  }
  if (block.type === "text" || block.type === "toolCall") return;
  if (block.type === "toolResult") {
    // The result itself is kept; only non-text blocks inside it are dropped.
    for (const inner of contentBlocks(block.content)) collectDropped(inner, add);
    return;
  }
  add("binary", jsonBytes(block));
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block && block.type === "text")
    .map((block) => asText(block.text))
    .join("\n");
}

function asText(value) {
  return typeof value === "string" ? value : value == null ? "" : String(value);
}

function asObject(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      // Not JSON: fall through to an empty object.
    }
  }
  return {};
}

function commandValue(value) {
  if (value == null) return undefined;
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(String).join(" ");
  return String(value);
}

function jsonBytes(value) {
  const json = JSON.stringify(value);
  return json === undefined ? 0 : Buffer.byteLength(json, "utf8");
}
