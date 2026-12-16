import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

// Reads X media timelines with gallery-dl (https://github.com/mikf/gallery-dl).
// It replaces xtractor, whose author admitted that it uploaded auth tokens:
// https://github.com/afkarxyz/Twitter-X-Media-Batch-Downloader/issues/120

const REQUIREMENTS_PATH = fileURLToPath(new URL("./gallery-dl-requirements.txt", import.meta.url));
const INSTALL_DIR = fileURLToPath(new URL("./.gallery-dl", import.meta.url));
const INSTALLED_PATH = path.join(INSTALL_DIR, "installed-requirements.txt");
const PYTHON = process.platform === "win32" ? "python" : "python3";
const FULL_MAX_POSTS = 8000;

// Third-party code gets no site credentials: only what Python needs to start.
function childEnv() {
  const env = { PYTHONPATH: INSTALL_DIR, PYTHONUTF8: "1" };
  for (const name of ["PATH", "HOME", "SYSTEMROOT", "USERPROFILE", "APPDATA", "TEMP"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return env;
}

export async function ensureGalleryDl() {
  const requirements = fs.readFileSync(REQUIREMENTS_PATH, "utf8");
  const version = /^gallery-dl==(\S+)/m.exec(requirements)[1];
  if (fs.existsSync(INSTALLED_PATH) && fs.readFileSync(INSTALLED_PATH, "utf8") === requirements) {
    return { version };
  }
  fs.rmSync(INSTALL_DIR, { recursive: true, force: true });
  execFileSync(PYTHON, [
    "-m", "pip", "install", "--quiet", "--disable-pip-version-check",
    "--no-deps", "--require-hashes", "--only-binary", ":all:",
    "--target", INSTALL_DIR, "-r", REQUIREMENTS_PATH,
  ], { env: childEnv(), stdio: "inherit" });
  fs.writeFileSync(INSTALLED_PATH, requirements);
  return { version };
}

export function buildConfig(authToken, { newerThan, maxPosts = FULL_MAX_POSTS, full = false } = {}) {
  const twitter = {
    cookies: { auth_token: authToken },
    retweets: true,
    articles: false,
    limit: full ? 100 : 40,
    "sleep-request": full ? 0.8 : 0,
    // A full crawl can wait for X; a routine check should fail fast and retry next run.
    ratelimit: full ? "wait" : "abort",
    "post-range": `1-${maxPosts}`,
  };
  // The timeline is newest first, so stop at the first post that was already seen.
  // gallery-dl evaluates this string as Python; BigInt() only lets an integer through.
  if (newerThan) twitter["post-filter"] = `tweet_id > ${BigInt(newerThan)} or abort()`;
  return { extractor: { twitter } };
}

// gallery-dl -j prints [2, post], [3, url, file] and, after a failure, [-1, error].
export function parseOutput(stdout) {
  const messages = JSON.parse(stdout, (_key, value, context) => (
    // Keep 15+ digit integers (tweet ids) as strings; JS numbers would round them.
    typeof value === "number" && /^\d{15,}$/.test(context.source) ? context.source : value
  ));
  const failure = messages.find(([type]) => type === -1);
  if (failure) throw new Error(failure[1].message || failure[1].error);
  return messages.filter(([type]) => type === 3).map(([, url, file]) => ({ ...file, url }));
}

// Returns a flat, newest-first array: { url, tweet_id, date, type, content, user, ... }
export async function fetchMedia(url, authToken, options = {}) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gallery-dl-"));
  try {
    // A private file, because command-line arguments are visible to other processes.
    const configPath = path.join(tempDir, "config.json");
    fs.writeFileSync(configPath, JSON.stringify(buildConfig(authToken, options)), { mode: 0o600 });
    const child = spawn(PYTHON, ["-m", "gallery_dl", "--config-ignore", "--config", configPath, "-j", url], {
      env: childEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      timeout: options.full ? 60 * 60_000 : 180_000,
      killSignal: "SIGKILL",
    });
    let stdout = "";
    let stderr = "";
    // Decode as a stream: a chunk may end in the middle of a multi-byte character.
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    const signal = await new Promise((resolve, reject) => {
      child.on("close", (_code, closeSignal) => resolve(closeSignal));
      child.on("error", reject);
    });
    if (signal) throw new Error(`gallery-dl was stopped (${signal}), probably by its time limit`);
    if (!stdout.trim()) throw new Error(`gallery-dl returned no data: ${stderr.trim().slice(-300)}`);
    return parseOutput(stdout);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}
