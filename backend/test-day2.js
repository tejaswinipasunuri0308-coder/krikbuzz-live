const WebSocket = require("ws");
const BASE = "http://localhost:4000";

async function req(path, options = {}) {
  const res = await fetch(`${BASE}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function main() {
  console.log("--- 1. Health & Matches ---");
  console.log("Health:", await req("/api/health"));
  const matches = await req("/api/matches");
  console.log("Matches:", matches.status, matches.data.matches?.length, "match(es)");

  console.log("\n--- 2. Login as Test Fan ---");
  const email = `day2_${Date.now()}@test.com`;
  const signup = await req("/api/auth/signup", {
    method: "POST",
    body: JSON.stringify({ name: "Day2 Tester", email, password: "Pass1234" }),
  });
  console.log("Signup:", signup.status, signup.data.user?.role);
  const token = signup.data.token;
  const auth = { Authorization: `Bearer ${token}` };

  console.log("\n--- 3. Balls & Prediction ---");
  const ballsRes = await req("/api/matches/demo/balls?since=0");
  const balls = ballsRes.data.balls || [];
  const lastBall = balls[balls.length - 1];
  const nextOver = (lastBall?.over_num ?? 0) + 2;
  console.log(`Balls so far: ${balls.length}, predicting over ${nextOver}`);

  const pred1 = await req("/api/matches/demo/predictions", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ innings: 1, over: nextOver, bucket: "6-10" }),
  });
  console.log("Prediction #1 (expect 201):", pred1.status);

  const pred2 = await req("/api/matches/demo/predictions", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ innings: 1, over: nextOver, bucket: "11+" }),
  });
  console.log("Duplicate Prediction (expect 409):", pred2.status);

  const lb = await req("/api/matches/demo/leaderboard");
  console.log("Leaderboard:", lb.status, lb.data.leaderboard?.slice(0, 3));

  console.log("\n--- 4. Chat Moderation & Rate Limit ---");
  const badChat = await req("/api/matches/demo/chat", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ text: "you are an idiot" }),
  });
  console.log("Abusive Chat (expect 422):", badChat.status);

  const statuses = [];
  for (let i = 1; i <= 5; i++) {
    const r = await req("/api/matches/demo/chat", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: `Go India! msg ${i}` }),
    });
    statuses.push(r.status);
  }
  console.log("Next 5 rapid chats (last one should be 429):", statuses);

  console.log("\n--- 5. Ask the Match (Grounded AI) ---");
  const ask = await req("/api/matches/demo/ask", {
    method: "POST",
    body: JSON.stringify({ question: "What is the current score and who is the top scorer?" }),
  });
  console.log("Ask status:", ask.status);
  console.log("Answer:", ask.data.answer);

  console.log("\n--- 6. WebSocket Replay (/ws?matchId=demo&since=0) ---");
  await new Promise((resolve) => {
    const ws = new WebSocket("ws://localhost:4000/ws?matchId=demo&since=0");
    let count = 0;
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "ball") count++;
    });
    setTimeout(() => {
      console.log(`Received ${count} ball message(s) via WebSocket replay!`);
      ws.close();
      resolve();
    }, 2000);
  });

  console.log("\n=== DAY 2 TEST FINISHED ===");
}

main().catch(console.error);