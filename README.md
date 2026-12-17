# BORONGAN PICKLE YARD — Pickleball Court Booking & Management System (Philippines)

A full-stack web-based Pickleball Court Booking and Management System tailored for Philippine pickleball facilities (`Asia/Manila` timezone, `₱` PHP currency, `MM/DD/YYYY` date display, `+63` mobile numbers, English/Filipino UI, and Philippine payment methods).

## Real Database & Web App Settings
- **Default Real Database (Zero-Setup):** Uses Node.js built-in `node:sqlite` backed by a real persistent SQLite file at `database/pickleball.db` (14 tables, inspectable with **DB Browser for SQLite**). All bookings, payments, schedules, and settings persist across server restarts.
- **PostgreSQL Ready:** Set `DB_MODE=postgres` and `DATABASE_URL` in `.env` and apply `database/schema.sql` & `database/seed.sql` to run against PostgreSQL.
- **Web App Settings (`Admin & Management → Web App Settings`):** Edit facility name, subtitle, hero headline, contact details, cancellation cutoff hours, advance booking days, default language (`EN`/`FIL`), GCash/Maya/Bank instructions, and enabled payment methods—saved directly to `app_settings`.
- **Sample Courts:** `Court 1 Indoor` (`₱500/hr`) and `Court 2 Outdoor` (`₱300/hr`).
- **Time Availability (Open & Close Schedule):** Default split schedule Open `4:00 AM – 10:00 AM`, Closed `10:00 AM – 3:00 PM`, Open `3:00 PM – 2:00 AM`. Customers can view the **Open / Close Hours** table, and Admins can configure per-court/per-day Open/Close times, midday breaks, and individual hour Open/Close toggles in **Admin -> Courts & Schedules**.
- **Two Booking Modes (Per-Hour Rental):**
  1. **Court Rental (Fixed Time):** Select **Time Start** and **Time End**; the system counts hours and computes the total amount (`₱`).
  2. **Open Play (Per Hour • Max 16 Players):** Per-hour court rental for Open Play sessions, with player count limited to **16 players maximum**.
- **No Customer Registration Required:** Customers enter **Name, Address, Contact No., and Email** directly when reserving and receive a QR court pass and payment reference.

## Sample Staff Accounts
| Role | Email | Password | Mobile |
|---|---|---|---|
| **Administrator** | `admin@ejjpickleball.ph` | `Admin@1234` | `+639171000001` |
| **Management** | `manager@ejjpickleball.ph` | `Manager@1234` | `+639171000002` |

## Installation & Testing
```bash
npm install
npm test
npm start
```
Open `http://127.0.0.1:3000` in your browser.
