const express = require("express");
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const AdmZip = require("adm-zip");

const PORT = process.env.PORT || 3000;
const DOCKER = process.env.DOCKER === "1";            // recommended: isolates every bot
const ALLOW_HOST = process.env.ALLOW_HOST_EXEC === "1"; // local testing only
const MAX_SERVERS = 3;
const MEMORY = process.env.BOT_MEMORY || "2g"; // RAM limit per server (Docker format: 512m, 1g, 2g)

const DATA = path.join(__dirname, "data");
const SERVERS = path.join(DATA, "servers");
fs.mkdirSync(SERVERS, { recursive: true });
const DB_FILE = path.join(DATA, "db.json");

let db = { users: {}, servers: {} };
try { db = JSON.parse(fs.readFileSync(DB_FILE, "utf8")); } catch {}
const save = () => fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));

const app = express();
app.use(express.json({ limit: "40mb" }));
app.use(express.static(path.join(__dirname, "public")));

/* ---------- accounts ---------- */
const sessions = new Map();
const hash = (pw, salt) => crypto.scryptSync(pw, salt, 64).toString("hex");
const sid = (req) => (req.headers.cookie || "").split("; ").find((c) => c.startsWith("sid="))?.slice(4);

function startSession(res, user) {
  const t = crypto.randomBytes(32).toString("hex");
  sessions.set(t, user);
  res.setHeader("Set-Cookie", `sid=${t}; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800`);
}
const auth = (req, res, next) => {
  const u = sessions.get(sid(req));
  if (!u) return res.status(401).json({ error: "Not signed in" });
  req.user = u; next();
};
const own = (req, res, next) => {
  const s = db.servers[req.params.id];
  if (!s || s.owner !== req.user) return res.status(404).json({ error: "Server not found" });
  req.srv = s; next();
};
const h = (fn) => (req, res) => { try { fn(req, res); } catch (e) { res.status(400).json({ error: e.message }); } };

app.post("/api/register", h((req, res) => {
  const u = String(req.body.username || "").toLowerCase();
  const pw = String(req.body.password || "");
  if (!/^[a-z0-9_]{3,20}$/.test(u)) throw new Error("Username: 3-20 letters, numbers or _");
  if (pw.length < 8) throw new Error("Password must be at least 8 characters");
  if (db.users[u]) throw new Error("That username is taken");
  const salt = crypto.randomBytes(16).toString("hex");
  db.users[u] = { salt, hash: hash(pw, salt) };
  save(); startSession(res, u); res.json({ ok: true });
}));

app.post("/api/login", h((req, res) => {
  const u = String(req.body.username || "").toLowerCase();
  const rec = db.users[u];
  const ok = rec && crypto.timingSafeEqual(Buffer.from(hash(String(req.body.password || ""), rec.salt)), Buffer.from(rec.hash));
  if (!ok) throw new Error("Wrong username or password");
  startSession(res, u); res.json({ ok: true });
}));

app.post("/api/logout", (req, res) => { sessions.delete(sid(req)); res.json({ ok: true }); });
app.get("/api/me", auth, (req, res) => res.json({ user: req.user }));

/* ---------- running processes ---------- */
const runtime = {}; // id -> { proc, logs[], clients:Set, onExit }
const state = (id) => (runtime[id] ||= { proc: null, logs: [], clients: new Set(), onExit: null });
const dirOf = (id) => path.join(SERVERS, id);
const send = (res, ev, data) => res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
const broadcast = (id, ev, data) => state(id).clients.forEach((c) => send(c, ev, data));

function log(id, line) {
  const s = state(id);
  s.logs.push(line);
  if (s.logs.length > 500) s.logs.shift();
  broadcast(id, "log", line);
}

function launch(id, cmd) {
  const s = state(id);
  if (s.proc) return;
  if (!DOCKER && !ALLOW_HOST) {
    return log(id, "[Panel] Refusing to run user code on the host. Start the panel with DOCKER=1 (or ALLOW_HOST_EXEC=1 for local testing only).");
  }
  const dir = dirOf(id);
  log(id, `[Panel] $ ${cmd}`);

  const p = DOCKER
    ? spawn("docker", ["run", "--rm", "-i", "--name", "bot-" + id,
        "--memory", MEMORY, "--memory-swap", MEMORY, "--cpus", "0.5", "--pids-limit", "128",
        "--user", `${process.getuid()}:${process.getgid()}`, "-e", "HOME=/home/container",
        "-v", `${dir}:/home/container`, "-w", "/home/container",
        "node:20-slim", "sh", "-c", cmd])
    : spawn("sh", ["-c", cmd], { cwd: dir, detached: true, env: { PATH: process.env.PATH, HOME: dir } });

  s.proc = p;
  broadcast(id, "status", "running");

  const onData = (d) => d.toString().split("\n").filter(Boolean).forEach((l) => log(id, l));
  p.stdout.on("data", onData);
  p.stderr.on("data", onData);
  p.on("error", (e) => log(id, "[Panel] " + e.message));
  p.on("close", (code) => {
    s.proc = null;
    log(id, `[Panel] Process exited with code ${code}`);
    broadcast(id, "status", "offline");
    const next = s.onExit; s.onExit = null;
    if (next) next(code);
  });
}

function halt(id) {
  const p = state(id).proc;
  if (!p) return;
  const kill = (sig) => {
    if (DOCKER) spawn("docker", ["kill", "bot-" + id]);
    else try { process.kill(-p.pid, sig); } catch {}
  };
  kill("SIGTERM");
  setTimeout(() => { if (state(id).proc === p) kill("SIGKILL"); }, 5000);
}

const INSTALL = "npm install --omit=dev --no-audit --no-fund";
const fixStartup = (c) => (/^[\w./-]+\.(c|m)?js$/.test(c) ? "node " + c : c); // "index.js" -> "node index.js"

// Start = install packages first if needed, then run the bot
function deploy(id) {
  const s = state(id), dir = dirOf(id), cmd = db.servers[id].startup;
  if (s.proc) return;
  const needsInstall = fs.existsSync(path.join(dir, "package.json")) && !fs.existsSync(path.join(dir, "node_modules"));
  if (!needsInstall) return launch(id, cmd);
  log(id, "[Panel] First start: installing packages, this can take a minute...");
  launch(id, INSTALL);
  if (s.proc) {
    s.onExit = (code) => {
      if (code === 0) launch(id, cmd);
      else log(id, "[Panel] Install failed. Fix the error above, then press Start again.");
    };
  }
}

// Work out how to start an uploaded project (files = what the zip just added)
function detectStartup(dir, fallback, files = []) {
  if (files.includes("package.json")) {
    let pkg = {};
    try { pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")); } catch {}
    if (pkg.scripts && pkg.scripts.start) return "npm start";
    if (typeof pkg.main === "string" && /^[\w./-]+$/.test(pkg.main) && fs.existsSync(path.join(dir, pkg.main))) return "node " + pkg.main;
  }
  const found = ["index.js", "bot.js", "main.js", "app.js", "server.js", "src/index.js"].find((f) => files.includes(f));
  return found ? "node " + found : fallback;
}

/* ---------- servers ---------- */
const view = (s) => ({ id: s.id, name: s.name, startup: s.startup, status: state(s.id).proc ? "running" : "offline" });

app.get("/api/servers", auth, (req, res) =>
  res.json(Object.values(db.servers).filter((s) => s.owner === req.user).map(view)));

app.post("/api/servers", auth, h((req, res) => {
  const name = String(req.body.name || "").trim().slice(0, 40);
  if (!name) throw new Error("Give your server a name");
  if (Object.values(db.servers).filter((s) => s.owner === req.user).length >= MAX_SERVERS)
    throw new Error(`You can have up to ${MAX_SERVERS} servers`);
  const id = crypto.randomUUID();
  fs.cpSync(path.join(__dirname, "template"), dirOf(id), { recursive: true });
  db.servers[id] = { id, owner: req.user, name, startup: "node index.js" };
  save(); res.status(201).json(view(db.servers[id]));
}));

app.put("/api/servers/:id", auth, own, h((req, res) => {
  const startup = String(req.body.startup || "").trim();
  if (!startup || startup.length > 200) throw new Error("Startup command must be 1-200 characters");
  req.srv.startup = fixStartup(startup); save(); res.json(view(req.srv));
}));

app.delete("/api/servers/:id", auth, own, h((req, res) => {
  halt(req.srv.id);
  fs.rmSync(dirOf(req.srv.id), { recursive: true, force: true });
  delete db.servers[req.srv.id]; delete runtime[req.srv.id];
  save(); res.json({ ok: true });
}));

/* ---------- power, console ---------- */
app.post("/api/servers/:id/power", auth, own, h((req, res) => {
  const id = req.srv.id, s = state(id), cmd = req.srv.startup;
  switch (req.body.action) {
    case "start": deploy(id); break;
    case "stop": halt(id); break;
    case "restart": if (s.proc) { s.onExit = () => deploy(id); halt(id); } else deploy(id); break;
    case "install": launch(id, INSTALL); break;
    default: throw new Error("Unknown action");
  }
  res.json({ ok: true });
}));

app.post("/api/servers/:id/command", auth, own, h((req, res) => {
  const p = state(req.srv.id).proc;
  if (p && p.stdin.writable) p.stdin.write(String(req.body.line || "").slice(0, 500) + "\n");
  res.json({ ok: true });
}));

app.get("/api/servers/:id/logs", auth, own, (req, res) => {
  res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  res.flushHeaders();
  const s = state(req.srv.id);
  s.clients.add(res);
  send(res, "status", s.proc ? "running" : "offline");
  s.logs.forEach((l) => send(res, "log", l));
  req.on("close", () => s.clients.delete(res));
});

/* ---------- zip upload ---------- */
function extractZip(srv, buffer) {
  const id = srv.id, root = dirOf(id);
  if (state(id).proc) throw new Error("Stop the server before unpacking a zip");

  let zip;
  try { zip = new AdmZip(buffer); } catch { throw new Error("That file is not a valid zip"); }

  const entries = zip.getEntries().filter((e) =>
    !/(^|\/)(__MACOSX|node_modules|\.git)(\/|$)/.test(e.entryName) && !/(^|\/)\.DS_Store$/.test(e.entryName));
  if (!entries.length) throw new Error("The zip is empty");
  if (entries.reduce((n, e) => n + e.header.size, 0) > 200 * 1024 * 1024) throw new Error("Zip is too big once unpacked (200 MB max)");

  // If everything sits inside one folder (like a GitHub zip), unpack its contents instead
  const names = entries.map((e) => e.entryName.replace(/\\/g, "/"));
  const top = names[0].split("/")[0];
  const prefix = names.every((n) => n.startsWith(top + "/")) ? top + "/" : "";

  const written = [];
  entries.forEach((e, i) => {
    const rel = names[i].slice(prefix.length);
    if (!rel) return;
    const full = safe(id, rel);
    if (e.isDirectory) { fs.mkdirSync(full, { recursive: true }); return; }
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, e.getData());
    written.push(rel);
  });
  if (!written.length) throw new Error("The zip had no files in it");

  // A new package.json means the old packages may not match: reinstall on next Start
  if (written.includes("package.json")) fs.rmSync(path.join(root, "node_modules"), { recursive: true, force: true });

  srv.startup = detectStartup(root, srv.startup, written);
  save();
  return { startup: srv.startup, files: written.length };
}

// Upload a zip: the browser sends the raw file
app.post("/api/servers/:id/zip", auth, own, express.raw({ type: "*/*", limit: "100mb" }), h((req, res) => {
  if (!Buffer.isBuffer(req.body) || !req.body.length) throw new Error("No file received");
  res.json({ ok: true, ...extractZip(req.srv, req.body) });
}));

// Unpack a zip that is already in Files
app.post("/api/servers/:id/unzip", auth, own, h((req, res) => {
  const full = safe(req.srv.id, req.body.path);
  if (!/\.zip$/i.test(full)) throw new Error("That is not a zip file");
  const result = extractZip(req.srv, fs.readFileSync(full));
  fs.rmSync(full, { force: true });
  res.json({ ok: true, ...result });
}));

/* ---------- files ---------- */
const safe = (id, p = "") => {
  const root = dirOf(id);
  const full = path.resolve(root, "." + path.sep + p);
  if (full !== root && !full.startsWith(root + path.sep)) throw new Error("Bad path");
  return full;
};

app.get("/api/servers/:id/file", auth, own, h((req, res) => {
  const full = safe(req.srv.id, req.query.path);
  const st = fs.statSync(full);
  if (st.isDirectory()) {
    const items = fs.readdirSync(full, { withFileTypes: true })
      .map((e) => ({ name: e.name, dir: e.isDirectory(), size: e.isDirectory() ? 0 : fs.statSync(path.join(full, e.name)).size }))
      .sort((a, b) => b.dir - a.dir || a.name.localeCompare(b.name));
    return res.json({ type: "dir", items });
  }
  if (st.size > 1_000_000) throw new Error("File is too large to edit here");
  res.json({ type: "file", content: fs.readFileSync(full, "utf8") });
}));

app.put("/api/servers/:id/file", auth, own, h((req, res) => {
  const full = safe(req.srv.id, req.body.path);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, Buffer.from(String(req.body.content || ""), req.body.base64 ? "base64" : "utf8"));
  res.json({ ok: true });
}));

app.delete("/api/servers/:id/file", auth, own, h((req, res) => {
  const full = safe(req.srv.id, req.query.path);
  if (full === dirOf(req.srv.id)) throw new Error("Can't delete the root folder");
  fs.rmSync(full, { recursive: true, force: true });
  res.json({ ok: true });
}));

app.post("/api/servers/:id/delete", auth, own, h((req, res) => {
  const list = Array.isArray(req.body.paths) ? req.body.paths.slice(0, 500) : [];
  let n = 0;
  for (const p of list) {
    const full = safe(req.srv.id, String(p));
    if (full === dirOf(req.srv.id)) continue;
    fs.rmSync(full, { recursive: true, force: true });
    n++;
  }
  res.json({ ok: true, deleted: n });
}));

process.on("SIGINT", () => { Object.keys(runtime).forEach(halt); setTimeout(() => process.exit(), 500); });
app.listen(PORT, () => console.log(`Panel running on http://localhost:${PORT} (${DOCKER ? "Docker" : ALLOW_HOST ? "HOST MODE" : "no runner enabled"})`));
