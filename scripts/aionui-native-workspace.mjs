#!/usr/bin/env node
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createSmoke } from "./aionui-native-smoke.mjs";
import { DEMO_WORKSPACE } from "../src/paths.mjs";

const WORKSPACE = DEMO_WORKSPACE;
const NAME = "ChatGPT Bridge 原生工作会话";

function printResult(result) {
  if (result.status === "created" && result.visibleStatus === 200) {
    console.log(`NATIVE_WORKSPACE_CREATED id=${result.id}`);
    console.log("NATIVE_WORKSPACE_VISIBLE HTTP 200");
    return;
  }

  process.exitCode = 1;
  switch (result.status) {
    case "created":
      console.log(Number.isInteger(result.visibleStatus)
        ? `NATIVE_WORKSPACE_VISIBILITY_UNCONFIRMED HTTP ${result.visibleStatus}`
        : "NATIVE_WORKSPACE_VISIBILITY_UNCONFIRMED");
      return;
    case "workspace_rejected":
      console.log("WORKSPACE_REJECTED");
      return;
    case "name_rejected":
      console.log("NAME_REJECTED");
      return;
    case "auth_required":
      console.log(Number.isInteger(result.httpStatus)
        ? `AUTH_REQUIRED/CSRF_REQUIRED HTTP ${result.httpStatus}`
        : "AUTH_REQUIRED/CSRF_REQUIRED");
      return;
    case "redirect_rejected":
      console.log(`REDIRECT_REJECTED HTTP ${result.httpStatus}`);
      return;
    case "create_rejected":
      console.log(`CREATE_REJECTED HTTP ${result.httpStatus}`);
      return;
    case "initial_get_rejected":
      console.log(`INITIAL_GET_REJECTED HTTP ${result.httpStatus}`);
      return;
    case "csrf_cookie_missing":
      console.log("CSRF_COOKIE_MISSING");
      return;
    case "csrf_cookie_rejected":
      console.log("CSRF_COOKIE_REJECTED");
      return;
    case "session_not_private":
      console.log("SESSION_NOT_PRIVATE");
      return;
    case "created_id_unavailable":
      console.log("NATIVE_WORKSPACE_CREATED_ID_UNAVAILABLE");
      return;
    default:
      console.log("AIONUI_UNAVAILABLE");
  }
}

if (process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  printResult(await createSmoke({ workspace: WORKSPACE, name: NAME }));
}
