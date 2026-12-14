"use strict";

const fs = require("node:fs");
const path = require("node:path");

function unverified(stage) {
  const error = new Error("App Server не подтвердил работу без среды выполнения команд. Запрос модели заблокирован.");
  error.code = "CODEX_EXEC_ENVIRONMENT_UNVERIFIED";
  error.stage = stage;
  return error;
}

function assertNoEnvironmentFile(codexHome) {
  // An environments.toml in the private home overrides CODEX_EXEC_SERVER_URL
  // and can register executors under names other than "local" and "remote".
  if (typeof codexHome !== "string" || !path.isAbsolute(codexHome)) throw unverified("environments.toml");
  let home;
  try { home = fs.lstatSync(codexHome); } catch (_) { throw unverified("environments.toml"); }
  if (!home.isDirectory() || home.isSymbolicLink()) throw unverified("environments.toml");
  // Codex also reads user instructions from its home before building the prompt.
  for (const filename of ["environments.toml", "AGENTS.md", "AGENTS.override.md"]) {
    try { fs.lstatSync(path.join(codexHome, filename)); }
    catch (error) {
      if (error.code === "ENOENT") continue;
    }
    throw unverified(filename);
  }
  return true;
}

async function verifyNoExecutionEnvironments(request) {
  // environment/status observes configuration without starting or reconnecting an executor.
  // Even a disconnected or not-yet-ready executor is configured and could later become usable.
  for (const environmentId of ["local", "remote"]) {
    const stage = "environment/status:" + environmentId;
    let result;
    try { result = await request("environment/status", { environmentId }); }
    catch (_) { throw unverified(stage); }
    if (!result || result.status !== "unknown") throw unverified(stage);
  }
  return true;
}

function isEnvironmentlessThread(thread) {
  return Boolean(thread && typeof thread.id === "string" && thread.id.trim() &&
    Array.isArray(thread.environments) && thread.environments.length === 0);
}

async function verifyEnvironmentlessThread(started, request, permissionProfile) {
  const profile = started && started.activePermissionProfile;
  if (!started || started.approvalPolicy !== "never" ||
      typeof permissionProfile !== "string" || !permissionProfile.trim() ||
      !profile || profile.id !== permissionProfile || profile.extends != null ||
      (started.instructionSources != null && (!Array.isArray(started.instructionSources) || started.instructionSources.length)) ||
      !isEnvironmentlessThread(started.thread)) {
    throw unverified("thread/start");
  }
  let loaded;
  try { loaded = await request("thread/read", { threadId: started.thread.id, includeTurns: false }); }
  catch (_) { throw unverified("thread/read"); }
  // A null or missing environments field means that the server cannot report its selection.
  if (!loaded || !isEnvironmentlessThread(loaded.thread) || loaded.thread.id !== started.thread.id) {
    throw unverified("thread/read");
  }
  return true;
}

module.exports = { assertNoEnvironmentFile, verifyNoExecutionEnvironments, verifyEnvironmentlessThread };
