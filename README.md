# Ranker Series Publishing Tracker (website)

A small website that reads and writes `tblUpdate` (and the activity log `tblLog`) in the SharePoint Excel file through two Power Automate flows.

- `server.js` – the web server (Node 18+)
- `public/index.html` – the page
- `plan.json` – owners and planned dates for every step (from the workbook's Setup tab)

## Settings on Render (Environment)

| Key | What it is |
|---|---|
| `ADMIN_PASSWORD` | Admin login: can change everything, including the Full book steps |
| `PHYSICS_PASSWORD`, `CHEMISTRY_PASSWORD`, `BIOLOGY_PASSWORD`, `MATHEMATICS_PASSWORD` | Department logins: can change only that subject's 10 chapter steps |
| `DTP_PASSWORD` | DTP team login: can change only Final Setting and Print Ready, all subjects |
| `MEMBER_PASSWORDS` | Optional personal logins, e.g. `Muralikrishna=pw1; Santoshi=pw2`. Each person can change only the steps they own |
| `VIEW_KEY` | Secret part of the view-only link: `https://<your-site>/?key=<VIEW_KEY>` |
| `VIEW_PASSWORD` | Optional password for view-only access |
| `FLOW_GET_URL`, `FLOW_SAVE_URL` | HTTP addresses of the two Power Automate flows |
| `DATABASE_URL` | Render database: keeps dates until the flows are connected, and keeps the admin settings (owners, steps not planned, planned dates) |
| `TEAMS_WEBHOOK_URL` | Optional Teams Workflows webhook: "Send all to the Teams channel" posts each person's tasks there and @mentions them |
| `TEAMS_DM_URL` | Optional Teams workflow ("When a Teams webhook request is received" → "Post card in a chat or channel" as Flow bot, recipient `email`, card `card`): "Send privately to all" sends each person their own tasks in a 1:1 chat |
| `TEAMS_INBOX_KEY` | Optional secret (any long random text). A Power Automate flow sends each new message in the team group chat to `/api/teams-in` with header `x-tracker-key`; "Done: …" lines are matched and wait in the **Teams inbox** tab for the admin to approve. The flow can post the `reply` field back in the chat. |
| `FLOW_SETTINGS_URL` | Optional third flow that keeps the admin settings in a `tblSettings` table in Excel instead of the database |

`TEAM_PASSWORD` (older setting) still works as the admin password if `ADMIN_PASSWORD` is not set.
Changing any password signs everyone out. A login with an empty password is turned off.

Render: New → Web Service → this repo → Runtime Node → Build command `npm install` → Start command `node server.js`.

Tasks page: every step as Exam, Subject, Module, Chapter, Part, Milestone, Owner, Planned Date, Actual Date, Comment, with filters, reassignment (owner kept), comments, Excel download and a message per person. Projection page: pace-based forecast per module or book.

Owners, steps not planned and planned dates are changed on the site (admin login: Owners & steps, Plan dates). `plan.json` only holds the starting values.
