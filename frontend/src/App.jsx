import { useEffect, useRef, useState } from "react";
import "./App.css";

const API_URL = import.meta.env.VITE_API_URL || "http://localhost:4000";
const WS_URL = import.meta.env.VITE_WS_URL || "ws://localhost:4000/ws";
const MATCH_ID = "demo";

function computeScore(balls) {
  let runs = 0;
  let wickets = 0;
  let legalBalls = 0;

  for (const b of balls) {
    runs += Number(b.runs_batter || 0) + Number(b.extras || 0);
    if (b.is_wicket) wickets += 1;
    if (!b.extra_type) legalBalls += 1;
  }

  const oversCompleted = Math.floor(legalBalls / 6);
  const rem = legalBalls % 6;
  const oversDecimal = legalBalls / 6;
  const runRate = oversDecimal > 0 ? (runs / oversDecimal).toFixed(2) : "0.00";
  return { runs, wickets, overs: `${oversCompleted}.${rem}`, runRate };
}

function ballBadge(b) {
  if (b.is_wicket) return "W";
  if (b.extra_type === "wide") return `${b.extras}wd`;
  if (b.extra_type === "noball") return `${b.extras}nb`;
  return String(b.runs_batter ?? 0);
}

export default function App() {
  const [balls, setBalls] = useState([]);
  const [status, setStatus] = useState("connecting"); // connecting | live | reconnecting
  const [error, setError] = useState("");
  const [user, setUser] = useState(() => {
    const saved = localStorage.getItem("kb_user");
    return saved ? JSON.parse(saved) : null;
  });
  const [token, setToken] = useState(() => localStorage.getItem("kb_token") || "");
  const [authMode, setAuthMode] = useState("login");
  const [showAuth, setShowAuth] = useState(false);
  const [form, setForm] = useState({ name: "", email: "", password: "" });

  const lastSeqRef = useRef(0);
  const wsRef = useRef(null);
  const retryRef = useRef(null);

  useEffect(() => {
    let closedByUser = false;

    function connect() {
      setStatus(lastSeqRef.current > 0 ? "reconnecting" : "connecting");
      const ws = new WebSocket(
        `${WS_URL}?matchId=${MATCH_ID}&since=${lastSeqRef.current}`
      );
      wsRef.current = ws;

      ws.onopen = () => {
        setStatus("live");
        setError("");
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          if (msg.type === "ball" && msg.ball) {
            setBalls((prev) => {
              if (prev.some((x) => x.seq === msg.ball.seq)) return prev;
              lastSeqRef.current = Math.max(lastSeqRef.current, msg.ball.seq);
              return [...prev, msg.ball].sort((a, b) => a.seq - b.seq);
            });
          } else if (msg.type === "commentary") {
            setBalls((prev) =>
              prev.map((x) =>
                x.seq === msg.seq ? { ...x, commentary: msg.commentary } : x
              )
            );
          }
        } catch {
          // ignore malformed messages
        }
      };

      ws.onerror = () => {
        setError("Live connection interrupted. Retrying...");
      };

      ws.onclose = () => {
        if (closedByUser) return;
        setStatus("reconnecting");
        retryRef.current = setTimeout(connect, 2000);
      };
    }

    connect();

    return () => {
      closedByUser = true;
      clearTimeout(retryRef.current);
      wsRef.current?.close();
    };
  }, []);

  async function handleAuth(e) {
    e.preventDefault();
    setError("");
    const endpoint = authMode === "signup" ? "/api/auth/signup" : "/api/auth/login";
    try {
      const res = await fetch(`${API_URL}${endpoint}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(form),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Auth failed");
      setToken(data.token);
      setUser(data.user);
      localStorage.setItem("kb_token", data.token);
      localStorage.setItem("kb_user", JSON.stringify(data.user));
      setShowAuth(false);
    } catch (err) {
      setError(err.message);
    }
  }

  function logout() {
    setToken("");
    setUser(null);
    localStorage.removeItem("kb_token");
    localStorage.removeItem("kb_user");
  }

  const score = computeScore(balls);
  const recentBalls = [...balls].reverse().slice(0, 30);

  return (
    <div className="app-shell">
      <header className="scoreboard">
        <div className="top-row">
          <div>
            <h1>Krikbuzz Live</h1>
            <p className="subtitle">IND vs AUS · Match ID: {MATCH_ID}</p>
          </div>
          <div className="right-controls">
            <span className={`pill ${status}`} aria-live="polite">
              {status === "live"
                ? "LIVE"
                : status === "reconnecting"
                ? "RECONNECTING..."
                : "CONNECTING..."}
            </span>
            {user ? (
              <button className="btn-ghost" onClick={logout}>
                {user.name} (Log out)
              </button>
            ) : (
              <button className="btn-ghost" onClick={() => setShowAuth(true)}>
                Log in
              </button>
            )}
          </div>
        </div>

        <div className="score-row">
          <div className="big-score">
            {score.runs}/{score.wickets}
          </div>
          <div className="score-meta">
            <span>Overs: {score.overs}</span>
            <span>CRR: {score.runRate}</span>
            <span>Last Seq: #{lastSeqRef.current}</span>
          </div>
        </div>
      </header>

      {error && (
        <div className="error-banner" role="alert">
          {error}
        </div>
      )}

      {showAuth && (
        <section className="card">
          <div className="card-header">
            <h2>{authMode === "signup" ? "Create Fan Account" : "Log In"}</h2>
            <button className="btn-ghost" onClick={() => setShowAuth(false)}>
              Close
            </button>
          </div>
          <form onSubmit={handleAuth} className="auth-form">
            {authMode === "signup" && (
              <input
                type="text"
                placeholder="Your name"
                required
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
              />
            )}
            <input
              type="email"
              placeholder="Email"
              required
              value={form.email}
              onChange={(e) => setForm({ ...form, email: e.target.value })}
            />
            <input
              type="password"
              placeholder="Password"
              required
              value={form.password}
              onChange={(e) => setForm({ ...form, password: e.target.value })}
            />
            <button className="btn-primary" type="submit">
              {authMode === "signup" ? "Sign Up" : "Log In"}
            </button>
          </form>
          <button
            className="link-btn"
            onClick={() => setAuthMode(authMode === "signup" ? "login" : "signup")}
          >
            {authMode === "signup"
              ? "Already have an account? Log in"
              : "New fan? Create an account"}
          </button>
        </section>
      )}

      <main className="card">
        <h2>Ball-by-Ball Feed</h2>
        {balls.length === 0 ? (
          <p className="muted">Waiting for live balls...</p>
        ) : (
          <ul className="ball-list">
            {recentBalls.map((b) => (
              <li key={b.seq} className="ball-item">
                <span className={`badge ${b.is_wicket ? "wicket" : b.runs_batter >= 4 ? "boundary" : ""}`}>
                  {ballBadge(b)}
                </span>
                <div className="ball-body">
                  <div className="ball-meta">
                    <strong>
                      {b.over_num}.{b.ball_num}
                    </strong>{" "}
                    · Seq #{b.seq} · {b.batter} vs {b.bowler}
                  </div>
                  <p className="commentary">{b.commentary || "Generating commentary..."}</p>
                </div>
              </li>
            ))}
          </ul>
        )}
      </main>
    </div>
  );
}