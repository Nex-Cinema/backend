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

### Import and move 3D trailers

Run the CLI from the backend checkout with Node 20+, FFmpeg and ffprobe on PATH. It uses the configured Prisma database. Only supply local videos or direct HTTPS video downloads you have permission to project. YouTube watch links identify the movie for migration and remain available for playback. They are not download sources.

For a single film, pass its YouTube ID or movie UUID, then a source file or direct download URL. For example, use a local file for Avengers: Doomsday.

```sh
npm run trailers -- import irVNGjRFZGk /path/to/doomsday.mov --dry-run
npm run trailers -- import irVNGjRFZGk /path/to/doomsday.mov
```

For a batch, run `npm run trailers -- init` once. Edit the `source` fields in the generated, Git-ignored `storage/trailer-sources.json`. A source can be an absolute file path, a path relative to this list, or a direct HTTPS video URL. Keep signed links in this private file. Never put it in the public directory. Empty entries are skipped. Use `--manifest <path>` to create or use another list.

```sh
npm run trailers -- import --dry-run
npm run trailers -- import
```

The CLI validates files up to 512 MiB and creates fast-start H.264 MP4 up to 1080p with AAC when the input contains audio. Compatible streams are copied. The last step links the relative path in `Phim.Trailer3D` only if the movie still matches. Custom projections are preserved. Running the import again reuses verified files without fetching them. A failed conversion leaves the existing movie unchanged.

For adjacent checkouts the default directory is `../NexCinema-FE/public/trailers/`. For a backend-only checkout it is `storage/trailers/`. Set `TRAILER_DIR` or use `--dir <path>` for a persistent volume served at `/trailers/` by the frontend. Keep the original `nex-orbit.mp4` alongside the imported files. Copy the files before building the frontend or mount the volume read-only in the static server. Keep the volume and the database in backups. The API needs no FFmpeg process during playback.

To move machines, restore the movie catalog, copy the trailers directory and run the following commands. No network download or reseed is required. For YouTube-backed movies the filename uses the stable video ID, for example `/trailers/nex-irVNGjRFZGk.mp4`. Movies without a YouTube ID use their movie UUID and need the same UUID on restore. Resolve duplicate matches before running the command. The dry run lists missing and existing files.

```sh
npm run trailers -- sync --dry-run
npm run trailers -- sync
```

Run `node --test scripts/trailers.test.cjs` to verify the importer with generated media and an in-memory catalog.

### Adding the two releases to an existing demo

Run `npm run prisma:seed -- --add-releases` after the trailer migration. The command adds [Avengers: Doomsday](https://www.galaxycine.vn/dat-ve/avengers-doomsday/) and [Dune: Part Three](https://www.galaxycine.vn/dat-ve/dune-3/) if missing. It skips matches by normalized title or trailer, including hidden films. For each new title it looks for up to three free dates in the next ten days in the seeded rooms, leaving 15 minutes between shows. A full calendar or a custom room name can leave a film without screenings. Check the reported count before testing seat selection.

Fresh installations use the normal full seed with 20 current and six upcoming titles. Release windows, prices and screenings are relative demo data. The new entries use Vietnamese posters and the official [Marvel](https://www.youtube.com/watch?v=irVNGjRFZGk) and [Warner Bros.](https://www.youtube.com/watch?v=NdvqHc56lE0) trailers.
