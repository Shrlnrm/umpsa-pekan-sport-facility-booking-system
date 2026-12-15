# UMPSA Pekan Sport Facility Booking System

![License: Proprietary](https://img.shields.io/badge/License-Proprietary-red)
![HTML5](https://img.shields.io/badge/HTML-5-E34F26?logo=html5&logoColor=white)
![Tailwind CSS 3](https://img.shields.io/badge/Tailwind_CSS-3-06B6D4?logo=tailwindcss&logoColor=white)
![JavaScript ES6+](https://img.shields.io/badge/JavaScript-ES6%2B-F7DF1E?logo=javascript&logoColor=white)
![PostgreSQL 17](https://img.shields.io/badge/PostgreSQL-17-4169E1?logo=postgresql&logoColor=white)
![Neon Serverless](https://img.shields.io/badge/Neon-Serverless-008556?logo=neon&logoColor=white)
![PWA Installable](https://img.shields.io/badge/PWA-Installable-5A0FC8?logo=pwa&logoColor=white)

> **Notice:** This is a Final Year Project (FYP) and **not** an official UMPSA website. This repository is **not open source**. All rights are reserved, and you may not copy, modify, or redistribute this code without permission.

A web app for booking sport facilities at Universiti Malaysia Pahang Al-Sultan Abdullah (UMPSA) Pekan campus. Students and staff can check available slots and book courts, while admins can manage facilities, bookings, announcements, and maintenance reports.

## What It Does

- **Landing Page**: Shows popular sport facilities before logging in.
- **User Dashboard**: Book facilities, view booking history (All, Confirmed, Cancelled, Passed), submit damage reports with photos, read announcements, and turn on browser push notifications.
- **Admin Dashboard**: Add or edit facilities, close specific time slots, cancel bookings with a reason, post announcements, resolve maintenance reports, and export PDF reports.
- **Weekly Availability Grid**: Shows whether each time slot is Free, Booked, or Closed.
- **Crowd Prediction Helper**: Uses past bookings and AI to suggest quieter times to book.
- **Installable Web App (PWA)**: Can be added to a phone home screen.

## Facilities

| # | Name | Type | Max Capacity | Location |
|---|------|------|:---:|---------|
| 1 | Open Indoor Court | Indoor | N/A | Multipurpose Hall, UMPSA Pekan |
| 2 | Open Court B | Outdoor | 15 | Multipurpose Court, UMPSA Pekan |
| 3 | Petanque Court | Outdoor | 15 | Petanque Court, UMPSA Pekan |
| 4 | UMPSA Football Playground | Outdoor | 23 | Football Playground, UMPSA Pekan |
| 5 | Basketball Court | Outdoor | 10 | Student Activity Center (PAP), UMPSA Pekan |
| 6 | Open Court A | Outdoor | 15 | Multipurpose Court, UMPSA Pekan |
| 7 | Futsal Court | Outdoor | 10 | Futsal Open Court, UMPSA Pekan |

## Accounts

| Role | How to Get One | What They Can Do |
|------|---------------|------------------|
| **Student / Staff** | Sign up with an `@adab.umpsa.edu.my` (student) or `@umpsa.edu.my` (staff) email | Book facilities, check bookings, report issues, read announcements |
| **Admin** | Added directly in the database | Manage facilities, closures, bookings, announcements, reports, and PDF exports |

## Project Scope and Official UMPSA Rules

- **Free internal bookings only:** This project only covers free bookings for UMPSA Pekan students and staff across the 7 selected open courts above (7:00 AM to 7:00 PM slots).
- **External / public users:** In real life, outsiders are not completely banned from UMPSA sport facilities, but external users and agencies must submit a separate formal application and pay rental fees through [UMPSA Pusat Sukan dan Kebudayaan (sukan.umpsa.edu.my)](https://sukan.umpsa.edu.my/). Paid external rentals are outside the scope of this project.
- **Excluded facilities:** Facilities with separate operating hours or rules, such as the campus gymnasium, are intentionally excluded from this project.
- **Facility care and rules:** Under UMPSA Sports Centre guidelines, users must wear proper sports attire, keep venues clean, follow campus non-smoking rules, and are responsible for repair costs if any facility or equipment is damaged.
- **Official UMPSA Sports Centre Contact:** `+609-431 5029` / `+609-431 6738` (Pekan Campus), `sportscentre@umpsa.edu.my`, or the [Official Contact Directory](https://sukan.umpsa.edu.my/index.php/more/contact) on [sukan.umpsa.edu.my](https://sukan.umpsa.edu.my/) (main university site: [umpsa.edu.my](https://umpsa.edu.my/en)).

## How to Sign Up

1. Open the website and click **Register**.
2. Enter your UMPSA email, pick your role (Student or Staff), and choose a password (at least 8 characters).
3. Complete the security check and click **Register**.
4. Open the verification email sent to your inbox and click the link.
5. Go to the Login page and sign in.

If you forget your password, click **Forgot Password?** on the Login page to get a reset link by email.

## Live Site

You can access the web app directly through GitHub Pages:

https://shrlnrm.github.io/umpsa-pekan-sport-facility-booking-system/

## Tech Stack

- **Frontend**: HTML, Tailwind CSS, Vanilla JavaScript, Lucide Icons
- **Database**: Neon (PostgreSQL + Data API)
- **File Storage**: Neon Object Storage (facility photos, announcement banners, report proofs)
- **Backend Functions**: Neon Functions (`neon-functions/api/index.mjs`) for Groq AI, Cloudflare Turnstile check, Brevo emails, web push notifications, and image uploads
- **Hosting**: GitHub Pages (deployed via GitHub Actions)

## Folder Layout

```text
├── index.html                   # Landing page
├── LogInPage/                   # Login page
├── RegisterPage/                # Sign-up page
├── VerifyEmailPage/             # Email verification page
├── NewPasswordPage/             # Forgot password request page
├── ResetPasswordPage/           # Set new password page
├── UserDashboard/               # Student & staff dashboard
├── AdminDashboard/              # Admin dashboard
├── js/
│   ├── supabaseClient.js        # Neon Data API, storage, and function client
│   ├── auth.js                  # Login, register, verify, and password reset logic
│   └── push.js                  # Browser push notification toggle
├── database/
│   └── schema.sql               # PostgreSQL tables, indexes, and permissions
├── neon-functions/
│   └── api/index.mjs            # Backend API routes (AI, Turnstile, email, push, uploads)
├── icons/                       # App icons
├── ImagesForHeaderandFooter/    # Header, footer, and banner images
├── manifest.json                # PWA manifest
└── service-worker.js            # Offline cache and push handler
```
