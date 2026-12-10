const crypto = require("crypto");
const fs = require("fs/promises");
const { uploadsdir } = require("../config/constants");
const { encrypt, decrypt } = require("./encryption");
const { getKey } = require("./ipbucket");

const DAY_MS = 24 * 60 * 60 * 1000;
const KEY_LIFETIME_DAYS = 7;

const UPLOAD_ID = /^[0-9a-f]{32}$/;
const UPLOAD_KEY = /^([0-9a-z]{1,6})-([0-9a-f]{24})$/;

const today = () => Math.floor(Date.now() / DAY_MS);

const signature = (expiry) =>
  crypto.createHmac("sha256", getKey()).update(`mcp-upload:${expiry}`).digest("hex").substring(0, 24);

const makeUploadKey = () => {
  const expiry = (today() + KEY_LIFETIME_DAYS).toString(36);
  return `${expiry}-${signature(expiry)}`;
};

const isUploadKey = (key) => {
  const [, expiry, signed] = UPLOAD_KEY.exec(key) || [];
  return !!signed &&
    crypto.timingSafeEqual(Buffer.from(signed), Buffer.from(signature(expiry))) &&
    parseInt(expiry, 36) >= today();
};

const makeUploadId = () => crypto.randomBytes(16).toString("hex");

const isUploadId = (id) => UPLOAD_ID.test(id);

const filePrefix = (uploadId) =>
  crypto.createHash("sha256").update(uploadId).digest("hex").substring(0, 40) + "_";

const filesOf = async (uploadId) => {
  const prefix = filePrefix(uploadId);
  return (await fs.readdir(uploadsdir))
    .filter((name) => name.startsWith(prefix))
    .map((name) => `${uploadsdir}/${name}`);
};

const saveUpload = async (uploadId, files) => {
  const timestamp = Math.round(Date.now() / 1000);
  const replaced = await filesOf(uploadId);
  await Promise.all(files.map(({ buffer }) =>
    fs.writeFile(
      `${uploadsdir}/${filePrefix(uploadId)}${crypto.randomBytes(4).toString("hex")}_${timestamp}_`,
      encrypt(buffer.toString("base64"), uploadId)
    )
  ));
  await Promise.all(replaced.map((file) => fs.rm(file, { force: true })));
};

const loadUpload = async (uploadId) =>
  Promise.all((await filesOf(uploadId)).map(async (file) =>
    decrypt(await fs.readFile(file), uploadId)
  ));

module.exports = {
  UPLOAD_ID,
  isUploadId,
  isUploadKey,
  makeUploadId,
  makeUploadKey,
  saveUpload,
  loadUpload
};
