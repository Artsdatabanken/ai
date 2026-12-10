const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

class ImageError extends Error {}

const detectMimetype = (buffer) => {
  if (buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
  if (buffer.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return "image/png";
  if (buffer.toString("latin1", 0, 4) === "RIFF" && buffer.toString("latin1", 8, 12) === "WEBP") {
    return "image/webp";
  }
  return null;
};

const imageFromBase64 = (data) => {
  const buffer = Buffer.from(data.replace(/^data:[^,]*,/, ""), "base64");
  if (buffer.length > MAX_IMAGE_BYTES) throw new ImageError("An image exceeds the 20 MB limit");
  const mimetype = detectMimetype(buffer);
  if (!mimetype) throw new ImageError("Not a JPEG, PNG or WebP image");
  return { buffer, mimetype };
};

module.exports = { ImageError, imageFromBase64 };
