// My Day · Home Screen and Lock Screen widget for iPhone (free "Scriptable" app, no developer account needed)
//
// 1. Install Scriptable from the App Store and open it. Tap + and paste this whole file.
// 2. In the app: Settings → Siri, Share sheet and widget → copy the "What's next" address,
//    and paste it between the quotes below.
// 3. Home Screen: long-press → + → Scriptable → pick a size → Add → long-press the widget →
//    Edit Widget → Script: this one. Lock Screen: long-press the Lock Screen → Customize →
//    Lock Screen → tap the widget area → Scriptable → tap it → Script: this one.
// Tapping the widget opens My Day.

const NEXT_URL = "PASTE_THE_WHATS_NEXT_ADDRESS_HERE";
const APP_URL = "https://moeaawad87-eng.github.io/daily-manager/#today";
const INDIGO = new Color("#4F46E5");

async function load() {
  const url = NEXT_URL.replace("format=text", "format=json");
  const fm = FileManager.local(), cache = fm.joinPath(fm.documentsDirectory(), "myday-next.json");
  try {
    const req = new Request(url); req.timeoutInterval = 10;
    const data = await req.loadJSON();
    if (data && data.text) { fm.writeString(cache, JSON.stringify(data)); return data; }
  } catch (e) {}
  return fm.fileExists(cache) ? JSON.parse(fm.readString(cache)) : { text: "Open My Day once to load your plan." };
}

function line(stack, label, value, size, color) {
  const t = stack.addText(value ? `${label} ${value}` : label);
  t.font = Font.mediumSystemFont(size); t.lineLimit = 2; if (color) t.textColor = color;
  return t;
}

const d = await load();
const fam = config.widgetFamily || "medium";
const w = new ListWidget(); w.url = APP_URL;
w.refreshAfterDate = new Date(Date.now() + 10 * 60 * 1000);

if (fam.startsWith("accessory")) {
  // Lock Screen
  if (fam === "accessoryInline") {
    w.addText(d.task ? `☑ ${d.task.when} ${d.task.title}` : d.meeting ? `◷ ${d.meeting.when} ${d.meeting.title}` : "My Day: all clear");
  } else if (fam === "accessoryCircular") {
    const n = (d.todoToday || 0) + (d.task ? 1 : 0);
    const t = w.addText(String(n)); t.font = Font.boldSystemFont(22); t.centerAlignText();
    const s = w.addText("to do"); s.font = Font.systemFont(10); s.centerAlignText();
  } else {
    if (d.task) line(w, "☑", `${d.task.when} · ${d.task.title}`, 13);
    else if (d.firstTodo) line(w, "☑", d.firstTodo, 13);
    if (d.meeting) line(w, "◷", `${d.meeting.when} · ${d.meeting.title}`, 13);
    if (!d.task && !d.meeting && !d.firstTodo) line(w, "My Day: all clear", "", 13);
  }
} else {
  // Home Screen
  w.backgroundColor = Color.dynamic(new Color("#FFFFFF"), new Color("#151C2C"));
  w.setPadding(14, 14, 14, 14);
  const ink = Color.dynamic(new Color("#0F172A"), new Color("#E5E7EB"));
  const soft = Color.dynamic(new Color("#64748B"), new Color("#94A3B8"));
  const head = w.addText("MY DAY"); head.font = Font.boldSystemFont(11); head.textColor = INDIGO;
  w.addSpacer(6);
  const block = (icon, label, item, fallback) => {
    const s = w.addStack(); s.layoutVertically();
    const l = s.addText(`${icon} ${label}`); l.font = Font.mediumSystemFont(10); l.textColor = soft;
    const v = s.addText(item ? item.title : fallback); v.font = Font.semiboldSystemFont(fam === "small" ? 13 : 15); v.textColor = ink; v.lineLimit = 2;
    if (item) { const tm = s.addText(item.when + (item.where ? " · " + item.where : "")); tm.font = Font.systemFont(11); tm.textColor = INDIGO; tm.lineLimit = 1; }
    w.addSpacer(6);
  };
  block("☑", "NEXT TASK", d.task || (d.firstTodo ? { title: d.firstTodo, when: "today" } : null), "Nothing with a time");
  if (fam !== "small") block("◷", "NEXT MEETING", d.meeting, "No meetings coming up");
  w.addSpacer();
  if (d.todoToday) { const f = w.addText(`${d.todoToday} more to do today`); f.font = Font.systemFont(10); f.textColor = soft; }
}

if (config.runsInWidget) Script.setWidget(w);
else await w.presentMedium();
Script.complete();
