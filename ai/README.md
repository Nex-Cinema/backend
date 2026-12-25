# Nex AI ticket planning

The Express API can plan a visit using just the existing MySQL catalog, schedule, seat prices and holds. The optional CPU worker adds Vietnamese transcription, speech synthesis and multilingual similarity scoring. Optional Nex AI cloud calls and text chat share the same cinema tools.

## Enable local speech

Run these commands in the backend directory on the same machine as the API. A fresh installation needs Python 3, [uv](https://docs.astral.sh/uv/) and internet access during setup.

```sh
python3 ai/download_models.py
uv run --python 3.12 --script ai/local_ai.py
```

The downloader pins model revisions and verifies eight files against `ai/models.sha256`. Allow about 430 MiB for the models plus the Python environment. Set `NEX_MODEL_DIR` for both commands if you want a location other than `~/.cache/nex-cinema`. Re-running the downloader repairs missing or incomplete files.

Set `NEX_LOCAL_AI_PORT=5049` in the backend's untracked `.env` and restart Express. The worker defaults to 5049. For another port, export the same variable to the Python process. It binds only to `127.0.0.1`. Keep that internal port off public networks. The web client only needs the existing Express API.

```sh
curl -fsS http://127.0.0.1:5049/health -o /dev/null
curl -fsS http://localhost:5048/api/v1/assistant/capabilities
curl -fsS -H 'Content-Type: application/json' \
  -d '{"message":"Hai vé phim hành động sau 19h dưới 250k"}' \
  http://localhost:5048/api/v1/assistant/plan
```

Replace 5048 with your actual API port. The ordinary backend defaults to 5000. The local preview uses 5048. Blank `NEX_LOCAL_AI_PORT` disables the worker. Text filters, title aliases, exact seat selection, pricing and the ordinary booking experience remain available. Mood searches fall back to catalog word overlap and may have lower recall.

## Sources and limits

| Task | Data and model |
| --- | --- |
| Speech to text | [VinAI PhoWhisper small](https://huggingface.co/vinai/PhoWhisper-small) in a pinned [CTranslate2 int8 conversion](https://huggingface.co/mrdoanit/PhoWhisper-small-ct2-int8) listed under BSD-3-Clause. The worker uses Vietnamese recognition and voice activity detection. |
| Similarity | [Quantized multilingual MiniLM](https://huggingface.co/Xenova/paraphrase-multilingual-MiniLM-L12-v2) from [Sentence Transformers](https://huggingface.co/sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2). The source model card lists Apache-2.0. Ranking uses normalized mean-pooled embeddings and keyword overlap. |
| Spoken replies | [Piper vi_VN vais1000 medium](https://huggingface.co/rhasspy/piper-voices/blob/main/vi/vi_VN/vais1000/medium/MODEL_CARD). The voice card credits the [VAIS-1000 speech corpus](https://ieee-dataport.org/documents/vais-1000-vietnamese-speech-synthesis-corpus) under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). |

Model files are downloaded separately. Check the terms of the runtime, models and datasets for the intended distribution. Speech recognition can mishear foreign titles or seat numbers. Customers review visible criteria and seats before acting. The planner supports common Vietnamese booking expressions and some English text. It is a bounded cinema assistant, with default group size two and a maximum of eight guests. A free-form topic is a ranking signal. Family requests restrict the catalog to P-rated movies.

## Public contract

All routes are relative to `/api/v1/assistant`. Responses use the application's `success / message / data` envelope and set `Cache-Control: no-store`.

| Request | Behavior |
| --- | --- |
| `GET /capabilities` | Returns booleans `local` and `realtime`. No keys or SDP. |
| `POST /plan` | JSON with a message, previous preferences or both. Optional `choices` contains at most three prior showtime IDs. `focus` is the selected ID and `narrate` requests a short WAV reply. Returns live proposals, follow-up criteria and any explicit alternatives. |
| `POST /listen` | An octet stream of 16 kHz mono signed 16-bit little-endian PCM between 6,400 and 640,000 bytes. Returns the recognized text. |
| `GET /movies?day=upcoming` | Public film descriptions for scheduled screenings. The other supported values are `today` and `tomorrow`. |
| `POST /chat` | Signed-in CUSTOMER only. Accepts a planner input and bounded conversation history. At most one read-only cinema lookup is permitted per turn. |
| `POST /realtime` | Signed-in CUSTOMER only. Sends the SDP offer with the backend key and returns an SDP answer. |
| `POST /call-health` | Accepts bounded diagnostic counters for an active call. It rejects recordings, transcripts and free text. |
| `POST /preview-call` and `POST /preview-chat` | Dedicated loopback preview bridge. Requires an independent server credential. These routes grant no customer privileges. |

See [the validated request](../src/modules/booking/assistant/contract.ts) and [planner](../src/modules/booking/assistant/planner.ts). The API checks the cinema clock in UTC+7, searches the next 30 calendar days by default and reads seat inventory in batches. Available capacity counts people. The price range considers valid blocks for the requested group and filters. It sums billing units, including the single charge for a double seat. No seat may be suggested across a gap or in violation of the reservation module's single-seat rule.

The model has no direct access to booking or payment APIs. The client checks current inventory, seat identities and prices. In the regular app the authenticated customer confirms a hold on screen. In the sample cinema a clearly authorized spoken request can also start a temporary hold for the exact seats on screen. A typed message, a tool argument or an old transcript cannot stand in for that request. If the client supplies `TongTienDuKien`, both the hold and checkout operations reject a price change with HTTP 409. The price comes from the database. A quoted total can only stop an operation. A seat-map read with `?after=<PhienBan>` waits for notifications for up to 18 seconds. Notifications and request rate limits are process-local. Every response reads the database again, including on timeout. For multiple replicas use shared quotas and optionally a shared event broker for faster updates.

## Seat availability and checkout

The regular frontend subscribes to the Socket.IO room for the selected showtime. Forward `/socket.io` with WebSocket upgrades as well as `/api/v1`. For local development, set `FRONTEND_URL` to the exact web origin.

`GET /api/v1/suat-chieu/:id/ghe` returns a `PhienBan` cursor alongside the seat map. HTTP-only clients can pass the previous cursor as `?after=N` to wait up to 18 seconds for a change. Cursors and notifications are process-local. Every timeout or notification reads inventory from the database, and the booking transaction makes the final availability check.

A client may send `TongTienDuKien` in VND with a seat hold or checkout. If the server price differs, the operation returns 409. The amount charged still comes from the database. Reuse the same `Idempotency-Key` when retrying the same checkout request.

## Reverse proxies and local inference limits

Direct connections ignore forwarded addresses. When using a reverse proxy, set `TRUSTED_PROXY_CIDRS` to the comma-separated IP addresses or networks of the proxies that connect to Express. For example, use `127.0.0.1,::1` only when the proxy runs on the same host and only trusted clients can reach the app on loopback. Configure the edge to replace forwarded headers from untrusted clients. See [Express behind proxies](https://expressjs.com/en/guide/behind-proxies/). An invalid list disables trust. This setting also applies to authentication limits and the 16 concurrent seat-map waits per client.

Keep `NEX_LOCAL_AI_PORT` empty unless the worker is needed. Before opening local inference to the public, cap request sizes, concurrent requests, and shared quotas at the ingress. Per API process and client address, `/listen` accepts 10 requests per minute and returns 429 with `Retry-After` when exhausted. `/plan` accepts 45 requests per minute and can synthesize up to 10 replies per minute. Extra replies retain the text. Only one request per model runs at a time in each process.

If the optional preview credential file is missing or unreadable, regular customer access remains available and preview requests are denied. Failed cloud requests log the operation (`chat` or `realtime`) with an HTTP status or a transport category. Request and response contents are excluded.

## Audio and credentials

Local voice sends each utterance to Express and its loopback worker. The worker processes audio in memory. Its only inference cache contains public movie vectors. The client keeps a short in-memory conversation and discards reply audio from history. Avoid logging request bodies, audio, transcripts, QR codes or SDP at a reverse proxy.

The browser fallback requests separate consent for one phrase because [browser speech recognition](https://developer.mozilla.org/en-US/docs/Web/API/SpeechRecognition) may use an external service. A microphone requires user permission and a secure browser context such as HTTPS or localhost.

Set `NEX_REALTIME_API_KEY` only in the backend environment. The default models are `gpt-realtime-2.1` for speech and `gpt-5.4-mini` for chat. Use `NEX_REALTIME_MODEL` and `NEX_CHAT_MODEL` for overrides. Without a key the paid paths stay disabled. Keep account budgets and shared quotas in place for public use.

Signed-in customers can select **Gọi Nex AI**. The private Site can authorize conversation separately through the local relay. The preview API only checks a `NEX_PREVIEW_VOICE_KEY_FILE` when bound to loopback and accepts the key from the relay on a loopback connection. The relay verifies Site access before marking a request as a preview visitor. Never forward an untrusted client’s preview header. The preview identity cannot place a hold.

Audio in a live call and messages in cloud chat go to the configured service and may incur charges. Opening the assistant alone does not start the microphone. When switching modes, the browser supplies at most eight recent messages of 450 characters each plus the selected public film and showtime when applicable. The chat request sets `store: false`. Keep recordings, credentials and SDP out of application logs.

The assistant can discuss film without a lookup. `list_movies` reads the public program. `find_tickets` sends the actual seat and price facts for the requested group. The voice-only `wait_for_user` returns control to the caller without requesting a spoken follow-up. `select_seats` inspects or changes the current draft using seat labels or relative movements. `prepare_booking` requests `review` or `hold` for `selected`, `first`, `second` or `third` in the proposal. Only `selected` is eligible for the voice shortcut in the sample cinema. The browser resolves the choice and verifies the transcript of that turn. Additional arguments are rejected. The tool cannot supply prices, seat IDs, authentication data or a confirmation. `end_call` requests a hangup when the conversation ends. Playback finishes before shutdown. An interruption cancels the hangup. Silence alone never ends the call. After the reservation API acknowledges the selected seats, the client updates the call context. An idle call can give a short spoken acknowledgement with all tools disabled. Speaking, muted or reconnecting calls skip the announcement. When a caller interrupts, the WebRTC service clears unheard output. Both microphone and playback tracks remain in the call. The client discards any unfinished lookup and incomplete caption. See [WebRTC setup](https://developers.openai.com/api/docs/guides/voice-webrtc?voice-api=realtime), [turn detection](https://developers.openai.com/api/docs/guides/realtime-vad) and [interruption handling](https://developers.openai.com/api/docs/guides/realtime-conversations#interruption-and-truncation).

### Correcting a film or genre

The planner matches full titles and aliases, then checks which ones the person actually requested. For example, “Không phải Endgame, phim hoạt hình cơ” keeps the group size, budget and day, drops the old show and room-specific seats, and excludes the rejected film. A refusal without a replacement asks what the customer wants to see. An explicit genre change during an active text search uses the new inventory for one reply.

In a call, native speech handles ordinary conversation. When the current trusted final transcript or a typed message clearly switches away from the displayed genre, the browser invalidates the unheld draft and reads the live schedule. The replacement response uses [scoped input](https://developers.openai.com/api/docs/guides/realtime-conversations/) with a category and public results. It has no booking tools. Each replacement has a per-call sequence number so a delayed reply cannot take over the next turn. A caller can still interrupt it. Existing holds and checkout stay locked.

In casual discussion this check leaves an appropriate spoken answer alone. It can stop a return to a known incompatible title from the current film guide or recover a short correction mistaken for silence. It does not classify arbitrary film names or assume that the independent transcript always matches what the model heard.

### Speaking pace

New live calls use `audio.output.speed` of 1.1 with the same voice. The conversation instructions favor short, natural pauses and clear film titles, times and prices. Playback speed is independent of the caller's microphone and turn detection. Start a fresh call to pick up a server configuration change.

### Time to first audio

The voice session uses [server-side turn detection](https://developers.openai.com/api/docs/guides/realtime-vad) with a 520 ms end-of-speech window, 480 ms of pre-roll and a threshold of 0.5. This is one component of latency. Audio transport, generation and playback take additional time. Leave automatic interruption enabled. The model can return `wait_for_user` for a pause, an unfinished thought or background sound. Test varied speech rates and room noise when tuning detection.

The two live cinema reads ask for a brief [spoken update](https://developers.openai.com/api/docs/guides/voice-prompting#use-preambles-intentionally) in the `commentary` phase of the tool response. The page starts the read on a completed function call while that audio plays. The final answer comes from freshly returned facts. Neither `wait_for_user` nor plain text chat uses these spoken updates. No prerecorded acknowledgement or extra model request for filler is needed. As with other model output, phrasing and timing vary.

### Diagnosing live calls

The live model listens to audio. Vietnamese input captions arrive separately and may arrive after playback starts. The independent recognizer uses [structured keyword hints](https://developers.openai.com/api/docs/guides/transcription) for cinema vocabulary and each supported ticket quantity. It has no free-form prompt or film list. The browser pairs final recognition with its source turn, drops implausibly long text on short input and never replays unverified voice captions as typed user context. Voice shortcuts require confirmation from the current turn. An uncertain transcript, an ambiguous farewell or a likely speaker echo cannot confirm a hold or hangup.

A successful call returns a random support code and a separate, single-call write key. The optional `POST /api/v1/assistant/call-health` route accepts only bounded integer counters and enumerated states. Write access ends at call completion or after 65 minutes. For up to 30 seconds after completion the endpoint quietly acknowledges late packets without writing them. It cannot open a call or read reports. The console records `nex-call` with a server timestamp and the support code. Reports come at connection, about every 20 seconds, on hiding the tab and on exit. Updates are rate limited and best effort. A killed browser may leave only the last progress report. Use the console log retention settings of the deployment.

* Compare `sound` (sample intervals with mic energy) with `sent` (intervals with increasing outgoing packet counts). Silence or unavailable stats can also yield low numbers. Neither counter demonstrates that a person spoke.
* `starts` and `stops` count server detection events. `recognized`, `unclear` and `late` describe the separate transcript. `replies` includes acknowledgements as well as answers. `lastDelayMs` measures from the last detected speech stop to the first playback event in the browser.
* `redirects` counts narrowly scoped topic replacements in the browser. A normal conversational response can follow a correction with zero redirects. The counter contains no category, film title or transcript. Older clients omit it.
* `echo` is the setting reported by the browser. `overlaps` includes deliberate interruptions. `similar` is a possible long repetition during playback. Neither proves acoustic echo.
* Never add text, identifiers from the provider, raw device labels, media, request bodies, credentials or unfiltered RTC statistics to logs.

## Verification

Use a separate disposable schema, such as `nex_cinema_test`. Copy `.env.test.example` to `.env.test`, point it exclusively at this schema and create the Prisma tables there. The test suites clear fixture tables. The test setup refuses database names without the required test suffix. The PayOS values in the example are inert placeholders for the mocked payment suite.

```sh
npm run build
npm test -- --silent
```

Browser tests in the frontend also exercise real local recognition and speech playback using synthesized microphone input. No paid account is required.
