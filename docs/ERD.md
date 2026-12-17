# Database Entity-Relationship Diagram (ERD)

This system uses **13 normalized PostgreSQL tables** designed for Philippine pickleball court operations (`Asia/Manila`, `₱` PHP, no customer registration required) supporting **Court Rental (Time Start → Time End, auto hour count)**, **Open Play (max 16 players)**, and **configurable Time Availability** (Open/Close hours, midday break, and per-hour Open/Close overrides).

## Mermaid ERD

```mermaid
erDiagram
    roles ||--o{ users : "assigns staff"
    users ||--o{ blocked_schedules : "creates"
    users ||--o{ announcements : "publishes"
    users ||--o{ audit_logs : "performs"
    users ||--o{ bookings : "optionally manages"
    users ||--o{ payments : "verifies"

    courts ||--o{ court_schedules : "has time availability"
    courts ||--o{ pricing_rules : "overrides"
    courts ||--o{ blocked_schedules : "blocks"
    courts ||--o{ bookings : "hosts"
    courts ||--o{ booking_details : "locks"

    bookings ||--|{ booking_details : "contains 30m slots"
    bookings ||--|| payments : "settled by"
    bookings ||--o{ notifications : "triggers"

    payments ||--o{ payment_proofs : "evidenced by"

    courts {
        int id PK
        varchar court_code UK
        varchar name
        varchar environment
        numeric hourly_rate
        numeric open_play_rate
        int open_play_capacity
        boolean is_active
    }
    court_schedules {
        int id PK
        int court_id FK
        smallint day_of_week
        varchar open_time
        varchar close_time
        varchar break_start
        varchar break_end
        text closed_hours
        boolean is_open
    }
    bookings {
        int id PK
        varchar booking_reference UK
        varchar customer_name
        varchar customer_address
        varchar customer_contact
        varchar customer_email
        int court_id FK
        varchar booking_type
        date booking_date
        varchar start_time
        varchar end_time
        int duration_minutes
        numeric hours_count
        int player_count
        varchar booking_status
        numeric total_amount
    }
```

## Key Revisions
- **Time Availability (`court_schedules`):** Supports `open_time` (`04:00`), `close_time` (`26:00` = `2:00 AM`), midday close window (`break_start` `10:00` – `break_end` `15:00`), per-day `is_open` toggle, and granular `closed_hours` overrides (`Open` / `Close` hourly availability).
- **Booking Modes (`bookings.booking_type`):** Supports `court_rental` (Time Start to Time End, automatic hours count) and `open_play` (shared per-player hourly rate capped at `16` players per slot).
