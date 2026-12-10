const fs = require("fs/promises");
const path = require("path");
const express = require("express");
const { z } = require("zod");
const { McpServer, createMcpHandler } = require("@modelcontextprotocol/server");
const { toNodeHandler } = require("@modelcontextprotocol/node");
const { mcpAuthLimiter, mcpLimiter, apiLimiter } = require("../middleware/rateLimiters");
const { authenticateApiToken, verifyAllowedOrigin } = require("../middleware/auth");
const { getId, recacheTaxa } = require("../services/identification");
const { ImageError, toImage, imageFromBase64 } = require("../services/imageData");
const {
  UPLOAD_ID,
  isUploadId,
  isUploadKey,
  makeUploadId,
  makeUploadKey,
  saveUpload,
  loadUpload
} = require("../services/uploads");
const { publicBaseUrl, getPictureUrl } = require("../services/pictures");
const { writelog, writeErrorLog, writeRejectionLog } = require("../services/logging");

const BODY_LIMIT = "30mb";
const MAX_IMAGES = 10;
const PICTURE_SIZE = 512;
const PUBLIC_HOST = /^ai(\.test)?\.artsdatabanken\.no$/;
const UPLOAD_PAGE = path.resolve(__dirname, "../resources/mcpUpload.html");

const rejectSignedTokens = (req, res, next) => {
  if (!req.auth?.secret) return next();

  writeRejectionLog(req, req.auth, "mcp: token requires signing");
  return res.status(403).json({
    error: "Token requires signing.",
    message: "This token requires signed requests, which MCP clients cannot send."
  });
};

const rejectBatches = (req, res, next) =>
  Array.isArray(req.body)
    ? res.status(400).json({ error: "Bad request", message: "Send one JSON-RPC message per request." })
    : next();

const result = (data) => ({
  content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(data) }]
});

const failure = (message) => ({ content: [{ type: "text", text: message }], isError: true });

const safely = (name, run) => async (args) => {
  try {
    return await run(args);
  } catch (error) {
    if (error instanceof ImageError) return failure(error.message);
    writeErrorLog(`Error in MCP tool ${name}`, error);
    return failure(
      "Artsorakel could not complete the request. A photo may be damaged, or Artsorakel may be temporarily " +
      "unavailable. Try once more"
    );
  }
};

const baseUrl = ({ headers }) => {
  const host = [headers["x-original-host"], headers["x-forwarded-host"], headers.host]
    .find((name) => PUBLIC_HOST.test(name));
  return host ? `https://${host}` : publicBaseUrl();
};

const pictureOf = (req, scientificName) =>
  getPictureUrl(scientificName, PICTURE_SIZE)?.replace(publicBaseUrl(), baseUrl(req));

const withoutEmpty = (object) =>
  Object.fromEntries(
    Object.entries(object).filter(([, value]) =>
      value !== null && value !== undefined && value !== "" &&
      (typeof value !== "object" || Object.keys(value).length > 0)
    )
  );

const inEnglish = (texts) => texts && (texts.en || Object.values(texts)[0]);

const simplifyWarnings = (warnings = []) =>
  warnings.map(({ category, title, message, link }) =>
    withoutEmpty({ category, title: inEnglish(title), message: inEnglish(message), link: inEnglish(link) })
  );

const summarize = (req, json, photos) => withoutEmpty({
  model: json.modelInfo.model,
  photos,
  warnings: simplifyWarnings(json.warnings?.general),
  predictions: json.predictions[0].taxa.items.map((taxon, index) => withoutEmpty({
    probability: taxon.probability,
    scientificName: taxon.scientificName,
    scientificNameId: taxon.scientific_name_id,
    vernacularNames: taxon.vernacularNames,
    group: taxon.groupNames?.en || taxon.groupName,
    redListCategories: taxon.redListCategories,
    invasiveCategories: taxon.invasiveCategories,
    warnings: simplifyWarnings(json.warnings?.predictions[index]),
    infoUrl: taxon.infoUrl,
    picture: pictureOf(req, taxon.scientificName),
    mapUrl: taxon.mapUrl
  }))
});

const identify = async (req, { upload_id, images_base64 = [], latitude, longitude, date, model }) => {
  if ((latitude === undefined) !== (longitude === undefined)) {
    return failure("Give both latitude and longitude, or neither");
  }

  const uploaded = upload_id ? await loadUpload(upload_id) : [];
  const files = [...uploaded, ...images_base64].map(imageFromBase64);

  if (files.length === 0) {
    return failure(
      upload_id
        ? "There are no photos for this upload_id. Either nothing has been uploaded yet, or it was more than an hour ago"
        : "There is no photo. Upload it first, then call identify_species with the upload_id"
    );
  }
  if (files.length > MAX_IMAGES) return failure(`Give at most ${MAX_IMAGES} photos`);

  const body = Object.fromEntries(
    Object.entries({ latitude, longitude, date, model }).filter(([, value]) => value !== undefined)
  );

  const json = await getId({ body, files, auth: req.auth, ignoreClientIP: true });

  const headers = { ...req.headers, origin: "mcp" };
  writelog({ body, files, headers, ip: req.ip, socket: req.socket }, json, req.auth);
  recacheTaxa(json);

  return result(summarize(req, json, files.length));
};

const READ_ONLY = { readOnlyHint: true, openWorldHint: true };

const uploadUrl = (req) => `${baseUrl(req)}/mcp/upload/${makeUploadKey()}`;

const uploadCommand = (req) => `curl -sS -F "image=@1.jpg" -F "image=@2.jpg" ${uploadUrl(req)}`;

const uploadLink = (req) => {
  const uploadId = makeUploadId();

  return result({
    upload_id: uploadId,
    upload_url: `${uploadUrl(req)}/${uploadId}`,
    next: "Ask the user to open upload_url, choose the photos there, and tell you when that is done. " +
      "Then call identify_species with upload_id. The photos are deleted within two hours.",
    if_you_can_run_commands: uploadCommand(req)
  });
};

const createServer = (req) => {
  const howToUpload =
    "To identify photos, first upload them, as JPEG or PNG, with one command per individual: " +
    `${uploadCommand(req)} ` +
    "It prints an upload_id to pass to identify_species. " +
    "If you cannot run commands, or the command fails, call get_upload_link instead.";

  const server = new McpServer(
    {
      name: "artsorakel",
      title: "Artsorakel",
      version: "1.0.0",
      icons: [{ src: `${baseUrl(req)}/favicon.ico`, mimeType: "image/x-icon" }]
    },
    { instructions: howToUpload }
  );

  server.registerTool(
    "get_upload_link",
    {
      title: "Get upload link",
      description:
        "Get a link to a web page where the user can upload the photos to identify. Only for when you cannot " +
        "run commands to upload them yourself. Use a new link for each individual.",
      annotations: READ_ONLY,
      inputSchema: z.object({})
    },
    safely("get_upload_link", async () => uploadLink(req))
  );

  server.registerTool(
    "identify_species",
    {
      title: "Identify species",
      description:
        "Identify the species in one or more photos of the same individual, using Artsorakel from Artsdatabanken. " +
        `${howToUpload} ` +
        "Returns at most five suggestions with probabilities from 0 to 1. These are suggestions, not confirmed " +
        "identifications; always mention the probability and any warnings. redListCategories are IUCN categories " +
        "by country. invasiveCategories are Norwegian alien species categories: SE severe, HI high, PH potentially " +
        "high, LO low and NK no known ecological impact, and NR not risk assessed. Never use the suggestions to " +
        "say that something is safe to eat or touch. Give the location of the photo when it is known, but never " +
        "guess it: it decides whether the Norwegian, Swedish or European model is used. Without a location the " +
        "Norwegian model is used, unless the token is tied to another one.",
      annotations: READ_ONLY,
      inputSchema: z.object({
        upload_id: z.string().regex(UPLOAD_ID).optional()
          .describe("The upload_id of the uploaded photos"),
        images_base64: z.array(z.string()).max(MAX_IMAGES).optional()
          .describe(
            "Base64 encoded JPEG or PNG, for programs that send the file contents themselves. " +
            "AI assistants must not write out base64, but upload the photos"
          ),
        latitude: z.number().min(-90).max(90).optional().describe("Where the photo was taken, decimal degrees"),
        longitude: z.number().min(-180).max(180).optional().describe("Where the photo was taken, decimal degrees"),
        date: z.iso.date().optional().describe("When the photo was taken, YYYY-MM-DD"),
        model: z.literal("global").optional().describe("Use the European model regardless of location")
      })
    },
    safely("identify_species", (args) => identify(req, args))
  );

  server.registerTool(
    "get_taxon_picture",
    {
      title: "Get taxon picture",
      description: "Get a link to Artsorakel's profile picture of a taxon.",
      annotations: READ_ONLY,
      inputSchema: z.object({ scientific_name: z.string().min(1).max(200) })
    },
    safely("get_taxon_picture", async ({ scientific_name }) => {
      const url = pictureOf(req, scientific_name);
      return url ? result(url) : failure("Artsorakel has no picture of that taxon");
    })
  );

  server.registerTool(
    "get_news",
    {
      title: "Get news",
      description: "Get the Artsorakel news feed, as RSS.",
      annotations: READ_ONLY,
      inputSchema: z.object({})
    },
    safely("get_news", async () => {
      try {
        return result(await fs.readFile("./cache/feed.rss", "utf8"));
      } catch (error) {
        if (error.code === "ENOENT") return failure("There is no news feed");
        throw error;
      }
    })
  );

  return server;
};

const checkUploadAddress = (req, res, next) => {
  const { key, id } = req.params;
  if (!isUploadKey(key) || (id !== undefined && !isUploadId(id))) {
    return res.status(404).json({ error: "This upload address is invalid or has expired. Call get_upload_link for a new one" });
  }
  next();
};

const receiveUpload = async (req, res) => {
  try {
    if (!req.files?.length) throw new ImageError("There is no photo in the field named image");
    const uploadId = req.params.id || makeUploadId();
    await saveUpload(uploadId, req.files.map(({ buffer }) => toImage(buffer)));
    res.status(200).json({ upload_id: uploadId, uploaded: req.files.length });
  } catch (error) {
    if (error instanceof ImageError) return res.status(400).json({ error: error.message });
    writeErrorLog("Failed to save photos uploaded for MCP", error);
    res.status(500).json({ error: "Unable to save the photos" });
  }
};

module.exports = (app, upload) => {
  app.get("/mcp/upload/:key/:id", apiLimiter, checkUploadAddress, (req, res) => {
    res.set("Cache-Control", "no-store");
    res.sendFile(UPLOAD_PAGE);
  });

  app.post("/mcp/upload/:key{/:id}", apiLimiter, checkUploadAddress, upload.array("image"), receiveUpload);

  app.all(
    "/mcp",
    mcpAuthLimiter,
    authenticateApiToken,
    verifyAllowedOrigin,
    rejectSignedTokens,
    express.json({ limit: BODY_LIMIT }),
    rejectBatches,
    mcpLimiter,
    async (req, res) => {
      const onerror = (error) => writeErrorLog("MCP request failed", error);
      const handler = createMcpHandler(() => createServer(req), { onerror });
      res.on("close", () => handler.close().catch(onerror));
      await toNodeHandler(handler, { onerror })(req, res, req.body);
    }
  );
};
