"""Morning brief: reads Google News for each topic in news-topics.txt,
asks Gemini (free tier, no search grounding needed) to pick the 3 items
that matter most, and writes news.json for the app to show."""
import json, os, re, sys, time, urllib.error, urllib.parse, urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timezone

KEY = os.environ.get("GEMINI_API_KEY", "").strip().strip('"').strip("'").strip()
if not KEY:
    sys.exit("GEMINI_API_KEY secret is missing")
UA = {"User-Agent": "Mozilla/5.0 (daily-manager morning brief)"}

def get(url, data=None, headers=None):
    req = urllib.request.Request(url, data=data, headers={**UA, **(headers or {})})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return r.read()
    except urllib.error.HTTPError as e:  # show Google's reason (never the key) in the log
        body = e.read().decode("utf-8", "ignore")[:400]
        print("HTTP", e.code, "from", url.split("?")[0], "-", body.replace(KEY, "***") if KEY else body)
        raise

BRIEF_COUNT = 8   # how many news items the main brief shows
CLAUDE_COUNT = 5  # how many Claude feature items

topics = [l.strip() for l in open("news-topics.txt", encoding="utf-8") if l.strip() and not l.startswith("#")]
items, seen = [], set()
for t in topics:
    time.sleep(2)  # Google News answers 429 if asked too fast
    q = urllib.parse.quote(t + " when:3d")
    try:
        root = ET.fromstring(get(f"https://news.google.com/rss/search?q={q}&hl=en-AE&gl=AE&ceid=AE:en"))
    except Exception as e:
        print("skip topic", t, e); continue
    for it in root.iter("item"):
        title = (it.findtext("title") or "").strip()
        key = re.sub(r"\W+", "", title.lower())[:60]
        if not title or key in seen: continue
        seen.add(key)
        items.append({"n": len(items), "topic": t, "title": title,
                      "source": (it.findtext("source") or "").strip(),
                      "date": (it.findtext("pubDate") or "")[:16],
                      "link": it.findtext("link") or ""})
        if sum(1 for x in items if x["topic"] == t) >= 12: break
print(len(items), "headlines from", len(topics), "topics")
if not items:
    sys.exit("no headlines found")

# pick free models the same way the app does; keep a few spares in case one is overloaded (HTTP 503)
models = json.loads(get("https://generativelanguage.googleapis.com/v1beta/models?pageSize=200&key=" + KEY))["models"]
names = [m["name"].split("/")[-1] for m in models if "generateContent" in m.get("supportedGenerationMethods", [])]
ok = [n for n in names if n.startswith("gemini-") and "flash" in n and not re.search(r"image|tts|live|audio|thinking|exp|vision|embedding", n)]
stable = [n for n in ok if "preview" not in n]
MODELS = []
for n in (["gemini-flash-lite-latest", "gemini-flash-latest"] + sorted([n for n in stable if "lite" in n], reverse=True)
          + sorted([n for n in stable if "lite" not in n], reverse=True) + sorted(ok, reverse=True)):
    if n in ok and n not in MODELS: MODELS.append(n)
if not MODELS:
    sys.exit("no Gemini flash model available")
print("models", MODELS[:4])

def gemini(body, rounds=4):
    """Return Gemini's reply text. Busy (429/503) or empty answers move on to the next model;
    after a full round of models, wait longer and try again (Gemini spikes usually pass in minutes)."""
    last = None
    for r in range(rounds):
        for m in MODELS[:4]:
            try:
                out = json.loads(get(f"https://generativelanguage.googleapis.com/v1beta/models/{m}:generateContent?key={KEY}",
                                     data=body, headers={"Content-Type": "application/json"}))
                text = "".join(p.get("text", "") for p in out["candidates"][0]["content"]["parts"])
                if text.strip(): return text
                last = ValueError("empty reply")
            except Exception as e:
                last = e
            print("gemini", m, "failed (round", r + 1, "):", last); time.sleep(5)
        time.sleep(min(60 * 2 ** r, 300))  # 1, 2, 4 min between rounds
    raise RuntimeError(f"Gemini failed: {last}")

prompt = f"""Mohamad is Business Development Manager at The Gardenian For Garden Services, a landscaping company in Abu Dhabi
(softscape, hardscape, irrigation, swimming pools, indoor plants, maintenance contracts). He wants to win more projects and
later start his own business.
Here are today's news headlines (JSON): {json.dumps([{k: x[k] for k in ('n','title','source','date')} for x in items], ensure_ascii=False)}

Pick the {BRIEF_COUNT} headlines that matter most for his work and sales (new projects to bid on, market changes, useful tools).
Prefer UAE news, and cover different topics instead of the same story twice. Return ONLY JSON:
{{"picks":[{{"n":number,
  "en":{{"title":"short clear title","summary":"2 short sentences of what happened, based only on the headline","why":"1 sentence: why it matters for Mohamad / The Gardenian"}},
  "ar":{{"title":"...","summary":"...","why":"..."}} }}]}}
The "ar" texts are the same content in clear Modern Standard Arabic. Do not invent facts that are not in the headline."""
body = json.dumps({"contents": [{"parts": [{"text": prompt}]}],
                   "generationConfig": {"temperature": 0.2, "responseMimeType": "application/json"}}).encode()
def parse_json(text):
    """Gemini sometimes wraps the JSON or leaves small mistakes; try a few clean-ups before giving up."""
    m = re.search(r"\{[\s\S]*\}", text)
    if not m: raise ValueError("no JSON in reply")
    raw = m.group(0)
    for fix in (lambda t: t, lambda t: re.sub(r",\s*([}\]])", r"\1", t)):
        try: return json.loads(fix(raw))
        except json.JSONDecodeError: pass
    return json.loads(raw)  # raise the real error

picks = None
for attempt in range(3):  # a broken JSON answer gets a fresh try
    try:
        picks = parse_json(gemini(body))["picks"][:BRIEF_COUNT]
        break
    except RuntimeError:
        raise
    except Exception as e:
        print("bad JSON from Gemini (attempt", attempt + 1, "):", e)
if picks is None:
    sys.exit("Gemini failed")

result = {"date": datetime.now(timezone.utc).astimezone().strftime("%Y-%m-%d"),
          "generated": datetime.now(timezone.utc).isoformat(timespec="minutes"),
          "topics": topics, "items": []}
for p in picks:
    src = items[int(p["n"])] if 0 <= int(p["n"]) < len(items) else {}
    result["items"].append({"en": p.get("en", {}), "ar": p.get("ar", {}),
                            "source": src.get("source", ""), "link": src.get("link", ""), "date": src.get("date", "")})
# ---------- Claude news channel: new Claude / Anthropic features, explained for Mohamad ----------
def claude_news():
    qs = ["Anthropic Claude new feature", "Anthropic announces Claude", "Claude AI update"]
    heads, seen2 = [], set()
    for t in qs:
        time.sleep(2)
        try:
            root = ET.fromstring(get("https://news.google.com/rss/search?q=" + urllib.parse.quote(t + " when:7d") + "&hl=en-US&gl=US&ceid=US:en"))
        except Exception as e:
            print("skip claude query", t, e); continue
        for it in root.iter("item"):
            title = (it.findtext("title") or "").strip()
            key = re.sub(r"\W+", "", title.lower())[:60]
            if not title or key in seen2: continue
            seen2.add(key)
            heads.append({"n": len(heads), "title": title, "source": (it.findtext("source") or "").strip(),
                          "date": (it.findtext("pubDate") or "")[:16], "link": it.findtext("link") or ""})
            if len(heads) >= 40: break
    print(len(heads), "Claude headlines")
    if not heads: return []
    p2 = f"""Mohamad uses Claude (the AI assistant by Anthropic) every day for his landscaping sales work in Abu Dhabi
(quotations, BOQs, reports, emails, small apps). He wants to hear about NEW Claude features and changes as soon as they come out.
Headlines from the last 7 days (JSON): {json.dumps([{k: x[k] for k in ('n','title','source','date')} for x in heads], ensure_ascii=False)}

Pick up to {CLAUDE_COUNT} headlines that announce a real NEW Claude feature, model, product or important change from Anthropic.
Skip opinion pieces, stock/funding news, lawsuits and old features. If nothing is truly new, return an empty list.
Return ONLY JSON:
{{"picks":[{{"n":number,
  "en":{{"title":"short clear title","summary":"1-2 short sentences on what is new, based only on the headline","why":"1 sentence: how Mohamad could use it in his work"}},
  "ar":{{"title":"...","summary":"...","why":"..."}} }}]}}
The "ar" texts are the same content in clear, simple Modern Standard Arabic. Do not invent facts that are not in the headline."""
    b2 = json.dumps({"contents": [{"parts": [{"text": p2}]}],
                     "generationConfig": {"temperature": 0.2, "responseMimeType": "application/json"}}).encode()
    t2 = gemini(b2, rounds=2)
    out2 = []
    for pk in parse_json(t2).get("picks", [])[:CLAUDE_COUNT]:
        n = int(pk.get("n", -1))
        if not 0 <= n < len(heads): continue
        h = heads[n]
        out2.append({"en": pk.get("en", {}), "ar": pk.get("ar", {}), "source": h["source"], "link": h["link"], "date": h["date"]})
    return out2

# ---------- Anthropic official updates: every post on anthropic.com / claude.com in the last 14 days ----------
def anthropic_official():
    q = urllib.parse.quote("(site:anthropic.com OR site:claude.com) when:14d")
    root = ET.fromstring(get(f"https://news.google.com/rss/search?q={q}&hl=en-US&gl=US&ceid=US:en"))
    rows, seen3 = [], set()
    for it in root.iter("item"):
        title = re.sub(r"\s+[-|\u2013]\s+(Anthropic|Claude|claude\.com|anthropic\.com)$", "", (it.findtext("title") or "").strip())
        key = re.sub(r"\W+", "", title.lower())[:60]
        if not title or key in seen3: continue
        seen3.add(key)
        rows.append({"en": title, "ar": "", "date": (it.findtext("pubDate") or "")[:16], "link": it.findtext("link") or ""})
        if len(rows) >= 10: break
    print(len(rows), "official Anthropic posts")
    if rows:  # Arabic titles; if this fails we keep English only
        try:
            pr = ("Translate each English title to short, clear Modern Standard Arabic. Keep product names (Claude, Anthropic, Opus, Sonnet, Haiku) in English. "
                  'Return ONLY JSON {"ar":["...", ...]} in the same order: ' + json.dumps([r["en"] for r in rows], ensure_ascii=False))
            bb = json.dumps({"contents": [{"parts": [{"text": pr}]}],
                             "generationConfig": {"temperature": 0.1, "responseMimeType": "application/json"}}).encode()
            tt = gemini(bb, rounds=2)
            for r, a in zip(rows, parse_json(tt).get("ar", [])):
                r["ar"] = str(a)
        except Exception as e:
            print("translate failed:", e)
    return rows

try:
    result["anthropic"] = anthropic_official()
except Exception as e:
    print("Anthropic official failed:", e)
    result["anthropic"] = []

try:
    result["claude"] = claude_news()
except Exception as e:  # never let this break the main brief
    print("Claude news failed:", e)
    result["claude"] = []

json.dump(result, open("news.json", "w", encoding="utf-8"), ensure_ascii=False, indent=1)
print(json.dumps(result, ensure_ascii=False)[:600])
