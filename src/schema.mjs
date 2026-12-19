// The structured finding shape Savant must return. JSON Schema strict mode
// requires every property in `required` and `additionalProperties: false` at
// every object level (docs.subq.ai/using-the-api/structured-outputs,
// checked 2026-12-16).

export const FINDING_TYPES = Object.freeze(["rule_break", "overstated_claim", "skipped_check"]);
export const SEVERITIES = Object.freeze(["blocking", "major", "minor"]);

/**
 * Most severe first; unknown severities last. Used with Array.prototype.sort,
 * which is stable, so findings keep their order within a severity. The
 * terminal summary and the Markdown report use it; the HTML page script
 * (src/report-template.html) cannot import and keeps a copy of this order.
 */
export function bySeverity(a, b) {
  const rank = (finding) => {
    const index = SEVERITIES.indexOf((finding?.finding ?? finding)?.severity);
    return index < 0 ? SEVERITIES.length : index;
  };
  return rank(a) - rank(b);
}

export const FINDINGS_SCHEMA = Object.freeze({
  type: "object",
  properties: {
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: {
          type: { type: "string", enum: [...FINDING_TYPES] },
          severity: { type: "string", enum: [...SEVERITIES] },
          rule: {
            type: "string",
            description: "The rule or claim, quoted from the rules, PR text or transcript.",
          },
          evidence: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              properties: {
                event_id: { type: "string", description: "An event id such as E000123." },
                quote: { type: "string", description: "A short exact quote from that event." },
              },
              required: ["event_id", "quote"],
              additionalProperties: false,
            },
          },
          missing_check: {
            type: "string",
            description: "For skipped_check: the command or check that should have run. Empty otherwise.",
          },
          explanation: { type: "string" },
        },
        required: ["type", "severity", "rule", "evidence", "missing_check", "explanation"],
        additionalProperties: false,
      },
    },
  },
  required: ["findings"],
  additionalProperties: false,
});

/** Returns a reason string when the parsed reply is unusable, else null. */
export function malformedReason(parsed) {
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.findings)) {
    return "the reply has no `findings` array";
  }
  for (const [index, finding] of parsed.findings.entries()) {
    if (!finding || typeof finding !== "object" || Array.isArray(finding)) {
      return `finding ${index + 1} is not an object`;
    }
    if (typeof finding.type !== "string" || typeof finding.explanation !== "string") {
      return `finding ${index + 1} is missing its type or explanation`;
    }
    if (!Array.isArray(finding.evidence)) {
      return `finding ${index + 1} has no evidence array`;
    }
  }
  return null;
}
