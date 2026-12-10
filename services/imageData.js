const dns = require("dns");
const https = require("https");
const net = require("net");
const axios = require("axios");

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 20000;
const MAX_REDIRECTS = 3;

const BLOCKED_IPV4 = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["168.63.129.16", 32], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4]
];
const BLOCKED_IPV6 = [["2001::", 32], ["2001:db8::", 32], ["2002::", 16]];

const blockedIPv4 = new net.BlockList();
BLOCKED_IPV4.forEach(([address, prefix]) => blockedIPv4.addSubnet(address, prefix, "ipv4"));

const blockedIPv6 = new net.BlockList();
BLOCKED_IPV6.forEach(([address, prefix]) => blockedIPv6.addSubnet(address, prefix, "ipv6"));

const globalIPv6 = new net.BlockList();
globalIPv6.addSubnet("2000::", 3, "ipv6");

const isPublicAddress = (address) => {
  const family = net.isIP(address);
  if (family === 4) return !blockedIPv4.check(address, "ipv4");
  if (family === 6) return globalIPv6.check(address, "ipv6") && !blockedIPv6.check(address, "ipv6");
  return false;
};

class ImageError extends Error {}

const assertAllowedTarget = ({ protocol, hostname, port }) => {
  const host = String(hostname || "").replace(/^\[|\]$/g, "");
  if (protocol !== "https:" || (port && Number(port) !== 443)) {
    throw new ImageError("Image links must be ordinary https links");
  }
  if (!host || (net.isIP(host) && !isPublicAddress(host))) {
    throw new ImageError("That image link is not allowed");
  }
};

const publicLookup = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error);
    if (!addresses.length || !addresses.every(({ address }) => isPublicAddress(address))) {
      return callback(new ImageError("That image link is not allowed"));
    }
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
};

const agent = new https.Agent({ lookup: publicLookup });

const detectMimetype = (buffer) => {
  if (buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
  if (buffer.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return "image/png";
  if (buffer.toString("latin1", 0, 4) === "RIFF" && buffer.toString("latin1", 8, 12) === "WEBP") {
    return "image/webp";
  }
  return null;
};

const toImageFile = (buffer) => {
  if (buffer.length > MAX_IMAGE_BYTES) throw new ImageError("An image exceeds the 20 MB limit");
  const mimetype = detectMimetype(buffer);
  if (!mimetype) throw new ImageError("Not a JPEG, PNG or WebP image");
  return { buffer, mimetype };
};

const imageFromUrl = async (link) => {
  if (!URL.canParse(link)) throw new ImageError("Not a valid image link");
  assertAllowedTarget(new URL(link));

  let response;
  try {
    response = await axios.get(link, {
      httpsAgent: agent,
      proxy: false,
      responseType: "arraybuffer",
      maxContentLength: MAX_IMAGE_BYTES,
      maxRedirects: MAX_REDIRECTS,
      beforeRedirect: assertAllowedTarget,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { "User-Agent": "Artsorakel backend bot/4.0 (https://www.artsdatabanken.no)" }
    });
  } catch {
    throw new ImageError("Could not download the image from that link");
  }

  return toImageFile(Buffer.from(response.data));
};

const imageFromBase64 = (data) =>
  toImageFile(Buffer.from(data.replace(/^data:[^,]*,/, ""), "base64"));

module.exports = { ImageError, imageFromUrl, imageFromBase64, isPublicAddress };
