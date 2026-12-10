const { idLimiter } = require("../middleware/rateLimiters");
const { authenticateApiToken, verifyAllowedOrigin } = require("../middleware/auth");
const { verifyRequestSignature } = require("../middleware/signature");
const { getId, simplifyJson, recacheTaxa } = require("../services/identification");
const { saveImagesAndGetToken } = require("../services/encryption");
const { writelog, writeErrorLog, writeRejectionLog, requestOrigin } = require("../services/logging");

const LEGACY_ORIGIN = "https://orakel.artsdatabanken.no";
const LEGACY_APPLICATION = "legacy-root";

const allowLegacyOrigin = (req, res, next) => {
  const origin = requestOrigin(req);

  if (origin === LEGACY_ORIGIN) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    req.auth = { type: "legacy", name: "Legacy root", application: LEGACY_APPLICATION };
    return next();
  }

  writeErrorLog(
    "Request rejected: root identification is only available to the legacy interface",
    `IP ${req.ip}, origin ${origin || "(none sent)"}`
  );
  writeRejectionLog(req, null, "root identification, origin not allowed");

  return res.status(410).json({ error: "410 Gone" });
};

const identify = async (req, res) => {
  if (!req.files?.length) {
    return res.status(400).json({ error: "Bad request", message: "No image" });
  }

  try {
    let json = await getId(req);

    const savedImages = await saveImagesAndGetToken(req);
    json.uploadId = savedImages.id;
    json.uploadSecret = savedImages.password;

    writelog(req, json, req.auth);

    if (req.body.application === undefined) {
      res.status(200).json(simplifyJson({...json}));
    } else {
      res.status(200).json(json);
    }

    recacheTaxa(json);
  } catch (error) {
    writeErrorLog(`Error while running getId() on ${req.path} endpoint`, error);
    if (!res.headersSent) {
      res.status(500).json({ error: "Internal server error" });
    }
  }
};

module.exports = (app, upload) => {
  app.post("/identify", idLimiter, authenticateApiToken, verifyAllowedOrigin, upload.array("image"), verifyRequestSignature, identify);

  app.post("/", idLimiter, allowLegacyOrigin, upload.array("image"), identify);
};
