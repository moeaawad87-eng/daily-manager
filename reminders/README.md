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
