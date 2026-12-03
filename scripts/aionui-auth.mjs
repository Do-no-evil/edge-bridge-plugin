#!/usr/bin/env node
import { StringDecoder } from "node:string_decoder";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import {
  AionUiLocalAuth,
  AionUiAuthError,
  createSessionStore,
} from "../src/aionui-local-auth.mjs";

const store = createSessionStore();

async function readUsername() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new AionUiAuthError("TTY_REQUIRED", "Run login from a local terminal to enter credentials safely");
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const username = await rl.question("AionUi username: ");
    if (username.length === 0) throw new AionUiAuthError("EMPTY_USERNAME", "Username cannot be empty");
    return username;
  } finally {
    rl.close();
  }
}

async function readHiddenInput(prompt, emptyCode, emptyMessage) {
  if (!process.stdin.isTTY || !process.stdout.isTTY || typeof process.stdin.setRawMode !== "function") {
    throw new AionUiAuthError("TTY_REQUIRED", "Run login from a local terminal to enter credentials safely");
  }

  const input = process.stdin;
  const output = process.stdout;
  const previousRawMode = input.isRaw === true;
  const decoder = new StringDecoder("utf8");
  let value = "";
  let finished = false;

  output.write(prompt);
  input.setRawMode(true);
  input.resume();

  return new Promise((resolve, reject) => {
    const cleanup = () => {
      if (finished) return;
      finished = true;
      input.off("data", onData);
      input.setRawMode(previousRawMode);
      if (!previousRawMode) input.pause();
      output.write("\n");
    };
    const onData = (chunk) => {
      for (const character of decoder.write(chunk)) {
        if (character === "\u0003" || character === "\u0004") {
          cleanup();
          reject(new AionUiAuthError("LOGIN_CANCELLED", "Login was cancelled"));
          return;
        }
        if (character === "\r" || character === "\n") {
          cleanup();
          if (value.length === 0) reject(new AionUiAuthError(emptyCode, emptyMessage));
          else resolve(value);
          return;
        }
        if (character === "\u007f" || character === "\b") {
          value = [...value].slice(0, -1).join("");
        } else if (character >= " ") {
          value += character;
        }
      }
    };
    input.on("data", onData);
  });
}

function conversationCount(payload) {
  if (Array.isArray(payload)) return payload.length;
  if (Array.isArray(payload?.conversations)) return payload.conversations.length;
  if (Array.isArray(payload?.data)) return payload.data.length;
  return "unknown";
}

async function login() {
  const username = await readUsername();
  let password = await readHiddenInput("AionUi password: ", "EMPTY_PASSWORD", "Password cannot be empty");
  const auth = new AionUiLocalAuth();
  try {
    await auth.login(username, password);
    await auth.save(store);
    process.stdout.write("AionUi login saved to the private local session file.\n");
  } finally {
    password = "";
  }
}

export function parseQrLoginInput(input) {
  const invalid = () => new AionUiAuthError("INVALID_QR_LINK", "Invalid QR login link or token");
  if (typeof input !== "string" || input.length === 0 || input.trim() !== input) throw invalid();

  let url;
  try {
    url = new URL(input);
  } catch {
    // Opaque QR tokens are accepted directly. URL-like or whitespace-bearing
    // input must be a valid full URL instead of silently becoming a token.
    if (/[\s\u0000-\u001f\u007f/?#]/u.test(input) || /^[A-Za-z][A-Za-z\d+.-]*:/u.test(input)) {
      throw invalid();
    }
    return input;
  }

  if ((url.protocol !== "http:" && url.protocol !== "https:")
    || url.pathname !== "/qr-login"
    || url.username !== ""
    || url.password !== ""
    || input.includes("#")
    || url.hash !== ""
    || [...url.searchParams].length !== 1
    || !url.searchParams.has("token")) {
    throw invalid();
  }
  const token = url.searchParams.get("token");
  if (!token || /[\s\u0000-\u001f\u007f]/u.test(token)) throw invalid();
  return token;
}

async function qrLogin() {
  let input = await readHiddenInput(
    "AionUi QR login link or token: ",
    "EMPTY_QR_INPUT",
    "QR login link or token cannot be empty",
  );
  let qrToken;
  try {
    qrToken = parseQrLoginInput(input);
  } finally {
    input = "";
  }

  try {
    const auth = new AionUiLocalAuth();
    await auth.qrLogin(qrToken);
    await auth.save(store);
    process.stdout.write("AionUi QR login saved to the private local session file.\n");
  } finally {
    qrToken = "";
  }
}

export async function status({ auth: suppliedAuth, output = process.stdout, sessionStore = store } = {}) {
  const auth = suppliedAuth ?? await AionUiLocalAuth.fromStore({ store: sessionStore });
  let response;
  try {
    response = await auth.fetchAuthenticated("/api/conversations", {
      method: "GET",
      headers: { accept: "application/json" },
    }, { onRefresh: () => auth.save(sessionStore) });
  } catch {
    output.write("AUTH_REQUIRED HTTP unavailable conversations=unknown\n");
    process.exitCode = 1;
    return;
  }

  let count = "unknown";
  if (response.status >= 200 && response.status < 300) {
    try {
      count = conversationCount(await response.json());
    } catch {
      count = "unknown";
    }
  }
  output.write(`HTTP ${response.status} conversations=${count}\n`);
}

async function main() {
  const command = process.argv[2];
  if (command === "login") return login();
  if (command === "qr-login") return qrLogin();
  if (command === "status") return status();
  if (command === "logout") {
    await store.clear();
    process.stdout.write("Logged out locally.\n");
    return;
  }
  process.stdout.write("Usage: node scripts/aionui-auth.mjs <login|qr-login|status|logout>\n");
  process.exitCode = command ? 2 : 0;
}

const invokedPath = process.argv[1] ? pathToFileURL(process.argv[1]).href : "";
if (invokedPath === import.meta.url) {
  main().catch((error) => {
    const message = error instanceof AionUiAuthError || error instanceof TypeError
      ? error.message
      : "AionUi authentication command failed";
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}
