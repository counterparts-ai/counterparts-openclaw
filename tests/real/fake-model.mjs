// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Resonant Ventures LLC
//
// A scripted stand-in for a model: an OpenAI-compatible /v1/chat/completions on 127.0.0.1.
// It never calls anything. What it answers depends on a marker in the person's message:
//
//   "REMEMBER: <text>"   call `remember` with the text, then say "Saved."
//   "QUIET: <text>"      call `remember`, then (after `onQuiet` has run) `session_end`, then "Done."
//   anything else        say "ok"
//
// Every request is kept in `requests`, so a test can see what OpenClaw sent the model.

import http from "node:http";

function textOfContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((part) => (typeof part === "string" ? part : part?.text ?? "")).join("\n");
  return "";
}

export function startFakeModel({ onQuiet } = {}) {
  const requests = [];
  let callSeq = 0;

  const decide = async (body) => {
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const lastUser = [...messages].reverse().find((m) => m.role === "user");
    const said = textOfContent(lastUser?.content);
    const sinceUser = messages.slice(messages.lastIndexOf(lastUser) + 1);
    const toolResults = sinceUser.filter((m) => m.role === "tool").length;
    const remember = /REMEMBER:\s*(.+)/.exec(said);
    const quiet = /QUIET:\s*(.+)/.exec(said);
    if (remember) {
      if (toolResults === 0) return { tool: "remember", args: { text: remember[1].trim(), title: "Invented for a test" } };
      return { text: "Saved." };
    }
    if (quiet) {
      if (toolResults === 0) return { tool: "remember", args: { text: quiet[1].trim(), title: "Invented for a test" } };
      if (toolResults === 1) {
        await onQuiet?.();
        return {
          tool: "session_end",
          args: { memories: [{ content: "Invented for a test: the keeper repainted the lamp room green." }], handoff: "next: ask whether the parrot has learned the foghorn." },
        };
      }
      return { text: "Done." };
    }
    return { text: "ok" };
  };

  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", async () => {
      if (req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "fake-model", object: "model" }] }));
        return;
      }
      let body = {};
      try {
        body = JSON.parse(raw || "{}");
      } catch {
        body = {};
      }
      requests.push({ url: req.url, body });
      const decision = await decide(body);
      const base = { id: `chatcmpl-fake-${++callSeq}`, created: 1, model: "fake-model" };
      const message = decision.tool
        ? {
            role: "assistant",
            content: null,
            tool_calls: [{ index: 0, id: `call_fake_${callSeq}`, type: "function", function: { name: decision.tool, arguments: JSON.stringify(decision.args) } }],
          }
        : { role: "assistant", content: decision.text };
      const finish = decision.tool ? "tool_calls" : "stop";
      const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
      if (body.stream) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        const send = (data) => res.write(`data: ${JSON.stringify(data)}\n\n`);
        send({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: message, finish_reason: null }] });
        send({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: finish }] });
        send({ ...base, object: "chat.completion.chunk", choices: [], usage });
        res.end("data: [DONE]\n\n");
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message, finish_reason: finish }], usage }));
      }
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ port, requests, textOfContent, close: () => new Promise((done) => server.close(done)) });
    });
  });
}

// Run on its own: `node fake-model.mjs` prints the port and serves until killed.
if (import.meta.url === `file://${process.argv[1]}`) {
  const model = await startFakeModel();
  console.log(`FAKE_MODEL_PORT ${model.port}`);
}
