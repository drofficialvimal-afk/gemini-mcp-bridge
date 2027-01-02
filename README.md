# ChatGPT × Gemini Multi-Tool MCP Server

Cloud-ready Model Context Protocol (MCP) server using Streamable HTTP.

## What it provides

| Tool | Purpose |
|---|---|
| `chatgpt_ask` | Ask an OpenAI text model |
| `openai_image_generate` | Generate images using OpenAI Images API |
| `openai_image_edit` | Edit a supplied image using OpenAI |
| `gemini_image_generate` | Generate images using Gemini |
| `gemini_image_edit` | Edit a supplied image using Gemini |
| `improve_image_prompt` | Turn an idea into a detailed image prompt |
| `summarize_text` | Summarize supplied text |
| `provider_status` | Check whether provider keys are configured |

**Important:** This server uses OpenAI's public API and Google's Gemini API. It does not remotely operate the ChatGPT consumer app or expose ChatGPT's private in-app image engine. API usage may be billed separately from ChatGPT or Gemini subscriptions.

## Requirements

- Node.js 20+ (or Docker)
- An OpenAI API key for OpenAI tools
- A Google Gemini API key for Gemini tools
- A cloud host that supports a long-running Node/Docker web service

## Run locally

1. Copy `.env.example` to `.env`.
2. Put your API keys and a long random `MCP_AUTH_TOKEN` in `.env`.
3. Install and run:

   ```bash
   npm install
   npm start
   ```

4. Health check: `http://localhost:3000/health`
5. MCP endpoint: `http://localhost:3000/mcp`

Never commit `.env`, API keys, or your MCP auth token.

## Deploy to Render

1. Create a private GitHub repository and upload this project.
2. In Render, create a new **Web Service** from that repository. Docker is detected from `Dockerfile`.
3. Add these environment variables in Render:
   - `OPENAI_API_KEY`
   - `GEMINI_API_KEY`
   - `MCP_AUTH_TOKEN` (use a long random secret)
4. Deploy. Your endpoint will be `https://YOUR-SERVICE.onrender.com/mcp`.
5. Test `https://YOUR-SERVICE.onrender.com/health`.

The included `render.yaml` is a starting blueprint. Review the selected plan and any hosting costs before deploying.

## Connect an MCP client

Use the deployed HTTPS `/mcp` endpoint and configure the client to send this header:

```http
Authorization: Bearer YOUR_MCP_AUTH_TOKEN
```

MCP clients differ in whether they support remote Streamable HTTP servers and custom authorization headers. Use a client that explicitly supports remote MCP over Streamable HTTP. Gemini's consumer Android app does not automatically accept arbitrary MCP server URLs; use a Gemini-compatible MCP client/host that supports remote MCP, or a supported developer environment. Do not paste API keys into chat prompts.

## Image inputs for edit tools

For `openai_image_edit` and `gemini_image_edit`, pass the image bytes as base64 only (remove the `data:image/png;base64,` prefix). Set `mime_type` to the actual file type. The output is returned as MCP image content.

## Model configuration

Set model names through environment variables:
- `OPENAI_TEXT_MODEL`
- `OPENAI_IMAGE_MODEL`
- `GEMINI_IMAGE_MODEL`

Defaults in this starter are examples; change them to models enabled for your provider account. Image model access and organization verification may be required by OpenAI.

## Security notes

- Keep `MCP_AUTH_TOKEN` enabled for any public deployment.
- Store provider keys only as cloud environment secrets.
- Use HTTPS only in production.
- Restrict access to trusted MCP clients; add rate limits and per-user auth before sharing publicly.
- Image and text requests can incur provider charges.
- Do not expose this endpoint without authentication.
