/**
 * Vercel serverless entry. Same handler as `node server.js`.
 * The static frontend stays in /public and is served by Vercel beside this.
 */
const { boot, handleRequest } = require("../server");

module.exports = async (req, res) => {
  await boot();
  return handleRequest(req, res);
};
