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
- Model Context Protocol (MCP) for external cinema discovery clients
- Jest and Supertest

## Run locally

Use Node.js 24 and MySQL 8+ for both projects.

```bash
npm install
```

Copy `.env.example` to `.env`, then update the database, JWT, email, and payment settings.

**Use the following commands only on an empty, disposable development database.** The tracked migrations start by altering existing tables, so initialize a blank demo schema from `schema.prisma`. Seeding can delete existing data. For a configured workspace with existing data, skip this block. Set `SEED_DEMO_DATA_ON_START=false` to skip automatic demo fixtures.

```bash
npm run prisma:generate
npx prisma db push --skip-generate
npm run prisma:seed
npm run dev
```

After the movie catalog is ready, run [`npm run trailers:missing`](#deploy-the-3d-trailers) once before building the frontend. You can repeat it on each deployment.

The server runs at `http://localhost:5000` by default.

- API base URL: `http://localhost:5000/api/v1`
- Health check: `GET /api/v1/health`

## Useful scripts

| Command | Purpose |
| --- | --- |
| `npm run dev` | Start the development server |
| `npm run build` | Build the TypeScript project |
| `npm start` | Start the production build |
| `npm run --silent mcp` | Start the stdio MCP server |
| `npm test` | Run all tests |
| `npm run prisma:studio` | Open Prisma Studio |
| `npm run prisma:seed` | Add sample data to a disposable development database |
| `npm run trailers:missing` | Read `Phim.Trailer`, fetch only missing video files and link `Trailer3D` |
| `npm run trailers:audio` | Upgrade silent MP4s from approved local originals and flag titles still missing audio |
| `npm run trailers -- sync` | Link files restored from backup without network downloads |

## NexCinema MCP

The stdio server uses the official MCP TypeScript SDK and the public NexCinema assistant routes. It runs as a process launched by your MCP client and reads from a running backend. Use Node.js 20+ for the MCP server.

| Tool | Input | Result |
| --- | --- | --- |
| `list_movies` | `day` of `today`, `tomorrow`, `upcoming` (default), or `coming_soon` | Film titles, genres, ratings and durations |
| `find_tickets` | Vietnamese `message` and optional `period` of `morning`, `afternoon`, `evening`, or `unspecified` | Showtime, room, suggested seat labels, availability and total VND |

Both tools are read-only. They use the cinema timezone (`Asia/Ho_Chi_Minh`) and return structured JSON. Tool results describe current availability. The existing Nex AI call integration uses its own Realtime tool flow.

After installing dependencies, run this from the backend checkout on the machine with Codex.

```bash
codex mcp add nexcinema --env NEX_MCP_API_BASE_URL=http://127.0.0.1:5000/api/v1 -- node "$PWD/scripts/mcp-server.mjs"
```

Use the URL of your running NexCinema API. For the local workspace preview, use `http://127.0.0.1:5048/api/v1`. Restart the MCP client and try “Tìm hai vé ghế giữa tối mai”. In other stdio clients, set `node` as the command and use the same absolute script path and API environment variable.

## Deploy the 3D trailers

Run this once per release from **backend**, after the database migration and catalog import, before the frontend build. On an existing database, do not run the full seed again. The trailer step is independent of Prisma and can be retried by itself.

### Prepare the machine

Use Node.js 20+ and put FFmpeg, ffprobe and [yt-dlp](https://github.com/yt-dlp/yt-dlp) on PATH for the account that runs the import. The following example is for Debian or Ubuntu with [uv](https://docs.astral.sh/uv/) installed.

```sh
sudo apt-get update
sudo apt-get install -y ffmpeg
uv tool install yt-dlp
export PATH="$(uv tool dir --bin):$PATH"
ffmpeg -version
ffprobe -version
yt-dlp --version
```

### Release order

On the deployer's machine, clone both repositories under any parent directory, naming the checkouts `backend/` and `NexCinema-FE/`. The installer resolves the media path relative to the backend checkout. While PRs #26 and [frontend #17](https://github.com/Nex-Cinema/NexCinema-FE/pull/17) are open, use `feat/voice-seat-preview` in both repos. After merging, use the branches that include those changes.

On a new machine, copy each repo's `.env.example` to `.env` if it does not exist. Configure `DATABASE_URL`, `ACCESS_TOKEN_SECRET`, `REFRESH_TOKEN_SECRET`, `FRONTEND_URL` and `ALLOWED_ORIGINS` in the backend. Set `SEED_DEMO_DATA_ON_START=false` outside the local demo. Set `VITE_API_BASE_URL` before the frontend build, e.g. `/api/v1` when proxying the API on the same origin.

**1. Install dependencies and prepare Prisma.**

```sh
# Start in backend/
npm ci
npm run prisma:generate
```

**2. Choose one database path.**

- Empty disposable demo only — `npx prisma db push --skip-generate` followed by `npm run prisma:seed`. This creates 26 sample films. The resulting schema has no migration history.
- Existing database with matching Prisma migration history — `npx prisma migrate deploy`. Retain the existing catalog and skip the full seed.
- Existing database created by `db push` — check the [trailer schema instructions](#trailer-on-the-3d-cinema-screen) before upgrading. Do not run an initial seed or a reset.
- New production installation — restore the baseline and catalog from the deployment backup. The migrations in this checkout alone cannot create an empty production schema.

**3. Prepare media and build both apps.** Start in `backend/` after the movie table contains the catalog. A new clone needs no manual MP4 copy when its authorized sources are available. A dry run previews the work without downloading media or changing records.

For adjacent checkouts the command writes to `../NexCinema-FE/public/trailers/` on the deployer's machine. If the frontend is elsewhere or has another checkout name, set `TRAILER_DIR` in the backend `.env` to the frontend's actual `public/trailers/` directory. For a separate media volume, set it to that volume and serve the volume at `/trailers/`.

```sh
npm run trailers:missing -- --dry-run
npm run trailers:missing
npm run build
cd ../NexCinema-FE
npm ci
npm run build
```

**4. Serve the release.** Start the API with `npm start` in `backend/`. Serve `NexCinema-FE/dist/` from the web server with SPA fallback to `index.html`. Serve `/trailers/` as static files with byte ranges, ahead of the SPA fallback. The SPA fallback must not turn a missing MP4 into HTML. When using an API proxy, forward `/api/` to the backend.

- The command reads YouTube IDs directly from `Phim.Trailer`. There is no source list to edit. Use only videos you are authorized to project. The importer first looks for a matching local original with sound in `storage/trailer-originals/`. Without one, YouTube imports download a public stream up to 1080p with audio, verify decoded sound and produce fast-start H.264/AAC MP4s. Existing silent MP4s are upgraded automatically. The original YouTube link stays available. See [adding original audio](#adding-original-audio) for overriding with local files.
- Existing playable MP4s with audio are reused. A copied file is linked even if the movie UUID changed. Existing custom projections are preserved. A missing file with an existing managed link is recreated. Failures leave the old source intact, print the affected movies and return a nonzero exit status. Fix the source or connectivity and rerun the same command.
- To process one movie, pass its video ID or movie UUID. For example, `npm run trailers:missing -- irVNGjRFZGk` prepares `../NexCinema-FE/public/trailers/nex-irVNGjRFZGk.mp4` and stores `/trailers/nex-irVNGjRFZGk.mp4` in `Phim.Trailer3D`.
- **Containers or separate machines** — set `TRAILER_DIR=/srv/nexcinema/trailers` in the backend environment. Give the release job write access and mount the same persistent directory read-only at the frontend server's `/trailers/` location, with byte-range support. Keep the original `nex-orbit.mp4` sample there too. MP4s are excluded from Git. Back up the directory with the database. For an offline restore use `npm run trailers -- sync`.

### Adding original audio

The release job reads `storage/trailer-originals/` inside the backend by default. Set `TRAILER_ORIGINALS_DIR` to a private directory on another disk or a mounted media library. Do not serve the originals directory publicly. Use only media you have permission to use.

1. Run `npm run trailers:audio -- --dry-run` to list missing tracks and their expected filenames.
2. Put one matching video or audio file per title in the originals directory. For Doomsday, use `irVNGjRFZGk.mp4` for the complete video with sound or `irVNGjRFZGk.m4a` for its audio track. The filename prefix `nex-` is optional. Separate audio must match the existing cut within one second. The importer supports MP4, WebM, MOV, MKV, M4A, WAV, AAC, MP3, FLAC, Ogg and Opus.
3. Run the normal `npm run trailers:missing` to upgrade matched silent files and continue importing missing video. For a release requiring sound, use `npm run trailers:audio` in its place. To process a single title use `npm run trailers:audio -- irVNGjRFZGk`.

A complete original supplies both video and audio. For separate audio the job keeps the picture stream and muxes stereo AAC. It checks duration, decodes the audio and rejects digital silence before replacing the previous picture-only file. Working audio and custom projection URLs are preserved. The audio-required job returns a nonzero status for missing audio on managed movies, leaves those files alone and names the missing originals. Run the frontend build after importing, or refresh the page if the media volume is mounted directly.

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

Run the CLI from the backend checkout with Node 20+, FFmpeg and ffprobe on PATH. It uses the configured Prisma database. Only supply local videos or direct HTTPS video downloads you have permission to project. Use the separate `npm run trailers:missing` command above for the YouTube links already in the database.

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

For adjacent checkouts the default directory is `../NexCinema-FE/public/trailers/`. Without that sibling checkout, set `TRAILER_DIR` or use `--dir <path>` to point to the frontend's actual `public/trailers/` directory or a persistent volume served at `/trailers/`. Keep the original `nex-orbit.mp4` alongside the imported files. Copy the files before building the frontend or mount the volume read-only in the static server. Keep the volume and the database in backups. The API needs no FFmpeg process during playback.

To move machines, restore the movie catalog, copy the trailers directory and run the following commands. No network download or reseed is required. For YouTube-backed movies the filename uses the stable video ID, for example `/trailers/nex-irVNGjRFZGk.mp4`. Movies without a YouTube ID use their movie UUID and need the same UUID on restore. Resolve duplicate matches before running the command. The dry run lists missing and existing files.

```sh
npm run trailers -- sync --dry-run
npm run trailers -- sync
```

Run `node --test scripts/trailers.test.cjs` to verify the importer with generated media and an in-memory catalog.

### Adding the two releases to an existing demo

Run `npm run prisma:seed -- --add-releases` after the trailer migration. The command adds [Avengers: Doomsday](https://www.galaxycine.vn/dat-ve/avengers-doomsday/) and [Dune: Part Three](https://www.galaxycine.vn/dat-ve/dune-3/) if missing. It skips matches by normalized title or trailer, including hidden films. For each new title it looks for up to three free dates in the next ten days in the seeded rooms, leaving 15 minutes between shows. A full calendar or a custom room name can leave a film without screenings. Check the reported count before testing seat selection.

Fresh installations use the normal full seed with 20 current and six upcoming titles. Release windows, prices and screenings are relative demo data. The new entries use Vietnamese posters and the official [Marvel](https://www.youtube.com/watch?v=irVNGjRFZGk) and [Warner Bros.](https://www.youtube.com/watch?v=NdvqHc56lE0) trailers.
