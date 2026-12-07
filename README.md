# GrindSync - Your PYQs Planner
No database setup: data lives in one file (`data.sqlite`), created automatically.

1. Install Node 20+  2. `npm install`  3. `npm start`  4. Open http://localhost:3000
Control center: http://localhost:3000/control-center (default `admin` / `admin123`, change it there). It is not linked from the player site;
change the URL with the `ADMIN_PATH` env var (e.g. `ADMIN_PATH=/my-secret-panel`). `/admin` does not exist.

## How it works
- Players post **questions** in a subject (Chemistry, Physics, Maths / Biology out of the box; add more in the control center). Only the question image is needed; a solution is optional.
- **The admin is not a player**: no posting, no challenges, not on the leaderboard, not in reports or the feed. Logging in as admin on the main site sends you to the control center.
- **Subjects**: each has a name, a colour and "questions that count as 1" (Maths / Biology = 2, so 2 posted questions count as 1 and earn 1 question of XP). The **All** board adds up every subject and is the default.
- Posting earns XP instantly. Leaderboard = XP (All, plus one board per subject).
- **Challenges:** other players can challenge a question. When more than half of the other players have
  challenged it, the poster must upload the solution before the deadline (default 48h) or the XP is removed.
- The admin cannot approve or reject. Admin only manages subjects, settings, the session key, and documents.
- Images are deleted after the retention period (default 7 days). The question record stays, so reports
  (questions solved per day, up to 2 years, from each player's join date) keep their history.
- Reports: bar chart per day, running-total line chart, streak, daily goal, achievements, per player or all players.
- PDF: "My PDF" on the Reports page.

## Deploying on Render
1. Push this folder to a **private** GitHub repo (`.gitignore` already excludes `.env`, `data.sqlite` and `node_modules`).
2. Render dashboard -> New -> **Blueprint** -> pick the repo. `render.yaml` creates the web service plus a 1 GB persistent disk
   at `/var/data` and stores the database there. When asked, type a strong `ADMIN_PASS` (the app refuses to start on Render with
   the default). Optionally change `ADMIN_PATH` to a secret URL of your own (default `/control-center`).
3. Persistent disks need a paid plan (Starter+). On the free plan the file system is wiped on every deploy, so data would be lost;
   the server prints a loud warning in the logs if it detects this.
4. Keep **one instance** (an SQLite disk cannot be shared). Health check: `/healthz`. HTTPS is handled by Render; cookies are
   `secure` automatically. Logins are rate limited (10 failures / 15 min per IP).
5. After deploy open `https://<your-service>.onrender.com<ADMIN_PATH>`, log in as `ADMIN_USER` and download a backup now and then.
   Note: the admin account is created only on the first start; changing `ADMIN_PASS` later does not change it, use
   "Change admin password" in the control center instead.

## Festive themes, updates panel, clubbed questions
- **Themes** (control center -> Settings): Auto by date (Christmas to Dec 26, New Year Dec 27 - Jan 5), Default (no decorations),
  Christmas or New Year. Choose which decorations show (string lights, snow/confetti, logo hat) and an optional greeting.
  Players can switch decorations off from the menu; the choice is remembered on their device, and reduced-motion is respected.
- **Bell (What's new)**: empty until the admin publishes a message from the control center -> Updates (Markdown, with uploaded images as `![](/media/ID)`).
  A red dot appears for players whenever the admin publishes something new. Nothing is shown by default.
- **Clubbed questions**: when posting, set "Questions in this set" (default max 25, changeable in the control center). XP, stats and reports
  count every question in the set; challenges and solutions apply to the whole post.
