// Codex transcript format: JSONL rollouts under
// $HOME/.codex/sessions/YYYY/MM/DD/rollout-<timestamp>-<thread-id>.jsonl
// (some are stored compressed as .jsonl.zst).
//
// Each line is
//   { timestamp, ordinal, type, payload, metadata? }
// where `type` is session_meta, response_item, event_msg, turn_context,
// token_usage_record, world_state or inter_agent_communication_metadata.
// Conversation lives in response_item payloads:
//   message               { role, content: [{ type: input_text|output_text, text }] }
//   agent_message         { author, recipient, content }
//   reasoning             { summary, encrypted_content }
//   function_call         { name, arguments, call_id }
//   function_call_output  { call_id, output }
//   custom_tool_call      { name, input, call_id }        (newer freeform form)
//   custom_tool_call_output { call_id, output }
//
// Subagent sessions are separate rollout files; session_meta's
// `parent_thread_id` points at the parent's thread id.

export const name = "codex";

const ROLE_MAP = {
  user: "user",
  assistant: "assistant",
  developer: "developer",
  system: "system",
};

// Content blocks that are conversation text. Everything else is a binary
// payload, except encrypted_content, which is private reasoning.
const TEXT_BLOCK_TYPES = new Set(["text", "input_text", "output_text"]);

// response_item payload types this module understands.
const KNOWN_ITEM_TYPES = new Set([
  "message",
  "agent_message",
  "reasoning",
  "function_call",
  "function_call_output",
  "custom_tool_call",
  "custom_tool_call_output",
  "local_shell_call",
  "web_search_call",
  "compaction",
  "additional_tools",
]);

const SHELL_TOOLS = new Set(["exec_command", "shell", "shell_command", "local_shell", "exec", "container.exec"]);

/**
 * True when the file is a Codex rollout: a .jsonl (optionally .jsonl.zst)
 * whose records carry a session_meta payload or a known response_item type.
 * Foreign JSONL is rejected.
 */
export function detect(filePath, records) {
  if (typeof filePath !== "string" || !/\.jsonl(\.zst)?$/i.test(filePath)) return false;
  if (!Array.isArray(records)) return false;
  return records.some(
    (record) =>
      record &&
      typeof record === "object" &&
      ((record.type === "session_meta" &&
        record.payload &&
        typeof record.payload === "object" &&
        (typeof record.payload.id === "string" || typeof record.payload.session_id === "string")) ||
        (record.type === "response_item" &&
          record.payload &&
          typeof record.payload === "object" &&
          KNOWN_ITEM_TYPES.has(record.payload.type))),
  );
}

/**
 * Turn one record into raw events (no id yet). Only response_item records
 * carry conversation; storage and telemetry records yield [].
 */
export function parseRecord(record, { file, source, recordIndex } = {}) {
  if (!record || typeof record !== "object" || record.type !== "response_item") return [];
  const payload = record.payload;
  if (!payload || typeof payload !== "object") return [];
  const timestamp = record.timestamp == null ? undefined : String(record.timestamp);

  switch (payload.type) {
    case "message":
    case "agent_message": {
      const role =
        payload.type === "agent_message" ? "assistant" : ROLE_MAP[payload.role] ?? "user";
      const events = [];
      for (const block of contentBlocks(payload.content)) {
        if (!block || typeof block !== "object" || !TEXT_BLOCK_TYPES.has(block.type)) continue;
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
      }
      return events;
    }
    case "function_call":
    case "custom_tool_call": {
      const custom = payload.type === "custom_tool_call";
      const rawArguments = custom ? payload.input : payload.arguments;
      const args = asObject(rawArguments);
      return [
        makeEvent({
          role: "assistant",
          kind: "tool_call",
          tool: payload.name,
          command: deriveCommand(payload.name, args),
          text: argumentsText(rawArguments),
          timestamp,
          source,
          file,
          recordIndex,
        }),
      ];
    }
    case "function_call_output":
    case "custom_tool_call_output":
      return [
        makeEvent({
          role: "tool",
          kind: "tool_result",
          text: outputText(payload.output),
          timestamp,
          source,
          file,
          recordIndex,
        }),
      ];
    case "local_shell_call": {
      const action = payload.action ?? {};
      const command = Array.isArray(action.command)
        ? action.command.join(" ")
        : (action.command ?? action.query);
      return [
        makeEvent({
          role: "assistant",
          kind: "tool_call",
          tool: "local_shell",
          command: typeof command === "string" ? command : undefined,
          text: JSON.stringify(action),
          timestamp,
          source,
          file,
          recordIndex,
        }),
      ];
    }
    case "web_search_call": {
      // The native record nests the query under action; older ones put it at
      // the top level.
      const action = payload.action ?? {};
      const query =
        (typeof action.query === "string" && action.query) ||
        (Array.isArray(action.queries) && action.queries.join(" ")) ||
        (typeof action.url === "string" && action.url) ||
        payload.query;
      return [
        makeEvent({
          role: "assistant",
          kind: "tool_call",
          tool: "web_search",
          command: typeof query === "string" ? query : undefined,
          text: JSON.stringify(Object.keys(action).length ? action : { query }),
          timestamp,
          source,
          file,
          recordIndex,
        }),
      ];
    }
    case "reasoning":
      // Private reasoning is dropped; droppedForRecord counts it.
      return [];
    default:
      // compaction (encrypted), additional_tools, ...
      return [];
  }
}

/**
 * Bytes and categories of what parseRecord dropped for one record, so the
 * caller can report them. Categories: metadata, reasoning, binary.
 */
export function droppedForRecord(record) {
  if (!record || typeof record !== "object") return [];
  const totals = new Map();
  const add = (category, bytes) => {
    if (!bytes) return;
    totals.set(category, (totals.get(category) ?? 0) + bytes);
  };

  if (record.type === "response_item" && record.payload && typeof record.payload === "object") {
    const payload = record.payload;
    if (payload.type === "message" || payload.type === "agent_message") {
      for (const block of contentBlocks(payload.content)) collectDropped(block, add);
    } else if (payload.type === "reasoning") {
      add("reasoning", jsonBytes(payload));
    } else if (
      payload.type !== "function_call" &&
      payload.type !== "function_call_output" &&
      payload.type !== "custom_tool_call" &&
      payload.type !== "custom_tool_call_output" &&
      payload.type !== "local_shell_call" &&
      payload.type !== "web_search_call"
    ) {
      add("metadata", jsonBytes(record));
    }
  } else {
    // session_meta, turn_context, event_msg (token_count, ...), token_usage_record,
    // world_state, inter_agent_communication_metadata.
    add("metadata", jsonBytes(record));
  }

  return [...totals].map(([category, bytes]) => ({ category, bytes }));
}

/**
 * Session metadata from session_meta, with the parent thread id that links a
 * subagent rollout to its parent, plus the last turn's model and token usage.
 */
export function metadata(records = []) {
  const list = Array.isArray(records) ? records : [];
  const session = list.find((record) => record?.type === "session_meta" && record.payload)?.payload ?? {};

  let turn;
  let tokenUsage;
  for (const record of list) {
    if (record?.type === "turn_context" && record.payload) turn = record.payload;
    if (record?.type === "token_usage_record" && record.payload?.usage) {
      tokenUsage = record.payload.usage;
    } else if (record?.type === "event_msg" && record.payload?.type === "token_count") {
      tokenUsage = record.payload.info?.total_token_usage ?? tokenUsage;
    }
  }

  return {
    sessionId: session.id ?? session.session_id,
    parentSession: undefined,
    parentThreadId: session.parent_thread_id,
    cwd: session.cwd,
    version: session.cli_version,
    model: turn?.model,
    tokenUsage,
  };
}

/**
 * Best-effort command of a tool call, for the event's `command` field.
 * Shell tools carry it as `cmd` or `command`; unknown tools have none.
 */
function deriveCommand(toolName, args) {
  const values = asObject(args);
  if (SHELL_TOOLS.has(String(toolName ?? "").toLowerCase())) {
    return commandValue(values.cmd ?? values.command);
  }
  return undefined;
}

function makeEvent({ role, kind, tool, command, text, timestamp, source, file, recordIndex }) {
  const event = { role, kind };
  if (tool !== undefined) event.tool = tool;
  if (command !== undefined) event.command = command;
  event.text = text;
  if (timestamp !== undefined) event.timestamp = timestamp;
  event.source = source;
  event.file = file;
  event.recordIndex = recordIndex;
  return event;
}

function contentBlocks(content) {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? content : [];
}

function collectDropped(block, add) {
  if (!block || typeof block !== "object") return;
  if (TEXT_BLOCK_TYPES.has(block.type)) return;
  if (block.type === "encrypted_content") {
    add("reasoning", jsonBytes(block));
    return;
  }
  add("binary", jsonBytes(block));
}

function outputText(output) {
  if (typeof output === "string") return output;
  if (Array.isArray(output)) {
    return output
      .filter((block) => block && TEXT_BLOCK_TYPES.has(block.type))
      .map((block) => asText(block.text))
      .join("\n");
  }
  return output == null ? "" : String(output);
}

function argumentsText(value) {
  if (typeof value === "string") {
    try {
      return JSON.stringify(JSON.parse(value));
    } catch {
      return value;
    }
  }
  if (value && typeof value === "object") return JSON.stringify(value);
  return asText(value);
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
