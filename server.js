import express from "express";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import OpenAI, { toFile } from "openai";
import { GoogleGenAI } from "@google/genai";
import { z } from "zod";

const app = express();
app.use(express.json({ limit: "25mb" }));

const PORT = Number(process.env.PORT || 3000);
const authToken = process.env.MCP_AUTH_TOKEN || "";
const openai = process.env.OPENAI_API_KEY ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY }) : null;
const gemini = process.env.GEMINI_API_KEY ? new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY }) : null;

function authorized(req) {
  if (!authToken) return true; // Set MCP_AUTH_TOKEN in every public deployment.
  const header = req.get("authorization") || "";
  const supplied = header.startsWith("Bearer ") ? header.slice(7) : "";
  const a = Buffer.from(supplied);
  const b = Buffer.from(authToken);
  return a.length === b.length && timingSafeEqual(a, b);
}

function requireOpenAI() {
  if (!openai) throw new Error("OPENAI_API_KEY is not configured on the server.");
}
function requireGemini() {
  if (!gemini) throw new Error("GEMINI_API_KEY is not configured on the server.");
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
        model: process.env.OPENAI_TEXT_MODEL || "gpt-5.5",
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
        model: process.env.OPENAI_IMAGE_MODEL || "gpt-image-2.6-flare",
        prompt, size, quality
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
      const buffer = Buffer.from(image_base64, "base64");
      const file = await toFile(buffer, filename, { type: mime_type });
      const result = await openai.images.edit({
        model: process.env.OPENAI_IMAGE_MODEL || "gpt-image-2.6-flare",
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
        model: process.env.GEMINI_IMAGE_MODEL || "gemini-2.5-flash-image",
        contents: prompt,
        config: { responseModalities: ["IMAGE", "TEXT"] }
      });
      const parts = response.candidates?.[0]?.content?.parts || [];
      const imagePart = parts.find(p => p.inlineData?.data);
      if (!imagePart) {
        const textPart = parts.find(p => p.text)?.text || "Gemini returned no image.";
        return { content: [{ type: "text", text: textPart }] };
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
      const response = await gemini.models.generateContent({
        model: process.env.GEMINI_IMAGE_MODEL || "gemini-2.5-flash-image",
        contents: [
          { inlineData: { mimeType: mime_type, data: image_base64 } },
          { text: prompt }
        ],
        config: { responseModalities: ["IMAGE", "TEXT"] }
      });
      const parts = response.candidates?.[0]?.content?.parts || [];
      const imagePart = parts.find(p => p.inlineData?.data);
      if (!imagePart) {
        const textPart = parts.find(p => p.text)?.text || "Gemini returned no edited image.";
        return { content: [{ type: "text", text: textPart }] };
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
      const response = await openai.responses.create({
        model: process.env.OPENAI_TEXT_MODEL || "gpt-5.5",
        input: `Turn this idea into a clear, detailed image-generation prompt. Preserve the user's intent. Do not add text or logos unless requested. ${style ? `Preferred style: ${style}.` : ""}\n\nIdea:\n${idea}`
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
        model: process.env.OPENAI_TEXT_MODEL || "gpt-5.5",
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
          tools: ["chatgpt_ask", "openai_image_generate", "openai_image_edit", "gemini_image_generate", "gemini_image_edit", "improve_image_prompt", "summarize_text", "provider_status"]
        }, null, 2)
      }]
    })
  );

  return server;
}

app.get("/health", (_req, res) => res.json({ ok: true, service: "chatgpt-gemini-mcp" }));
app.all("/mcp", async (req, res) => {
  if (!authorized(req)) return res.status(401).json({ error: "Unauthorized. Provide Authorization: Bearer <MCP_AUTH_TOKEN>." });
  if (req.method !== "POST") return res.status(405).json({ error: "Use MCP Streamable HTTP POST." });

  const server = createMcpServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => { transport.close(); server.close(); });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    console.error("MCP request failed:", error);
    if (!res.headersSent) res.status(500).json({ error: "MCP request failed." });
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`ChatGPT × Gemini MCP listening on port ${PORT}`);
});
