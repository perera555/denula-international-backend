# Denula International (Pvt) Ltd — Backend API

Backend for Denula International: a Next.js (App Router) API with PostgreSQL through Prisma 7.
It serves the customer website and the admin portal.

## Modules

- **Auth**: email/password, Google sign-in, staff PIN login, roles and privileges
- **Customers, enquiries, appointments** (with Google Calendar and office SMS alerts)
- **Quotations** with PDF, **orders, payments, refunds and receipts** (PDF)
- **Online shop**: catalogue, checkout with PayHere, Stripe or bank transfer
- **Travel**: tours, hotels, air tickets, travel insurance, visa cases
- **Trade**: import/export products, suppliers, shipments and milestones
- **Gems, vehicles, rentals and events**
- **Overseas jobs**: vacancies, applications, interviews
- **Memberships and points**, reviews, gallery, success stories, team
- **Documents** with approval workflow, audit logs, dashboard and reports
- **Website chat assistant** (Claude AI)

## Getting started

```bash
npm install
cp .env.example .env        # then fill in DATABASE_URL, JOSE_SECRET, ADMIN_*
npm run db:generate
npx prisma migrate deploy --config prisma7.config.ts
npm run seed                 # creates the first administrator
npm run dev                  # http://localhost:3200
```

Optional sample data: `npm run seed:tours`, `seed:hotels`, `seed:trade`, `seed:vehicles`,
`seed:rentals`, `seed:jobs`, `seed:memberships`, `seed:success-stories`, `seed:fertilizer`.

## Deploying on Vercel

`vercel.json` runs `prisma generate` before `next build`. Add every variable from
`.env.example` in the Vercel project settings (at least `DATABASE_URL` and `JOSE_SECRET`),
and run `npx prisma migrate deploy --config prisma7.config.ts` against the production database.
