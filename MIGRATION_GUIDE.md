# Migration Complete: Supabase → Neon All-in-One (Zero-Pause)

Your entire backend and existing database data have been migrated to **one single Neon project** (`umpsa-pekan-sport-facility-booking-system`, ID `soft-frost-81378827`, region **AWS Asia Pacific — Singapore**) — zero inactivity pausing, no credit card, and zero UI/HTML changes.

## What Is Live & Verified
- **PostgreSQL 17 Database:** All existing rows migrated from Supabase (`Admin`, `User`, `Facility`, `Facility_Closure`, `Booking`, `Report`, `Announcement`) with identity sequences synced.
- **Neon Data API + Anonymous Auth:**
  - `NEON_DATA_API_URL`: `https://ep-withered-shape-bier818h.apirest.c-5.ap-southeast-1.aws.neon.tech/neondb/rest/v1`
  - `NEON_AUTH_URL`: `https://ep-withered-shape-bier818h.neonauth.c-5.ap-southeast-1.aws.neon.tech/neondb/auth`
- **Neon Object Storage:** All 3 public buckets (`facility-images`, `announcement-images`, `reports`) created and existing Supabase images migrated into Neon Object Storage.
- **Neon Function (`api`):** Live at `https://br-green-darkness-bi6c5uy4-api.compute.c-5.ap-southeast-1.aws.neon.tech` (`neon-functions/api/index.mjs`) with all secrets configured:
  - AI Assistant: **Groq** (`openai/gpt-oss-120b` with `qwen/qwen3.8-27b` fallback)
  - Turnstile verification (`TURNSTILE_SECRET_KEY`)
  - Email verification & password reset (`BREVO_API_KEY`)
  - Web Push notifications (fresh `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` synced with `js/push.js`)
  - Image uploads (`AWS_*` Neon S3 credentials)
- **GitHub Actions Secrets:** `NEON_DATA_API_URL` and `API_BASE_URL` already set on `Shrlnrm/umpsa-pekan-sport-facility-booking-system`.

## Next Step
Review your local changes (`git status`), then `git commit` and `git push` to `main` whenever you're ready to deploy to GitHub Pages.
