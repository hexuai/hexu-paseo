# Loopback LLM proxy

The proxy is off by default. Enable it in the daemon home’s `config.json` or run
`hexu proxy enable`. Apply changes when you start or restart the daemon. Use
`hexu proxy status` to print the saved setting and the local base URL. Use
`hexu proxy disable` to turn it off on the next start. The CLI accepts
`--home <directory>` to select the daemon home.

## Configure providers

Add a top-level `proxy` section. Each backend must speak OpenAI Chat
Completions. Point `baseUrl` to the backend’s API root, including a version path
if the backend uses one. Hexu appends `/chat/completions`.

```json
{
  "proxy": {
    "enabled": true,
    "port": 17922,
    "tokenEnv": "HEXU_PROXY_TOKEN",
    "providers": {
      "primary": {
        "baseUrl": "http://127.0.0.1:8000/v1",
        "models": ["main-model"]
      },
      "backup": {
        "baseUrl": "http://127.0.0.1:8001/v1",
        "models": ["backup-model"],
        "apiKeyEnv": "BACKUP_API_KEY"
      }
    },
    "aliases": {
      "chat": [{ "provider": "primary", "model": "main-model" }]
    },
    "fallbackChain": [{ "provider": "backup", "model": "backup-model" }]
  }
}
```

The proxy also reads enabled `agents.providers` entries that declare
`env.OPENAI_BASE_URL` and static models. Use those entries only if the endpoint
serves Chat Completions. An explicit entry in `proxy.providers` takes precedence
for the same provider ID.

A request for `chat` tries the alias targets in order, then the global chain.
Clients may also request `provider/model` or a model ID unique across providers.
When a global chain exists, the `default` model starts with its first entry.
Duplicate targets are tried once per request.

## Connect a client

Set the client’s base URL to `http://127.0.0.1:17922/v1`. The listener uses
IPv4 loopback and requires the loopback address in the HTTP Host header.
When `tokenEnv` is set, supply that environment variable to the daemon and send
its value as the client’s bearer token. Supply backend keys such as
`BACKUP_API_KEY` separately to the daemon. To allow local requests without
proxy authentication, omit `tokenEnv`.

```sh
curl -H "Authorization: Bearer ${HEXU_PROXY_TOKEN}" http://127.0.0.1:17922/v1/models
curl http://127.0.0.1:17922/v1/chat/completions \
  -H "Authorization: Bearer ${HEXU_PROXY_TOKEN}" \
  -H 'Content-Type: application/json' \
  -d '{"model":"chat","messages":[{"role":"user","content":"Hello"}],"stream":true}'
```

Hexu tries the next backend after a rate limit, explicit quota exhaustion,
server error, or transport failure. During streaming, it switches only before
emitting the first output. Check `X-Hexu-Provider` and `X-Hexu-Fallback-Count`
on a successful response for the serving backend and number of earlier attempts.
