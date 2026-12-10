const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

class ImageError extends Error {}

const detectMimetype = (buffer) => {
  if (buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
  if (buffer.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return "image/png";
  return null;
};

const toImage = (buffer) => {
  if (buffer.length > MAX_IMAGE_BYTES) throw new ImageError("An image exceeds the 20 MB limit");
  const mimetype = detectMimetype(buffer);
  if (!mimetype) throw new ImageError("Not a JPEG or PNG image. Convert it to JPEG and try again");
  return { buffer, mimetype };
};

const imageFromBase64 = (data) =>
  toImage(Buffer.from(data.replace(/^data:[^,]*,/, ""), "base64"));

module.exports = { ImageError, toImage, imageFromBase64 };
