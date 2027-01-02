import express from "express";
import path from "node:path";
import { createHash, timingSafeEqual } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import OpenAI, { toFile } from "openai";
import { GoogleGenAI } from "@google/genai";
import { z } from "zod";

// Load local .env file when running on Node 20.12+ (ignored in production if absent).
if (typeof process.loadEnvFile === "function") {
  try {
    process.loadEnvFile();
  } catch (error) {
    if (error?.code !== "ENOENT") {
      console.warn("Could not load .env file:", error.message);
    }
  }
}

const app = express();
app.use(express.json({ limit: "25mb" }));

// Return clean JSON error if a client sends malformed JSON or oversized payload.
app.use((err, _req, res, next) => {
  if (err?.type === "entity.parse.failed") {
    return res.status(400).json({ error: "Invalid JSON body." });
  }
  if (err?.type === "entity.too.large") {
    return res.status(413).json({ error: "Request body exceeds the 25MB limit." });
  }
  return next(err);
});

const parsedPort = Number.parseInt(process.env.PORT || "3000", 10);
const PORT = Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 3000;

const authToken = (process.env.MCP_AUTH_TOKEN || "").trim();
const allowUnauthenticated = process.env.ALLOW_UNAUTHENTICATED === "true";
const isProduction = process.env.NODE_ENV === "production";

if (!authToken && !allowUnauthenticated) {
  const msg = "MCP_AUTH_TOKEN is not set. Refusing to start an unauthenticated server. Set MCP_AUTH_TOKEN, or set ALLOW_UNAUTHENTICATED=true for local development only.";
  if (isProduction) {
    console.error(msg);
    process.exit(1);
  } else {
    console.warn(`WARNING: ${msg}`);
  }
}

const OPENAI_TEXT_MODEL = process.env.OPENAI_TEXT_MODEL || "gpt-5.5";
const OPENAI_IMAGE_MODEL = process.env.OPENAI_IMAGE_MODEL || "gpt-image-2.6-flare";
const GEMINI_IMAGE_MODEL = process.env.GEMINI_IMAGE_MODEL || "gemini-2.5-flash-image";

const openai = process.env.OPENAI_API_KEY ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY }) : null;
const gemini = process.env.GEMINI_API_KEY ? new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY }) : null;

const TOOL_NAMES = [
  "chatgpt_ask",
  "openai_image_generate",
  "openai_image_edit",
  "gemini_image_generate",
  "gemini_image_edit",
  "improve_image_prompt",
  "summarize_text",
  "provider_status"
];

function digest(value) {
  return createHash("sha256").update(value, "utf8").digest();
}

function authorized(req) {
  if (!authToken) return allowUnauthenticated;
  const header = req.get("authorization") || "";
  const match = header.match(/^bearer\s+(.+)$/i);
  const supplied = match ? match[1].trim() : "";
  if (!supplied) return false;
  return timingSafeEqual(digest(supplied), digest(authToken));
}

function requireOpenAI() {
  if (!openai) throw new Error("OPENAI_API_KEY is not configured on the server.");
}

function requireGemini() {
  if (!gemini) throw new Error("GEMINI_API_KEY is not configured on the server.");
}

function normalizeBase64Image(input, fallbackMimeType) {
  let raw = input.trim();
  let mimeType = fallbackMimeType;

  const dataUrlMatch = raw.match(/^data:(image\/(?:png|jpeg|webp));base64,([\s\S]+)$/i);
  if (dataUrlMatch) {
    mimeType = dataUrlMatch[1].toLowerCase();
    raw = dataUrlMatch[2];
  }

  const cleaned = raw.replace(/\s+/g, "");
  if (!cleaned || !/^[A-Za-z0-9+/]+=*$/.test(cleaned)) {
    throw new Error("Invalid base64 image data.");
  }

  const buffer = Buffer.from(cleaned, "base64");
  if (buffer.length === 0) {
    throw new Error("Decoded image buffer is empty.");
  }

  return { base64: cleaned, buffer, mimeType };
}

function imageResult(base64, mimeType = "image/png", note = "Image generated.") {
  return {
    content: [
      { type: "text", text: note },
      { type: "image", data: base64, mimeType }
    ]
  };
}

function createMcpServer() {
  const server = new McpServer({
    name: "chatgpt-gemini-multitool",
    version: "1.0.0"
  });

  server.tool(
    "chatgpt_ask",
    "Ask an OpenAI text model a question and return its answer.",
    { prompt: z.string().min(1).max(30000) },
    async ({ prompt }) => {
      requireOpenAI();
      const response = await openai.responses.create({
        model: OPENAI_TEXT_MODEL,
        input: prompt
      });
      return { content: [{ type: "text", text: response.output_text || "No text returned." }] };
    }
  );

  server.tool(
    "openai_image_generate",
    "Generate a new image with the OpenAI Images API. Returns image content.",
    {
      prompt: z.string().min(1).max(10000),
      size: z.enum(["1024x1024", "1024x1536", "1536x1024", "auto"]).default("1024x1024"),
      quality: z.enum(["low", "medium", "high", "auto"]).default("high")
    },
    async ({ prompt, size, quality }) => {
      requireOpenAI();
      const result = await openai.images.generate({
        model: OPENAI_IMAGE_MODEL,
        prompt,
        size,
        quality
      });
      const b64 = result.data?.[0]?.b64_json;
      if (!b64) throw new Error("OpenAI returned no image data.");
      return imageResult(b64, "image/png", "Generated with the OpenAI Images API.");
    }
  );

  server.tool(
    "openai_image_edit",
    "Edit an image using OpenAI. Supply the source image as base64 without a data-URL prefix.",
    {
      prompt: z.string().min(1).max(10000),
      image_base64: z.string().min(20),
      filename: z.string().default("input.png"),
      mime_type: z.enum(["image/png", "image/jpeg", "image/webp"]).default("image/png")
    },
    async ({ prompt, image_base64, filename, mime_type }) => {
      requireOpenAI();
      const { buffer, mimeType } = normalizeBase64Image(image_base64, mime_type);
      const safeName = path.basename(filename || "input.png") || "input.png";
      const file = await toFile(buffer, safeName, { type: mimeType });
      const result = await openai.images.edit({
        model: OPENAI_IMAGE_MODEL,
        image: file,
        prompt
      });
      const b64 = result.data?.[0]?.b64_json;
      if (!b64) throw new Error("OpenAI returned no edited image data.");
      return imageResult(b64, "image/png", "Edited with the OpenAI Images API.");
    }
  );

  server.tool(
    "gemini_image_generate",
    "Generate an image with the Google Gemini API. Returns image content.",
    { prompt: z.string().min(1).max(10000) },
    async ({ prompt }) => {
      requireGemini();
      const response = await gemini.models.generateContent({
        model: GEMINI_IMAGE_MODEL,
        contents: prompt,
        config: { responseModalities: ["IMAGE", "TEXT"] }
      });
      const parts = response.candidates?.[0]?.content?.parts || [];
      const imagePart = parts.find(p => p.inlineData?.data);
      if (!imagePart) {
        const textPart = parts.find(p => p.text)?.text || "Gemini returned no image.";
        return { content: [{ type: "text", text: textPart }], isError: true };
      }
      return imageResult(
        imagePart.inlineData.data,
        imagePart.inlineData.mimeType || "image/png",
        "Generated with the Google Gemini image API."
      );
    }
  );

  server.tool(
    "gemini_image_edit",
    "Edit an image with Gemini. Supply the source image as base64 without a data-URL prefix.",
    {
      prompt: z.string().min(1).max(10000),
      image_base64: z.string().min(20),
      mime_type: z.enum(["image/png", "image/jpeg", "image/webp"]).default("image/png")
    },
    async ({ prompt, image_base64, mime_type }) => {
      requireGemini();
      const { base64, mimeType } = normalizeBase64Image(image_base64, mime_type);
      const response = await gemini.models.generateContent({
        model: GEMINI_IMAGE_MODEL,
        contents: [
          { inlineData: { mimeType, data: base64 } },
          { text: prompt }
        ],
        config: { responseModalities: ["IMAGE", "TEXT"] }
      });
      const parts = response.candidates?.[0]?.content?.parts || [];
      const imagePart = parts.find(p => p.inlineData?.data);
      if (!imagePart) {
        const textPart = parts.find(p => p.text)?.text || "Gemini returned no edited image.";
        return { content: [{ type: "text", text: textPart }], isError: true };
      }
      return imageResult(
        imagePart.inlineData.data,
        imagePart.inlineData.mimeType || "image/png",
        "Edited with the Google Gemini image API."
      );
    }
  );

  server.tool(
    "improve_image_prompt",
    "Rewrite a rough image idea into a detailed, well-structured image-generation prompt.",
    { idea: z.string().min(1).max(10000), style: z.string().max(500).optional() },
    async ({ idea, style }) => {
      requireOpenAI();
      const styleLine = style ? ` Preferred style: ${style}.` : "";
      const response = await openai.responses.create({
        model: OPENAI_TEXT_MODEL,
        input: `Turn this idea into a clear, detailed image-generation prompt. Preserve the user's intent. Do not add text or logos unless requested.${styleLine}\n\nIdea:\n${idea}`
      });
      return { content: [{ type: "text", text: response.output_text || "No prompt returned." }] };
    }
  );

  server.tool(
    "summarize_text",
    "Summarize text into key points.",
    { text: z.string().min(1).max(40000), length: z.enum(["short", "medium", "detailed"]).default("medium") },
    async ({ text, length }) => {
      requireOpenAI();
      const response = await openai.responses.create({
        model: OPENAI_TEXT_MODEL,
        input: `Summarize the following text. Desired length: ${length}. Use clear headings and key points where useful.\n\n${text}`
      });
      return { content: [{ type: "text", text: response.output_text || "No summary returned." }] };
    }
  );

  server.tool(
    "provider_status",
    "Check which provider API keys are configured on this MCP server. Does not reveal keys.",
    {},
    async () => ({
      content: [{
        type: "text",
        text: JSON.stringify({
          openai_configured: Boolean(openai),
          gemini_configured: Boolean(gemini),
          auth_enabled: Boolean(authToken),
          models: {
            openai_text: OPENAI_TEXT_MODEL,
            openai_image: OPENAI_IMAGE_MODEL,
            gemini_image: GEMINI_IMAGE_MODEL
          },
          tools: TOOL_NAMES
        }, null, 2)
      }]
    })
  );

  return server;
}

app.get("/health", (_req, res) => res.json({ ok: true, service: "chatgpt-gemini-mcp" }));

app.all("/mcp", async (req, res) => {
  if (!authorized(req)) {
    return res.status(401).json({
      jsonrpc: "2.0",
      error: { code: -32001, message: "Unauthorized. Provide Authorization: Bearer <MCP_AUTH_TOKEN>." },
      id: null
    });
  }
  if (req.method !== "POST") {
    res.set("Allow", "POST");
    return res.status(405).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed. Use MCP Streamable HTTP POST." },
      id: null
    });
  }

  const server = createMcpServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => {
    void transport.close().catch(() => {});
    void server.close().catch(() => {});
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    console.error("MCP request failed:", error);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "MCP request failed." },
        id: null
      });
    }
  }
});

const httpServer = app.listen(PORT, "0.0.0.0", () => {
  console.log(`ChatGPT × Gemini MCP listening on port ${PORT}`);
});

function shutdown(signal) {
  console.log(`Received ${signal}, shutting down gracefully...`);
  httpServer.close(() => {
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
