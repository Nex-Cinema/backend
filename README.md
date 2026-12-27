# NexCinema Backend

REST API for an online cinema booking system. It supports movie browsing, showtime management, seat booking, online payment, refunds, and admin reports.

See [Nex AI setup and API](ai/README.md) to enable the optional Vietnamese speech and semantic search worker. Text ticket planning also works with just the database.

## Main features

- Login and account management for `ADMIN` and `CUSTOMER`
- Movie, cinema room, seat, and showtime management
- Live seat availability, seat hold, ticket booking, cancellation, and booking history
- Read-only ticket recommendations with group seat selection, comparisons and spoken replies
- PayOS and VNPay payment flows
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

**Use the following initialization commands only on a new, disposable development database.** The seed script deletes existing records. For a configured workspace with existing data, just run `npm run dev`. Set `SEED_DEMO_DATA_ON_START=false` to skip automatic demo fixtures.

```bash
npm run prisma:generate
npm run prisma:migrate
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

### Trailer on the 3D cinema screen

The additive migration `20261227154000_add_auditorium_trailer` adds a nullable `phim.Trailer3D` column and corrects the mistyped Parasite YouTube ID only when the old value matches exactly. For an existing database managed by Prisma Migrate, run `npx prisma migrate deploy` and generate the client with `npm run prisma:generate` before starting this build. For a local database initialized with `db push` and no migration history, apply the new SQL once against that existing schema. Do not reseed an existing installation.

Admin movie creation and updates accept an optional public HTTPS URL ending in `.mp4` or `.webm`, or a local frontend path such as `/trailers/feature.mp4`. Omit `Trailer3D` on update to keep the current source. Send `null` to clear it. `Trailer` remains the independent YouTube link. Never put credentials or private download tokens in public movie data.

The seat map at `GET /api/v1/suat-chieu/:id/ghe` exposes both fields in `Phim`. Serve the media from the frontend or a CDN supporting browser CORS and byte ranges. The booking API and the voice assistant do not proxy the file. See the frontend's `docs/3D_AUDITORIUM.md` for controls, failure handling and tests.

The 26 seed titles have individual YouTube links. Set `trailer3D` on a `MovieSeed` to use a film-specific file. The default `/trailers/nex-orbit.mp4` is a silent original sample served by the frontend and labeled **Phim mẫu**.

To fill missing projection links on an existing development database after the migration, run `npm run prisma:seed -- --trailers-only`. It only matches seed titles with the same YouTube URL and a null or empty `Trailer3D`. It preserves existing media, accounts, bookings and showtimes. Do not combine it with `--reset`.

### Adding the two releases to an existing demo

Run `npm run prisma:seed -- --add-releases` after the trailer migration. The command adds [Avengers: Doomsday](https://www.galaxycine.vn/dat-ve/avengers-doomsday/) and [Dune: Part Three](https://www.galaxycine.vn/dat-ve/dune-3/) if missing. It skips matches by normalized title or trailer, including hidden films. For each new title it looks for up to three free dates in the next ten days in the seeded rooms, leaving 15 minutes between shows. A full calendar or a custom room name can leave a film without screenings. Check the reported count before testing seat selection.

Fresh installations use the normal full seed with 20 current and six upcoming titles. Release windows, prices and screenings are relative demo data. The new entries use Vietnamese posters and the official [Marvel](https://www.youtube.com/watch?v=irVNGjRFZGk) and [Warner Bros.](https://www.youtube.com/watch?v=NdvqHc56lE0) trailers.
