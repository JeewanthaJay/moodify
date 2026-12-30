/* Vercel serverless entry point. server.js only calls app.listen() when it is run
 * directly, so exporting the Express app is all Vercel needs to handle every route
 * (static files, security headers and the /api endpoints).
 */
module.exports = require("../server");
