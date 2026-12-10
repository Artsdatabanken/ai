const rateLimit = require("express-rate-limit");
const { ipKeyGenerator } = require("express-rate-limit");
const { getClientIP } = require("../services/geolocation");
const { writeErrorLog } = require("../services/logging");

const ipKey = (req) => ipKeyGenerator(getClientIP(req));

const idLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: ipKey,
  handler: (request, response, next, options) => {
    writeErrorLog(
      `Too many ID requests`,
      `IP ${getClientIP(request)}`
    );
    return response.status(options.statusCode).send(options.message);
  },
});

const mcpAuthLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: ipKey,
  skipSuccessfulRequests: true,
  requestWasSuccessful: (_req, res) => ![401, 403].includes(res.statusCode),
  handler: (request, response, next, options) => {
    writeErrorLog(
      `Too many failed MCP requests`,
      `IP ${getClientIP(request)}`
    );
    return response.status(options.statusCode).send(options.message);
  },
});

const mcpLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `${ipKey(req)} ${req.auth.token}`,
  skip: (req) => req.body?.method !== "tools/call",
  handler: (request, response, next, options) => {
    writeErrorLog(
      `Too many MCP requests`,
      `IP ${getClientIP(request)}`
    );
    return response.status(options.statusCode).send(options.message);
  },
});

const apiLimiter = rateLimit({
  windowMs: 1 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: ipKey,
  handler: (request, response, next, options) => {
    writeErrorLog(
      `Too many misc API requests`,
      `IP ${getClientIP(request)}`
    );
    return response.status(options.statusCode).send(options.message);
  },
});

const authLimiter = rateLimit({
  windowMs: parseInt(process.env.AUTH_RATE_LIMIT_WINDOW || 15) * 60 * 1000,
  max: parseInt(process.env.AUTH_RATE_LIMIT_MAX || 5),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: ipKey,
  handler: (request, response, next, options) => {
    writeErrorLog(
      `Too many authentication attempts`,
      `IP ${getClientIP(request)}`
    );
    return response.status(options.statusCode).json({
      error: "Too many authentication attempts. Please try again later.",
      retryAfter: Math.round(options.windowMs / 1000)
    });
  },
});

const adminLimiter = rateLimit({
  windowMs: 1 * 60 * 1000,
  max: 250,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: ipKey,
  handler: (request, response, next, options) => {
    writeErrorLog(
      `Too many admin requests`,
      `IP ${getClientIP(request)}`
    );
    return response.status(options.statusCode).send(options.message);
  },
});

const pictureLimiter = rateLimit({
  windowMs: 1 * 60 * 1000,
  max: 600,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: ipKey,
  handler: (request, response, next, options) => {
    writeErrorLog(
      `Too many taxon picture requests`,
      `IP ${getClientIP(request)}`
    );
    return response.status(options.statusCode).send(options.message);
  },
});

module.exports = {
  idLimiter,
  mcpAuthLimiter,
  mcpLimiter,
  apiLimiter,
  authLimiter,
  adminLimiter,
  pictureLimiter
};
