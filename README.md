# NexCinema Backend

REST API for an online cinema booking system. It supports movie browsing, showtime management, seat booking, online payment, refunds, and admin reports.

See [Nex AI setup and API](ai/README.md) to enable the optional Vietnamese speech and semantic search worker. Text ticket planning also works with just the database.

## Main features

- Login and account management for `ADMIN` and `CUSTOMER`
- Movie, cinema room, seat, and showtime management
- Live seat availability, seat hold, ticket booking, cancellation, and booking history
- Read-only ticket recommendations with group seat selection, comparisons and spoken replies
- PayOS and VNPay payment flows
- [Calendar invitations by email](docs/booking-calendar.md) for confirmed online tickets and approved refunds
- [Private QR ticket emails, PDF receipts and counter printing](docs/booking-receipts.md)
- Booking QR check-in for cinema admission
- Transaction, refund, report, and operation setting management

## Tech stack

- Node.js and Express
- TypeScript
- Prisma ORM and MySQL
- Zod validation
- JWT authentication
- Jest and Supertest

## Run locally

Requirements: Node.js 18+ and MySQL 8+.

```bash
npm install
```

Copy `.env.example` to `.env`, then update the database, JWT, email, and payment settings.

**Use the following initialization commands only on a new, disposable development database.** The seed script deletes existing records. For an existing workspace, [apply the calendar and receipt migrations](docs/booking-receipts.md) before running `npm run dev`. Set `SEED_DEMO_DATA_ON_START=false` to skip automatic demo fixtures.

```bash
npm run prisma:generate
npx prisma db push
npm run prisma:seed
npm run dev
```

The server runs at `http://localhost:5000` by default.

- API base URL: `http://localhost:5000/api/v1`
- Health check: `GET /api/v1/health`

## Useful scripts

| Command | Purpose |
| --- | --- |
| `npm run dev` | Start the development server |
| `npm run build` | Build the TypeScript project |
| `npm start` | Start the production build |
| `npm test` | Run all tests |
| `npm run prisma:studio` | Open Prisma Studio |
| `npm run prisma:seed` | Add sample data |

## Architecture

The project uses a feature-based architecture. Each business feature is placed in `src/modules` and exposes its public API through `index.ts`.

Main modules include identity, catalog, cinema, showtime, booking, billing, admission, reporting, and operational settings.

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the dependency rules and folder structure.
