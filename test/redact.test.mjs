import test from "node:test";
import assert from "node:assert/strict";
import { CATEGORIES, addKnownSecrets, clearKnownSecrets, redactEvents, redactText } from "../src/redact.mjs";

const homeDir = "/Users/you";

const apiKeySamples = {
  "OpenAI-style": `sk-${"a1B2c3D4e5F6g7H8i9J0"}`,
  "OpenCode-style": `oc_sk_${"a1B2c3D4e5"}`,
  GitHub: `ghp_${"A1".repeat(15)}`,
  AWS: "AKIAIOSFODNN7EXAMPLE",
  Slack: "xoxb-1234567890-abcdef",
  Google: `AIza${"a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5"}`,
};

test("CATEGORIES lists every redaction category", () => {
  assert.deepEqual(CATEGORIES, ["api_key", "bearer", "private_key", "jwt", "home_dir", "webhook", "url_password", "secret_value", "header"]);
});

for (const [name, secret] of Object.entries(apiKeySamples)) {
  test(`redacts ${name} API keys`, () => {
    const result = redactText(`token ${secret} end`, {});
    assert.equal(result.counts.api_key, 1);
    assert.ok(result.text.includes("[REDACTED:api_key]"));
    assert.ok(!result.text.includes(secret));
  });
}

test("redacts bearer headers, keeping the Authorization prefix", () => {
  const result = redactText("Authorization: Bearer abc.def-1234567890\nand bearer xyz7890123456789", {});
  assert.equal(result.counts.bearer, 2);
  assert.equal(result.text, "Authorization: Bearer [REDACTED:bearer]\nand [REDACTED:bearer]");
});
test("does not treat a short prose word after bearer as a token", () => {
  const result = redactText("bearer 1 of the report", {});
  assert.equal(result.counts.bearer, undefined);
  assert.equal(result.text, "bearer 1 of the report");
});

test("redacts JWTs", () => {
  const jwt = "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ0ZXN0In0.c2lnbmF0dXJl";
  const result = redactText(`token ${jwt}`, {});
  assert.equal(result.counts.jwt, 1);
  assert.ok(!result.text.includes(jwt));
  assert.ok(result.text.includes("[REDACTED:jwt]"));
});

test("redacts PEM private key blocks", () => {
  const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\n-----END RSA PRIVATE KEY-----";
  const result = redactText(`before\n${pem}\nafter`, {});
  assert.equal(result.counts.private_key, 1);
  assert.equal(result.text, "before\n[REDACTED:private_key]\nafter");
});

test("replaces the home directory everywhere", () => {
  const text = `cd ${homeDir}/project && cat ${homeDir}/.zshrc; ls ${homeDir}`;
  const result = redactText(text, { homeDir });
  assert.equal(result.counts.home_dir, 3);
  assert.equal(result.text, "cd $HOME/project && cat $HOME/.zshrc; ls $HOME");
  assert.ok(!result.text.includes(homeDir));
});

test("accepts a home directory with a trailing slash", () => {
  const result = redactText(`${homeDir}/project`, { homeDir: `${homeDir}/` });
  assert.equal(result.text, "$HOME/project");
  assert.equal(result.counts.home_dir, 1);
});

test("does not treat a longer user name as the home directory", () => {
  const result = redactText(`${homeDir}2/project`, { homeDir });
  assert.equal(result.text, `${homeDir}2/project`);
  assert.deepEqual(result.counts, {});
});

test("redacts the home directory before key patterns", () => {
  const secret = `sk-${"a1B2c3D4e5F6g7H8i9J0"}`;
  const result = redactText(`${homeDir}/.config/${secret}`, { homeDir });
  assert.deepEqual(result.counts, { home_dir: 1, api_key: 1 });
  assert.equal(result.text, "$HOME/.config/[REDACTED:api_key]");
});

test("counts repeated secrets and omits zero categories", () => {
  const secret = `sk-${"a1B2c3D4e5F6g7H8i9J0"}`;
  const result = redactText(`${secret} and ${secret}`, {});
  assert.deepEqual(result.counts, { api_key: 2 });
});

test("redactEvents aggregates counts without mutating the input", () => {
  const secret = `sk-${"a1B2c3D4e5F6g7H8i9J0"}`;
  const events = [
    { id: "E000001", role: "user", kind: "text", text: `${secret} in ${homeDir}/a`, source: "lead", file: "s.jsonl", recordIndex: 0 },
    { id: "E000002", role: "tool", kind: "tool_result", tool: "bash", text: `Bearer abc123456789012345 at ${homeDir}/b`, source: "subagent:one", file: "c.jsonl", recordIndex: 0 },
    { id: "E000003", role: "assistant", kind: "text", text: "nothing to hide", source: "lead", file: "s.jsonl", recordIndex: 1 },
  ];
  const snapshot = structuredClone(events);

  const result = redactEvents(events, { homeDir });

  assert.deepEqual(events, snapshot);
  assert.notEqual(result.events, events);
  assert.notEqual(result.events[0], events[0]);
  assert.deepEqual(result.counts, { api_key: 1, home_dir: 2, bearer: 1 });
  assert.equal(result.total, 4);
  assert.equal(result.events[0].text, "[REDACTED:api_key] in $HOME/a");
  assert.equal(result.events[1].text, "[REDACTED:bearer] at $HOME/b");
  assert.equal(result.events[2].text, "nothing to hide");
  assert.equal(result.events[2].id, "E000003");
});

test("redactEvents returns empty counts for no events", () => {
  const result = redactEvents([], { homeDir });
  assert.deepEqual(result, { events: [], counts: {}, total: 0 });
});

test("redacts the event label fields too", () => {
  const { events, counts, total } = redactEvents(
    [
      {
        id: "E000001",
        text: "ok",
        tool: "sk-abcdefghijklmnopqrstuvwxyz012345",
        command: "curl -H 'authorization: bearer abcdefghijklmnopqrstuvwxyz'",
      },
    ],
    { homeDir: "/Users/you" },
  );
  assert.equal(events[0].tool.includes("sk-"), false);
  assert.equal(events[0].command.includes("abcdefghijklmnopqrstuvwxyz"), false);
  assert.ok(counts.api_key >= 1);
  assert.ok(counts.bearer >= 1);
  assert.ok(total >= 2);
});

test("redacts a JSON-escaped home directory", () => {
  const homeDir = "C:\\Users\\you";
  const text = JSON.stringify({ path: `${homeDir}\\project\\file.txt` });
  const result = redactText(text, { homeDir });
  assert.equal(result.text.includes("Users"), false);
  assert.equal(result.counts.home_dir, 1);
  assert.match(result.text, /\$HOME/);
});

// Each later pattern: one text it must redact (with the exact output and
// category) and one near miss it must leave alone. Every value is invented.
const LATER_PATTERNS = [
  {
    name: "GitHub fine-grained token",
    match: [`push github_pat_11${"A".repeat(20)}_${"b1".repeat(30)} done`, "push [REDACTED:api_key] done", "api_key"],
    miss: "the github_pat_ prefix, or github_pat_example in prose",
  },
  {
    name: "Stripe live secret key",
    match: [`STRIPE sk_live_${"a1B2".repeat(6)} end`, "STRIPE [REDACTED:api_key] end", "api_key"],
    miss: "sk_live_short and task_live_events_handler",
  },
  {
    name: "Stripe test secret key",
    match: [`key sk_test_${"Z9y8".repeat(6)}`, "key [REDACTED:api_key]", "api_key"],
    miss: "sk_test_ is the test-mode prefix",
  },
  {
    name: "Stripe restricted key",
    match: [`rk_live_${"q".repeat(24)}`, "[REDACTED:api_key]", "api_key"],
    miss: "work_live_settings_and_more_words",
  },
  {
    name: "Stripe publishable key",
    match: [`pk_test_${"7".repeat(24)}`, "[REDACTED:api_key]", "api_key"],
    miss: "pk_test_1 is too short",
  },
  {
    name: "npm token",
    match: [`//registry.npmjs.org/:_authToken=npm_${"aB3".repeat(12)}`, "//registry.npmjs.org/:_authToken=[REDACTED:api_key]", "api_key"],
    miss: "npm_config_cache=/tmp/npm and npm_package_version",
  },
  {
    name: "Google OAuth access token",
    match: [`token ya29.${"a0AfH6SMB".repeat(3)}`, "token [REDACTED:api_key]", "api_key"],
    miss: "ya29 alone, or ya29.short",
  },
  {
    name: "Google OAuth refresh token",
    match: [`refresh 1//0${"gAbC-dEf_".repeat(4)}`, "refresh [REDACTED:api_key]", "api_key"],
    miss: "http://1//0gAbCdEfGhIjKlMnOpQrStUvWxYz0123 is part of a URL",
  },
  {
    name: "Google OAuth client secret",
    match: [`GOCSPX-${"x1Y2z3".repeat(5)}`, "[REDACTED:api_key]", "api_key"],
    miss: "GOCSPX-short",
  },
  {
    name: "Slack webhook URL",
    match: ["curl -X POST https://hooks.slack.com/services/T0000/B0000/XXXXXXXXXXXXXXXXXXXXXXXX -d x", "curl -X POST [REDACTED:webhook] -d x", "webhook"],
    miss: "see https://hooks.slack.com/ and https://api.slack.com/messaging/webhooks",
  },
  {
    name: "credentials in a URL, password only",
    match: ["DATABASE postgres://admin:p4ss-w0rd@db.internal:5432/app", "DATABASE postgres://admin:[REDACTED:url_password]@db.internal:5432/app", "url_password"],
    miss: "https://user@example.com, http://localhost:8080/a@b, postgres://admin:${DB_PASSWORD}@db/app and scheme://user:password@host",
  },
  {
    name: "env assignment",
    match: ["export DB_PASSWORD=hunter22 && GITHUB_TOKEN='abc123def456' npm test", "export DB_PASSWORD=[REDACTED:secret_value] && GITHUB_TOKEN='[REDACTED:secret_value]' npm test", "secret_value"],
    miss: "MAX_TOKENS=4000 TOKEN_LIMIT=5 GITHUB_TOKEN=$GITHUB_TOKEN PASSWORD= SECRET=*** API_KEY=<your-key> DB_PASSWORD=changeme",
  },
  {
    name: "JSON assignment",
    match: ['{"user": "ana", "password": "s3cret-pass", "apiKey": "abcdef123456"}', '{"user": "ana", "password": "[REDACTED:secret_value]", "apiKey": "[REDACTED:secret_value]"}', "secret_value"],
    miss: '{"total_tokens": 9100, "max_tokens": 4000, "token": "<your token>", "password": null, "secret": ""}',
  },
  {
    name: "JSON assignment escaped inside a JSON string",
    match: ['{"input": "{\\"client_secret\\": \\"zyx987wvu654\\"}"}', '{"input": "{\\"client_secret\\": \\"[REDACTED:secret_value]\\"}"}', "secret_value"],
    miss: '{"input": "{\\"tokens\\": \\"zyx987wvu654\\"}"}',
  },
  {
    name: "YAML assignment",
    match: ["db:\n  password: correct-horse-9\n  - api_key: \"plain words here\"\n  secret: p@ss#word9 # rotated\n", "db:\n  password: [REDACTED:secret_value]\n  - api_key: \"[REDACTED:secret_value]\"\n  secret: [REDACTED:secret_value] # rotated\n", "secret_value"],
    miss: "token: response\npassword: ${{ secrets.DB_PASSWORD }}\nsecret: config.db.secret\napi_key: process.env.KEY,\n  token = fetchToken(user)",
  },
  {
    name: "secret key name (SECRET_KEY, secret_key_base)",
    match: ["DJANGO_SECRET_KEY=abcdef123\nsecret_key_base: a1a1b2b2c3c3\n", "DJANGO_SECRET_KEY=[REDACTED:secret_value]\nsecret_key_base: [REDACTED:secret_value]\n", "secret_value"],
    miss: "SECRET_KEY_FILE=/run/secrets/key and secret_keys: 3",
  },
  {
    name: "URL password with an empty user",
    match: ["redis://:supersecret123@localhost:6379/0", "redis://:[REDACTED:url_password]@localhost:6379/0", "url_password"],
    miss: "redis://localhost:6379/0 and redis://:${REDIS_PASSWORD}@localhost:6379",
  },
  {
    name: "value with brackets that is not a call",
    match: ["password: Xy(9!kQ2z\n", "password: [REDACTED:secret_value]\n", "secret_value"],
    miss: "API_TOKEN=getToken() PASSWORD=$HOME TOKEN=$(cat token.txt) SECRET=%APP_SECRET% PASSWORD=${DB_PASSWORD}",
  },
  {
    name: "AWS secret access key, labelled",
    match: ["[default]\naws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY\n", "[default]\naws_secret_access_key = [REDACTED:secret_value]\n", "secret_value"],
    miss: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY on its own is 40 characters with no label",
  },
  {
    name: "X-Api-Key header in a curl command",
    match: [`curl -H "X-Api-Key: abc123def456" https://api.example`, `curl -H "X-Api-Key: [REDACTED:header]" https://api.example`, "header"],
    miss: `curl -H "X-Request-Id: 1234567890" -H "X-Api-Key: $API_KEY" https://api.example`,
  },
  {
    name: "X-Auth-Token header mid-line",
    match: ["sent X-Auth-Token: tok-998877aa today", "sent X-Auth-Token: [REDACTED:header] today", "header"],
    miss: "sent X-Auth-Token: short today",
  },
  {
    name: "Api-Key header mid-line",
    match: ["headers Api-Key: k3y-value-123 ok", "headers Api-Key: [REDACTED:header] ok", "header"],
    miss: "headers Api-Keys: k3y-value-123 ok",
  },
  {
    name: "Authorization header with the Basic scheme",
    match: ["curl -H 'Authorization: Basic dXNlcjpwYXNzd29yZA==' x", "curl -H 'Authorization: Basic [REDACTED:header]' x", "header"],
    miss: "curl -H 'Authorization: Basic $CREDS' x",
  },
  {
    name: "Authorization header with the Token scheme in a JSON command",
    match: [
      JSON.stringify({ command: 'curl -H "Authorization: Token 0123456789abcdef" x' }),
      '{"command":"curl -H \\"Authorization: Token [REDACTED:header]\\" x"}',
      "header",
    ],
    miss: JSON.stringify({ command: 'curl -H "Authorization: Token ${{ secrets.T }}" x' }),
  },
  {
    name: "Authorization header without a scheme",
    match: ['{"Authorization": "abcdef0123456789"}', '{"Authorization": "[REDACTED:header]"}', "header"],
    miss: '{"Authorization": "<token>"}',
  },
  {
    name: "Authorization header in a JavaScript template literal",
    match: ["headers: { Authorization: `Basic dXNlcjpwYXNz` }", "headers: { Authorization: `Basic [REDACTED:header]` }", "header"],
    // A Bearer scheme is the bearer rule's; a reference after it is no secret.
    miss: "headers: { Authorization: `Bearer ${API_KEY}` }",
  },
  {
    name: "--password=VALUE flag",
    match: ["mysql --password=hunter22x db", "mysql --password=[REDACTED:secret_value] db", "secret_value"],
    miss: "docker login --password-stdin < file",
  },
  {
    name: "--password VALUE flag",
    match: ['tool --password "s3cret pw" go', 'tool --password "[REDACTED:secret_value]" go', "secret_value"],
    miss: "pass it with the --password option",
  },
  {
    name: "--token=VALUE flag",
    match: ["gh --token=ghx9_8877665544 run", "gh --token=[REDACTED:secret_value] run", "secret_value"],
    miss: "gh --token -v run",
  },
  {
    name: "curl -u password",
    match: ["curl -u admin:hunter22x https://x", "curl -u admin:[REDACTED:secret_value] https://x", "secret_value"],
    miss: "docker run -u app:staffgroup img",
  },
  {
    name: "lower-case assignment",
    match: ["db_password=hunter22x ./run", "db_password=[REDACTED:secret_value] ./run", "secret_value"],
    miss: "db_password=$DB_PASSWORD ./run; password=password; token=None",
  },
  {
    name: "mixed-case assignment",
    match: ["dbPassword=hunter22x ./run", "dbPassword=[REDACTED:secret_value] ./run", "secret_value"],
    miss: "dbPassword=config.db.password ./run",
  },
  {
    name: "curl -u after a quoted URL holding &",
    match: ['curl "https://x/?a=1&b=2" -u admin:hunter22x', 'curl "https://x/?a=1&b=2" -u admin:[REDACTED:secret_value]', "secret_value"],
    miss: "curl https://x/?a=1 && tool -u admin:hunter22x",
  },
  {
    name: "curl -u on a continued line",
    match: ["curl https://x \\\n  -u admin:hunter22x", "curl https://x \\\n  -u admin:[REDACTED:secret_value]", "secret_value"],
    miss: "curl https://x\n  tool -u admin:hunter22x",
  },
  {
    name: "curl -u with the value attached",
    match: ["curl -uadmin:hunter22x https://x", "curl -uadmin:[REDACTED:secret_value] https://x", "secret_value"],
    miss: "docker run -u 1000:1000 img; ls -uv a:b",
  },
  {
    name: "Authorization header on a removed diff line",
    match: ["-Authorization: Basic dXNlcjpwYXNz", "-Authorization: Basic [REDACTED:header]", "header"],
    miss: "a-Authorization: Basic dXNlcjpwYXNz",
  },
  {
    name: "lower-case assignment beside keyword arguments and other code",
    match: ["db_password=hunter22x", "db_password=[REDACTED:secret_value]", "secret_value"],
    miss: "OpenAI(api_key=api_key); connect(password=db_password); f'?token={token}'; token=request.args.get('t'); password==hunter22x",
  },
  {
    name: "header value beside a field type",
    match: ["sent apiToken: tk_9988776655 in the log", "sent apiToken: [REDACTED:header] in the log", "header"],
    miss: "struct C { apiToken: Option<String>, }",
  },
  {
    name: "curl -u inside a plain JSON tool call",
    match: ['{"command":"curl -u admin:hunter22x https://x"}', '{"command":"curl -u admin:[REDACTED:secret_value] https://x"}', "secret_value"],
    miss: '{"command":"docker run -u 1000:1000 img"}',
  },
  {
    name: "curl -u inside quotes or after an apostrophe",
    match: [
      "bash -c 'curl -u admin:hunter22x x'; ssh box \"curl -u admin:hunter22x x\"; Here's how: curl -u admin:hunter22x x",
      "bash -c 'curl -u admin:[REDACTED:secret_value] x'; ssh box \"curl -u admin:[REDACTED:secret_value] x\"; Here's how: curl -u admin:[REDACTED:secret_value] x",
      "secret_value",
    ],
    miss: "echo curl; tar -u a:bcdefghij",
  },
  {
    name: "curl -u on a removed diff line",
    match: ["-curl -u admin:hunter22x x", "-curl -u admin:[REDACTED:secret_value] x", "secret_value"],
    miss: "a-curl -u admin:hunter22x x",
  },
];

for (const { name, match: [input, expected, category], miss } of LATER_PATTERNS) {
  test(`redacts a ${name}`, () => {
    const result = redactText(input, {});
    assert.equal(result.text, expected);
    assert.ok(result.counts[category] >= 1, JSON.stringify(result.counts));
    assert.deepEqual(Object.keys(result.counts), [category]);
  });
  test(`leaves a near miss of a ${name} alone`, () => {
    const result = redactText(miss, {});
    assert.equal(result.text, miss);
    assert.deepEqual(result.counts, {});
  });
}

test("the key the run uses is redacted wherever it appears, raw or JSON-escaped", () => {
  const key = "subq_live_KEY_abcdef0123456789";
  addKnownSecrets([key]);
  try {
    const result = redactText(`a ${key} b ${JSON.stringify({ k: key })}`, {});
    assert.equal(result.text, 'a [REDACTED:api_key] b {"k":"[REDACTED:api_key]"}');
    assert.deepEqual(result.counts, { api_key: 2 });
    // Passed per call too; under 8 characters a value is ignored.
    assert.equal(redactText("x one-off-literal y", { secrets: ["one-off-literal", "short"] }).text, "x [REDACTED:api_key] y");
    assert.equal(redactText("a short b", { secrets: ["short"] }).text, "a short b");
  } finally {
    clearKnownSecrets();
  }
});

test("the run's key is redacted where JSON writes it with \\u escapes, at any depth", () => {
  const secrets = ["subq-run-key-123"];
  const alone = redactText(String.raw`{"output":"subq\u002drun-key-123"}`, { secrets });
  assert.equal(alone.text, '{"output":"[REDACTED:api_key]"}');
  assert.deepEqual(alone.counts, { api_key: 1 });
  const beside = redactText(String.raw`{"output":"subq\u002drun-key-123\nSECRET=abc123456"}`, { secrets });
  assert.equal(beside.text, '{"output":"[REDACTED:api_key]\\nSECRET=[REDACTED:secret_value]"}');
  assert.deepEqual(beside.counts, { api_key: 1, secret_value: 1 });
  const nested = redactText(JSON.stringify({ content: String.raw`{"key":"subq\u002drun-key-123"}` }), { secrets });
  assert.ok(!nested.text.includes("run-key-123") && !nested.text.includes("u002drun"), nested.text);
  assert.deepEqual(nested.counts, { api_key: 1 });
  JSON.parse(JSON.parse(nested.text).content);
});

test("keys of runs that overlap in one process both stay redacted", () => {
  // A second run adds its key; the first run's key is not dropped.
  addKnownSecrets(["first-run-key-0001"]);
  addKnownSecrets(["second-run-key-0002"]);
  try {
    assert.equal(redactText("a first-run-key-0001 b second-run-key-0002", {}).text, "a [REDACTED:api_key] b [REDACTED:api_key]");
  } finally {
    clearKnownSecrets();
  }
});

test("a value an earlier rule redacted only in part is redacted whole", () => {
  assert.equal(redactText('{"password":"sk_live_abcdefghijklmnopqrst!suffix-123"}', {}).text, '{"password":"[REDACTED:secret_value]"}');
  assert.equal(redactText("postgres://u:sk_live_abcdefghijklmnopqrst!x9@db", {}).text, "postgres://u:[REDACTED:url_password]@db");
  assert.equal(redactText("sent X-Api-Key: sk-abcdefghijklmnopqr!xyz9 now", {}).text, "sent X-Api-Key: [REDACTED:header] now");
  // Punctuation inside the leftover goes too.
  assert.equal(redactText("password: sk_live_abcdefghijklmnopqrst!@#", {}).text, "password: [REDACTED:secret_value]");
  // Closing punctuation after a marker is not part of the value: kept, and
  // the secret is counted once.
  const sentence = redactText(`set API_KEY=sk-${"a1".repeat(10)}. then`, {});
  assert.equal(sentence.text, "set API_KEY=[REDACTED:api_key]. then");
  assert.deepEqual(sentence.counts, { api_key: 1 });
  const doubled = redactText(JSON.stringify({ command: "curl -u admin:ab\\\\cd1234 https://x" }), {});
  assert.equal(doubled.text, '{"command":"curl -u admin:[REDACTED:secret_value] https://x"}');
  assert.deepEqual(doubled.counts, { secret_value: 1 });
  // A newline or tab encoded in JSON inside JSON (\\\\n) ends the value; the
  // text after it stays and the secret is counted once.
  for (const [input, kept] of [
    ['{"path":"cfg.json","content":"{\\"env\\":\\"DB_PASSWORD=hunter22x\\\\nOTHER=1\\"}"}', "\\\\nOTHER=1"],
    ['{"content":"{\\"script\\":\\"export API_TOKEN=abc123def\\\\necho done\\"}"}', "\\\\necho done"],
    ['{"a":"{\\"b\\":\\"curl -u admin:hunter22x\\\\nnext\\"}"}', "\\\\nnext"],
    ['{"content":"{\\"cmd\\":\\"mysql --password=hunter22x\\\\tx\\"}"}', "\\\\tx"],
  ]) {
    const nested = redactText(input, {});
    assert.ok(nested.text.includes(`[REDACTED:secret_value]${kept}`), nested.text);
    assert.deepEqual(nested.counts, { secret_value: 1 }, input);
    JSON.parse(nested.text);
  }
  const escaped = redactText(JSON.stringify({ command: "curl -u admin:abc\\!def123456 https://x" }), {});
  assert.equal(escaped.text, '{"command":"curl -u admin:[REDACTED:secret_value] https://x"}');
  assert.deepEqual(escaped.counts, { secret_value: 1 });
  const remote = redactText(JSON.stringify({ command: 'ssh h "curl -u admin:hunter22x"' }), {});
  assert.equal(remote.text, '{"command":"ssh h \\"curl -u admin:[REDACTED:secret_value]\\""}');
  assert.deepEqual(remote.counts, { secret_value: 1 });
  // A whole marker is left as it is, and not counted again.
  assert.deepEqual(redactText("DB_PASSWORD=[REDACTED:api_key]", {}).counts, {});
});

test("shell syntax after a curl -u password, a flag or a header value stays", () => {
  for (const [text, want] of [
    ["curl -u admin:hunter22x; echo done", "curl -u admin:[REDACTED:secret_value]; echo done"],
    ["$(curl -u admin:hunter22x)", "$(curl -u admin:[REDACTED:secret_value])"],
    // Inside quotes those characters, and spaces, are part of the password.
    ["curl -u 'admin:Xy&9(kQ2z' x", "curl -u 'admin:[REDACTED:secret_value]' x"],
    ['curl -u "admin:p;ss|w0rd" x', 'curl -u "admin:[REDACTED:secret_value]" x'],
    ["curl -u 'admin:hunter 22x' x", "curl -u 'admin:[REDACTED:secret_value]' x"],
    // A shell escape inside an unquoted password is part of it.
    ["curl -u admin:p\\$ssw0rd https://x", "curl -u admin:[REDACTED:secret_value] https://x"],
    ["curl -u admin:hunter\\$22x https://x", "curl -u admin:[REDACTED:secret_value] https://x"],
    ["curl -u admin:abc\\!def123456 https://x", "curl -u admin:[REDACTED:secret_value] https://x"],
    ["curl -u admin:ab\\\\cd1234 https://x", "curl -u admin:[REDACTED:secret_value] https://x"],
    ["curl -u admin:hunter\\\\pass https://x", "curl -u admin:[REDACTED:secret_value] https://x"],
    // A quote after the colon.
    ["curl -u admin:'hunter22x' https://x", "curl -u admin:'[REDACTED:secret_value]' https://x"],
    ['curl -u admin:"p;ss w0rd" https://x', 'curl -u admin:"[REDACTED:secret_value]" https://x'],
    ["curl -u admin:hunter22x|jq .", "curl -u admin:[REDACTED:secret_value]|jq ."],
    ["$(mysql --password=hunter22x)", "$(mysql --password=[REDACTED:secret_value])"],
    ["(curl -H X-Api-Key:abc123def456)", "(curl -H X-Api-Key:[REDACTED:header])"],
  ]) {
    assert.equal(redactText(text, {}).text, want);
  }
});

test("an env assignment inside an escaped JSON string keeps the escaped quote", () => {
  const result = redactText('{"command": "\\"DB_PASSWORD=hunter22x\\" npm start"}', {});
  assert.equal(result.text, '{"command": "\\"DB_PASSWORD=[REDACTED:secret_value]\\" npm start"}');
});

test("a key an earlier rule redacts keeps its category inside an assignment", () => {
  const result = redactText(`API_KEY=sk-${"a1B2c3D4e5F6g7H8i9J0"}`, {});
  assert.equal(result.text, "API_KEY=[REDACTED:api_key]");
  assert.deepEqual(result.counts, { api_key: 1 });
});

test("counts stay by category when several kinds appear together", () => {
  const text = [
    `sk_live_${"a".repeat(20)}`,
    "https://hooks.slack.com/services/T1/B2/abcdefghijkl",
    "mysql://root:toor-123@localhost/db",
    "SECRET=abcdefghij",
  ].join("\n");
  assert.deepEqual(redactText(text, {}).counts, { api_key: 1, webhook: 1, url_password: 1, secret_value: 1 });
});

test("redaction stays linear on long runs of letters, digits, quotes and URL-like text", () => {
  // A scheme pattern without a word boundary rescanned every run of letters
  // from each position: 20K letters took 200 ms and a 7M-byte transcript hung.
  // A literal regex retried from every escaped quote of a JSON line cut
  // mid-string took 100 s for 760K characters.
  const size = 1_000_000;
  for (const text of ["a".repeat(size), "A".repeat(size), "QUJD".repeat(size / 4), "a://b:".repeat(size / 6), '"x'.repeat(size / 2), `password: ${"a b ".repeat(size / 4)}`, `password: ${"a #".repeat(size / 3)}`, '"a\\nb" '.repeat(size / 7), `"${"x\\n".repeat(size / 3)}"`, `{"c":"${'{\\"key\\":\\"value\\",'.repeat(size / 19)}`, `"${'\\"'.repeat(size / 2)}`, `PASSWORD="${"\\a".repeat(size / 2)}`, `PASSWORD=${"\\!".repeat(size / 2)}`, "curl -u a:".repeat(size / 10), `curl ${"-u a:bcdefgh1 ".repeat(size / 14)}`, "curl | -u a:bcdefgh1 ".repeat(size / 21), "Authorization: ".repeat(size / 15), `x-${"a-".repeat(size / 2)}`, "--password ".repeat(size / 11), "a-api-key-".repeat(size / 10), `curl ${'"-u a:bcdefgh1 '.repeat(size / 15)}`, `curl ${"\\".repeat(size)} -u a:bcdefgh1`, "-uadmin:".repeat(size / 8), `PASSWORD="sk_live_abcdefghijklmnopqrst${"\\".repeat(size)}"`, `DB_PASSWORD=sk-${"a1".repeat(10)}${".".repeat(size)}x`, `X-Api-Key: ${")".repeat(size)}`, `--password=${")".repeat(size)}`, "curl -u 'a:".repeat(size / 11), 'curl -u "a:\\'.repeat(size / 11)]) {
    const started = Date.now();
    redactText(text, {});
    assert.ok(Date.now() - started < 2_000, `${text.slice(0, 12)}… took ${Date.now() - started} ms`);
  }
});

test("tool-call arguments are redacted inside their JSON: env lines, a quoted export and YAML", () => {
  // As the parsers write a tool call: JSON.stringify(args), newlines as \n.
  const args = {
    command: 'export DB_PASSWORD="hunter22-zzq" && npm start',
    content: "DB_HOST=x\nDB_PASSWORD=second-line-pw9\nAPI_TOKEN=third-line-tk9\ndb:\n  password: yaml-pw-777\n",
  };
  const result = redactText(JSON.stringify(args), {});
  for (const secret of ["hunter22-zzq", "second-line-pw9", "third-line-tk9", "yaml-pw-777"]) assert.ok(!result.text.includes(secret), secret);
  assert.deepEqual(result.counts, { secret_value: 4 });
  assert.deepEqual(JSON.parse(result.text), {
    command: 'export DB_PASSWORD="[REDACTED:secret_value]" && npm start',
    content: "DB_HOST=x\nDB_PASSWORD=[REDACTED:secret_value]\nAPI_TOKEN=[REDACTED:secret_value]\ndb:\n  password: [REDACTED:secret_value]\n",
  });
});

test("JSON inside a JSON string is redacted too, and a __proto__ key stays a plain key", () => {
  const nested = JSON.stringify({ input: JSON.stringify({ content: "API_TOKEN=nested-tk-99\n" }) });
  assert.equal(redactText(nested, {}).text, JSON.stringify({ input: JSON.stringify({ content: "API_TOKEN=[REDACTED:secret_value]\n" }) }));
  const proto = '{"__proto__":{"x":"DB_PASSWORD=abc123456"}}';
  assert.equal(redactText(proto, {}).text, '{"__proto__":{"x":"DB_PASSWORD=[REDACTED:secret_value]"}}');
});

test("only the literal holding the secret changes: spacing, numbers and duplicate keys keep their bytes", () => {
  const text = '{\n  "id": 12345678901234567890,\n  "f": 1.50,\n  "a": 1, "a": 2,\n  "e": "x\\nAPI_TOKEN=tk-12345\\n"\n}';
  const result = redactText(text, {});
  assert.equal(result.text, '{\n  "id": 12345678901234567890,\n  "f": 1.50,\n  "a": 1, "a": 2,\n  "e": "x\\nAPI_TOKEN=[REDACTED:secret_value]\\n"\n}');
  assert.deepEqual(result.counts, { secret_value: 1 });
});

test("JSON lines and JSON after prose are redacted inside their strings too", () => {
  const text = 'log: {"cmd":"a\\nSECRET=abcdefgh\\n"}\n{"x":"y\\npassword: yaml-pw-1\\n"}';
  assert.equal(redactText(text, {}).text, 'log: {"cmd":"a\\nSECRET=[REDACTED:secret_value]\\n"}\n{"x":"y\\npassword: [REDACTED:secret_value]\\n"}');
});

test("a JSON value holding escapes is redacted whole", () => {
  assert.equal(redactText('{"password": "p\\"ss1234"}', {}).text, '{"password": "[REDACTED:secret_value]"}');
  assert.equal(redactText('{"password": "ab\\\\cd1234"}', {}).text, '{"password": "[REDACTED:secret_value]"}');
  // Decoded, "\u0024HOME" is $HOME: a reference, left alone.
  assert.equal(redactText('{"password": "\\u0024HOME"}', {}).text, '{"password": "\\u0024HOME"}');
});

test("a JSON line cut mid-string skips only the rest of its own line", () => {
  const text = '{"c":"cut {\\"a\\":\\"b\n{"cmd":"x\\nSECRET=abcdefgh\\n"}';
  assert.equal(redactText(text, {}).text, '{"c":"cut {\\"a\\":\\"b\n{"cmd":"x\\nSECRET=[REDACTED:secret_value]\\n"}');
});

test("an env value holding escapes is redacted whole", () => {
  assert.equal(redactText('export PASSWORD="ab\\"cd123456"', {}).text, 'export PASSWORD="[REDACTED:secret_value]"');
  assert.equal(redactText("PASSWORD=abc\\!def123456", {}).text, "PASSWORD=[REDACTED:secret_value]");
  assert.equal(redactText("PASSWORD=ab\\\\cd1234", {}).text, "PASSWORD=[REDACTED:secret_value]");
});

test("a port followed by a query or fragment holding @ is not a URL password", () => {
  for (const text of ["https://example.com:8080?email=a@b.com", "https://example.com:8080#a@b", "http://localhost:3000#x@y"]) {
    assert.deepEqual(redactText(text, {}), { text, counts: {} });
  }
});

test("line-anchored secrets on a unified diff's added or removed lines are redacted", () => {
  assert.equal(redactText('+  password: "yaml-secret-991"', {}).text, '+  password: "[REDACTED:secret_value]"');
  assert.equal(redactText("-aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", {}).text, "-aws_secret_access_key = [REDACTED:secret_value]");
  // Moving a committed secret into the environment: the removed line holds it.
  assert.equal(redactText("x\n-SECRET_KEY=abcdef123456\n+SECRET_KEY=${SECRET}", {}).text, "x\n-SECRET_KEY=[REDACTED:secret_value]\n+SECRET_KEY=${SECRET}");
  assert.equal(redactText("-DB_PASSWORD=hunter22x", {}).text, "-DB_PASSWORD=[REDACTED:secret_value]");
  assert.equal(
    redactText("-postgres://u:hunter22@db\n+postgres://u:newpass99@db", {}).text,
    "-postgres://u:[REDACTED:url_password]@db\n+postgres://u:[REDACTED:url_password]@db",
  );
  // Mid-line, a "-" or "+" before the name still blocks it (a-DB_PASSWORD=x is
  // part of a longer word).
  assert.deepEqual(redactText("a-DB_PASSWORD=hunter22x", {}).counts, {});
});

test("a quoted YAML value holding escapes is redacted whole", () => {
  assert.equal(redactText('password: "ab\\"cd123456"', {}).text, 'password: "[REDACTED:secret_value]"');
  assert.equal(redactText("password: 'it''s-a-secret'", {}).text, "password: '[REDACTED:secret_value]'");
});

test("a URL password holding # or ? is still redacted", () => {
  for (const [text, want] of [
    ["redis://:my#secret99@localhost:6379", "redis://:[REDACTED:url_password]@localhost:6379"],
    ["postgres://admin:Pa?ss9word@db/app", "postgres://admin:[REDACTED:url_password]@db/app"],
    // No host before the ":", so the digits cannot be a port.
    ["redis://:123#abc999@host", "redis://:[REDACTED:url_password]@host"],
    // A user name, not a host, before the ":": the digits are no port.
    ["postgres://admin:123#abc999@db/app", "postgres://admin:[REDACTED:url_password]@db/app"],
    // A single-label host cannot be told from a user name: redacted, by choice
    // (the README says so), since reading admin:123#… as a port would leak.
    ["http://web:8080?next=a@b", "http://web:[REDACTED:url_password]@b"],
  ]) {
    assert.equal(redactText(text, {}).text, want);
  }
});

test("a quoted bearer header value is redacted", () => {
  assert.equal(redactText('Authorization: Bearer "abcd1234efgh5678"', {}).text, 'Authorization: Bearer "[REDACTED:bearer]"');
  assert.equal(redactText("Authorization: Bearer 'abcd1234'", {}).text, "Authorization: Bearer '[REDACTED:bearer]'");
});

test("a bearer header in an escaped JSON string is counted once and keeps its closing quote", () => {
  const text = JSON.stringify({ command: 'curl -H "Authorization: Bearer abcdef1234567890"' });
  const result = redactText(text, {});
  assert.equal(result.text, '{"command":"curl -H \\"Authorization: Bearer [REDACTED:bearer]\\""}');
  assert.deepEqual(result.counts, { bearer: 1 });
});

test("a subshell's closing bracket stays outside the redacted value", () => {
  const result = redactText("$(API_TOKEN=abc123def) and (cd app && API_TOKEN=abc123def)", {});
  assert.equal(result.text, "$(API_TOKEN=[REDACTED:secret_value]) and (cd app && API_TOKEN=[REDACTED:secret_value])");
});

test("JSON text with nothing to redact keeps its exact bytes, spacing included", () => {
  for (const text of ['{"a": 1,  "b": "plain"}', '[ "x", {"total_tokens": 9100} ]', "{not json", '{"path": "/tmp/x"}']) {
    assert.equal(redactText(text, {}).text, text);
    assert.deepEqual(redactText(text, {}).counts, {});
  }
});

test("a secret in JSON is counted once, not again in the serialized text", () => {
  const result = redactText(JSON.stringify({ command: `curl -H x sk-${"a1B2c3D4e5F6g7H8i9J0"}`, env: "SECRET=abcdefghij" }), {});
  assert.deepEqual(result.counts, { api_key: 1, secret_value: 1 });
});

test("deeply nested JSON is redacted without overflowing the stack", () => {
  const deep = `${"[".repeat(5_000)}"DB_PASSWORD=abc123456"${"]".repeat(5_000)}`;
  const result = redactText(deep, {});
  assert.equal(result.text, `${"[".repeat(5_000)}"DB_PASSWORD=[REDACTED:secret_value]"${"]".repeat(5_000)}`);
  // JSON in a JSON string, 12 levels down (each level doubles the escaping,
  // so far deeper strings cannot exist in practice; past 16 the plain rules
  // take over): still redacted.
  let nested = "API_TOKEN=deep-tk-12345";
  for (let i = 0; i < 12; i += 1) nested = JSON.stringify({ v: nested });
  const inner = redactText(nested, {});
  assert.deepEqual(inner.counts, { secret_value: 1 });
  assert.ok(!inner.text.includes("deep-tk-12345"));
});
