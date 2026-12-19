# Phone reminders when the app is closed

A tiny free Cloudflare Worker (`worker.js`) checks every minute and sends task reminders as phone/computer notifications, even when Daily Manager is closed.

How it works: the app sends the worker its list of upcoming reminders whenever tasks change. The worker keeps that list in Cloudflare KV, and a timer (cron, every minute) pushes the due ones to every device that turned reminders on. Messages are end-to-end encrypted (Web Push). Nothing else from the app is sent.

## One-time setup (about 5 minutes)
1. Sign up or sign in at https://dash.cloudflare.com (free plan).
2. **Storage & Databases → KV → Create** a namespace called `dm-reminders`.
3. **Workers & Pages → Create → Start with Hello World**, name it `dm-reminders`, Deploy. Then **Edit code**, replace everything with `worker.js` from this folder, Deploy.
4. In the worker: **Settings → Bindings → Add → KV namespace**: variable name `REM`, namespace `dm-reminders`.
5. **Settings → Variables and Secrets → Add**: type *Secret*, name `TOKEN`, value: any long password you make up.
6. **Settings → Trigger events → Add → Cron trigger**: every minute (`* * * * *`).
7. Copy the worker address (like `https://dm-reminders.<you>.workers.dev`).
8. In the app: **Settings → Phone reminders**, paste the address and the TOKEN, tap **Turn on for this device**. Do step 8 on each phone and computer. On iPhone, open the app from its Home Screen icon first.

Free plan limits are far above what this uses (one check a minute, a few writes per day).

## Use it without opening the app (Siri, Share sheet, widget)
The same worker also keeps tasks you add from **Siri** or the iPhone **Share sheet** until the app next opens, and answers "what's next" for Siri and widgets.

After updating `worker.js` in Cloudflare (Edit code → paste → Deploy), open the app: **Settings → Siri, Share sheet and widget**. It shows the two addresses to paste into the Apple Shortcuts app, with step-by-step setup:
- **Add task to My Day**: say "Hey Siri, Add task to My Day", or share a WhatsApp message, email text or link to it.
- **What's next**: Siri reads your next task and meeting. Put it on the Lock Screen (Shortcuts widget), the Action button or Control Center.
- **Widget**: the free Scriptable app plus `widgets/my-day-widget.js` gives a real Home Screen and Lock Screen widget with the next task and meeting.

No new Cloudflare settings are needed; it uses the same KV, key and cron.

## Google Calendar and "leave now" alerts

The same worker also connects Google Calendar. After updating the worker code in Cloudflare (Workers → dm-reminders → Edit code → paste `worker.js` → Deploy), open the app → Settings:

1. **See Google Calendar in My Day.** In Google Calendar on a computer: Settings → your calendar → Integrate calendar → copy **Secret address in iCal format**. Paste it in the app and tap Connect. Events show on Today, the timeline and the calendar, and the worker refreshes them every 5 minutes.
2. **Put My Day in Google Calendar.** Tap Turn on, then **Add to Google Calendar** (or Add to iPhone Calendar). Site visits, meetings and tasks with a time appear in a "My Day" calendar. Google refreshes subscribed calendars on its own schedule, usually every few hours.
3. **"Leave now" alerts.** Turn them on and choose to start from your location or an address. Drive times come from OpenStreetMap (place search by Nominatim, routes by OSRM), plus a traffic margin and 10 minutes to park. The alert arrives as a phone reminder.

Endpoints: `POST /calendar {url}`, `GET /events?days=30`, `POST /feed {items}`, `GET /feed` (returns the feed address), and the public `GET /feed.ics?f=<feed key>` that calendars subscribe to.
