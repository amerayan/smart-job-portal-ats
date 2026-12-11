# Harborline — Recruitment & ATS Platform

A full-stack recruitment and applicant tracking system (ATS) featuring role-based access control, automated resume parsing and job-compatibility scoring, real-time candidate status tracking, interview scheduling, and hiring pipeline analytics.

## Core Features

- **Public Job Board & Pre-Screening**: Candidates can browse, search, and filter open requisitions by department and work mode, inspect technical requirements, and run an ATS compatibility check before submitting an application.
- **Resume Parser & ATS Matching Engine**: Supports `.pdf`, `.docx`, `.txt`, and `.md` uploads as well as direct text input. Extracts normalized technical skills, estimated years of experience, and education level, then scores applications across skill coverage (55%), experience alignment (25%), and domain keyword relevance (20%).
- **Candidate Workspace**: Manage saved resumes, set a primary CV, view live pipeline progress (`Applied` → `Screening` → `Interview` → `Offer` → `Hired`), inspect scheduled interview details, and review an application event timeline.
- **Recruiter & Admin Dashboards**:
  - Publish, pause, close, or remove job requisitions.
  - Screen applicants sorted by ATS score, update stage decisions, and record evaluation notes.
  - Schedule technical, video, phone, or on-site interviews with meeting links and interviewer assignments.
  - Review pipeline conversion funnel metrics, department hiring velocity, and manage user roles (`candidate`, `recruiter`, `admin`).

## Tech Stack

- **Frontend**: React 19, TypeScript, Tailwind CSS v4, Lucide Icons
- **Backend**: Node.js, Express, Zod validation
- **Database**: PostgreSQL with Drizzle ORM (`src/db/schema.ts`)
- **Authentication**: Firebase Authentication (Google Sign-In) with server-side JWT ID token verification via `firebase-admin`

## Project Structure

```text
├── server.ts                    # Express API server & Vite middleware
├── src/
│   ├── App.tsx                  # Root shell, auth session sync & navigation
│   ├── components/
│   │   ├── JobBoardView.tsx         # Public career portal & ATS pre-check drawer
│   │   ├── CandidatePortalView.tsx  # Resume vault & real-time application tracker
│   │   ├── RecruiterDashboardView.tsx # Applicant pipeline, job manager & scheduler
│   │   └── AdminAnalyticsView.tsx   # Funnel analytics & RBAC user directory
│   ├── db/
│   │   ├── schema.ts            # Drizzle PostgreSQL tables & relations
│   │   ├── index.ts             # pg.Pool connection configuration
│   │   ├── queries.ts           # Parameterized data access layer
│   │   └── drizzle.config.ts    # Drizzle Kit migration config
│   ├── lib/
│   │   ├── ats-engine.ts        # Skill extraction & weighted ATS scoring logic
│   │   ├── file-parser.ts       # PDF, DOCX, and TXT text extraction
│   │   ├── firebase.ts          # Client Firebase Auth SDK wrapper
│   │   └── firebase-admin.ts    # Server-side token verifier
│   └── middleware/
│       └── auth.ts              # Bearer token & RBAC middleware
└── firebase-applet-config.json  # Firebase project client configuration
```

## REST API Overview

- `GET /api/jobs` — List open requisitions (filterable)
- `POST /api/jobs` — Create a job requisition (`recruiter` / `admin`)
- `PATCH /api/jobs/:id` — Update job details or status (`recruiter` / `admin`)
- `GET /api/resumes` & `POST /api/resumes` — List, upload, and parse candidate resumes
- `POST /api/ats/preview` — Run an ATS compatibility evaluation prior to applying
- `POST /api/applications` — Submit an application and store ATS score breakdown
- `GET /api/applications/mine` — Candidate real-time application & interview tracker
- `GET /api/recruiter/applications` & `PATCH /api/recruiter/applications/:id` — Screen applicants and update pipeline stages
- `POST /api/interviews` & `PATCH /api/interviews/:id` — Schedule and update interview rounds
- `GET /api/analytics` — Hiring funnel and department metrics (`recruiter` / `admin`)
- `GET /api/admin/users` & `PATCH /api/admin/users/:id/role` — Role-based user management (`admin`)

## Local Development

1. Install dependencies:
   ```bash
   npm install
   ```
2. Copy `.env.example` to `.env` and fill in your PostgreSQL credentials.
3. Push the database schema:
   ```bash
   npx drizzle-kit push --config=src/db/drizzle.config.ts
   ```
4. Start the development server on port 3000:
   ```bash
   npm run dev
   ```
