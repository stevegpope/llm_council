# LLM Council

LLM Council is a browser-only web app for running and comparing models
through provider APIs.

## Run locally

```sh
npx wrangler pages dev cloudflare/public
```

Open the local Pages URL printed by Wrangler.

Model discovery tests every ranked candidate with a short generation prompt
capped at 128 output tokens. These calls may incur provider charges.

Discovery adds all ranked candidates and selects the first 6 that pass the
test. There is no model-count cap when running a council.

Passing models are remembered per provider in browser `localStorage`. Repeat
discoveries keep previously discovered models in the list and only live-test
new catalog candidates, reducing repeat API charges. Models that fail a run
are still retested on the next discovery.

## Deploy to Cloudflare Pages

For a Git-connected Pages project, use the repository root, no build command,
and `cloudflare/public` as the build output directory. To deploy directly:

```sh
npx wrangler pages deploy cloudflare/public --project-name llm-council-static
```

The app is entirely browser-based. Provider keys, prompt, model selections,
judge, and timeout are saved in browser `localStorage`.
Local storage is not encrypted, so use only a browser profile you control.

Because requests originate in the browser, providers must allow CORS. Direct
preflight checks succeeded for OpenAI, OpenRouter, Gemini, xAI, Mistral,
DeepSeek, Groq, Together, and Perplexity. Unsupported browser-CORS providers
such as Anthropic and NVIDIA are not offered by the app.
