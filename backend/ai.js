const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GROQ_API_KEY = process.env.GROQ_API_KEY;

async function callLLM(systemPrompt, userPrompt) {
  if (GROQ_API_KEY) {
    const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${GROQ_API_KEY}`,
      },
      body: JSON.stringify({
        model: "llama-3.1-8b-instant",
        temperature: 0.2,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
      }),
    });
    if (!res.ok) throw new Error(`Groq error ${res.status}`);
    const data = await res.json();
    return data.choices?.[0]?.message?.content?.trim() || "";
  }

  if (GEMINI_API_KEY) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ parts: [{ text: userPrompt }] }],
        generationConfig: { temperature: 0.2 },
      }),
    });
    if (!res.ok) throw new Error(`Gemini error ${res.status}`);
    const data = await res.json();
    return data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || "";
  }

  return null;
}

async function moderateChatText(text) {
  const cleaned = String(text || "").trim();
  if (!cleaned) return { allowed: false, reason: "Empty message" };

  try {
    const verdict = await callLLM(
      'You are a strict chat moderator. Reply with ONLY JSON: {"allowed":true} or {"allowed":false,"reason":"abuse"}',
      `Message: ${cleaned}`
    );
    if (verdict) {
      const parsed = JSON.parse(verdict.replace(/```json|```/g, "").trim());
      if (parsed && typeof parsed.allowed === "boolean") return parsed;
    }
  } catch {
    // Fallback below if no LLM key or malformed JSON
  }

  const blocked = /\b(idiot|stupid|dumb|trash|shut up|kill|hate)\b/i;
  if (blocked.test(cleaned)) return { allowed: false, reason: "Abusive language detected" };
  return { allowed: true };
}

async function generateBallCommentary(ball) {
  const fallback = ball.is_wicket
    ? `Wicket! ${ball.bowler} dismisses ${ball.batter} in over ${ball.over_num}.${ball.ball_num}.`
    : `Over ${ball.over_num}.${ball.ball_num}: ${ball.runs_batter + ball.extras} run(s) (${ball.batter} vs ${ball.bowler}).`;

  try {
    const line = await callLLM(
      "Write ONE crisp cricket commentary line using ONLY the given ball JSON. Never invent stats, scores, or players.",
      JSON.stringify(ball)
    );
    return line || fallback;
  } catch {
    return fallback;
  }
}

async function answerMatchQuestion(question, stats) {
  const fallback = `Current score: ${stats.runs}/${stats.wickets} in ${stats.overs} overs (CRR ${stats.run_rate}).`;
  try {
    const answer = await callLLM(
      'Answer ONLY from the provided JSON stats. Never invent numbers. If the JSON does not contain the answer, say "I cannot answer that from the stored match data."',
      `Stats: ${JSON.stringify(stats)}\nQuestion: ${question}`
    );
    return answer || fallback;
  } catch {
    return fallback;
  }
}

module.exports = { moderateChatText, generateBallCommentary, answerMatchQuestion };