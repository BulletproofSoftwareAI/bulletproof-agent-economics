# Model pricing

Every cost event is priced from a **pricing table**: integer **cents per 1M
units** for input, output and cache-read, keyed by a **tier** name. Money is
never computed in floating point (see `src/metering/cost-calculator.ts`).

## Where the table comes from

The effective table is built once at startup, in this order (later wins):

1. **Built-in defaults** — `MODEL_PRICING` in [`src/types.ts`](../src/types.ts).
   Some entries (sonnet, nano-banana-pro, fable) carry a comment with the
   vendor source and the date they were last checked; the others do not. They
   are defaults only; vendor prices change, so check every rate against your
   own invoices.
2. **Pricing file** — the JSON file named by `ECONOMICS_PRICING_FILE`. It can
   change any built-in tier and **add tiers of your own**.
3. **Environment overrides** — `PRICING_<TIER>_INPUT`, `PRICING_<TIER>_OUTPUT`,
   `PRICING_<TIER>_CACHE`. `<TIER>` is the tier name upper-cased with every
   non-alphanumeric character replaced by `_` (`gemini-flash` →
   `PRICING_GEMINI_FLASH_INPUT`). They also apply to tiers added by the file.

The service validates the whole table at startup. A missing or malformed
file, a negative or fractional rate, an unknown key (typo), a new tier without
`input_cents_per_million`, or an invalid tier name stops the API from starting
with an error that names the problem. It never silently misprices events.

## Built-in tiers

| Tier | Unit convention |
|------|-----------------|
| `haiku`, `sonnet`, `opus`, `fable` | tokens |
| `gemini-flash`, `gemini-pro` | tokens |
| `nano-banana-pro` | 1 image = 1024 units |
| `veo` | 1 second of video = 1 unit |
| `elevenlabs` | 1 character = 1 unit |
| `ollama-local`, `edge-tts` | local, priced at 0 |
| `codex`, `agy` | external CLI on its own subscription, priced at 0 |

You do not have to use any of these. The model router picks among the
built-in tiers, but metering (`POST /economics/events`) and the limit check
(`POST /economics/agents/:id/reservations`) accept **any tier in the loaded table**,
so you can meter models this project has never heard of.

## Updating prices

Start from [`pricing.example.json`](../pricing.example.json):

```json
{
  "tiers": {
    "sonnet": { "input_cents_per_million": 200, "output_cents_per_million": 1000 },
    "example-provider-large": {
      "model_id": "example-provider/large-model",
      "input_cents_per_million": 150,
      "output_cents_per_million": 600,
      "cache_read_cents_per_million": 15
    }
  }
}
```

- Entry fields: `model_id` (optional, defaults to the tier name),
  `input_cents_per_million`, `output_cents_per_million`,
  `cache_read_cents_per_million`. All rates are non-negative integers.
- An entry for a built-in tier changes only the fields it lists.
- A new tier must give `input_cents_per_million`; the other rates default to 0.
- Tier names: lowercase letters, digits, `.`, `_`, `-`, at most 50 characters
  (the same rule the database enforces, migration 010).

Converting a vendor price: **$X per 1M tokens = X × 100 cents per million**.
`$2.50 / MTok` → `250`.

Then:

```bash
export ECONOMICS_PRICING_FILE=/etc/agent-economics/pricing.json
npm start            # or restart the container with the file mounted
```

In Docker, mount the file read-only and point the variable at it:

```yaml
economics-api:
  environment:
    ECONOMICS_PRICING_FILE: /config/pricing.json
  volumes:
    - ./pricing.json:/config/pricing.json:ro
```

The table is read at startup; restart the API after changing the file.
Price changes apply to **new** events only. Recorded events keep the cost they
were charged at; history is never re-priced.

## Upgrading from 1.0.x

- Existing `PRICING_<TIER>_*` variables keep working unchanged.
- Run `npm run migrate` (or the migrations container): migration 010 replaces
  the fixed `routed_tier` allowlist with a name-format check so custom tiers
  can be stored. It only widens what is accepted.
