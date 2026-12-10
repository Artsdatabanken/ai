const fs = require("fs/promises");
const express = require("express");
const { z } = require("zod");
const { McpServer, createMcpHandler } = require("@modelcontextprotocol/server");
const { toNodeHandler } = require("@modelcontextprotocol/node");
const { idLimiter } = require("../middleware/rateLimiters");
const { authenticateApiToken, verifyAllowedOrigin } = require("../middleware/auth");
const { getId, recacheTaxa } = require("../services/identification");
const { ImageError, imageFromUrl, imageFromBase64 } = require("../services/imageFetch");
const { getDescriptionStub, getRandomAcceptedSpeciesId } = require("../services/descriptionStub");
const { getPicture } = require("../services/taxon");
const { writelog, writeErrorLog, writeRejectionLog } = require("../services/logging");

const BODY_LIMIT = "30mb";
const MAX_IMAGES = 10;

const rejectSignedTokens = (req, res, next) => {
  if (!req.auth?.secret) return next();

  writeRejectionLog(req, req.auth, "mcp: token requires signing");
  return res.status(403).json({
    error: "Token requires signing.",
    message: "This token requires signed requests, which MCP clients cannot send."
  });
};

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
    return failure("Artsorakel could not complete the request");
  }
};

const summarize = (json) => ({
  model: json.modelInfo.model,
  predictions: json.predictions[0].taxa.items.map((taxon) => ({
    probability: taxon.probability,
    scientificName: taxon.scientificName,
    scientificNameId: taxon.scientific_name_id,
    vernacularNames: taxon.vernacularNames,
    group: taxon.groupNames?.en || taxon.groupName,
    redListCategories: taxon.redListCategories,
    invasiveCategories: taxon.invasiveCategories,
    infoUrl: taxon.infoUrl,
    picture: taxon.picture,
    mapUrl: taxon.mapUrl
  })),
  warnings: json.warnings
});

const identify = async (req, { image_urls = [], images_base64 = [], latitude, longitude, date, model }) => {
  const count = image_urls.length + images_base64.length;
  if (count === 0 || count > MAX_IMAGES) {
    throw new ImageError(`Give between 1 and ${MAX_IMAGES} images`);
  }
  if ((latitude === undefined) !== (longitude === undefined)) {
    return failure("Give both latitude and longitude, or neither");
  }

  const files = [
    ...images_base64.map(imageFromBase64),
    ...(await Promise.all(image_urls.map(imageFromUrl)))
  ];

  const body = Object.fromEntries(
    Object.entries({ latitude, longitude, date, model }).filter(([, value]) => value !== undefined)
  );

  const json = await getId({ body, files, auth: req.auth, headers: {} });

  writelog({ body, files, headers: req.headers, ip: req.ip, socket: req.socket }, json, req.auth);
  recacheTaxa(json);

  return result(summarize(json));
};

const READ_ONLY = { readOnlyHint: true, openWorldHint: true };

const createServer = (req) => {
  const server = new McpServer({ name: "artsorakel", version: "1.0.0" });

  server.registerTool(
    "identify_species",
    {
      title: "Identify species",
      description:
        "Identify the species in one or more photos of the same individual, using Artsorakel from Artsdatabanken. " +
        "Returns at most five suggestions with probabilities from 0 to 1. These are suggestions, not confirmed " +
        "identifications; always mention the probability and any warnings. Give the location of the photo when it " +
        "is known: it decides whether the Norwegian, Swedish or European model is used. Without a location the " +
        "Norwegian model is used, unless the token is tied to another one.",
      annotations: READ_ONLY,
      inputSchema: z.object({
        image_urls: z.array(z.string()).max(MAX_IMAGES).optional()
          .describe("Public https links that point directly to JPEG, PNG or WebP images"),
        images_base64: z.array(z.string()).max(MAX_IMAGES).optional()
          .describe("Base64 encoded JPEG, PNG or WebP images, for when there is no link"),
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
      const url = getPicture(scientific_name);
      return url ? result(url) : failure("Artsorakel has no picture of that taxon");
    })
  );

  server.registerTool(
    "get_taxon_description",
    {
      title: "Get taxon description",
      description:
        "Get a one-sentence description, in Norwegian, of what kind of organism a taxon is. Takes the numeric part " +
        "of a scientificNameId that starts with NBIC, so 3838 for NBIC:3838.",
      annotations: READ_ONLY,
      inputSchema: z.object({ scientific_name_id: z.string().regex(/^\d{1,10}$/) })
    },
    safely("get_taxon_description", async ({ scientific_name_id }) => {
      const html = await getDescriptionStub(scientific_name_id);
      return html ? result(html) : failure("No taxon with that id");
    })
  );

  server.registerTool(
    "get_random_taxon",
    {
      title: "Get random taxon",
      description: "Get the scientific name id of a random species, for use with get_taxon_description.",
      annotations: READ_ONLY,
      inputSchema: z.object({})
    },
    safely("get_random_taxon", async () => {
      const id = await getRandomAcceptedSpeciesId();
      return id ? result({ scientificNameId: id }) : failure("No species available");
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

module.exports = (app) => {
  app.all(
    "/mcp",
    idLimiter,
    authenticateApiToken,
    verifyAllowedOrigin,
    rejectSignedTokens,
    express.json({ limit: BODY_LIMIT }),
    async (req, res) => {
      const onerror = (error) => writeErrorLog("MCP request failed", error);
      const handler = createMcpHandler(() => createServer(req), { onerror });
      res.on("close", () => handler.close().catch(onerror));
      await toNodeHandler(handler, { onerror })(req, res, req.body);
    }
  );
};
