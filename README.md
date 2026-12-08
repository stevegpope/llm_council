# LLM Council

LLM Council can run as a Windows desktop app, from the command line, or as a
private browser app.

## Run the web app locally

Install dependencies, set a private web password, and start the server:

```powershell
.\.venv\Scripts\python.exe -m pip install -r requirements-web.txt
$env:WEB_PASSWORD = "choose-a-long-private-password"
$env:WEB_COOKIE_SECURE = "0"
.\.venv\Scripts\python.exe web_server.py
```

Open <http://127.0.0.1:8000>. Sign in, enter provider API keys, and use model
specs such as `gemini:gemini-4-hydrogen` or
`openrouter:google/gemini-3.1-pro`.

Provider keys are held in server memory for the signed-in session only. They
are not returned to the browser or written to disk. Sessions expire after 12
hours of inactivity. Prompts and model responses are not written to disk;
temporary run files are discarded when the run finishes, while progress and
responses remain in memory for up to one hour for polling. Signing out clears
that session's keys and cancels its active run.

Model discovery offers three validation modes:

- **Live test call** makes a generation request capped at 8 output tokens. It
  confirms the model can answer now, but may use a small amount of quota or
  incur a small charge.
- **Catalog only** makes no generation request and uses the provider's model
  listing. It confirms the model is listed (and, for Gemini, advertises
  `generateContent`), but cannot confirm current quota or successful inference.
- **Rank only** selects candidates without validating them.

## Cloudflare Pages static app

The static JavaScript app is in `cloudflare/public`. It has no Pages Functions
or server-side proxy: discovery and model calls go directly from each user's
browser to the provider APIs.

Discovery defaults to adding up to 10 models per provider to the model list;
the first 12 overall are selected. Live testing can verify more candidates
than it adds, but all 10 listed candidates remain available. Run responses
appear in a wrapping model selector with Consensus as the prominent default
view; failed models are automatically deselected and remembered.

For a Git-connected Pages project, use the repository root, no build command,
and `cloudflare/public` as the build output directory. Alternatively, deploy
with Wrangler:

```sh
npx wrangler pages deploy cloudflare/public --project-name llm-council-static
```

For local preview, run `npx wrangler pages dev cloudflare/public`.

Provider keys, prompt, model selections (including failed-model markers),
judge, and timeout are saved in that browser's `localStorage`; they are not
sent to an LLM Council server. Local storage is not encrypted, so use only a
browser profile you control and clear saved data when finished. You can
optionally protect the Pages site with Cloudflare Access; the app itself has
no login backend.

Because calls originate in the browser, each provider must allow CORS. Direct
preflight checks succeeded for OpenAI, OpenRouter, Gemini, xAI, Mistral,
DeepSeek, Groq, Together, and Perplexity. Anthropic and NVIDIA did not return
the required allow-origin header in those checks. Browser code cannot bypass
that restriction, and this app has no proxy; use a browser-accessible provider
such as OpenRouter, or add a server-side proxy if those APIs are required.
The desktop and FastAPI server versions call providers server-side, so NVIDIA
discovery works there without browser CORS restrictions. NVIDIA also blocks
the browser's chat-completions request, so probing model IDs one at a time
cannot work around the catalog restriction.

## Host it online

The included `Dockerfile` builds the web app. Configure a `WEB_PASSWORD` of at
least 7 characters as a secret in the hosting platform, and place the app
behind HTTPS. The container enables secure cookies by default; the app
intentionally has no default password and refuses to start without a
`WEB_PASSWORD` of at least 7 characters.

```sh
docker build -t llm-council .
docker run --rm -p 8000:8000 \
  -e WEB_PASSWORD="$WEB_PASSWORD" \
  llm-council
```

Use the platform's secret manager instead of committing credentials or putting
them in a Docker image. Keep the service private or protected by the configured
password; anyone who can sign in can submit requests using the API keys they
enter. The `docker run` example assumes an HTTPS reverse proxy or hosting
platform in front of the container. For a direct local HTTP test only, pass
`-e WEB_COOKIE_SECURE=0`. Use one server process/replica: sessions and job
state are held in memory and are not shared across replicas. If a reverse proxy
sits in front of the app, configure `FORWARDED_ALLOW_IPS` to its trusted IP so
login throttling sees client addresses. HTTPS is required when the app is
accessible outside a trusted local network.
