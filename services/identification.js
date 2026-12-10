const axios = require("axios");
const FormData = require("form-data");
const stream = require("stream");
const { server_url } = require("../config/constants");
const { writeErrorLog } = require("./logging");
const { getName, getPicture, newDeadline, maybeRecache } = require("./taxon");
const { getCountryFromCoordinatesOrIP, parseCoordinate } = require("./geolocation");
const { getWarnings } = require("./warnings");

const ENRICHMENT_GRACE_MS = 250;

const COUNTRY_FOR_MODEL = { Norwegian: "NO", Swedish: "SE" };

const getMapUrl = (scientificNameId) => {
  const [prefix, id] = (scientificNameId || "").split(":");
  if (prefix !== "NBIC" || !id) return undefined;
  return `https://artskart2.artsdatabanken.no/appapi/api/raster/distribution/?BBOX=-350770,6400000,1100000,9000000&height=800&width=500&ScientificNameId=${id}`;
};

const enrichTaxon = async (pred, req, country, deadline) => {
  try {
    if (
      req.body.application &&
      req.body.application.toLowerCase() === "artsobservasjoner"
    ) {
      pred.name = pred.scientific_name;
    } else {
      let splitId = pred.scientific_name_id.split(":")
      let sciNameId = (splitId[0] === "NBIC" ? splitId[1] : null)

      const nameResult = await getName(sciNameId, pred.scientific_name, false, country, deadline);

      pred.vernacularName = nameResult.vernacularName
      pred.vernacularNames = nameResult.vernacularNames
      pred.groupName = nameResult.groupName
      pred.groupNames = nameResult.groupNames
      pred.scientificName = nameResult.scientificName

      if (Object.keys(nameResult.redListCategories).length > 0) {
        pred.redListCategories = nameResult.redListCategories
        if (nameResult?.redListCategories?.NO) {
          pred.redListCategory = nameResult.redListCategories.NO
        }
      }

      if (Object.keys(nameResult.invasiveCategories).length > 0) {
        pred.invasiveCategories = nameResult.invasiveCategories
        if (nameResult?.invasiveCategories?.NO) {
          pred.invasiveCategory = nameResult.invasiveCategories.NO
        }
      }

      pred.infoUrl = nameResult.infoUrl
      pred.name = pred.scientificName;
    }

    pred.picture = getPicture(pred.scientificName);
  } catch (error) {
    writeErrorLog(
      `Error while processing getName(${pred.sciNameId
      }, ${pred.scientific_name
      }). You can force a recache on ${encodeURI(
        server_url + "/admin/taxon/reload/id/" +
        pred.sciNameId
      )} or ${encodeURI(
        server_url + "/admin/taxon/reload/name/" +
        pred.scientific_name
      )}.`,
      error
    );
  }
};

const simplifyJson = (json) => {
  if (json.predictions[0].taxa) {
    json.predictions = json.predictions[0].taxa.items.map((p) => {
      return {
        probability: p.probability,
        taxon: p,
      };
    });
  }

  return json;
};

const getId = async (req) => {
  try {
    const form = new FormData();
    const formHeaders = form.getHeaders();
    const receivedParams = Object.keys(req.body);

    receivedParams.forEach((key, index) => {
      form.append(key, req.body[key]);
    });

    for (const file of req.files) {
      var bufferStream = new stream.PassThrough();
      bufferStream.end(file.buffer);
      form.append("image", bufferStream, {
        filename: "" + Date.now() + "." + file.mimetype.split("image/").pop(),
      });
    }

    const latitude = parseCoordinate(req.body.latitude);
    const longitude = parseCoordinate(req.body.longitude);

    // Hand the parsed values back to the request so the log records the
    // coordinates as used, in dot notation. A value that did not parse is
    // left as the client sent it, so bad input stays visible in the log.
    if (latitude !== null) req.body.latitude = latitude;
    if (longitude !== null) req.body.longitude = longitude;

    const geoResult = getCountryFromCoordinatesOrIP(latitude, longitude, req);
    let country = geoResult.country;
    const detectedIP = geoResult.detectedIP;

    let locationSource = 'unknown';
    if (latitude !== null && longitude !== null) {
      locationSource = 'coordinates';
    } else if (country !== 'Unknown') {
      locationSource = 'ip';
    }

    let token;
    let modelUsed;

    let username = process.env.NATURALIS_USERNAME_NORWAY
    let password = process.env.NATURALIS_PASSWORD_NORWAY

    const tokenModelRestriction = req.auth?.model;

    const selectModelCredentials = (model) => {
      if (model === 'Swedish') {
        username = process.env.NATURALIS_USERNAME_SWEDEN;
        password = process.env.NATURALIS_PASSWORD_SWEDEN;
        return process.env.NATURALIS_TOKEN_SWEDEN;
      } else if (model === 'Norwegian') {
        return process.env.NATURALIS_TOKEN_NORWAY;
      } else {
        return process.env.NATURALIS_TOKEN_EUROPE;
      }
    };

    if (tokenModelRestriction) {
      token = selectModelCredentials(tokenModelRestriction);
      modelUsed = tokenModelRestriction;

      // A token pinned to a national model has already stated where its
      // callers are, so the address it happens to connect from says nothing.
      // Coordinates still win - they describe the observation, not the caller.
      const pinnedCountry = COUNTRY_FOR_MODEL[tokenModelRestriction];
      if (pinnedCountry && locationSource !== 'coordinates') {
        country = pinnedCountry;
        locationSource = 'token';
      }
    } else if (receivedParams.includes('model') && req.body.model && req.body.model.toLowerCase() === "global") {
      token = process.env.NATURALIS_TOKEN_EUROPE;
      modelUsed = 'European';
    } else if (country === 'SE') {
      username = process.env.NATURALIS_USERNAME_SWEDEN
      password = process.env.NATURALIS_PASSWORD_SWEDEN
      token = process.env.NATURALIS_TOKEN_SWEDEN;
      modelUsed = 'Swedish';
    } else if (country === 'NO' || country === 'Unknown') {
      token = process.env.NATURALIS_TOKEN_NORWAY;
      modelUsed = 'Norwegian';
    } else {
      token = process.env.NATURALIS_TOKEN_EUROPE;
      modelUsed = 'European';
    }

    let recognition;

    recognition = await axios
      .post(
        `https://multi-source.identify.biodiversityanalysis.eu/v2/observation/identify/token/${token}`,
        form,
        {
          headers: {
            ...formHeaders,
            'User-Agent': 'Artsorakel backend bot/4.0 (https://www.artsdatabanken.no)'
          },
          auth: {
            username: username,
            password: password,
          },
          // The apps give up after 60 s, so answer them before they do
          timeout: 45000,
          maxContentLength: Infinity,
          maxBodyLength: Infinity,
        }
      )
      .catch((error) => {
        writeErrorLog(
          `Naturalis API v2 lookup for the ${modelUsed} model failed`,
          error
        );
        throw error;
      });

    if (
      !recognition.data.predictions[0].taxa ||
      !recognition.data.predictions[0].taxa.items
    ) {
      throw `Naturalis API v2 lookup gave no predictions.\n${JSON.stringify(
        recognition.data
      )}`;
    }

    let taxa = recognition.data.predictions[0].taxa.items;

    taxa = taxa.slice(0, 5);
    let filteredTaxa = taxa.filter((taxon) => taxon.probability >= 0.02);

    if (filteredTaxa.length) {
      taxa = filteredTaxa;
    } else {
      taxa = taxa.slice(0, 2);
    }

    const isArtsobservasjoner =
      req.body.application &&
      req.body.application.toLowerCase() === "artsobservasjoner";

    if (!isArtsobservasjoner) {
      for (let pred of taxa) {
        pred.scientificName = pred.scientific_name;
        pred.name = pred.scientific_name;
        pred.picture = getPicture(pred.scientific_name);
        pred.mapUrl = getMapUrl(pred.scientific_name_id);
      }
    }

    const enrichmentDeadline = newDeadline();
    const enrichmentPromises = taxa.map((pred) => enrichTaxon(pred, req, country, enrichmentDeadline));
    await Promise.race([
      Promise.allSettled(enrichmentPromises),
      new Promise((resolve) =>
        setTimeout(resolve, Math.max(0, enrichmentDeadline - Date.now()) + ENRICHMENT_GRACE_MS)
      ),
    ]);

    recognition.data.predictions[0].taxa.items = taxa;

    recognition.data.application = req.body.application;

    recognition.data.modelInfo = {
      model: modelUsed,
      country: country || 'Unknown',
      locationSource: locationSource,
      detectedIP: detectedIP
    };

    const metadata = {
      country: country,
      lat: latitude === null ? undefined : latitude,
      lon: longitude === null ? undefined : longitude,
      date: req.body.date || new Date().toISOString()
    };

    const warnings = getWarnings(recognition.data.predictions[0].taxa.items, metadata);

    if (warnings.general.length > 0 || Object.keys(warnings.predictions).length > 0) {
      recognition.data.warnings = warnings;
    }

    return recognition.data;
  } catch (error) {
    if (error) throw error;
    throw new Error("Identification failed");
  }
};

const recacheTaxa = (json) => {
  if (!json?.predictions?.[0]?.taxa) return;

  json.predictions[0].taxa.items.forEach((taxon) => {
    const splitId = String(taxon.scientific_name_id || "").split(":");
    const sciNameId = splitId[0] === "NBIC" ? splitId[1] : null;

    maybeRecache(sciNameId, taxon.scientific_name).catch((e) => {
      writeErrorLog(`Background recache failed for ${taxon.scientific_name}`, e);
    });
  });
};

module.exports = {
  getId,
  simplifyJson,
  recacheTaxa
};
