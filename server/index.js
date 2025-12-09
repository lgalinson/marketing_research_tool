import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import dotenv from "dotenv";
import axios from "axios";
import OpenAI from "openai";
import open from "open";
import fs from "fs";

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

app.use(express.json());
app.use(express.static(path.join(__dirname, "..", "public")));

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
if (!ADMIN_PASSWORD || ADMIN_PASSWORD === "change-me") {
  console.warn("Set a strong ADMIN_PASSWORD in .env");
}

/* -------------------------
   Simple JSONL logger
------------------------- */

const LOG_DIR = path.join(__dirname, "..", "logs");

function logEvent(type, payload = {}) {
  try {
    if (!fs.existsSync(LOG_DIR)) {
      fs.mkdirSync(LOG_DIR, { recursive: true });
    }
    const date = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
    const file = path.join(LOG_DIR, `events-${date}.jsonl`);

    const record = {
      ts: new Date().toISOString(),
      type,
      ...payload
    };

    fs.appendFile(file, JSON.stringify(record) + "\n", (err) => {
      if (err) console.error("Log write error:", err.message);
    });
  } catch (err) {
    console.error("Log error:", err.message);
  }
}

function logAdmin(type, payload = {}) {
  try {
    if (!fs.existsSync(LOG_DIR)) {
      fs.mkdirSync(LOG_DIR, { recursive: true });
    }
    const date = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
    const file = path.join(LOG_DIR, `admin-${date}.jsonl`);

    const record = {
      ts: new Date().toISOString(),
      type,
      ...payload
    };

    fs.appendFile(file, JSON.stringify(record) + "\n", (err) => {
      if (err) console.error("Admin log write error:", err.message);
    });
  } catch (err) {
    console.error("Admin log error:", err.message);
  }
}

/* -------------------------
   In-memory runtime config
------------------------- */
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, Number(n)));

const aiConfig = {
  // BASIC AI
  aiTopCount: clamp(process.env.AI_TOP_COUNT || 5, 1, 12),
  aiTone: "neutral",
  aiSummarySentences: clamp(process.env.AI_SUMMARY_SENTENCES || 2, 1, 7),
  aiOverviewEnabled: true,

  // AI controls
  aiModel: process.env.AI_MODEL || "gpt-4o-mini",
  aiTemperature: Number.isFinite(Number(process.env.AI_TEMPERATURE))
    ? clamp(process.env.AI_TEMPERATURE, 0, 1)
    : 0.4,
  overviewStyle: "paragraph", // "paragraph" | "bulleted"
  includePrices: false,
  prosCons: false,

  // Custom AI override
  aiCustomInstructions: "",

  // Google controls
  googleSafe: "active",       // "off" | "active"
  googleCountry: "",          // gl (e.g., "us", "gb", "se")
  googleLanguage: "lang_en",  // lr (e.g., "lang_en")
  googleHL: "en",             // hl
  googleDateRestrict: "",     // "", "d7", "m1", "y1"
  googleNum: 10,              // 1..10
  googleSortByDate: false,
  dedupeDomains: true
};

function requireAdmin(req, res, next) {
  const auth = req.headers.authorization || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!ADMIN_PASSWORD) return res.status(500).json({ error: "ADMIN_PASSWORD not configured." });
  if (token !== ADMIN_PASSWORD) return res.status(401).json({ error: "Unauthorized" });
  next();
}

/* ------------------ GOOGLE SEARCH ------------------ */
app.get("/api/search", async (req, res) => {
  const q = (req.query.q || "").trim();
  let start = Number(req.query.start || 1);

  try {
    if (!q) {
      return res.json({ items: [], searchInformation: {}, nextStart: null });
    }

    if (!Number.isFinite(start) || start < 1) start = 1;
    if (start > 100) start = 100;

    const params = {
      key: process.env.GOOGLE_API_KEY,
      cx: process.env.GOOGLE_CSE_ID,
      q,
      start,
      num: clamp(aiConfig.googleNum, 1, 10),
      safe: aiConfig.googleSafe,
      gl: aiConfig.googleCountry || undefined,
      lr: aiConfig.googleLanguage || undefined,
      hl: aiConfig.googleHL || undefined,
      dateRestrict: aiConfig.googleDateRestrict || undefined,
      sort: aiConfig.googleSortByDate ? "date" : undefined
    };

    const { data } = await axios.get("https://www.googleapis.com/customsearch/v1", {
      params,
      timeout: 12000
    });

    const rawItems = (data.items || []).map(it => ({
      title: it.title,
      link: it.link,
      snippet: it.snippet,
      displayLink: it.displayLink
    }));

    const items = aiConfig.dedupeDomains
      ? Array.from(new Map(rawItems.map(it => [it.displayLink, it])).values())
      : rawItems;

    logEvent("search", {
      query: q,
      start,
      ip: req.ip,
      googleConfig: {
        num: params.num,
        safe: params.safe,
        gl: params.gl,
        lr: params.lr,
        hl: params.hl,
        dateRestrict: params.dateRestrict,
        sort: params.sort,
        dedupeDomains: aiConfig.dedupeDomains
      },
      resultsCount: items.length,
      searchInfo: data.searchInformation || null
    });

    res.json({
      items,
      searchInformation: data.searchInformation || {},
      nextStart: data.queries?.nextPage?.[0]?.startIndex || null
    });
  } catch (err) {
    const status = err.response?.status || 500;
    const details = err.response?.data?.error?.message || err.message;
    console.error("Google Search API error:", status, details);

    logEvent("error-search", {
      query: q,
      start,
      status,
      details
    });

    res.status(500).json({ error: "Search failed", status, details });
  }
});

/* ------------------ CONFIG ENDPOINTS ------------------ */
app.get("/api/config", (_req, res) => {
  res.json(aiConfig);
});

app.post("/api/config/verify", requireAdmin, (req, res) => {
  logAdmin("config-verify", {
    ip: req.ip
  });
  res.json({ ok: true });
});

app.put("/api/config", requireAdmin, (req, res) => {
  try {
    const {
      aiTopCount, aiTone, aiSummarySentences,
      aiModel, aiTemperature, overviewStyle, includePrices, prosCons,
      aiCustomInstructions, aiOverviewEnabled,
      googleSafe, googleCountry, googleLanguage, googleHL, googleDateRestrict,
      googleNum, googleSortByDate, dedupeDomains
    } = req.body || {};

    if (aiTopCount !== undefined) {
      const n = clamp(aiTopCount, 1, 12);
      aiConfig.aiTopCount = n;
    }

    if (typeof aiTone === "string") {
      aiConfig.aiTone = aiTone.trim().slice(0, 60) || aiConfig.aiTone;
    }

    if (aiSummarySentences !== undefined) {
      const s = clamp(aiSummarySentences, 1, 7);
      aiConfig.aiSummarySentences = s;
    }

    if (typeof aiModel === "string" && aiModel.trim()) aiConfig.aiModel = aiModel.trim();
    if (aiTemperature !== undefined) aiConfig.aiTemperature = clamp(aiTemperature, 0, 1);

    if (overviewStyle === "paragraph" || overviewStyle === "bulleted") aiConfig.overviewStyle = overviewStyle;
    if (includePrices !== undefined) aiConfig.includePrices = !!includePrices;
    if (prosCons !== undefined) aiConfig.prosCons = !!prosCons;

    if (aiOverviewEnabled !== undefined) {
      aiConfig.aiOverviewEnabled = !!aiOverviewEnabled;
    }

    if (typeof aiCustomInstructions === "string") {
      aiConfig.aiCustomInstructions = aiCustomInstructions.trim().slice(0, 4000);
    }

    if (googleSafe === "off" || googleSafe === "active") aiConfig.googleSafe = googleSafe;
    if (typeof googleCountry === "string") aiConfig.googleCountry = googleCountry.trim().toLowerCase();
    if (typeof googleLanguage === "string") aiConfig.googleLanguage = googleLanguage.trim();
    if (typeof googleHL === "string") aiConfig.googleHL = googleHL.trim();
    if (["", "d7", "m1", "y1"].includes(googleDateRestrict)) aiConfig.googleDateRestrict = googleDateRestrict;

    if (googleNum !== undefined) aiConfig.googleNum = clamp(googleNum, 1, 10);
    if (googleSortByDate !== undefined) aiConfig.googleSortByDate = !!googleSortByDate;
    if (dedupeDomains !== undefined) aiConfig.dedupeDomains = !!dedupeDomains;

    logAdmin("config-update", {
      ip: req.ip,
      config: { ...aiConfig }
    });

    res.json({ ok: true, ...aiConfig });
  } catch (err) {
    console.error("Config update error:", err.message);

    logAdmin("error-config-update", {
      ip: req.ip,
      message: err.message
    });

    res.status(500).json({ error: "Config update failed." });
  }
});

/* ------------------ CONFIG PRESETS FROM LOGS ------------------ */

function sortObjectDeep(value) {
  if (Array.isArray(value)) {
    return value.map(sortObjectDeep);
  } else if (value && typeof value === "object") {
    const out = {};
    Object.keys(value).sort().forEach((k) => {
      out[k] = sortObjectDeep(value[k]);
    });
    return out;
  }
  return value;
}

app.get("/api/config-presets", requireAdmin, (req, res) => {
  try {
    if (!fs.existsSync(LOG_DIR)) {
      return res.json({ presets: [] });
    }

    // Look at admin logs where config-update events are written
    const files = fs
      .readdirSync(LOG_DIR)
      .filter((f) => f.startsWith("admin-") && f.endsWith(".jsonl"));

    const map = new Map(); // key -> { config, firstUsed, lastUsed, count }

    for (const file of files) {
      const fullPath = path.join(LOG_DIR, file);
      const content = fs.readFileSync(fullPath, "utf8");
      const lines = content.split("\n");
      for (const line of lines) {
        if (!line.trim()) continue;
        let rec;
        try {
          rec = JSON.parse(line);
        } catch {
          continue;
        }
        if (rec.type !== "config-update" || !rec.config) continue;

        const ts = rec.ts || new Date().toISOString();
        const sortedCfg = sortObjectDeep(rec.config);
        const key = JSON.stringify(sortedCfg);

        if (!map.has(key)) {
          map.set(key, {
            config: sortedCfg,
            firstUsed: ts,
            lastUsed: ts,
            count: 1
          });
        } else {
          const slot = map.get(key);
          slot.count += 1;
          if (ts < slot.firstUsed) slot.firstUsed = ts;
          if (ts > slot.lastUsed) slot.lastUsed = ts;
        }
      }
    }

    const presets = Array.from(map.values())
      .sort((a, b) => (a.lastUsed < b.lastUsed ? 1 : -1))
      .slice(0, 50)
      .map((p, idx) => ({
        id: idx,
        config: p.config,
        firstUsed: p.firstUsed,
        lastUsed: p.lastUsed,
        count: p.count
      }));

    res.json({ presets });
  } catch (err) {
    console.error("Preset build error:", err.message);
    res.status(500).json({ error: "Failed to load presets." });
  }
});

/* ------------------ AI TOP LIST ------------------ */
app.post("/api/ai-toplist", async (req, res) => {
  const { query } = req.body || {};
  const q = String(query || "").trim();

  try {
    if (!q) return res.status(400).json({ error: "Missing query" });

    const {
      aiTopCount, aiTone, aiSummarySentences,
      aiModel, aiTemperature, overviewStyle, includePrices, prosCons,
      aiCustomInstructions, aiOverviewEnabled
    } = aiConfig;

    const styleClause =
      overviewStyle === "bulleted"
        ? "Use a compact bullet-style summary separated by line breaks (no markdown)."
        : "Use a compact paragraph summary.";

    const extrasClause = `
If possible, also include a "notes" object:
{
  "pricing": ${includePrices ? `"Very rough price guidance if broadly known (no guarantees)."` : "null"},
  "prosCons": ${prosCons ? `[
      {"item": "Name (Brand)", "pros": ["short, evidence-leaning"], "cons": ["short, evidence-leaning"]}
  ]` : "null"}
}
If you don't have info, set fields to null.`.trim();

    const customBlock = aiCustomInstructions && aiCustomInstructions.trim().length
      ? `
PRIORITY OVERRIDE:
The researcher has provided explicit instructions. You MUST follow these even if they conflict with any other guidelines in this prompt (tone, style, sentence limits, extras, etc.).
Instructions:
"""${aiCustomInstructions.trim()}"""
`.trim()
      : "";

    const system = `
You are an expert product researcher.
${customBlock ? customBlock + "\n\n" : ""}Task: Given a user query, respond in STRICT JSON with this shape:
{
  "summary": "<Up to ${aiSummarySentences} sentence(s) in a ${aiTone} tone. ${styleClause}>",
  "items": [
    {
      "name": "Product 1 (Brand)",
      "desc": "A short 1–2 sentence description highlighting what it's best for."
    },
    {
      "name": "Product 2 (Brand)",
      "desc": "Another short 1–2 sentence description."
    }
  ],
  "notes": {
    "pricing": string|null,
    "prosCons": [{"item": string, "pros": string[], "cons": string[]}]|null
  }
}

Rules:
- If the PRIORITY OVERRIDE instructions are present above, follow them FIRST.
- Otherwise, keep the overview to a maximum of ${aiSummarySentences} sentence(s).
- Return up to ${aiTopCount} products/services if possible (cap 12).
- "items" must be an array of objects with exactly "name" and "desc".
- No markdown, no extra fields, no numbering inside "name".
- Be concise, practical, and as up-to-date as your training cutoff allows.
${extrasClause}
`.trim();

    const completion = await openai.chat.completions.create({
      model: aiModel,
      messages: [
        { role: "system", content: system },
        { role: "user", content: `User query: "${q}"` }
      ],
      temperature: aiTemperature
    });

    let data;
    try {
      data = JSON.parse(completion.choices?.[0]?.message?.content || "{}");
    } catch {
      data = { summary: "", items: [], notes: null };
    }

    const cleanedItems = Array.isArray(data.items)
      ? data.items
          .slice(0, aiTopCount)
          .map((item) => {
            // Support both the new {name, desc} shape and legacy string items
            if (item && typeof item === "object") {
              const name = String(item.name || "")
                .replace(/^\s*[\d①-⑳]+\s*[\).:-]?\s*/i, "")
                .trim();
              const desc = String(item.desc || "").trim();
              if (!name) return null;
              return { name, desc };
            } else {
              const name = String(item || "")
                .replace(/^\s*[\d①-⑳]+\s*[\).:-]?\s*/i, "")
                .trim();
              if (!name) return null;
              return { name, desc: "" };
            }
          })
          .filter(Boolean)
      : [];

    const payload = {
      summary: (data.summary || "").trim(),
      items: cleanedItems,
      notes: data.notes || null
    };

    logEvent("ai-toplist", {
      query: q,
      ip: req.ip,
      aiConfigSnapshot: {
        aiTopCount,
        aiTone,
        aiSummarySentences,
        aiModel,
        aiTemperature,
        overviewStyle,
        includePrices,
        prosCons,
        aiOverviewEnabled,
        aiCustomInstructions: aiCustomInstructions || null
      },
      result: {
        summary: payload.summary,
        items: payload.items,
        notes: payload.notes
      }
    });

    res.json(payload);
  } catch (err) {
    const status = err.response?.status || 500;
    const details = err.response?.data || err.message;
    console.error("AI Top List error:", status, details);

    logEvent("error-ai-toplist", {
      query: q,
      status,
      details
    });

    res.status(500).json({ error: "AI toplist failed", status, details });
  }
});

/* ------------------ CLICK LOGGING (time-on-page) ------------------ */

app.post("/api/log-click", (req, res) => {
  try {
    const { url, title, query, timeOnPageMs } = req.body || {};
    const n = Number(timeOnPageMs);
    const ms = Number.isFinite(n) && n >= 0 ? Math.round(n) : null;

    logEvent("click", {
      ip: req.ip,
      url: url || null,
      title: title || null,
      query: query || null,
      timeOnPageMs: ms,
      timeOnPageSec: ms !== null ? Math.round(ms / 1000) : null
    });

    res.json({ ok: true });
  } catch (err) {
    console.error("Click log error:", err.message);
    res.status(500).json({ error: "Failed to log click" });
  }
});

app.listen(PORT, async () => {
  const url = `http://localhost:${PORT}`;
  console.log(`Server running on ${url}`);
  try {
    await open(url);
  } catch {
    console.log("Could not open browser automatically.");
  }
});