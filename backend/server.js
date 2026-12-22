require("dotenv").config();
const http = require("http");
const express = require("express");
const cors = require("cors");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { WebSocketServer } = require("ws");
const { Pool } = require("pg");

const PORT = process.env.PORT || 4000;
const JWT_SECRET = process.env.JWT_SECRET || "dev-secret";
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : false,
});

const app = express();
app.use(cors());
app.use(express.json());

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });
const matchClients = new Map(); // matchId -> Set<ws>

function broadcast(matchId, payload) {
  const clients = matchClients.get(matchId);
  if (!clients) return;
  const msg = JSON.stringify(payload);
  for (const ws of clients) {
    if (ws.readyState === 1) ws.send(msg);
  }
}

function authMiddleware(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: "Missing token" });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: "Invalid token" });
  }
}

function requireAdmin(req, res, next) {
  if (req.user?.role !== "admin") {
    return res.status(403).json({ error: "Admin only" });
  }
  next();
}

app.get("/api/health", (_req, res) => res.json({ status: "ok" }));

app.post("/api/auth/signup", async (req, res) => {
  const { email, password, name } = req.body || {};
  if (!email || !password || !name) {
    return res.status(400).json({ error: "email, password, name required" });
  }
  const hash = await bcrypt.hash(password, 10);
  try {
    const { rows } = await pool.query(
      `INSERT INTO users (name, email, password_hash, role)
       VALUES ($1, $2, $3, 'fan')
       RETURNING id, name, email, role`,
      [name, email.toLowerCase(), hash]
    );
    const user = rows[0];
    const token = jwt.sign({ id: user.id, role: user.role, name: user.name }, JWT_SECRET, { expiresIn: "7d" });
    res.status(201).json({ token, user });
  } catch (err) {
    if (err.code === "23505") return res.status(409).json({ error: "Email already exists" });
    res.status(500).json({ error: "Signup failed" });
  }
});

app.post("/api/auth/login", async (req, res) => {
  const { email, password } = req.body || {};
  const { rows } = await pool.query(`SELECT * FROM users WHERE email = $1`, [(email || "").toLowerCase()]);
  const user = rows[0];
  if (!user || !(await bcrypt.compare(password || "", user.password_hash))) {
    return res.status(401).json({ error: "Invalid credentials" });
  }
  const token = jwt.sign({ id: user.id, role: user.role, name: user.name }, JWT_SECRET, { expiresIn: "7d" });
  res.json({ token, user: { id: user.id, name: user.name, email: user.email, role: user.role } });
});

app.get("/api/matches", async (_req, res) => {
  const { rows } = await pool.query(`SELECT * FROM matches ORDER BY id`);
  res.json({ matches: rows });
});

app.get("/api/matches/:id/balls", async (req, res) => {
  const since = Number(req.query.since || 0);
  const { rows } = await pool.query(
    `SELECT * FROM balls WHERE match_id = $1 AND seq > $2 ORDER BY seq ASC`,
    [req.params.id, since]
  );
  res.json({ balls: rows });
});

let simTimer = null;
async function emitNextDemoBall() {
  if (!process.env.DATABASE_URL) return;
  const { rows: lastRows } = await pool.query(
    `SELECT seq, innings, over_num, ball_num FROM balls WHERE match_id = 'demo' ORDER BY seq DESC LIMIT 1`
  );
  const prev = lastRows[0] || { seq: 0, innings: 1, over_num: 0, ball_num: 0 };
  const seq = prev.seq + 1;

  const outcomes = [
    { runs_batter: 0, extras: 0, extra_type: null, is_wicket: false },
    { runs_batter: 1, extras: 0, extra_type: null, is_wicket: false },
    { runs_batter: 4, extras: 0, extra_type: null, is_wicket: false },
    { runs_batter: 6, extras: 0, extra_type: null, is_wicket: false },
    { runs_batter: 0, extras: 1, extra_type: "wide", is_wicket: false },
    { runs_batter: 0, extras: 0, extra_type: null, is_wicket: true },
  ];
  const pick = outcomes[seq % outcomes.length];
  const isLegal = !pick.extra_type;
  let over_num = prev.over_num;
  let ball_num = prev.ball_num;

  if (isLegal) {
    ball_num += 1;
    if (ball_num > 6) {
      over_num += 1;
      ball_num = 1;
    }
  }

  const innings = over_num >= 20 ? 1 : prev.innings;
  const { rows } = await pool.query(
    `INSERT INTO balls (match_id, seq, innings, over_num, ball_num, batter, bowler, runs_batter, extras, extra_type, is_wicket, commentary)
     VALUES ('demo', $1, $2, $3, $4, 'Virat K.', 'Pat C.', $5, $6, $7, $8, $9)
     RETURNING *`,
    [
      seq,
      innings,
      over_num,
      ball_num,
      pick.runs_batter,
      pick.extras,
      pick.extra_type,
      pick.is_wicket,
      pick.is_wicket ? "Wicket! Clean breakthrough." : `Ball ${over_num}.${ball_num}: ${pick.runs_batter + pick.extras} run(s).`,
    ]
  );

  broadcast("demo", { type: "ball", seq, ball: rows[0] });
}

app.post("/api/matches/:id/simulate", authMiddleware, requireAdmin, async (req, res) => {
  const { action } = req.body || {};
  if (action === "stop") {
    clearInterval(simTimer);
    simTimer = null;
    return res.json({ status: "stopped" });
  }
  if (!simTimer) {
    simTimer = setInterval(() => emitNextDemoBall().catch(console.error), 3000);
  }
  res.json({ status: "running" });
});

wss.on("connection", async (ws, req) => {
  const url = new URL(req.url, "http://localhost");
  const matchId = url.searchParams.get("matchId") || "demo";
  const since = Number(url.searchParams.get("since") || 0);

  if (!matchClients.has(matchId)) matchClients.set(matchId, new Set());
  matchClients.get(matchId).add(ws);

  if (process.env.DATABASE_URL) {
    const { rows } = await pool.query(
      `SELECT * FROM balls WHERE match_id = $1 AND seq > $2 ORDER BY seq ASC`,
      [matchId, since]
    );
    for (const ball of rows) {
      ws.send(JSON.stringify({ type: "ball", seq: ball.seq, ball }));
    }
  }

  ws.on("close", () => {
    matchClients.get(matchId)?.delete(ws);
  });
});

server.listen(PORT, () => {
  console.log(`Backend running on http://localhost:${PORT}`);
  if (process.env.DATABASE_URL && !simTimer) {
    simTimer = setInterval(() => emitNextDemoBall().catch(console.error), 3000);
  }
});