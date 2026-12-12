/**
 * Netlify Serverless Adapter for TaskJobs Express Backend
 * Mounts at: /.netlify/functions/api
 */

"use strict";

const serverless = require("serverless-http");
const app = require("../../server");

module.exports.handler = serverless(app, {
  basePath: "/.netlify/functions/api"
});
