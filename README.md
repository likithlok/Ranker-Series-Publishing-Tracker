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
| `FLOW_SETTINGS_URL` | Optional third flow that keeps the admin settings in a `tblSettings` table in Excel instead of the database |

`TEAM_PASSWORD` (older setting) still works as the admin password if `ADMIN_PASSWORD` is not set.
Changing any password signs everyone out. A login with an empty password is turned off.

Render: New → Web Service → this repo → Runtime Node → Build command `npm install` → Start command `node server.js`.

Owners, steps not planned and planned dates are changed on the site (admin login: Owners & steps, Plan dates). `plan.json` only holds the starting values.
