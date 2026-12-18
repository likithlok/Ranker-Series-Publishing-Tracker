# Ranker Series Publishing Tracker (website)

A small website that reads and writes `tblUpdate` in the SharePoint Excel file through two Power Automate flows.

- `server.js` – the web server (Node 18+, no packages needed)
- `public/index.html` – the page
- `plan.json` – owners and planned dates for every step (taken from the workbook's Setup tab)

## Settings on Render (Environment)

| Key | Value |
|---|---|
| `FLOW_GET_URL` | HTTP address of the "Ranker Tracker – Get" flow |
| `FLOW_SAVE_URL` | HTTP address of the "Ranker Tracker – Save" flow |
| `TEAM_PASSWORD` | The password your team types to open the site |

Without the two flow addresses the site runs in demo mode (nothing is saved).

Render: New → Web Service → this repo → Runtime Node → Build command `npm install` → Start command `node server.js`.

If the sign-off dates or owners change in the workbook, `plan.json` must be regenerated.
