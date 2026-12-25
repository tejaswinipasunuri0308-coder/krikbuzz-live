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
  const [activeTab, setActiveTab] = useState("feed"); // feed | predictions | leaderboard | chat | ask
  const [balls, setBalls] = useState([]);
  const [status, setStatus] = useState("connecting");
  const [error, setError] = useState("");

  const [user, setUser] = useState(() => {
    const saved = localStorage.getItem("kb_user");
    return saved ? JSON.parse(saved) : null;
  });
  const [token, setToken] = useState(() => localStorage.getItem("kb_token") || "");
  const [authMode, setAuthMode] = useState("login");
  const [showAuth, setShowAuth] = useState(false);
  const [form, setForm] = useState({ name: "", email: "", password: "" });

  // Predictions & Leaderboard state
  const [bucket, setBucket] = useState("6-10");
  const [predOver, setPredOver] = useState("2");
  const [predMessage, setPredMessage] = useState("");
  const [leaderboard, setLeaderboard] = useState([]);
  const [loadingLb, setLoadingLb] = useState(false);

  // Chat state
  const [messages, setMessages] = useState([]);
  const [chatText, setChatText] = useState("");
  const [chatStatus, setChatStatus] = useState("");
  const [sendingChat, setSendingChat] = useState(false);

  // Ask the Match state
  const [question, setQuestion] = useState("");
  const [answerData, setAnswerData] = useState(null);
  const [asking, setAsking] = useState(false);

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
              const nextOver = Number(msg.ball.over_num || 0) + 2;
              setPredOver((curr) => (curr === "2" ? String(nextOver) : curr));
              return [...prev, msg.ball].sort((a, b) => a.seq - b.seq);
            });
          } else if (msg.type === "commentary") {
            setBalls((prev) =>
              prev.map((x) =>
                x.seq === msg.seq ? { ...x, commentary: msg.commentary } : x
              )
            );
          } else if (msg.type === "chat" && msg.message) {
            setMessages((prev) => [...prev.slice(-49), msg.message]);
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

  async function loadLeaderboard() {
    setLoadingLb(true);
    try {
      const res = await fetch(`${API_URL}/api/matches/${MATCH_ID}/leaderboard`);
      const data = await res.json();
      if (res.ok) setLeaderboard(data.leaderboard || []);
    } catch {
      // keep existing leaderboard
    } finally {
      setLoadingLb(false);
    }
  }

  async function loadChat() {
    try {
      const res = await fetch(`${API_URL}/api/matches/${MATCH_ID}/chat`);
      const data = await res.json();
      if (res.ok && Array.isArray(data.messages)) {
        setMessages(data.messages);
      }
    } catch {
      // ignore if GET chat isn't present
    }
  }

  useEffect(() => {
    if (activeTab === "leaderboard" || activeTab === "predictions") {
      loadLeaderboard();
    }
    if (activeTab === "chat") {
      loadChat();
    }
  }, [activeTab]);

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

  async function submitPrediction(e) {
    e.preventDefault();
    setPredMessage("");
    if (!token) {
      setPredMessage("Please log in first to submit a prediction.");
      setShowAuth(true);
      return;
    }

    try {
      const res = await fetch(`${API_URL}/api/matches/${MATCH_ID}/predictions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          innings: 1,
          over: Number(predOver),
          bucket,
        }),
      });
      const data = await res.json();
      if (res.status === 201) {
        setPredMessage(`Prediction locked for Over ${predOver} (${bucket})!`);
        loadLeaderboard();
      } else {
        setPredMessage(data.error || `Could not save prediction (${res.status}).`);
      }
    } catch {
      setPredMessage("Network error while submitting prediction.");
    }
  }

  async function sendChat(e) {
    e.preventDefault();
    if (!chatText.trim()) return;
    setChatStatus("");
    if (!token) {
      setChatStatus("Log in first to chat with other fans.");
      setShowAuth(true);
      return;
    }

    setSendingChat(true);
    try {
      const res = await fetch(`${API_URL}/api/matches/${MATCH_ID}/chat`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ text: chatText.trim() }),
      });
      const data = await res.json();
      if (res.status === 201) {
        setChatText("");
        if (data.message) {
          setMessages((prev) => [...prev.slice(-49), data.message]);
        }
      } else if (res.status === 422) {
        setChatStatus(`Blocked by moderation (422): ${data.error || "Keep chat respectful."}`);
      } else if (res.status === 429) {
        setChatStatus("Slow down (429): max 5 messages per 10 seconds.");
      } else {
        setChatStatus(data.error || `Chat error (${res.status}).`);
      }
    } catch {
      setChatStatus("Network error sending message.");
    } finally {
      setSendingChat(false);
    }
  }

  async function askMatch(e) {
    e.preventDefault();
    if (!question.trim()) return;
    setAsking(true);
    setAnswerData(null);
    try {
      const res = await fetch(`${API_URL}/api/matches/${MATCH_ID}/ask`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question: question.trim() }),
      });
      const data = await res.json();
      if (!res.ok) {
        setAnswerData({ error: data.error || `Request failed (${res.status})` });
      } else {
        setAnswerData(data);
      }
    } catch {
      setAnswerData({ error: "Network error asking the match." });
    } finally {
      setAsking(false);
    }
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
                {user.name} (Out)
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
            <span>Seq: #{lastSeqRef.current}</span>
          </div>
        </div>

        <nav className="tabs" aria-label="Match sections">
          {[
            ["feed", "Live Feed"],
            ["predictions", "Predict"],
            ["leaderboard", "Board"],
            ["chat", "Chat"],
            ["ask", "Ask AI"],
          ].map(([id, label]) => (
            <button
              key={id}
              className={`tab-btn ${activeTab === id ? "active" : ""}`}
              onClick={() => setActiveTab(id)}
            >
              {label}
            </button>
          ))}
        </nav>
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
          <form onSubmit={handleAuth} className="stack-form">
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

      {activeTab === "feed" && (
        <main className="card">
          <h2>Ball-by-Ball Feed</h2>
          {balls.length === 0 ? (
            <p className="muted">Waiting for live balls...</p>
          ) : (
            <ul className="ball-list">
              {recentBalls.map((b) => (
                <li key={b.seq} className="ball-item">
                  <span
                    className={`badge ${
                      b.is_wicket ? "wicket" : b.runs_batter >= 4 ? "boundary" : ""
                    }`}
                  >
                    {ballBadge(b)}
                  </span>
                  <div className="ball-body">
                    <div className="ball-meta">
                      <strong>
                        {b.over_num}.{b.ball_num}
                      </strong>{" "}
                      · Seq #{b.seq} · {b.batter} vs {b.bowler}
                    </div>
                    <p className="commentary">
                      {b.commentary || "Generating commentary..."}
                    </p>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </main>
      )}

      {activeTab === "predictions" && (
        <section className="card">
          <h2>Over Runs Prediction</h2>
          <p className="muted">
            Pick a bucket before the over starts (10 pts exact, 3 pts adjacent).
          </p>
          <form onSubmit={submitPrediction} className="stack-form">
            <label className="field-label">
              Over number
              <input
                type="number"
                min="1"
                value={predOver}
                onChange={(e) => setPredOver(e.target.value)}
                required
              />
            </label>
            <div className="bucket-row">
              {["0-5", "6-10", "11+"].map((b) => (
                <button
                  type="button"
                  key={b}
                  className={`btn-ghost ${bucket === b ? "selected-bucket" : ""}`}
                  onClick={() => setBucket(b)}
                >
                  {b}
                </button>
              ))}
            </div>
            <button className="btn-primary" type="submit">
              Lock Prediction
            </button>
          </form>
          {predMessage && <p className="status-note">{predMessage}</p>}
        </section>
      )}

      {activeTab === "leaderboard" && (
        <section className="card">
          <div className="card-header">
            <h2>Fan Leaderboard</h2>
            <button className="btn-ghost" onClick={loadLeaderboard}>
              Refresh
            </button>
          </div>
          {loadingLb ? (
            <p className="muted">Loading leaderboard...</p>
          ) : leaderboard.length === 0 ? (
            <p className="muted">No points recorded yet.</p>
          ) : (
            <ol className="lb-list">
              {leaderboard.map((row, idx) => (
                <li key={row.user_id || idx} className="lb-item">
                  <span>
                    #{idx + 1} <strong>{row.name}</strong>
                  </span>
                  <span>{row.points} pts</span>
                </li>
              ))}
            </ol>
          )}
        </section>
      )}

      {activeTab === "chat" && (
        <section className="card">
          <h2>Fan Chat</h2>
          <p className="muted">Moderated live chat · 5 msgs / 10s limit.</p>
          <ul className="chat-list">
            {messages.length === 0 ? (
              <li className="muted">No messages yet. Say something!</li>
            ) : (
              messages.map((m, i) => (
                <li key={m.id || i} className="chat-item">
                  <strong>{m.user_name || m.name || "Fan"}:</strong> {m.text}
                </li>
              ))
            )}
          </ul>
          <form onSubmit={sendChat} className="inline-form">
            <input
              type="text"
              placeholder="Cheer for the match..."
              value={chatText}
              onChange={(e) => setChatText(e.target.value)}
            />
            <button className="btn-primary" type="submit" disabled={sendingChat}>
              {sendingChat ? "Sending..." : "Send"}
            </button>
          </form>
          {chatStatus && <p className="status-note">{chatStatus}</p>}
        </section>
      )}

      {activeTab === "ask" && (
        <section className="card">
          <h2>Ask the Match (Grounded AI)</h2>
          <p className="muted">
            Answers are computed from real match stats in PostgreSQL.
          </p>
          <form onSubmit={askMatch} className="inline-form">
            <input
              type="text"
              placeholder="e.g., What is the current score and run rate?"
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
            />
            <button className="btn-primary" type="submit" disabled={asking}>
              {asking ? "Asking..." : "Ask"}
            </button>
          </form>
          {answerData && (
            <div className="answer-box">
              {answerData.error ? (
                <p className="error-text">{answerData.error}</p>
              ) : (
                <>
                  <p>{answerData.answer}</p>
                  {answerData.stats && (
                    <pre className="stats-json">
                      {JSON.stringify(answerData.stats, null, 2)}
                    </pre>
                  )}
                </>
              )}
            </div>
          )}
        </section>
      )}
    </div>
  );
}