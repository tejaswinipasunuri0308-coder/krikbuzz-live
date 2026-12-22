require("dotenv").config();
const http = require("http");
const express = require("express");
const cors = require("cors");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { WebSocketServer } = require("ws");
const { Pool } = require("pg");
const {
  moderateChatText,
  generateBallCommentary,
  answerMatchQuestion,
} = require("./ai");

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
const chatRateMap = new Map(); // userId -> timestamps[]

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

function bucketForRuns(runs) {
  if (runs <= 5) return "0-5";
  if (runs <= 10) return "6-10";
  return "11+";
}

function scoreBucket(pred, actual) {
  if (pred === actual) return 10;
  const order = ["0-5", "6-10", "11+"];
  if (Math.abs(order.indexOf(pred) - order.indexOf(actual)) === 1) return 3;
  return 0;
}

async function getMatchStats(matchId) {
  const { rows } = await pool.query(
    `SELECT * FROM balls WHERE match_id = $1 ORDER BY seq ASC`,
    [matchId]
  );
  let runs = 0;
  let wickets = 0;
  let legalBalls = 0;
  const batterRuns = {};
  const bowlerWickets = {};

  for (const b of rows) {
    runs += Number(b.runs_batter || 0) + Number(b.extras || 0);
    if (b.is_wicket) {
      wickets += 1;
      bowlerWickets[b.bowler] = (bowlerWickets[b.bowler] || 0) + 1;
    }
    if (!b.extra_type) legalBalls += 1;
    batterRuns[b.batter] = (batterRuns[b.batter] || 0) + Number(b.runs_batter || 0);
  }

  const completedOvers = Math.floor(legalBalls / 6);
  const remBalls = legalBalls % 6;
  const oversDecimal = legalBalls / 6;
  const runRate = oversDecimal > 0 ? Number((runs / oversDecimal).toFixed(2)) : 0;

  const topBatter = Object.entries(batterRuns).sort((a, b) => b[1] - a[1])[0] || null;
  const topBowler = Object.entries(bowlerWickets).sort((a, b) => b[1] - a[1])[0] || null;

  return {
    match_id: matchId,
    total_balls: rows.length,
    runs,
    wickets,
    legal_balls: legalBalls,
    overs: `${completedOvers}.${remBalls}`,
    run_rate: runRate,
    top_scorer: topBatter ? { batter: topBatter[0], runs: topBatter[1] } : null,
    top_wicket_taker: topBowler ? { bowler: topBowler[0], wickets: topBowler[1] } : null,
  };
}

// Health check
app.get("/api/health", (_req, res) => res.json({ status: "ok" }));

// Auth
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
    const token = jwt.sign(
      { id: user.id, role: user.role, name: user.name },
      JWT_SECRET,
      { expiresIn: "7d" }
    );
    res.status(201).json({ token, user });
  } catch (err) {
    if (err.code === "23505") {
      return res.status(409).json({ error: "Email already exists" });
    }
    res.status(500).json({ error: "Signup failed" });
  }
});

app.post("/api/auth/login", async (req, res) => {
  const { email, password } = req.body || {};
  const { rows } = await pool.query(`SELECT * FROM users WHERE email = $1`, [
    (email || "").toLowerCase(),
  ]);
  const user = rows[0];
  if (!user || !(await bcrypt.compare(password || "", user.password_hash))) {
    return res.status(401).json({ error: "Invalid credentials" });
  }
  const token = jwt.sign(
    { id: user.id, role: user.role, name: user.name },
    JWT_SECRET,
    { expiresIn: "7d" }
  );
  res.json({
    token,
    user: { id: user.id, name: user.name, email: user.email, role: user.role },
  });
});

// Matches & Balls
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

// Predictions & Leaderboard
app.post("/api/matches/:id/predictions", authMiddleware, async (req, res) => {
  const { innings = 1, over, bucket } = req.body || {};
  if (!["0-5", "6-10", "11+"].includes(bucket) || typeof over !== "number") {
    return res.status(400).json({
      error: "Valid innings, over (number), and bucket (0-5, 6-10, 11+) required",
    });
  }

  const { rows: lastBall } = await pool.query(
    `SELECT over_num FROM balls WHERE match_id = $1 AND innings = $2 ORDER BY seq DESC LIMIT 1`,
    [req.params.id, innings]
  );
  const currentOver = lastBall[0]?.over_num ?? 0;
  if (over <= currentOver) {
    return res.status(409).json({ error: "Prediction window locked for this over" });
  }

  try {
    const { rows } = await pool.query(
      `INSERT INTO predictions (match_id, user_id, innings, over_num, bucket)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [req.params.id, req.user.id, innings, over, bucket]
    );
    res.status(201).json({ prediction: rows[0] });
  } catch (err) {
    if (err.code === "23505") {
      return res.status(409).json({ error: "Already predicted for this over" });
    }
    res.status(500).json({ error: "Failed to save prediction" });
  }
});

app.get("/api/matches/:id/leaderboard", async (req, res) => {
  const { rows } = await pool.query(
    `SELECT u.id AS user_id, u.name, COALESCE(SUM(p.points), 0)::int AS points
     FROM users u
     LEFT JOIN predictions p ON p.user_id = u.id AND p.match_id = $1
     GROUP BY u.id, u.name
     ORDER BY points DESC, u.name ASC`,
    [req.params.id]
  );
  res.json({ leaderboard: rows });
});

// Fan Chat (rate limit + AI moderation)
app.post("/api/matches/:id/chat", authMiddleware, async (req, res) => {
  const now = Date.now();
  const prev = (chatRateMap.get(req.user.id) || []).filter((t) => now - t < 10000);
  if (prev.length >= 5) {
    return res.status(429).json({ error: "Rate limit: max 5 messages per 10 seconds" });
  }
  prev.push(now);
  chatRateMap.set(req.user.id, prev);

  const { text } = req.body || {};
  const mod = await moderateChatText(text);
  if (!mod.allowed) {
    return res.status(422).json({
      error: "Message blocked by moderation",
      reason: mod.reason || "abuse",
    });
  }

  const { rows } = await pool.query(
    `INSERT INTO chat_messages (match_id, user_id, user_name, text)
     VALUES ($1, $2, $3, $4)
     RETURNING *`,
    [req.params.id, req.user.id, req.user.name, String(text).trim()]
  );
  broadcast(req.params.id, { type: "chat", message: rows[0] });
  res.status(201).json({ message: rows[0] });
});

// Ask the Match (grounded AI)
app.post("/api/matches/:id/ask", async (req, res) => {
  const { question } = req.body || {};
  if (!question || !String(question).trim()) {
    return res.status(400).json({ error: "question is required" });
  }
  const stats = await getMatchStats(req.params.id);
  const answer = await answerMatchQuestion(String(question).trim(), stats);
  res.json({ answer, stats });
});

// Demo Ball Simulator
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
      pick.is_wicket
        ? "Wicket! Clean breakthrough."
        : `Ball ${over_num}.${ball_num}: ${pick.runs_batter + pick.extras} run(s).`,
    ]
  );

  // Send live ball immediately
  broadcast("demo", { type: "ball", seq, ball: rows[0] });

  // Score predictions when an over finishes
  if (isLegal && ball_num === 6) {
    const { rows: overBalls } = await pool.query(
      `SELECT runs_batter, extras FROM balls WHERE match_id = 'demo' AND innings = $1 AND over_num = $2`,
      [innings, over_num]
    );
    const overRuns = overBalls.reduce(
      (sum, b) => sum + Number(b.runs_batter || 0) + Number(b.extras || 0),
      0
    );
    const actualBucket = bucketForRuns(overRuns);
    const { rows: preds } = await pool.query(
      `SELECT id, bucket FROM predictions WHERE match_id = 'demo' AND innings = $1 AND over_num = $2 AND points IS NULL`,
      [innings, over_num]
    );
    for (const p of preds) {
      const pts = scoreBucket(p.bucket, actualBucket);
      await pool.query(`UPDATE predictions SET points = $1 WHERE id = $2`, [pts, p.id]);
    }
  }

  // Generate AI commentary asynchronously (never blocks live feed)
  generateBallCommentary(rows[0])
    .then(async (commentary) => {
      await pool.query(`UPDATE balls SET commentary = $1 WHERE id = $2`, [
        commentary,
        rows[0].id,
      ]);
      broadcast("demo", { type: "commentary", seq, commentary });
    })
    .catch(() => {});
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

// WebSocket hub with replay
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