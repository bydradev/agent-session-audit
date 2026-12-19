// Claude Code transcript format
//
// Tool-result blocks carry a `tool_use_id`, not a tool name, so tool-result
// events have no `tool` field; the id still links them to the call.: JSONL under
// $HOME/.claude/projects/<escaped-cwd>/<session-id>.jsonl, with subagent
// transcripts under <session-id>/subagents/*.jsonl (older versions keep them
// in the same file as sidechain records).
//
// A conversation record is
//   { type: "user" | "assistant", uuid, parentUuid, sessionId, timestamp,
//     isSidechain, message: { role, content } }
// where content is a string or an array of blocks. Every other record type
// (system, summary, attachment, api-request, ...) is storage metadata.

export const name = "claude";
export const label = "Claude Code";

const ROLE_MAP = {
  user: "user",
  assistant: "assistant",
  system: "system",
  developer: "developer",
  tool: "tool",
};

/**
 * True when the file is JSONL and looks like a Claude Code transcript: a
 * conversation record carrying an identity field, or a system record with a
 * subtype. Anything else (foreign JSONL included) is rejected.
 */
export function detect(filePath, records) {
  if (typeof filePath !== "string" || !filePath.toLowerCase().endsWith(".jsonl")) {
    return false;
  }
  if (!Array.isArray(records)) return false;
  return records.some((record) => {
    if (!record || typeof record !== "object" || Array.isArray(record)) return false;
    const identified =
      typeof record.sessionId === "string" ||
      typeof record.session_id === "string" ||
      typeof record.uuid === "string" ||
      typeof record.parentUuid === "string" ||
      typeof record.isSidechain === "boolean";
    if (!identified) return false;
    if (record.type === "user" || record.type === "assistant") {
      return (
        record.message &&
        typeof record.message === "object" &&
        typeof record.message.role === "string" &&
        "content" in record.message
      );
    }
    return record.type === "system" && typeof record.subtype === "string";
  });
}

/**
 * Turn one record into raw events (no id yet). Only user and assistant records
 * carry conversation, including isMeta user records (Claude Code stores
 * expanded skill instructions there); every other record type is storage
 * metadata and yields [].
 */
export function parseRecord(record, { file, source, recordIndex } = {}) {
  if (!isConversation(record)) return [];
  const message = record.message;
  const role = ROLE_MAP[message.role] ?? "user";
  const timestamp = record.timestamp == null ? undefined : String(record.timestamp);
  const events = [];

  for (const block of contentBlocks(message.content)) {
    if (!block || typeof block !== "object") continue;
    switch (block.type) {
      case "text":
        events.push(
          makeEvent({
            role,
            kind: "text",
            text: asText(block.text),
            timestamp,
            source,
            file,
            recordIndex,
          }),
        );
        break;
      case "thinking":
      case "redacted_thinking":
        // Private reasoning is dropped; droppedForRecord counts it.
        break;
      case "tool_use": {
        const args = asObject(block.input);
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
      case "tool_result":
        events.push(
          makeEvent({
            role: "tool",
            kind: "tool_result",
            text: textOf(block.content),
            timestamp,
            source,
            file,
            recordIndex,
            callId: block.tool_use_id,
          }),
        );
        break;
      default:
        // image, document, tool reference, ... are binary payloads.
        break;
    }
  }
  return events;
}

/**
 * Bytes and categories of what parseRecord dropped for one record, so the
 * caller can report them. Categories: metadata, reasoning, binary and
 * toolDetails.
 */
export function droppedForRecord(record) {
  if (!record || typeof record !== "object") return [];
  const totals = new Map();
  const add = (category, bytes) => {
    if (!bytes) return;
    totals.set(category, (totals.get(category) ?? 0) + bytes);
  };

  if (!isConversation(record)) {
    add("metadata", jsonBytes(record));
  } else {
    for (const block of contentBlocks(record.message.content)) {
      collectDropped(block, add);
    }
    // `toolUseResult` is Claude Code's structured copy of a tool result for
    // its own display; the tool output itself is in the tool_result block.
    if (record.toolUseResult !== undefined) add("toolDetails", jsonBytes(record.toolUseResult));
  }

  return [...totals].map(([category, bytes]) => ({ category, bytes }));
}

/** Session metadata from the records that carry it. */
export function metadata(records = []) {
  const list = Array.isArray(records) ? records : [];
  let sessionId;
  let parentSession;
  let cwd;
  let version;

  for (const record of list) {
    if (!record || typeof record !== "object") continue;
    if (sessionId === undefined && typeof (record.sessionId ?? record.session_id) === "string") {
      sessionId = record.sessionId ?? record.session_id;
    }
    if (parentSession === undefined && typeof record.parentSession === "string" && record.parentSession) {
      parentSession = record.parentSession;
    }
    if (cwd === undefined && typeof record.cwd === "string") cwd = record.cwd;
    if (version === undefined && typeof record.version === "string") version = record.version;
  }

  return { sessionId, parentSession, cwd, version };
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
    case "notebookedit":
      return commandValue(values.file_path ?? values.path ?? values.notebook_path);
    case "grep":
    case "glob":
      return commandValue(values.query ?? values.pattern);
    default:
      return undefined;
  }
}

function isConversation(record) {
  return (
    record &&
    typeof record === "object" &&
    (record.type === "user" || record.type === "assistant") &&
    record.message &&
    typeof record.message === "object"
  );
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
  if (block.type === "thinking" || block.type === "redacted_thinking") {
    add("reasoning", jsonBytes(block));
    return;
  }
  if (block.type === "text" || block.type === "tool_use") return;
  if (block.type === "tool_result") {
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
